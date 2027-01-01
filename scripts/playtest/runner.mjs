import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import { GameController } from "../../src/game/app/GameController.js";
import { SLOT_IDS, TURN_SIDES } from "../../src/game/core/constants.js";
import { createDefaultMetaState } from "../../src/game/state/defaults.js";
import { UNIT_UNLOCK_TIERS } from "../../src/game/content/runUpgrades.js";
import { getCommanderPowerMaxForSide } from "../../src/game/simulation/commanderEffects.js";
import { getLivingUnits } from "../../src/game/simulation/selectors.js";
import { findUnitById } from "../../src/game/simulation/battleUnits.js";
import { getSlipstreamTiles } from "../../src/game/simulation/playerActions/shared.js";
import { createNewRunState } from "../../src/game/state/runFactory.js";
import { getMapById, getRunMapPoolForStage } from "../../src/game/content/maps.js";
import { PROFILES, choosePlan, chooseActualAction, chooseReward, chooseGearUnit, makeAgentRandom, resolveLoadout } from "./agent.mjs";
import { createLlmPolicy } from "./llm.mjs";
const digest=value=>createHash("sha256").update(JSON.stringify(value)).digest("hex");
const clone=structuredClone;
const alive=state=>getLivingUnits(state,"player");
const pos=u=>({x:u.x,y:u.y});
const count=(items,field)=>items.reduce((out,item)=>{const k=item[field];out[k]=(out[k]??0)+1;return out;},{});
const tally=(obj,key,amount=1)=>{obj[key]=(obj[key]??0)+amount;};
class Limit extends Error {}
class MemoryStorage {
  constructor(tier=0){
    this.meta=createDefaultMetaState();
    this.meta.tutorial.promptSeen=true;
    this.meta.unlockedUnitIds=UNIT_UNLOCK_TIERS.filter(t=>t.tier<=tier).flatMap(t=>t.unitIds);
    this.slots=new Map();
  }
  async loadMeta(){return clone(this.meta);}
  async saveMeta(meta){this.meta=clone(meta);}
  async listSlots(){return SLOT_IDS.map(slotId=>({slotId,exists:this.slots.has(slotId),summary:this.slots.get(slotId)?.summary??null,updatedAt:this.slots.get(slotId)?.updatedAt??null}));}
  async listCustomMaps(){return [];}
  async loadSlot(id){return clone(this.slots.get(id)??null);}
  async saveSlot(id,record){this.slots.set(id,clone(record));}
  async deleteSlot(id){this.slots.delete(id);}
  async quit(){}
}

