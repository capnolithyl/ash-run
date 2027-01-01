import { UNIT_CATALOG } from "../../src/game/content/unitCatalog.js";
import { TERRAIN_LIBRARY } from "../../src/game/content/terrain.js";
import { canUnitEquipRunUpgrade } from "../../src/game/content/runUpgrades.js";
import { getReadyPlayerUnits } from "../../src/game/simulation/battleUnits.js";
import { canCaptureBuilding } from "../../src/game/simulation/captureRules.js";
import { getMovementModifier } from "../../src/game/simulation/commanderEffects.js";
import { getAttackForecast, getTargetsForUnit } from "../../src/game/simulation/combatResolver.js";
import { getBuildingSupplyPreview } from "../../src/game/simulation/battleServicing.js";
import { getAdjacentFriendlyTransports } from "../../src/game/simulation/transportRules.js";
import { getExtinguishTargetsForUnit, getMedpackTargetsForUnit, getSupportTargetsForUnit } from "../../src/game/simulation/playerActions/supportActions.js";
import {
  canUnitAttackTarget, getAttackProfileForTarget, getBuildingAt,
  getLivingUnits, getMovementDistanceMapToTiles, getReachableTiles,
  getValidUnloadTiles
} from "../../src/game/simulation/selectors.js";
import { randomInt, stringToSeed } from "../../src/game/core/random.js";

const repeat = (id, n) => Array(n).fill(id);
export const LOADOUTS = Object.freeze({
  balanced: ["grunt","grunt","breaker","breaker","runner","skyguard","gunship"],
  assault: ["gunship","gunship","breaker","breaker","grunt","grunt"],
  motorized: ["runner","runner","runner","skyguard","skyguard","grunt","grunt","grunt"],
  infantry: [...repeat("breaker",6),...repeat("grunt",5),"skyguard"],
  swarm: repeat("grunt",25),
  ranged: [...repeat("longshot",4),"medic","breaker","skyguard"],
  support: ["medic","mechanic","bruiser","longshot","breaker","grunt"],
  heavy: ["juggernaut","breaker","breaker"],
  air: ["payload","grunt","grunt","grunt"]
});
const defaults = {
  offense: 1, risk: 1, advance: 1, cover: 1, service: 1, capture: 1,
  objective: 1, noise: 0.05, mode: "active"
};
export const PROFILES = Object.freeze(Object.fromEntries(Object.entries({
  balanced: {},
  aggressive: { offense: 1.65, risk: .35, advance: 1.5, service: .5, cover: .5 },
  defensive: { offense: .85, risk: 1.6, advance: .9, service: 1.6, cover: 1.6 },
  passive: { offense: .8, risk: 1.5, advance: 0, mode: "stationary" },
  cheese: { offense: .4, risk: .8, advance: 1.8, objective: 2.8, mode: "cheese" },
  turtle: { offense: .9, risk: 2.2, advance: .55, service: 2.2, cover: 2.5, mode: "turtle" },
  avoiding: { offense: 0, risk: 3, advance: .35, mode: "avoid" },
  weird: { offense: .7, risk: .5, capture: 2.8, service: 2, advance: 1.1, noise: 18, mode: "weird" },
  nonsense: { noise: 0, mode: "random" },
  afk: { mode: "afk" },
  pacifist: { offense: 0, advance: 1.4, objective: 2.2, mode: "pacifist" },
  speedrunner: { offense: .7, risk: .5, advance: 2, objective: 2.8, mode: "speed" }
}).map(([id, overrides]) => [id,Object.freeze({...defaults,...overrides,id})])));

