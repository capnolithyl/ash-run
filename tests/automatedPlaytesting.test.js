import test from "node:test";
import assert from "node:assert/strict";
import { createDefaultMetaState } from "../src/game/state/defaults.js";
import { PROFILES, LOADOUTS, resolveLoadout, makeAgentRandom, choosePlan } from "../scripts/playtest/agent.mjs";
import { findMatchedSeeds, runSimulation } from "../scripts/playtest/runner.mjs";
import { summarize } from "../scripts/playtest/report.mjs";

test("starter loadout presets obey normal unlocks and purchase budget",()=>{
  const unlocked=createDefaultMetaState().unlockedUnitIds;
  for(const name of ["balanced","assault","motorized","infantry","swarm"]){
    const {cost,ids}=resolveLoadout(name,unlocked,2500);
    assert.ok(cost<=2500&&ids.every(id=>unlocked.includes(id)));
  }
  assert.throws(()=>resolveLoadout("heavy",unlocked,2500),/not available/);
  assert.equal(new Set(Object.values(LOADOUTS).map(v=>JSON.stringify(v))).size,Object.keys(LOADOUTS).length);
  for(const p of ["aggressive","defensive","balanced","passive","cheese","turtle","avoiding","weird","nonsense","afk"])assert.ok(PROFILES[p]);
  assert.equal(choosePlan({},PROFILES.afk,makeAgentRandom(1)),null);
});

test("headless AFK run uses genuine turn rules, deterministic seed and no player actions",async()=>{
  const [seed]=await findMatchedSeeds({firstFamily:"basin-bash",count:1});
  const options={seed,profile:"afk",maxTurns:2,timeoutMs:60000};
  const a=await runSimulation(options), b=await runSimulation(options);
  assert.notEqual(a.outcome,"error",a.reason);
  assert.equal(a.traceDigest,b.traceDigest);
  assert.equal(a.mapSequence.length,10);
  assert.ok(a.stages[0].mapId.startsWith("basin-bash-stage-1"));
  assert.ok(a.stages.every(s=>s.trace.every(e=>e.action==="end-turn")));
  assert.ok(a.stages[0].enemyStrikes>0,"enemy was not skipped");
  assert.ok(a.stages.every(s=>s.outcome!=="win"),"never force a win to advance");
});

test("balanced AI actually plays and progresses through real upgrades when it wins",async()=>{
  // Genuine seed from the default current pool. No forced victory or debug units.
  const [seed]=await findMatchedSeeds({firstFamily:"basin-bash",count:1});
  const result=await runSimulation({seed,profile:"balanced",maxTurns:8,timeoutMs:60000});
  assert.notEqual(result.outcome,"error",result.reason);
  assert.ok(result.stages[0].actions.attack>0);
  assert.ok(result.stages[0].actions.move>0);
  assert.equal(result.mapSequence.length,10);
  assert.equal(result.credits,result.intelLedger.total);
  for(const choice of result.rewards)assert.ok(choice.offered.includes(choice.chosen));
  for(const m of result.stages)assert.ok(m.actions["end-turn"]>=0 || m.outcome==="win");
  if(result.mapsCleared>0)assert.ok(result.stages.some(m=>m.outcome==="win"));
});

test("report separates errors/stalls and surfaces AFK survival wins even in stalled runs",()=>{
  const config={profile:"afk",loadout:"balanced",seed:3};
  const summary=summarize([{config,outcome:"stalled",stages:[{stage:1,mapId:"cauldron-stage-1-run",goal:"survive",outcome:"win",turns:8,credits:5,survivors:1,damageTaken:658}],rewards:[],gear:[],credits:5,mapsCleared:1,turns:8,elapsedMs:20}]);
  assert.equal(summary.overall.clearRate,null);
  assert.equal(summary.overall.stalls,1);
  assert.equal(summary.stages[1].wins,1);
  assert.equal(summary.stages[10].attempts,0);
  assert.ok(summary.flags.some(f=>f.type==="AFK_SURVIVAL_WIN"));
});
