import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { findMatchedSeeds, runSimulation } from "../scripts/playtest/runner.mjs";
import { createLlmPolicy } from "../scripts/playtest/llm.mjs";
import { getRunUpgradeById } from "../src/game/content/runUpgrades.js";
import { createPersistentUnitSnapshot, createUnitFromType } from "../src/game/simulation/unitFactory.js";
import { summarize } from "../scripts/playtest/report.mjs";

async function withModel(handler,fn){
  const calls=[];
  const server=createServer(async(req,res)=>{
    try{
      let raw="";for await(const chunk of req)raw+=chunk;
      const payload=JSON.parse(raw);calls.push({path:req.url,body:payload});
      const answer=await handler(payload,calls.length);
      res.writeHead(200,{"content-type":"application/json","connection":"close"});
      res.end(JSON.stringify({choices:[{message:{content:answer}}],usage:{prompt_tokens:100,completion_tokens:10}}));
    }catch(error){res.writeHead(500);res.end(error.message);}
  });
  server.listen(0,"127.0.0.1");await once(server,"listening");
  try{
    const llm={url:`http://127.0.0.1:${server.address().port}/v1`,model:"fixture-model",temperature:0,maxTokens:256,timeoutMs:5000,maxRequests:50,retries:1,menuChars:32000};
    await fn(llm,calls);
  }finally{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
}
const reply=(choice)=>JSON.stringify({choice,reason:"Test fixture choice"});
test("LLM profile selects legal moves over direct HTTP, retries invalid choices and records usage",async()=>{
  const [seed]=await findMatchedSeeds({firstFamily:"basin-bash",count:1});
  await withModel((body,n)=>{
    if(n===1)return reply(999999);
    const p=body.messages.at(-1).content;
    const chosen=p.match(/^([1-9]\d*): P\d+ \(\d+,\d+\) attack /m)??p.match(/^([1-9]\d*): P\d+ \(\d+,\d+\) wait$/m);
    return reply(chosen?Number(chosen[1]):0);
  },async(llm,calls)=>{
    const result=await runSimulation({seed,profile:"llm",llm,maxActions:3,timeoutMs:60000});
    assert.equal(result.outcome,"stalled",result.reason);
    assert.equal(result.reason,"battle-action-limit");
    assert.equal(result.llm.invalidResponses,1);
    assert.equal(result.llm.requests,calls.length);
    assert.equal(result.llm.promptTokens,100*calls.length);
    assert.ok(result.llm.decisions.some(x=>x.attempts===2));
    assert.ok(result.stages[0].trace.some(x=>x.unit&&x.action!=="end-turn"));
    assert.equal(calls[0].path,"/v1/chat/completions");
    const prompt=calls[0].body.messages[1].content;
    assert.match(prompt,/terrain/);
    assert.match(prompt,/mission/);
    assert.match(prompt,/End Turn/);
    assert.doesNotMatch(prompt,/reinforcementWaves|mapSequence|runSeed/);
    assert.equal(calls[0].body.model,"fixture-model");
    assert.equal(summarize([result]).llm.requests,calls.length);
  });
});
test("invalid LLM responses are reported as errors, never quietly replaced by a scripted move",async()=>{
  await withModel(()=>reply(-1),async(llm)=>{
    const result=await runSimulation({seed:1,profile:"llm",llm,timeoutMs:60000});
    assert.equal(result.outcome,"error");
    assert.match(result.reason,/no valid legal choice/);
    assert.ok(summarize([result]).flags.some(f=>f.type==="LLM_POLICY_ERROR"));
    assert.equal(result.llm.requests,2);
    assert.equal(result.stages[0].trace.length,0);
  });
});
test("LLM chooses end turn and genuine reward after clearing a survival mission",async()=>{
  const [seed]=await findMatchedSeeds({firstFamily:"cauldron",count:1});
  // Choose only explicit End Turn until genuine survival win. Pick offered
  // reward/gear via option numbers. This does not force victory or change rules.
  await withModel(()=>reply(0),async(llm,calls)=>{
    const result=await runSimulation({seed,profile:"llm",llm,maxTurns:8,timeoutMs:90000});
    assert.notEqual(result.outcome,"error",result.reason);
    assert.ok(result.stages[0].trace.every(x=>x.action==="end-turn"));
    assert.ok(calls.length>0);
    assert.ok(result.mapsCleared>0,"expected genuine survival victory");
    assert.ok(summarize([result]).flags.some(f=>f.type==="AFK_SURVIVAL_WIN"));
    assert.ok(result.rewards.length>0);
    for(const r of result.rewards)assert.ok(r.offered.includes(r.chosen));
    assert.ok(result.llm.decisions.some(x=>x.phase==="choose run reward"));
  });
});

test("large menus split by ready unit, and the request budget stops without scripted fallback",async()=>{
  await withModel(()=>reply(1),async(llm,calls)=>{
    const result=await runSimulation({seed:1,profile:"llm",llm:{...llm,menuChars:1000,maxRequests:1},timeoutMs:60000});
    assert.equal(result.outcome,"error");
    assert.match(result.reason,/request budget exhausted/);
    assert.match(calls[0].body.messages[1].content,/choose unit or turn action/);
    assert.equal(result.stages[0].trace.length,0);
  });
});
test("gear picker exposes only eligible persistent roster units",async()=>{
  await withModel(()=>reply(1),async(llm,calls)=>{
    const roster=["grunt","gunship"].map(type=>createPersistentUnitSnapshot(createUnitFromType(type,"player")));
    const report={};
    const policy=createLlmPolicy(llm,()=>10000,report);
    const gear=getRunUpgradeById("gear-aa-kit");
    const choice=await policy.gear(roster,gear,1);
    assert.equal(choice.id,roster[0].id);
    const menu=calls[0].body.messages[1].content.split("Choose exactly one numbered option:")[1];
    assert.match(menu,/Equip Grunt/);
    assert.doesNotMatch(menu,/Equip Gunship/);
  });
});

test("CLI worker streams LLM progress and writes a case report",async()=>{
  await withModel(()=>reply(0),async(llm,calls)=>{
    const dir=await mkdtemp(join(tmpdir(),"ash-llm-cli-"));
    try{
      const child=spawn(process.execPath,["scripts/simulate-run.mjs","--profiles","llm","--loadouts","balanced","--first-family","basin-bash","--jobs","1","--max-turns","1","--timeout-ms","60000","--llm-url",llm.url,"--llm-model",llm.model,"--out",dir],{cwd:process.cwd()});
      let stdout="",stderr="";
      child.stdout.on("data",b=>stdout+=b);
      child.stderr.on("data",b=>stderr+=b);
      const [code]=await once(child,"close");
      assert.equal(code,0,stdout+stderr);
      assert.match(stdout,/\[llm seed .*End Turn/);
      const report=JSON.parse(await readFile(join(dir,"report.json"),"utf8"));
      assert.equal(report.runs.length,1);
      assert.equal(report.runs[0].config.profile,"llm");
      assert.equal(report.runs[0].llm.requests,calls.length);
      assert.equal(report.runs[0].outcome,"stalled");
      assert.ok(report.runs[0].stages[0].trace.some(x=>x.action==="end-turn"));
    }finally{await rm(dir,{recursive:true,force:true});}
  });
});

test("invalid post-win reward choices preserve actual map victory and AFK exploit evidence",async()=>{
  const [seed]=await findMatchedSeeds({firstFamily:"cauldron",count:1});
  await withModel(body=>body.messages[1].content.startsWith("Decision: choose run reward")?reply(-1):reply(0),async(llm)=>{
    const result=await runSimulation({seed,profile:"llm",llm,maxTurns:8,timeoutMs:90000});
    assert.equal(result.outcome,"error");
    assert.equal(result.mapsCleared,1);
    assert.equal(result.stages.length,1);
    assert.equal(result.stages[0].outcome,"win");
    assert.equal(result.progressionFailure.phase,"reward");
    assert.match(result.progressionFailure.reason,/no valid legal choice/);
    const summary=summarize([result]);
    assert.equal(summary.stages[1].wins,1);
    assert.ok(summary.flags.some(f=>f.type==="AFK_SURVIVAL_WIN"));
    assert.ok(summary.flags.some(f=>f.type==="LLM_PROGRESSION_ERROR"));
    assert.equal(result.stages[0].credits,result.credits);
  });
});
