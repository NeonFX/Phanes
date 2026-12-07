'use strict';
process.env.CREATIVE_STUDIO_TTS_VERIFY_TEXT ||= '0'; // áudio de teste não é fala: sem conferência por transcrição aqui
// Cross-process cancellation + resume using the real optional worker, no mocks.
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict'),{spawn}=require('node:child_process'),readline=require('node:readline');
// o processo filho (--worker) herda a mesma pasta pelo ambiente
const OUT=process.env.PHANES_QWEN_CONTROL_OUT||(process.env.PHANES_QWEN_CONTROL_OUT=require('./lib/qa').outDir('qwen-control'));
process.env.CREATIVE_STUDIO_TTS_HOME ||= path.join(process.env.LOCALAPPDATA,'CreativeStudio/optional/qwen3-tts');
process.env.CREATIVE_STUDIO_APPDATA_DIR=path.join(OUT,'appdata');process.env.CREATIVE_STUDIO_STORAGE=path.join(OUT,'workspace');process.env.CREATIVE_STUDIO_LEGACY_WORKSPACE=path.join(OUT,'empty-legacy');
const {voiceService:voice}=require('../../src/core/voice/voice-service'),{storage,atomicWriteJsonSync}=require('../../src/core/storage');
async function main(){
 if(process.argv.includes('--worker')){
  const p=storage.createProject({title:'QA TTS cross-process control'});
  const r=voice.start(p.id,{text:'Esta frase verifica o cancelamento entre o editor e o agente local.',modelId:'0.6B-CustomVoice',seed:7879});
  console.log(JSON.stringify({projectId:p.id,narrationId:r.narration.id}));await voice.wait();console.log(JSON.stringify({status:voice.get(p.id,r.narration.id).status}));return;
 }
 const child=spawn(process.execPath,[__filename,'--worker'],{windowsHide:true,stdio:['ignore','pipe','pipe'],env:process.env});
 let tail='';child.stderr.on('data',c=>tail=(tail+c).slice(-1000));
 let first;
 const lines=readline.createInterface({input:child.stdout});
 const ready=new Promise((resolve,reject)=>{lines.on('line',s=>{try{const j=JSON.parse(s);if(j.projectId&&!first){first=j;resolve(j);}}catch{}});child.on('error',reject);child.on('exit',code=>{if(!first)reject(Error(tail||String(code)));});});
 const target=await ready;
 const exited=new Promise((resolve,reject)=>child.on('exit',code=>code===0?resolve():reject(Error(tail||String(code)))));
 voice.cancel(target.projectId,target.narrationId);await exited;
 assert.equal(voice.get(target.projectId,target.narrationId).status,'cancelled');
 voice.resume(target.projectId,target.narrationId);await voice.wait();
 const n=voice.get(target.projectId,target.narrationId);assert.equal(n.status,'completed',JSON.stringify(n.error));
 const r={ok:true,crossProcessCancel:true,resumeRealInference:true,projectId:target.projectId,narrationId:target.narrationId,workerAfter:require('../../src/core/voice/tts-provider').ttsProvider.status()};
 atomicWriteJsonSync(path.join(OUT,'control-validation.json'),r);console.log(JSON.stringify(r));
}
main().catch(e=>{console.error(e);voice.shutdown();process.exitCode=1;});
