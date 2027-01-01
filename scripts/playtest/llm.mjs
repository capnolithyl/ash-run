import { getCommanderById } from "../../src/game/content/commanders.js";
import { TERRAIN_LIBRARY } from "../../src/game/content/terrain.js";
import { UNIT_CATALOG } from "../../src/game/content/unitCatalog.js";
import { canUnitEquipRunUpgrade, getBattleEffectiveRunUpgrades } from "../../src/game/content/runUpgrades.js";
import { getCommanderPowerMaxForSide } from "../../src/game/simulation/commanderEffects.js";
import { getReadyPlayerUnits } from "../../src/game/simulation/battleUnits.js";
import { performance } from "node:perf_hooks";
import { listActualActions, listLegalPlans } from "./agent.mjs";

const RULES = `You are playing Ash Run '84, a fictional turn-based tactics roguelite, as the PLAYER. Win all ten stages of the run while preserving your roster and earning Intel. Defeat ends the run. Units and upgrades carry over; choose one offered reward and equip eligible gear between battles. No player recruitment during a run battle. Enemy may recruit/reinforce. Never assume future waves.
Grid coordinates: x increases right, y increases down, zero-based. Units can move within reachable destinations, then take one action (including wait); spent units cannot act until next player turn. End Turn lets all enemies act and refreshes ready units. A unit can attack foes only when its weapon and range permit; damage estimates include counterattack and HP-scaled attack, but luck can change the outcome. Terrain/buildings provide cover (air ignores cover); movement spends stamina; primary attacks spend ammo; empty ammo means weaker range-1 secondary fire if legal.
Infantry can capture eligible properties for control, XP and Intel; friendly facilities can heal and/or replenish ammo/stamina. Medics/mechanics support eligible adjacent allies; transports can carry/unload infantry. Use the actual mission: rout=eliminate foes, HQ capture=take enemy command post without losing yours, rescue=pick up and deliver hostage to own HQ, defend=keep objective HP and troops alive until time expires, survive=keep at least one unit alive until time expires. Commander powers use charge, at most once per turn. The supplied legal action menu is authoritative; no invented moves. Take the current decision using only visible board data. Reply with exactly one JSON object {"choice":<integer option number>,"reason":"brief tactical explanation"}; no other text. Do not reveal hidden reasoning. Avoid prolonged deliberation.`;

const point = p => p ? [p.x,p.y] : null;
const range = r => r ? `${r.min}-${r.max}` : "0";
const commanderInfo = id => {
  const c=getCommanderById(id);
  return c ? {name:c.name,passive:c.passive?.name,passiveEffect:c.passive?.summary,active:c.active?.name,activeEffect:c.active?.summary} : id;
};
const visibleUnits=(state,side)=>state[side].units.filter(u=>u.current.hp>0);
function aliases(state){
  return new Map(["player","enemy"].flatMap((side)=>visibleUnits(state,side).map((u,i)=>[u.id,`${side==="player"?"P":"E"}${i+1}`])));
}
function unitInfo(u,ids,ready){
  const s=u.stats,c=u.current??{hp:s.maxHealth,ammo:s.ammoMax,stamina:s.staminaMax};
  return {id:ids.get(u.id)??u.id,name:u.name,type:u.unitTypeId,at:Number.isInteger(u.x)&&Number.isInteger(u.y)?point(u):null,family:u.family,weapon:u.weaponClass,armorClass:u.armorClass,level:u.level,
    hp:`${c.hp}/${s.maxHealth}`,ammo:`${c.ammo}/${s.ammoMax}`,stamina:`${c.stamina}/${s.staminaMax}`,attack:s.attack,armor:s.armor,move:s.movement,range:[s.minRange,s.maxRange],
    ready:ready.has(u.id),carriedBy:ids.get(u.transport?.carriedByUnitId)??null,cargo:ids.get(u.transport?.carryingUnitId)??null,gear:u.gear?.slot??null,statuses:u.statuses,cooldowns:u.cooldowns};
}
function observation(state,stage){
  const ids=aliases(state),ready=new Set(getReadyPlayerUnits(state).map(u=>u.id));
  const mission=state.mission??state.map.goal;
  const terrainKeys=Object.keys(TERRAIN_LIBRARY),letters=new Map(terrainKeys.map((k,i)=>[k,String.fromCharCode(65+i)]));
  const terrain=state.map.tiles.map(row=>row.map(t=>letters.get(t)??"?").join(""));
  const info={
    stage, turn:state.turn.number,map:state.map.name,size:[state.map.width,state.map.height],
    mission:{type:mission.type,target:point(mission.target),turnsRemaining:mission.turnsRemaining??null,playerHq:point(mission.playerHq),enemyHq:point(mission.enemyHq),
      rescue:mission.type==="rescue"?{status:mission.rescue?.status,carrier:ids.get(mission.rescue?.carrierUnitId)??null}:undefined,
      defend:mission.type==="defend"?mission.defend:undefined},
    terrain,legend:Object.fromEntries(terrainKeys.map(k=>[letters.get(k),TERRAIN_LIBRARY[k].label+" armor+"+TERRAIN_LIBRARY[k].armorBonus])),
    buildings:state.map.buildings.map(b=>({at:point(b),type:b.type,owner:b.owner})),
    player:visibleUnits(state,"player").map(u=>unitInfo(u,ids,ready)),
    enemy:visibleUnits(state,"enemy").map(u=>unitInfo(u,ids,ready)),
    commanders:{player:commanderInfo(state.player.commanderId),enemy:commanderInfo(state.enemy.commanderId),
      charge:state.player.charge,required:getCommanderPowerMaxForSide(state,"player"),usedThisTurn:state.player.powerUsedTurn===state.turn.number},
    upgrades:getBattleEffectiveRunUpgrades(state).map(rewardInfo),
    recentEvents:state.log.slice(-5).map(x=>typeof x==="string"?x:String(x?.message??""))
  };
  return {ids,info};
}
function planLabel(p,ids){
  return [ids.get(p.unitId),`(${p.x},${p.y})`,p.kind,p.target?ids.get(p.target)??p.target:null,p.tile?JSON.stringify(point(p.tile)):null,
    p.forecast?`damage ${range(p.forecast.dealt)}, counter ${range(p.forecast.received)}`:null].filter(Boolean).join(" ");
}
function rewardInfo(r){
  return {id:r.id,type:r.type,name:r.name??r.title??r.unitTypeId??r.id,description:r.description??r.summary??null,values:r.values??null,rarity:r.rarity??null,
    unit:r.unitTypeId?UNIT_CATALOG[r.unitTypeId]?.name:undefined};
}