export function makeAgentRandom(seed) {
  let current = stringToSeed(String(seed));
  return () => {
    const result = randomInt(current,0,999999);
    current = result.seed;
    return result.value / 1000000;
  };
}
export function resolveLoadout(id, unlocked, budget) {
  const ids = LOADOUTS[id];
  if (!ids) throw new Error(`Unknown loadout: ${id}`);
  const cost = ids.reduce((sum,type) => sum + UNIT_CATALOG[type].cost,0);
  if (cost > budget || ids.some(type => !unlocked.includes(type))) {
    throw new Error(`Loadout ${id} is not available with the selected unlock tier and budget`);
  }
  return {ids:[...ids],cost};
}
const distance = (a,b) => Math.abs(a.x-b.x)+Math.abs(a.y-b.y);
const key = p => `${p.x},${p.y}`;
const avg = range => range ? (range.min+range.max)/2 : 0;
const fraction = (value,max) => max > 0 ? value/max : 1;
const infantry = unit => unit.family === "infantry" && !["medic","mechanic"].includes(unit.unitTypeId);
const alive = (state,side) => getLivingUnits(state,side).filter(unit=>!unit.transport?.carriedByUnitId);
const objective = state => state.mission ?? state.map.goal;
const isSurvival = state => ["survive","defend"].includes(objective(state)?.type);
function profileAllowsAttack(profile) {
  return !["afk","avoid","pacifist"].includes(profile.mode);
}
function atPosition(state,unit,tile) {
  // No cloned simulation or combat roll. Only the visible candidate tile and
  // production forecast/selectors; never read future RNG or reinforcement waves.
  const moved = {...unit,x:tile.x,y:tile.y,movedThisTurn:unit.movedThisTurn || distance(unit,tile)>0};
  const view = {...state,player:{...state.player,units:state.player.units.map(u=>u.id===unit.id?moved:u)}};
  return {view,unit:moved};
}
function projectedRisk(state,unit,enemies,profile) {
  let risk=0;
  for (const enemy of enemies) {
    const weapon=getAttackProfileForTarget(enemy,unit);
    if (!weapon || !canUnitAttackTarget(enemy,unit)) continue;
    const d=distance(enemy,unit);
    const reach=weapon.maxRange + Math.min(enemy.stats.movement,Math.max(0,enemy.current.stamina??0));
    if(d>reach) continue;
    const terrain=TERRAIN_LIBRARY[state.map.tiles[unit.y]?.[unit.x]];
    const hit=Math.max(2,enemy.stats.attack-unit.stats.armor-(terrain?.armorBonus??0));
    risk += (d<=weapon.maxRange?1:.55)*Math.min(50,45*hit/(Math.max(unit.current.hp,1)));
  }
  return risk*profile.risk;
}
function targetPlan(state,unit,profile,enemies) {
  const mission=objective(state);
  const mode=profile.mode;
  const playerHq=state.map.buildings.find(b=>b.type==="command"&&b.owner==="player");
  const enemyHq=state.map.buildings.find(b=>b.type==="command"&&b.owner==="enemy");
  const canHostage=unit.family!=="air";
  let goals=enemies;
  let weight=profile.advance;
  if (mission.type==="hq-capture" && enemyHq && infantry(unit)) {
    goals=[enemyHq];weight=1.5*profile.advance*profile.objective;
  } else if(mission.type==="rescue" && mission.rescue?.status==="carried" && mission.rescue.carrierUnitId===unit.id && playerHq) {
    goals=[playerHq];weight=2.5*profile.advance*profile.objective;
  } else if(mission.type==="rescue" && mission.target && mission.rescue?.status==="waiting" && canHostage) {
    goals=[mission.target];weight=1.5*profile.advance*profile.objective;
  } else if(mission.type==="defend" && mission.target) {
    goals=enemies.filter(e=>distance(e,mission.target)<=7);
    if(!goals.length)goals=[mission.target];
    weight=profile.advance;
  } else if(mission.type==="survive" && ["cheese","turtle","avoid"].includes(mode)) {
    if(mode==="cheese"){
      const corners=[{x:0,y:0},{x:state.map.width-1,y:0},{x:0,y:state.map.height-1},{x:state.map.width-1,y:state.map.height-1}];
      goals=[corners.sort((a,b)=>nearest(b,enemies)-nearest(a,enemies))[0]];
      weight=profile.advance;
    }else if(mode==="avoid"){goals=[];weight=0;}
    else {goals=playerHq?[playerHq]:[];weight=.45;}
  }
  // A depleted unit considers genuine friendly service locations, not free refills.
  const lowStamina=unit.current.stamina < Math.min(3,unit.stats.movement);
  const lowAmmo=unit.stats.ammoMax>0&&unit.current.ammo===0;
  const lowHp=unit.current.hp<unit.stats.maxHealth*.35;
  const services=state.map.buildings.filter(b=>b.owner==="player"&&
    getBuildingSupplyPreview(state,{...unit,x:b.x,y:b.y},b).changed);
  if(services.length&&(lowStamina||lowAmmo||lowHp)&&!["speed","cheese"].includes(mode)){
    goals=services;weight=Math.max(1.2,profile.service);
  }
  return {goals,weight,defend:mission.type==="defend"?mission.target:null};
}
const nearest=(p,tiles)=>tiles.length?Math.min(...tiles.map(t=>distance(p,t))):0;
function visibleMissionActions(state,unit) {
  const mission=objective(state);
  if (mission.type==="rescue" && unit.family!=="air" && !unit.transport?.carriedByUnitId) {
    if(mission.rescue?.status==="waiting" && mission.target && distance(unit,mission.target)===0) return "rescue";
    if(mission.rescue?.status==="carried" && mission.rescue.carrierUnitId===unit.id && mission.playerHq && distance(unit,mission.playerHq)===0) return "dropoff";
  }
  return null;
}
function actionsAt(state,unit,profile) {
  const choices=[{kind:"wait",score:0}];
  const missionAction=visibleMissionActions(state,unit);
  if(missionAction) choices.push({kind:missionAction,score:10000});
  const building=getBuildingAt(state,unit.x,unit.y);
  if(canCaptureBuilding(unit,building)) choices.push({kind:"capture",score:
    building.type==="command"&&objective(state).type==="hq-capture"?10000:23*profile.capture});
  const service=getBuildingSupplyPreview(state,unit,building);
  if(service.changed) choices.push({kind:"supply",score:profile.service*Math.min(90,
    45*fraction(service.hpRecovered,unit.stats.maxHealth)+
    32*fraction(service.ammoRecovered,unit.stats.ammoMax)+
    38*fraction(service.staminaRecovered,unit.stats.staminaMax)+(unit.current.stamina===0?12:0))});
  if(profileAllowsAttack(profile)){
    for(const enemy of getTargetsForUnit(state,unit)){
      const forecast=getAttackForecast(state,unit,enemy);
      const dealt=Math.min(enemy.current.hp,avg(forecast.dealt));
      const taken=avg(forecast.received);
      const kill=forecast.dealt.min>=enemy.current.hp?45:forecast.dealt.max>=enemy.current.hp?18:0;
      const lethal=forecast.received?.max>=unit.current.hp?45:0;
      const dangerToObjective=objective(state).type==="defend"&&objective(state).target&&distance(enemy,objective(state).target)<4?12:0;
      choices.push({kind:"attack",target:enemy.id,score:profile.offense*(55*dealt/enemy.stats.maxHealth+kill+dangerToObjective)
        -profile.risk*(40*taken/Math.max(1,unit.current.hp)+lethal)});
    }
  }
  for(const opt of getSupportTargetsForUnit({state},unit))choices.push({kind:"support",target:opt.target.id,score:profile.service*Math.min(75,18+opt.needScore*.6)});
  for(const opt of getMedpackTargetsForUnit({state},unit))choices.push({kind:"medpack",target:opt.target.id,score:profile.service*Math.min(65,10+opt.needScore)});
  for(const opt of getExtinguishTargetsForUnit({state},unit)) {
    const target=opt.target??opt;if(target?.id)choices.push({kind:"extinguish",target:target.id,score:28*profile.service});
  }
  const enemies=alive(state,"enemy");
  for(const runner of getAdjacentFriendlyTransports(state,unit)) {
    // Prefer transport only when the runner is meaningfully closer to a goal.
    const {goals}=targetPlan(state,unit,profile,enemies);
    const improvement=nearest(unit,goals)-nearest(runner,goals);
    choices.push({kind:"board",target:runner.id,score:profile.mode==="weird"?24:improvement>=1?9: -6});
  }
  if(unit.transport?.carryingUnitId&&!unit.transport?.hasLockedUnload){
    const cargo=state.player.units.find(u=>u.id===unit.transport.carryingUnitId);
    if(cargo){
      const {goals}=targetPlan(state,cargo,profile,enemies);
      for(const tile of getValidUnloadTiles(state,unit,cargo)){
        const d=nearest(tile,goals);
        choices.push({kind:"unload",tile,score:d<=2?35:d<=5?14: -4});
      }
    }
  }
  if(profile.mode==="stationary")return choices.filter(c=>["attack","supply","wait"].includes(c.kind));
  return choices;
}
function scoredPlan(state,unit,profile,rng) {
  const enemies=alive(state,"enemy");
  const {goals,weight,defend}=targetPlan(state,unit,profile,enemies);
  const mapDistances=goals.length?getMovementDistanceMapToTiles(state,unit,goals):new Map();
  const goalDistance=p=>mapDistances.get(key(p))??(nearest(p,goals)+state.map.width+state.map.height);
  const readyTiles=profile.mode==="stationary"?[{x:unit.x,y:unit.y}]:getReachableTiles(state,unit,unit.stats.movement+getMovementModifier(state,unit));
  let best=null;
  for(const tile of readyTiles){
    const {view,unit:at}=atPosition(state,unit,tile);
    let movementScore=(goalDistance(unit)-goalDistance(tile))*3.5*weight;
    const cover=TERRAIN_LIBRARY[state.map.tiles[tile.y]?.[tile.x]]?.armorBonus??0;
    movementScore+=cover*.45*profile.cover-projectedRisk(view,at,enemies,profile);
    if(defend&&profile.mode!=="avoid")movementScore-=Math.max(0,distance(tile,defend)-5)*1.7;
    if(profile.mode==="avoid" || (profile.mode==="cheese"&&objective(state).type==="survive")){
      movementScore+=nearest(tile,enemies)*3.5;
    }
    if(profile.mode==="turtle"&&isSurvival(state))movementScore-=distance(unit,tile)*.8;
    if(distance(unit,tile)>0)movementScore-=.5;
    const options=actionsAt(view,at,profile);
    for(const a of options){
      const score=profile.mode==="random"?rng():movementScore+a.score+profile.noise*rng();
      if(!best || score>best.score)best={...a,unitId:unit.id,x:tile.x,y:tile.y,score};
    }
  }
  return best;
}
export function choosePlan(state,profile,rng) {
  if(profile.mode==="afk")return null;
  const ready=getReadyPlayerUnits(state);
  if(!ready.length||(profile.mode==="random"&&rng()<.12))return null;
  // Random chooses one ready unit; others compare all ready units. The
  // production movement search and forecast prevent impossible actions.
  const considered=profile.mode==="random"?[ready[Math.floor(rng()*ready.length)]]:ready;
  let best=null;
  for(const unit of considered){
    const plan=scoredPlan(state,unit,profile,rng);
    if(!plan)continue;
    if(profile.mode==="stationary"&&plan.kind==="wait")continue;
    if(!best||plan.score>best.score)best=plan;
  }
  return best;
}
// The LLM sees the complete legal menu, not the scripted bot's ranked shortlist.
export function listLegalPlans(state, unitId = null) {
  const plans = [];
  for (const unit of getReadyPlayerUnits(state)) {
    if (unitId && unit.id !== unitId) continue;
    for (const tile of getReachableTiles(state,unit,unit.stats.movement+getMovementModifier(state,unit))) {
      const {view,unit:at}=atPosition(state,unit,tile);
      for (const {score,...action} of actionsAt(view,at,PROFILES.balanced)) {
        const target=action.target && [...view.player.units,...view.enemy.units].find(u=>u.id===action.target);
        const forecast=action.kind==="attack" && target ? getAttackForecast(view,at,target) : null;
        plans.push({...action,unitId:unit.id,x:tile.x,y:tile.y,forecast:forecast ? {dealt:forecast.dealt,received:forecast.received} : null});
      }
    }
  }
  return plans;
}
export function listActualActions(state,unit) {
  return actionsAt(state,unit,PROFILES.balanced).map(({score,...action})=>action);
}
export function chooseActualAction(state,unit,profile,rng,preferred) {
  const actions=actionsAt(state,unit,profile);
  const same=actions.find(a=>a.kind===preferred.kind&&a.target===preferred.target&&
    (!a.tile||distance(a.tile,preferred.tile??a.tile)===0));
  if(same)return same;
  // A legal movement can trigger an actual reinforcement or change available
  // targets. Re-evaluate only the now-visible board; never redo that move.
  return profile.mode==="random"?actions[Math.floor(rng()*actions.length)]:
    actions.sort((a,b)=>b.score-a.score)[0];
}
export function chooseReward(choices,roster,profile,rng) {
  const scored=choices.map(reward=>{
    if(profile.mode==="random")return {reward,score:rng()};
    if(reward.type==="unit")return {reward,score:50+Math.max(0,7-roster.length)*15+
      Math.min(25,UNIT_CATALOG[reward.unitTypeId]?.cost/100||0)};
    let score=20+(reward.tier??1)*8+(reward.rarity==="legendary"?8:0);
    if(reward.type==="gear"){
      const eligible=roster.filter(u=>canUnitEquipRunUpgrade(u,reward));
      if(!eligible.length)score=-100;
      else score+=eligible.some(u=>!u.gear?.slot)?8:-6;
    }
    const id=reward.id;
    if(/armor|repair|entrench|meds|plating|hold-the-line|resupply|fuel/.test(id))score+=12*profile.service;
    if(/shock|combat-stim|ammunition|cannon|payload|strike|siege/.test(id))score+=12*profile.offense;
    if(/motor|engine|afterburner|pack-mule|hit-and-run|slipstream/.test(id))score+=12*profile.advance;
    if(profile.mode==="weird")score+=30*rng();
    return {reward,score:score+rng()};
  });
  return scored.sort((a,b)=>b.score-a.score)[0]?.reward;
}
export function chooseGearUnit(roster,reward,profile,rng){
  const available=roster.filter(u=>canUnitEquipRunUpgrade(u,reward));
  if(profile.mode==="random")return available[Math.floor(rng()*available.length)]??null;
  return available.sort((a,b)=>(Number(!b.gear?.slot)-Number(!a.gear?.slot))||
    b.level-a.level||b.stats.maxHealth-a.stats.maxHealth)[0]??null;
}
