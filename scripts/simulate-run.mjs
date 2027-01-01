import { parseArgs } from "node:util";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { mkdir,readdir,writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { findMatchedSeeds, runSimulation } from "./playtest/runner.mjs";
import { LOADOUTS, PROFILES } from "./playtest/agent.mjs";
import { summarize, markdown, csv } from "./playtest/report.mjs";

if(!isMainThread){
  try{parentPort.postMessage(await runSimulation(workerData,{onLlmDecision:decision=>parentPort.postMessage({kind:"llm-decision",decision})}));}
  catch(error){parentPort.postMessage({config:workerData,outcome:"error",reason:error.message,stages:[],rewards:[],gear:[],mapsCleared:0,credits:0,turns:0,elapsedMs:0});}
}else{
 const {values}=parseArgs({options:{
    profiles:{type:"string",default:"balanced,aggressive,defensive,passive,cheese,turtle,avoiding,weird,nonsense,afk"},
    loadouts:{type:"string",default:"balanced,assault,motorized"},
    commanders:{type:"string",default:"atlas"},seeds:{type:"string",default:"1"},
    "seed-start":{type:"string",default:"1"},"agent-seed":{type:"string",default:"1"},
    tier:{type:"string",default:"0"},jobs:{type:"string",default:"2"},
    "max-turns":{type:"string",default:"35"},"max-actions":{type:"string",default:"500"},
    "max-enemy-steps":{type:"string",default:"100"},"timeout-ms":{type:"string"},
    "first-goal":{type:"string"},"first-family":{type:"string"},out:{type:"string"},
    "llm-url":{type:"string",default:"http://127.0.0.1:8080/v1"},
    "llm-model":{type:"string",default:"qwen4-35b-a3b-iq4r"},
    "llm-timeout-ms":{type:"string",default:"60000"},"llm-max-tokens":{type:"string",default:"512"},
    "llm-max-requests":{type:"string",default:"2000"},"llm-retries":{type:"string",default:"1"},
    "llm-menu-chars":{type:"string",default:"32000"},"llm-quiet":{type:"boolean",default:false},"llm-temperature":{type:"string",default:"0.2"},
    "fail-on-afk-win":{type:"boolean",default:false},help:{type:"boolean",short:"h"}
  }});
 if(values.help){
   console.log(`Usage: npm run test:simulate -- [--profiles ${[...Object.keys(PROFILES),"llm"].join(",")}] [--loadouts ${Object.keys(LOADOUTS).join(",")}]\n  --seeds N --seed-start N --agent-seed N --commanders atlas,viper,rook --tier 0..3 --jobs N\n  --first-goal survive or --first-family cauldron filters genuine starting seeds\n  --max-turns N --max-actions N --max-enemy-steps N --timeout-ms N --out DIR --fail-on-afk-win\n  --llm-url http://127.0.0.1:8080/v1 --llm-model NAME --llm-timeout-ms N --llm-max-tokens N\n  --llm-max-requests N --llm-retries N --llm-menu-chars N --llm-temperature N --llm-quiet (optional API key via ASH_RUN_LLM_API_KEY)`);
 }else{
   const list=k=>[...new Set(values[k].split(",").map(s=>s.trim()).filter(Boolean))];
   const number=(k,min,max)=>{const n=Number(values[k]);if(!Number.isSafeInteger(n)||n<min||n>max)throw Error("Invalid --"+k);return n;};
   const profiles=list("profiles"),loadouts=list("loadouts"),commanders=list("commanders");
   if(!profiles.length||!loadouts.length||!commanders.length)throw Error("Empty matrix");
   for(const p of profiles)if(p!=="llm"&&!PROFILES[p])throw Error("Unknown profile "+p);
   for(const l of loadouts)if(!LOADOUTS[l])throw Error("Unknown loadout "+l);
   const seeds=number("seeds",1,10000),seedStart=number("seed-start",0,1000000000),agentSeed=number("agent-seed",0,1000000000);
   const jobs=number("jobs",1,32),tier=number("tier",0,3);
   values["timeout-ms"]??=profiles.includes("llm")?"3600000":"180000";
   const limits={maxTurns:number("max-turns",1,1000),maxActions:number("max-actions",1,100000),maxEnemySteps:number("max-enemy-steps",1,100000),timeoutMs:number("timeout-ms",1000,14400000)};
   const work=[];
   // Validate endpoint before creating reports; never accept credentials in the URL.
   const url=new URL(values["llm-url"]);
   if(!["http:","https:"].includes(url.protocol)||url.username||url.password||url.search||url.hash)throw Error("Invalid --llm-url (use API base, no credentials or query)");
   const temperature=Number(values["llm-temperature"]);
   if(!Number.isFinite(temperature)||temperature<0||temperature>2)throw Error("Invalid --llm-temperature");
   const llm={url:url.href,model:values["llm-model"],temperature,timeoutMs:number("llm-timeout-ms",100,600000),
     maxTokens:number("llm-max-tokens",32,16384),maxRequests:number("llm-max-requests",1,100000),
     retries:number("llm-retries",0,5),menuChars:number("llm-menu-chars",1000,120000)};
   if(profiles.includes("llm")&&!llm.model.trim())throw Error("Empty --llm-model");
   if(profiles.includes("llm")&&jobs>1)console.warn("Multiple LLM cases may contend for the inference server; start with --jobs 1.");
   for(const commander of commanders){
     const selected=await findMatchedSeeds({seedStart,count:seeds,commander,firstGoal:values["first-goal"],firstFamily:values["first-family"]});
     for(const seed of selected)for(const profile of profiles)for(const loadout of loadouts)work.push({seed,agentSeed,profile,loadout,commander,tier,...limits,...(profile==="llm"?{llm}:{})});
   }
   let revision="unknown";
   try{revision=execFileSync("git",["rev-parse","HEAD"],{encoding:"utf8"}).trim();if(execFileSync("git",["status","--porcelain"],{encoding:"utf8"}).trim())revision+=" (dirty checkout)";}catch{}
   if(work.length>10000)throw Error("Limit one batch to 10,000 cases.");
   const dest=resolve(values.out??"playtest-results/"+new Date().toISOString().replaceAll(":","-"));
   await mkdir(dest,{recursive:true});
   if((await readdir(dest)).length)throw Error("Output folder is not empty; choose a new --out directory to preserve previous evidence.");
   const results=Array(work.length);
   let next=0,completed=0;
   const runWorker=config=>new Promise(resolveRun=>{
     const w=new Worker(new URL(import.meta.url),{workerData:config});
     let done=false;
     const finish=r=>{if(done)return;done=true;clearTimeout(t);resolveRun(r);void w.terminate();};
     const fail=(reason,outcome="error")=>finish({config,outcome,reason,stages:[],rewards:[],gear:[],mapsCleared:0,credits:0,turns:0,elapsedMs:config.timeoutMs});
     const t=setTimeout(()=>fail("worker-hard-timeout","stalled"),config.timeoutMs+5000);
     w.on("message",message=>{
       if(message.kind==="llm-decision"){
         const d=message.decision;
         if(!values["llm-quiet"])console.log(`[llm seed ${config.seed}/${config.loadout}] stage ${d.stage??"?"} turn ${d.turn??"—"}: ${d.action.replace(/[\x00-\x1f\x7f]/g," ").slice(0,400)} · ${d.reason} (${(d.elapsedMs/1000).toFixed(1)}s)`);
       }else finish(message);
     });w.once("error",e=>fail(e.message));w.once("exit",code=>{if(!done)fail("Worker exited without report: "+code);});
   });
   // Isolate entropy and game storage per worker; results stored in matrix
   // order regardless of parallel completion. Write each case immediately.
   await Promise.all(Array.from({length:Math.min(jobs,work.length)},async()=>{
     while(next<work.length){
       const index=next++,config=work[index];
       const result=await runWorker(config);results[index]=result;completed++;
       console.log(`[${completed}/${work.length}] ${config.profile}/${config.loadout}/${config.commander} seed ${config.seed}: ${result.outcome} · ${result.mapsCleared}/10 · ${result.credits} Intel · ${Math.round(result.elapsedMs/1000)}s`);
       await writeFile(resolve(dest,`case-${String(index+1).padStart(5,"0")}.json`),JSON.stringify(result,null,2)+"\n");
     }
   }));
   const summary=summarize(results);
   await writeFile(resolve(dest,"report.json"),JSON.stringify({revision,configuration:values,summary,runs:results},null,2)+"\n");
   await writeFile(resolve(dest,"summary.md"),markdown(summary,revision));
   await writeFile(resolve(dest,"runs.csv"),csv(results));
   console.log(markdown(summary,revision).split("## Strategy")[0]);
   console.log(`Reports: ${dest}\nFlags: ${summary.flags.length}`);
   if(summary.overall.errors>0||values["fail-on-afk-win"]&&summary.flags.some(f=>f.type==="AFK_SURVIVAL_WIN"))process.exitCode=1;
 }
}