export function createLlmPolicy(config,remainingMs,report,onDecision=()=>{}){
  const base=new URL(config.url);
  if(!["http:","https:"].includes(base.protocol)||base.username||base.password||base.search||base.hash)throw Error("LLM URL must be an HTTP(S) API base without credentials, query or fragment");
  const endpoint=base.href.replace(/\/$/,"")+"/chat/completions";
  const stats=report.llm={model:config.model,url:base.href,requests:0,invalidResponses:0,transportErrors:0,promptTokens:0,completionTokens:0,reportedUsageRequests:0,elapsedMs:0,decisions:[]};
  const secret=process.env.ASH_RUN_LLM_API_KEY;
  async function select(context,options,phase){
    if(!options.length)throw Error("Empty LLM choice menu");
    if(options.length===1)return options[0].value;
    const menu=options.map((o,i)=>`${i}: ${o.label}`).join("\n");
    const prompt=`Decision: ${phase}\nVisible state:\n${JSON.stringify(context)}\nChoose exactly one numbered option:\n${menu}`;
    const started=performance.now();
    let error="invalid response";
    for(let attempt=0;attempt<=config.retries;attempt++){
      if(stats.requests>=config.maxRequests)throw Error("LLM request budget exhausted");
      const ms=Math.floor(Math.min(remainingMs(),config.timeoutMs));
      if(ms<=0)throw Error("LLM run time budget exhausted");
      stats.requests++;
      const t=performance.now();
      let data;
      try{
        const response=await fetch(endpoint,{method:"POST",redirect:"error",headers:{"content-type":"application/json",...(secret?{authorization:"Bearer "+secret}:{})},
          body:JSON.stringify({model:config.model,messages:[{role:"system",content:RULES},{role:"user",content:prompt+(attempt?"\nPrevious reply was not a valid menu choice. Return JSON with an in-range integer choice.":"")}],
            temperature:config.temperature,max_tokens:config.maxTokens,stream:false}),signal:AbortSignal.timeout(ms)});
        if(!response.ok){
          const e=Error("HTTP "+response.status);
          e.fatal=response.status>=400&&response.status<500&&![408,429].includes(response.status);
          throw e;
        }
        data=await response.json();
      }catch(e){
        stats.transportErrors++;
        const message=e.name==="TimeoutError"?"timeout":e.message;
        if(e.fatal||attempt===config.retries)throw Error("LLM request failed: "+message);
        continue;
      }
      finally{stats.elapsedMs+=Math.round(performance.now()-t);}
      if(data.usage){stats.reportedUsageRequests++;stats.promptTokens+=Number(data.usage.prompt_tokens)||0;stats.completionTokens+=Number(data.usage.completion_tokens)||0;}
      const raw=data.choices?.[0]?.message?.content;
      try{
        const answer=JSON.parse(typeof raw==="string"?raw.trim().replace(/^\x60\x60\x60(?:json)?\s*/i,"").replace(/\s*\x60\x60\x60$/,""):"");
        if(!Number.isSafeInteger(answer.choice)||answer.choice<0||answer.choice>=options.length)throw Error("choice outside menu");
        const chosen=options[answer.choice];
        const decision={phase,stage:context.stage??null,turn:context.turn??null,choice:answer.choice,action:chosen.label,reason:typeof answer.reason==="string"?answer.reason.replace(/[\x00-\x1f\x7f]/g," ").slice(0,400):"",attempts:attempt+1,elapsedMs:Math.round(performance.now()-started)};
        stats.decisions.push(decision);
        onDecision(decision);
        return chosen.value;
      }catch(e){stats.invalidResponses++;error=e.message;}
    }
    throw Error("LLM returned no valid legal choice after retries ("+error+")");
  }
  return {
    async plan(state,stage,powerAvailable){
      const {ids,info}=observation(state,stage);
      const end={label:"End Turn (all remaining ready units forfeit this turn's actions)",value:null};
      const power={label:"Activate commander power",value:{kind:"power"}};
      const special=[end,...(powerAvailable?[power]:[])];
      let plans=listLegalPlans(state);
      let options=[...special,...plans.map(p=>({label:planLabel(p,ids),value:p}))];
      // If a large force makes the menu unwieldy, choose a ready unit first,
      // then present EVERY legal move/action for that unit. No heuristic pruning.
      if(options.reduce((n,o)=>n+o.label.length+10,0)>config.menuChars){
        const eligible=[...new Set(plans.map(p=>p.unitId))];
        const picked=await select(info,[...special,...eligible.map(id=>({label:"Choose unit "+ids.get(id),value:{unitId:id}}))],"choose unit or turn action");
        if(!picked||picked.kind==="power")return picked;
        plans=plans.filter(p=>p.unitId===picked.unitId);
        options=[...special,...plans.map(p=>({label:planLabel(p,ids),value:p}))];
      }
      return select(info,options,"battle move and action");
    },
    async actualAction(state,unit,preferred,stage){
      const options=listActualActions(state,unit);
      const same=options.find(a=>a.kind===preferred.kind&&a.target===preferred.target&&(!a.tile||(a.tile.x===preferred.tile?.x&&a.tile.y===preferred.tile?.y)));
      if(same)return same;
      const {ids,info}=observation(state,stage);
      return select({...info,actor:ids.get(unit.id),note:"Movement resolved, planned action no longer legal."},options.map(a=>({label:[a.kind,ids.get(a.target)??a.target,a.tile?JSON.stringify(point(a.tile)):null].filter(Boolean).join(" "),value:a})),"choose remaining legal action");
    },
    async slipstream(state,unit,tiles,stage){
      const {info}=observation(state,stage);
      return select(info,[{label:"Decline Slipstream",value:null},...tiles.map(t=>({label:"Slipstream to "+JSON.stringify(point(t)),value:t}))],"optional post-attack move");
    },
    async powerTarget(state,stage){
      const {info}=observation(state,stage);
      const tiles=state.map.tiles.flatMap((row,y)=>row.map((_,x)=>({x,y})));
      return select(info,tiles.map(t=>({label:"Power target "+JSON.stringify(point(t)),value:t})),"commander power target");
    },
    async reward(choices,run){
      return select({stage:run.mapIndex,roster:run.roster.map(u=>unitInfo(u,new Map(),new Set())),rewards:choices.map(rewardInfo)},choices.map(r=>({label:JSON.stringify(rewardInfo(r)),value:r})),"choose run reward");
    },
    async gear(roster,reward,stage){
      const eligible=roster.filter(u=>canUnitEquipRunUpgrade(u,reward));
      return select({stage,gear:rewardInfo(reward),roster:roster.map(u=>unitInfo(u,new Map(),new Set()))},[{label:"Discard gear",value:null},...eligible.map(u=>({label:`Equip ${u.name} (${u.unitTypeId}, level ${u.level}, current gear ${JSON.stringify(u.gear?.slot??null)})`,value:u}))],"equip reward");
    }
  };
}
