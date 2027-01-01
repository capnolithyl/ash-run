const sortedEntries=object=>Object.entries(object).sort(([a],[b])=>a.localeCompare(b));
const sum=(items,f)=>items.reduce((n,x)=>n+f(x),0);
const average=(items,f)=>items.length?Math.round(sum(items,f)/items.length*100)/100:null;
const pct=(numerator,denominator)=>denominator?Math.round(numerator/denominator*1000)/10:null;
function group(items,key){
  const groups={};
  for(const item of items)(groups[key(item)]??=[]).push(item);
  return groups;
}
function runRow(runs){
  const measured=runs.filter(r=>["clear","defeat"].includes(r.outcome)), clears=measured.filter(r=>r.outcome==="clear");
  return {runs:runs.length,clears:clears.length,defeats:measured.length-clears.length,stalls:runs.filter(r=>r.outcome==="stalled").length,errors:runs.filter(r=>r.outcome==="error").length,
    clearRate:pct(clears.length,measured.length),avgMaps:average(measured,r=>r.mapsCleared),
    avgCredits:average(measured,r=>r.credits),avgObservedCredits:average(runs.filter(r=>r.outcome!=="error"),r=>r.credits),avgTurns:average(measured,r=>r.turns),
    avgClearTurns:average(clears,r=>r.turns),avgSimulationSeconds:average(runs,r=>r.elapsedMs/1000)};
}
function mapRow(entries){
  const wins=entries.filter(m=>m.outcome==="win"),losses=entries.filter(m=>m.outcome==="loss");
  return {attempts:entries.length,wins:wins.length,losses:losses.length,stalls:entries.filter(m=>m.outcome==="stalled").length,errors:entries.filter(m=>m.outcome==="error").length,
    winRate:pct(wins.length,wins.length+losses.length),avgTurns:average([...wins,...losses],m=>m.turns),
    avgCredits:average([...wins,...losses],m=>m.credits),avgSurvivors:average([...wins,...losses],m=>m.survivors),
    avgLosses:average([...wins,...losses],m=>m.playerLosses??0)};
}
export function summarize(runs){
  const maps=runs.flatMap(r=>r.stages.map(m=>({...m,config:r.config,traceDigest:r.traceDigest})));
  const flags=[];
  for(const m of maps){
    if(m.goal==="survive"&&(m.config.profile==="afk"||(m.trace?.length&&m.trace.every(e=>e.action==="end-turn")))&&m.outcome==="win")flags.push({type:"AFK_SURVIVAL_WIN",map:m.mapId,config:m.config,digest:m.traceDigest,turns:m.turns,damageTaken:m.damageTaken,survivors:m.survivors});
    if(m.goal==="survive"&&["avoiding","cheese","passive","llm"].includes(m.config.profile)&&m.outcome==="win"&&m.firstDamageTurn===null)flags.push({type:"DAMAGE_FREE_SURVIVAL",map:m.mapId,config:m.config,digest:m.traceDigest});
    if(m.outcome==="stalled"&&m.firstContactTurn===null)flags.push({type:"NO_CONTACT_STALL",map:m.mapId,config:m.config,digest:m.traceDigest});
    if(m.cycles>0)flags.push({type:"REPEATED_VISIBLE_STATE",map:m.mapId,config:m.config,repetitions:m.cycles});
    if(["stalled","error"].includes(m.outcome))flags.push({type:m.config.profile==="llm"&&m.reason?.startsWith("LLM ")?"LLM_POLICY_ERROR":m.outcome.toUpperCase(),map:m.mapId,config:m.config,reason:m.reason});
  }
  for(const r of runs.filter(r=>r.outcome==="error"&&!r.stages.length))flags.push({type:"SETUP_ERROR",config:r.config,reason:r.reason});
  for(const r of runs.filter(r=>r.progressionFailure)){
    const f=r.progressionFailure;
    flags.push({type:r.config.profile==="llm"&&f.reason.startsWith("LLM ")?"LLM_PROGRESSION_ERROR":"PROGRESSION_ERROR",map:f.mapId,config:r.config,phase:f.phase,reason:f.reason});
  }
  const rewards={};
  for(const r of runs)for(const v of r.rewards){
    for(const id of v.offeredKinds??v.offered){rewards[id]??={offered:0,chosen:0};rewards[id].offered++;}
    const chosen=v.chosenKind??v.chosen;rewards[chosen]??={offered:0,chosen:0};rewards[chosen].chosen++;
  }
  return {overall:runRow(runs),profiles:Object.fromEntries(sortedEntries(group(runs,r=>r.config.profile)).map(([k,v])=>[k,runRow(v)])),
    loadouts:Object.fromEntries(sortedEntries(group(runs,r=>r.config.loadout)).map(([k,v])=>[k,runRow(v)])),
    stages:Object.fromEntries(Array.from({length:10},(_,i)=>[i+1,mapRow(maps.filter(m=>m.stage===i+1))])),
    maps:Object.fromEntries(sortedEntries(group(maps,m=>m.mapId)).map(([k,v])=>[k,mapRow(v)])),
    goals:Object.fromEntries(sortedEntries(group(maps,m=>m.goal)).map(([k,v])=>[k,mapRow(v)])),
    rewards,flags,llm:runs.some(r=>r.llm)?{
      runs:runs.filter(r=>r.llm).length,requests:sum(runs,r=>r.llm?.requests??0),invalidResponses:sum(runs,r=>r.llm?.invalidResponses??0),transportErrors:sum(runs,r=>r.llm?.transportErrors??0),
      reportedUsageRequests:sum(runs,r=>r.llm?.reportedUsageRequests??0),promptTokens:sum(runs,r=>r.llm?.promptTokens??0),
      completionTokens:sum(runs,r=>r.llm?.completionTokens??0),elapsedMs:sum(runs,r=>r.llm?.elapsedMs??0)
    }:null};
}
const show=(v)=>v===null?"—":String(v);
export function markdown(summary,revision){
  let out=`# Ash Run ’84 automated playtest\n\nRevision: ${revision}\n\n**${summary.overall.runs} attempted runs · ${summary.overall.clears} clears · ${summary.overall.defeats} defeats · ${summary.overall.stalls} stalls · ${summary.overall.errors} errors**\n\nClear rate among resolved runs: ${show(summary.overall.clearRate)}%. Mean credits in resolved runs: ${show(summary.overall.avgCredits)}; mean observed credits including stalled runs: ${show(summary.overall.avgObservedCredits)}; mean maps cleared: ${show(summary.overall.avgMaps)}. Headless execution time is not human playtime.\n\n`;
  for(const [name,rows] of [["Strategy",summary.profiles],["Starting army",summary.loadouts]]){
    out+=`## ${name}\n\n| ${name} | Runs | Clears | Defeats | Stalls | Errors | Mean maps | Mean Intel | Mean turns | Mean sim s |\n|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|\n`;
    for(const [key,r] of Object.entries(rows))out+=`| ${key} | ${r.runs} | ${r.clears} | ${r.defeats} | ${r.stalls} | ${r.errors} | ${show(r.avgMaps)} | ${show(r.avgCredits)} | ${show(r.avgTurns)} | ${show(r.avgSimulationSeconds)} |\n`;
    out+="\n";
  }
  for(const [name,rows] of [["Run stage",summary.stages],["Map variant",summary.maps],["Mission type",summary.goals]]){
    out+=`## ${name}\n\n| ${name} | Attempts | Wins | Losses | Stalls/errors | Win % (resolved) | Mean turns | Mean losses | Mean Intel |\n|---|---:|---:|---:|---:|---:|---:|---:|---:|\n`;
    for(const [key,r] of Object.entries(rows))out+=`| ${key} | ${r.attempts} | ${r.wins} | ${r.losses} | ${r.stalls+r.errors} | ${show(r.winRate)} | ${show(r.avgTurns)} | ${show(r.avgLosses)} | ${show(r.avgCredits)} |\n`;
    out+="\n";
  }
  if(summary.llm){
    const l=summary.llm;
    out+=`## LLM policy\n\n${l.runs} cases, ${l.requests} inference requests, ${l.invalidResponses} invalid responses, ${l.transportErrors} transport errors. Inference wall time: ${(l.elapsedMs/1000).toFixed(1)} seconds (sum across requests). Reported tokens: ${l.promptTokens} prompt / ${l.completionTokens} completion across ${l.reportedUsageRequests} requests with usage counters. Missing usage is not zero-token inference. See per-case JSON for choices and short tactical explanations. Model output is not guaranteed deterministic.\n\n`;
  }
  out+=`## Flags for investigation (${summary.flags.length})\n\n`+
    (summary.flags.length?summary.flags.map(f=>`- **${f.type}**: ${f.map??"setup"}, ${f.config.profile}/${f.config.loadout}, seed ${f.config.seed}${f.reason?": "+f.reason:""}`).join("\n"):"No flagged cases in this sample.")+
    "\n\nA win by an avoidance policy is a lead, not proof of an exploit. Early-stage failures limit late-stage sample sizes. Do not infer human win rates from this matrix. See JSON for action traces, reward choices, configuration and reproducible seeds.\n";
  return out;
}
const csvCell=v=>'"'+String(v??"").replaceAll('"','""')+'"';
export function csv(runs){
  const keys=["profile","loadout","commander","seed","agentSeed","outcome","mapsCleared","credits","turns","playerTurnsCompleted","actions","elapsedMs","traceDigest","reason"];
  return [keys.join(","),...runs.map(r=>keys.map(k=>csvCell(r[k]??r.config[k])).join(","))].join("\n")+"\n";
}