// This adapter removes rendering, delays and disk writes only. It uses
// GameController's normal loadout, capture reward, advancement, gear, naming,
// loss and save methods. All battle mutations run on production BattleSystem.
class HeadlessController extends GameController {
  emit(){this.ensureCurrentScreenIsAvailable();}
  syncBattleState(){this.state.battleSnapshot=this.battleSystem?.getStateForSave()??null;}
  showBattleNotice(){}
  async playPowerOverlay(){this.syncBattleState();}
  async runEnemyTurnSequence(){
    const battle=this.battleSystem;
    battle.startEnemyTurnActions();
    this.observe?.();
    if(!battle.state.victory&&battle.shouldEnemyUsePower()){battle.activatePower();this.observe?.();}
    let steps=0;
    while(!battle.state.victory&&battle.hasPendingEnemyTurn()){
      this.checkLimit?.();
      if(++steps>this.maxEnemySteps)throw new Limit("enemy-step-limit");
      const result=battle.processEnemyTurnStep();
      this.observe?.();
      while(battle.acknowledgeLevelUp()){}
      if(!result.changed){
        if(battle.hasPendingEnemyTurn()&&!battle.state.victory)throw new Limit("enemy-no-progress");
        break;
      }
    }
    if(!battle.state.victory){
      battle.performEnemyEndTurnRecruitment();this.observe?.();
      battle.prepareEnemyEndTurnReinforcements();this.observe?.();
      while(battle.hasPendingEnemyTurnReinforcements()&&!battle.state.victory){
        this.checkLimit?.();
        if(++steps>this.maxEnemySteps)throw new Limit("enemy-reinforcement-limit");
        battle.processNextEnemyTurnReinforcement();this.observe?.();
      }
    }
    battle.finalizeEnemyTurn();this.observe?.();
    while(battle.acknowledgeLevelUp()){}
    await this.persistCurrentRun();
  }
}
let entropyActive=false;
async function deterministicEntropy(seed,fn){
  if(entropyActive)throw new Error("Run simulations sequentially or in separate processes.");
  entropyActive=true;
  const now=Date.now, oldDescriptor=Object.getOwnPropertyDescriptor(globalThis.crypto,"randomUUID");
  const random=Math.random;
  const rng=makeAgentRandom(`game-ids:${seed}`);let serial=0;
  // The production game derives its run seed from Date.now and generates IDs
  // with crypto.randomUUID. Deterministic entropy is test-process only.
  // Never expose seed or UUID generator to the policy or consume game RNG in scoring.
  try{
    Date.now=()=>1700000000000+seed;
    Math.random=rng;
    Object.defineProperty(globalThis.crypto,"randomUUID",{configurable:true,value:()=>{
      const hex=digest([seed,++serial]).slice(0,32);
      return `${hex.slice(0,8)}-${hex.slice(8,12)}-4${hex.slice(13,16)}-8${hex.slice(17,20)}-${hex.slice(20,32)}`;
    }});
    return await fn();
  }finally{
    Date.now=now;Math.random=random;
    if(oldDescriptor)Object.defineProperty(globalThis.crypto,"randomUUID",oldDescriptor);
    else delete globalThis.crypto.randomUUID;
    entropyActive=false;
  }
}
export async function findMatchedSeeds({seedStart=1,count=1,commander="atlas",firstGoal=null,firstFamily=null}={}){
  if((firstGoal||firstFamily)&&!getRunMapPoolForStage(1).some(map=>
    (!firstGoal||map.goal.type===firstGoal)&&(!firstFamily||map.id.startsWith(firstFamily+"-stage-")))){
    throw Error("No eligible first-stage map matches the filter.");
  }
  const seeds=[];
  for(let seed=seedStart;seed<seedStart+100000&&seeds.length<count;seed++){
    if(!firstGoal&&!firstFamily){seeds.push(seed);continue;}
    const match=await deterministicEntropy(seed,async()=>{
      const run=createNewRunState({slotId:SLOT_IDS[0],commanderId:commander});
      const map=getMapById(run.mapSequence[0]);
      return map&&(!firstGoal||map.goal.type===firstGoal)&&
        (!firstFamily||map.id.startsWith(firstFamily+"-stage-"));
    });
    if(match)seeds.push(seed);
  }
  if(seeds.length!==count)throw Error("Could not find enough seeds for requested first map; check the current map pool.");
  return seeds;
}
function visibleSignature(state){
  const units=[...state.player.units,...state.enemy.units].map(u=>[u.id,u.x,u.y,u.current.hp,u.current.ammo,u.current.stamina,u.gear?.slot,u.cooldowns,u.statuses,u.transport]);
  return digest([units,state.map.buildings.map(b=>[b.id,b.owner]),state.mission,state.player.charge,state.enemy.charge,state.runCards]);
}
const initialStage=(state,stage)=>{
  const players=alive(state);
  return {stage,mapId:state.map.id,map:state.map.name,goal:state.map.goal.type,turnLimit:state.map.goal.turnLimit??null,
    playerStart:players.length,enemyStart:getLivingUnits(state,"enemy").length,openingRoster:count(players,"unitTypeId"),
    startingLevels:players.map(u=>({type:u.unitTypeId,level:u.level})),actions:{},trace:[],enemyStrikes:0,playerStrikes:0,damageDealt:0,damageTaken:0,firstContactTurn:null,firstDamageTurn:null,damageFreeTurns:0,cycles:0};
};
function observeBattle(battle,stage,tracker){
  const s=battle.state;let damaged=false;
  // Presentation strike events are observations from real resolution, not
  // mock combat results. HP drops also observe hazards/status damage.
  for(const event of battle.presentationEvents){
    if(event.id<=tracker.eventId)continue;
    tracker.eventId=event.id;
    if(event.type==="strike"){
      stage.firstContactTurn??=s.turn.number;
      if(event.attackerOwner==="player"){stage.playerStrikes++;stage.damageDealt+=event.damage??0;}
      if(event.targetOwner==="player"){stage.enemyStrikes++;stage.damageTaken+=event.damage??0;if(event.damage>0)damaged=true;}
    }
  }
  const hp=new Map(s.player.units.map(u=>[u.id,u.current.hp]));
  if([...tracker.hp].some(([id,last])=>(hp.get(id)??0)<last))damaged=true;
  tracker.hp=hp;
  if(damaged){stage.firstDamageTurn??=s.turn.number;tracker.damageInTurn=true;}
}
function clearAck(battle){while(battle.acknowledgeLevelUp()){}}
async function executePlan(controller,profile,rng,plan,stage,llm=null){
  const battle=controller.battleSystem,s=battle.state;
  const actor=findUnitById(s,plan.unitId);
  if(!actor||actor.owner!=="player"||actor.hasMoved||actor.transport?.carriedByUnitId)throw Error("Illegal candidate actor");
  const from=pos(actor);
  if(s.pendingAction)throw Error("Unresolved pending action before plan");
  // Use real selection and movement handlers; clear only an existing selection.
  if(s.selection?.type)battle.handleContextAction();
  if(!battle.handleTileSelection(actor.x,actor.y))throw Error("Unit selection rejected");
  if(!battle.handleTileSelection(plan.x,plan.y)||s.pendingAction?.unitId!==actor.id)throw Error("Move rejected by game");
  controller.observe();
  controller.syncBattleState();
  const actual=findUnitById(s,actor.id);
  if(!actual)throw Error("Actor removed during legal move");
  const action=llm ? await llm.actualAction(s,actual,plan,stage.stage) : chooseActualAction(s,actual,profile,rng,plan);
  if(!action)throw Error("No legal pending action");
  let ok=false;
  switch(action.kind){
    case "capture":{
      const building=s.map.buildings.find(b=>b.x===actual.x&&b.y===actual.y);
      if(!battle.canCaptureWithPendingUnit()||!building)throw Error("Illegal capture candidate");
      // The controller, not a simplified simulation, awards Intel and XP.
      await controller.captureWithSelectedUnit();
      ok=building.owner==="player"&&!s.pendingAction;
      break;
    }
    case "attack":{
      const target=findUnitById(s,action.target);
      ok=!!target&&battle.beginPendingAttack()&&battle.handleTileSelection(target.x,target.y);
      break;
    }
    case "supply":ok=battle.useSupplyWithPendingUnit();break;
    case "support":ok=battle.useSupportAbilityWithPendingUnit(action.target);break;
    case "medpack":ok=battle.useMedpackWithPendingUnit(action.target);break;
    case "extinguish":ok=battle.useExtinguishAbilityWithPendingUnit(action.target);break;
    case "rescue":ok=battle.rescueHostageWithPendingUnit();break;
    case "dropoff":ok=battle.dropOffHostageWithPendingUnit();break;
    case "board":ok=battle.enterTransportWithPendingUnit(action.target);break;
    case "unload":ok=battle.beginPendingUnload()&&battle.handleTileSelection(action.tile.x,action.tile.y);break;
    case "wait":ok=battle.waitWithPendingUnit();break;
    default:throw Error("Unknown action "+action.kind);
  }
  if(!ok)throw Error(`Game rejected ${action.kind} for ${actual.unitTypeId} at ${actual.x},${actual.y}`);
  const entry={turn:s.turn.number,unit:actor.id,type:actor.unitTypeId,from,to:{x:plan.x,y:plan.y},action:action.kind,target:action.target??action.tile??null};
  if(!s.victory&&s.pendingAction?.mode==="slipstream"){
    // Normal optional follow-up: choose a safe neighboring tile for cautious
    // policies; declining is a legal UI action.
    const u=findUnitById(s,s.pendingAction.unitId);
    const options=u?getSlipstreamTiles(s,u):[];
    if(llm && options.length){
      const tile=await llm.slipstream(s,u,options,stage.stage);
      if(tile&&battle.handleTileSelection(tile.x,tile.y))entry.slipstream=tile;
    }else if(options.length && ["avoid","turtle","defensive","cheese"].includes(profile.mode==="active"?profile.id:profile.mode)){
      const foes=getLivingUnits(s,"enemy");
      const safe=p=>foes.length?Math.min(...foes.map(e=>Math.abs(p.x-e.x)+Math.abs(p.y-e.y))):0;
      options.sort((a,b)=>safe(b)-safe(a));
      if(safe(options[0])>safe(u)&&battle.handleTileSelection(options[0].x,options[0].y))entry.slipstream=options[0];
    }
    if(s.pendingAction)battle.handleContextAction();
  }
  if(s.pendingAction&&!s.victory)throw Error("Pending action not resolved: "+s.pendingAction.mode);
  stage.trace.push(entry);tally(stage.actions,action.kind);
  if(from.x!==plan.x||from.y!==plan.y)tally(stage.actions,"move");
  controller.observe();
  clearAck(battle);
  await controller.persistCurrentRun();
}
async function progressReward(controller,profile,rng,report,llm=null,maxTransitions=16){
  for(let i=0;i<maxTransitions;i++){
    const state=controller.state;
    if(state.runStatus==="reward"){
      const choices=state.runState.pendingRewardChoices;
      const reward=llm?await llm.reward(choices,state.runState):chooseReward(choices,state.runState.roster,profile,rng);
      if(!reward)throw Error("Empty reward offer");
      const entry={afterStage:state.runState.mapIndex,offered:choices.map(c=>c.id),offeredKinds:choices.map(c=>c.type==="unit"?"unit:"+c.unitTypeId:c.id),chosen:reward.id,chosenKind:reward.type==="unit"?"unit:"+reward.unitTypeId:reward.id,type:reward.type};
      report.rewards.push(entry);
      await controller.selectRunReward(reward.id);
    }else if(state.runStatus==="reward-equip"){
      const reward=state.runState.pendingGearReward;
      const unit=llm?await llm.gear(state.runState.roster,reward,state.runState.mapIndex):chooseGearUnit(state.runState.roster,reward,profile,rng);
      report.gear.push({afterStage:state.runState.mapIndex,gear:reward.id,unit:unit?.unitTypeId??null});
      if(unit)await controller.equipPendingRunGear(unit.id);
      else await controller.discardPendingRunGear();
    }else if(state.runStatus==="reward-name-unit"){
      await controller.confirmPendingRunUnitName();
      if(controller.state.runStatus==="reward-name-unit")throw Error("Generated replacement unit name rejected");
    }else return;
  }
  throw new Limit("progression-loop");
}

export async function runSimulation(config={}, {onLlmDecision}={}){
  const options={seed:1,agentSeed:1,profile:"balanced",loadout:"balanced",commander:"atlas",tier:0,maxTurns:35,maxActions:500,maxEnemySteps:100,timeoutMs:120000,...config};
  const profile=options.profile==="llm"?PROFILES.balanced:PROFILES[options.profile];
  if(options.profile==="llm"&&!options.llm)throw Error("LLM profile needs API configuration");
  if(!profile)throw Error("Unknown profile "+options.profile);
  if(!Number.isSafeInteger(options.seed)||options.seed<0)throw Error("Seed must be a nonnegative safe integer");
  if(!Number.isInteger(options.tier)||options.tier<0||options.tier>3)throw Error("Tier must be 0–3");
  for(const key of ["maxTurns","maxActions","maxEnemySteps","timeoutMs"])if(!Number.isSafeInteger(options[key])||options[key]<1)throw Error("Invalid "+key);
  return deterministicEntropy(options.seed,async()=>{
    const started=performance.now();
    const rng=makeAgentRandom(`${options.agentSeed}:${options.profile}`);
    const storage=new MemoryStorage(options.tier),controller=new HeadlessController(storage);
    controller.maxEnemySteps=options.maxEnemySteps;
    controller.checkLimit=()=>{if(performance.now()-started>=options.timeoutMs)throw new Limit("wall-clock-limit");};
    const report={config:options,outcome:"error",mapsCleared:0,stages:[],rewards:[],gear:[],credits:0,turns:0,actions:0};
    let stage=null,battle=null,stageStart=0;
    const llm=options.profile==="llm"?createLlmPolicy(options.llm,()=>options.timeoutMs-(performance.now()-started),report,onLlmDecision):null;
    try{
      await controller.initialize();
      controller.openNewRun();
      if(!controller.state.metaState.unlockedCommanderIds.includes(options.commander))throw Error("Commander not unlocked in baseline profile");
      controller.selectCommander(options.commander);
      controller.openRunLoadout();
      const loadout=resolveLoadout(options.loadout,controller.state.metaState.unlockedUnitIds,controller.state.runLoadout.budget);
      for(const type of loadout.ids)controller.addRunLoadoutUnit(type);
      if(controller.state.runLoadout.units.length!==loadout.ids.length)throw Error("Draft did not purchase all units");
      report.startingCost=loadout.cost;
      report.startingRoster=count(controller.state.runLoadout.units,"unitTypeId");
      controller.openRunLoadoutNamingReview();
      await controller.startNewRun();
      if(!controller.battleSystem||controller.state.screen!=="battle")throw Error("Normal startNewRun did not open battle");
      report.runSeed=controller.state.runState.seed;
      report.mapSequence=[...controller.state.runState.mapSequence];
      if(report.mapSequence.length!==10)throw Error("Expected ten-map run");
      while(controller.state.runStatus!=="complete"&&controller.state.runStatus!=="failed"){
        controller.checkLimit();
        battle=controller.battleSystem;
        const s=battle.state;
        stageStart=performance.now();
        const stageNumber=controller.state.runState.mapIndex+1;
        if(!getRunMapPoolForStage(stageNumber).some(m=>m.id===s.map.id))throw Error("Run map stage mismatch");
        stage=initialStage(s,stageNumber);
        report.stages.push(stage);
        const tracker={eventId:0,hp:new Map(s.player.units.map(u=>[u.id,u.current.hp])),damageInTurn:false};
        const initialIds=new Set(s.player.units.map(u=>u.id));
        const startingIntel=controller.state.metaState.metaCurrency;
        controller.observe=()=>observeBattle(battle,stage,tracker);
        let decisions=0;
        const signatures=new Map();
        let turns=0;
        while(!s.victory){
          controller.checkLimit();
          if(turns>=options.maxTurns)throw new Limit("battle-turn-limit");
          if(decisions>=options.maxActions)throw new Limit("battle-action-limit");
          if(s.turn.activeSide!==TURN_SIDES.PLAYER)throw Error("Unexpected active side at player boundary");
          clearAck(battle);
          // Powers are only used through normal charge and once-per-turn checks.
          if(!llm&&!["afk","stationary","avoid"].includes(profile.mode)&&s.player.charge>=getCommanderPowerMaxForSide(s,"player")&&s.player.powerUsedTurn!==s.turn.number){
            if(battle.activatePower()){
              if(s.pendingAction?.mode==="air-strike"){
                const foes=getLivingUnits(s,"enemy");
                if(foes.length)battle.handleTileSelection(foes[0].x,foes[0].y);
                if(s.pendingAction)battle.handleContextAction();
              }
              stage.trace.push({turn:s.turn.number,action:"power"});tally(stage.actions,"power");decisions++;
              controller.observe();clearAck(battle);await controller.persistCurrentRun();
            }
          }
          while(!s.victory){
            controller.checkLimit();
            if(decisions>=options.maxActions)throw new Limit("battle-action-limit");
            const powerAvailable=s.player.charge>=getCommanderPowerMaxForSide(s,"player")&&s.player.powerUsedTurn!==s.turn.number;
            const plan=llm?await llm.plan(s,stageNumber,powerAvailable):choosePlan(s,profile,rng);
            if(!plan)break;
            if(plan.kind==="power"){
              if(!powerAvailable||!battle.activatePower())throw Error("Game rejected chosen commander power");
              if(s.pendingAction?.mode==="air-strike"){
                const target=await llm.powerTarget(s,stageNumber);
                if(!battle.handleTileSelection(target.x,target.y))throw Error("Game rejected power target");
              }
              stage.trace.push({turn:s.turn.number,action:"power"});tally(stage.actions,"power");decisions++;
              controller.observe();clearAck(battle);await controller.persistCurrentRun();
              continue;
            }
            await executePlan(controller,profile,rng,plan,stage,llm);decisions++;
          }
          if(s.victory)break;
          const oldTurn=s.turn.number;
          stage.trace.push({turn:oldTurn,action:"end-turn"});tally(stage.actions,"end-turn");turns++;decisions++;
          await controller.endTurn(); // delegates enemy phase to headless adapter
          controller.observe();
          if(!s.victory&&s.turn.number===oldTurn)throw new Limit("end-turn-no-progress");
          if(!tracker.damageInTurn)stage.damageFreeTurns++;
          tracker.damageInTurn=false;
          const signature=visibleSignature(s);
          const visits=(signatures.get(signature)??0)+1;
          signatures.set(signature,visits);
          if(visits>=3)stage.cycles++;
        }
        stage.outcome=s.victory.winner==="player"?"win":"loss";
        stage.reason=s.victory.message;
        stage.turns=s.turn.number;
        stage.playerTurnsCompleted=stage.actions["end-turn"]??0;
        stage.survivors=alive(s).length;
        stage.playerLosses=[...initialIds].filter(id=>!s.player.units.some(u=>u.id===id&&u.current.hp>0)).length;
        stage.endRoster=count(alive(s),"unitTypeId");
        // A resolved battle stays resolved even if persistence, advancement
        // or the following reward decision fails. Preserve balance evidence.
        const completedStage=stage;
        const won=s.victory.winner==="player";
        stage=null;
        battle=null;
        let phase="save";
        try{
          await controller.persistCurrentRun();
          if(won){
            phase="advance";
            await controller.advanceRun();
            report.mapsCleared=controller.state.runState.mapIndex;
          }
        }catch(error){
          report.progressionFailure={afterStage:completedStage.stage,mapId:completedStage.mapId,phase,reason:error.message};
          throw error;
        }finally{
          completedStage.credits=controller.state.metaState.metaCurrency-startingIntel;
          completedStage.elapsedMs=Math.round(performance.now()-stageStart);
        }
        if(won){
          try{await progressReward(controller,profile,rng,report,llm);}
          catch(error){
            report.progressionFailure={afterStage:completedStage.stage,mapId:completedStage.mapId,phase:"reward",reason:error.message};
            throw error;
          }
        }
      }
      report.outcome=controller.state.runStatus==="complete"?"clear":"defeat";
    }catch(error){
      report.outcome=error instanceof Limit?"stalled":"error";
      report.reason=error.message;
      if(stage&&battle){
        stage.outcome=report.outcome;
        stage.reason=error.message;
        stage.turns=battle.state.turn.number;
        stage.playerTurnsCompleted=stage.actions["end-turn"]??0;
        stage.survivors=alive(battle.state).length;
        stage.endRoster=count(alive(battle.state),"unitTypeId");
        stage.credits=controller.state.metaState.metaCurrency-report.stages.slice(0,-1).reduce((sum,m)=>sum+(m.credits??0),0);
        stage.elapsedMs=Math.round(performance.now()-stageStart);
        stage.lastLog=battle.state.log.slice(-15);
      }
    }
    report.credits=controller.state.metaState.metaCurrency;
    report.intelLedger=clone(controller.state.runState?.intelLedger??null);
    report.turns=report.stages.reduce((sum,m)=>sum+(m.turns??0),0);
    report.playerTurnsCompleted=report.stages.reduce((sum,m)=>sum+(m.playerTurnsCompleted??0),0);
    report.actions=report.stages.reduce((sum,m)=>sum+m.trace.length,0);
    report.elapsedMs=Math.round(performance.now()-started);
    report.traceDigest=digest({config:options,runSeed:report.runSeed,mapSequence:report.mapSequence,stages:report.stages.map(({elapsedMs,...r})=>r),rewards:report.rewards,gear:report.gear,credits:report.credits,outcome:report.outcome,progressionFailure:report.progressionFailure});
    return report;
  });
}
