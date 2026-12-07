#!/usr/bin/env node
'use strict';
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
// continua uma rodada do verify-editing-fundamentals (a pasta dela como argumento); sem ela, roda a etapa aqui dentro
const qa = require('./lib/qa');
const OUT = process.argv[2] && !process.argv[2].startsWith('--') ? path.resolve(process.argv[2]) : qa.outDir('editing-audio');
if (!fs.existsSync(path.join(OUT, 'report.json'))) qa.prepareWith('verify-editing-fundamentals.js', ['--out', OUT]);
process.env.CREATIVE_STUDIO_STORAGE = path.join(OUT,'workspace');
process.env.CREATIVE_STUDIO_APPDATA_DIR = path.join(OUT,'appdata');
process.env.CREATIVE_STUDIO_LEGACY_WORKSPACE = path.join(OUT,'empty-legacy');
const { storage, timelineEngine: te, mediaService: media, mediaIntelligenceService: mi } = require('../../src/core');
const { exportTimelineToFile: render } = require('../../src/core/export/frame-exporter');
const { getToolCapabilities } = require('../../src/integrations/tool-locator');
const caps=getToolCapabilities(), ffmpeg=caps.ffmpeg.path;
function ff(args, raw=false) { const r=spawnSync(ffmpeg,args,{windowsHide:true,encoding:raw?undefined:'utf8',maxBuffer:64*1024*1024});if(r.error||r.status!==0)throw new Error(r.error?.message||String(r.stderr));return r.stdout; }
function amplitude(file,hz,start,duration=.25) {
  const pcm=ff(['-v','error','-ss',String(start),'-i',file,'-t',String(duration),'-vn','-ac','1','-ar','48000','-f','f32le','pipe:1'],true);
  let re=0,im=0,N=Math.floor(pcm.length/4);
  for(let i=0;i<N;i++){const w=0.5-0.5*Math.cos(2*Math.PI*i/(N-1)),v=pcm.readFloatLE(i*4)*w;re+=v*Math.cos(2*Math.PI*hz*i/48000);im+=v*Math.sin(2*Math.PI*hz*i/48000);}
  return 4*Math.hypot(re,im)/N;
}
async function main(){
  const p=storage.createProject({title:'QA Acoustic measurements',fps:'30000/1001'}),pid=p.id;
  const voice=path.join(OUT,'duck-voice.wav'), music=path.join(OUT,'duck-music.wav');
  ff(['-v','error','-y','-f','lavfi','-i',"aevalsrc=0.4*sin(2*PI*440*t)*between(t\\,1\\,2):s=48000:d=4",voice]);
  ff(['-v','error','-y','-f','lavfi','-i','aevalsrc=0.1*sin(2*PI*220*t):s=48000:d=4',music]);
  await media.importLocalMedia(pid,voice,{targetName:'voice.wav'});await media.importLocalMedia(pid,music,{targetName:'bed.wav'});
  te.applyOperations(pid,[{type:'setSettings',width:320,height:180,backgroundColor:'#284b63',audioNormalize:false},{type:'addMedia',clipId:'voice',mediaName:'voice.wav',trackId:'a1',duration:4},{type:'addMedia',clipId:'bed',mediaName:'bed.wav',trackId:'a2',duration:4},{type:'configureDucking',enabled:true,thresholdDb:-30,reductionDb:-15,minGainDb:-15,attackMs:60,releaseMs:500}],{client:'audio-qa'});
  const file=path.join(OUT,'ducking-encoded.mp4');
  await render(pid,te.getTimeline(pid),file,{width:320,height:180,quality:'standard',encoder:'libx264'});
  const quiet=amplitude(file,220,.3),speech=amplitude(file,220,1.5),recovery=amplitude(file,220,3.5),attenuationDb=20*Math.log10(speech/quiet);
  assert(attenuationDb < -8 && attenuationDb > -16,`Encoded attenuation ${attenuationDb}`);
  assert(Math.abs(20*Math.log10(recovery/quiet)) < 1,'Music did not recover');
  const audio={file,quiet,speech,recovery,attenuationDb,checks:['AAC carrier attenuation during voice','Minimum gain respected','Smooth recovery after voice']};
  // Pitch and ramp audio use a separate constant tone, never speed up speech.
  const tone=path.join(OUT,'tone.wav');ff(['-v','error','-y','-f','lavfi','-i','aevalsrc=0.25*sin(2*PI*440*t):s=48000:d=5',tone]);
  await media.importLocalMedia(pid,tone,{targetName:'tone.wav'});
  const cases=[['pitch-preserved',true,null],['pitch-shifted',false,null],['ramp-audio',true,[{t:0,speed:.7,e:'linear'},{t:.5,speed:2,e:'ease'},{t:1,speed:1}]]];
  audio.speed=[];
  for(const [name,preservePitch,points] of cases){
    const ops=[{type:'clearTrack',trackId:'a1'},{type:'clearTrack',trackId:'a2'},{type:'configureDucking',enabled:false},{type:'addMedia',clipId:'tone',mediaName:'tone.wav',trackId:'a1',duration:4,audio:{preservePitch}}];
    ops.push(points?{type:'setSpeedRamp',clipId:'tone',points}:{type:'setSpeed',clipId:'tone',speed:2});
    te.applyOperations(pid,ops,{client:'audio-qa'});const dest=path.join(OUT,`${name}.mp4`),t=te.getTimeline(pid);
    await render(pid,t,dest,{width:320,height:180,quality:'draft',encoder:'libx264'});
    const expected=preservePitch?440:880,other=preservePitch?880:440;
    assert(amplitude(dest,expected,.5)>amplitude(dest,other,.5)*5,`${name}: wrong pitch`);
    const tail=amplitude(dest,expected,t.duration-.35,.15);assert(tail>.05,`${name}: silent tail ${tail}`);
    audio.speed.push({name,file:dest,duration:t.duration,expectedPitchHz:expected,tailAmplitude:tail});
  }
  const a=JSON.parse(fs.readFileSync(path.join(OUT,'report.json'))).scenarios.A;
  await media.importLocalMedia(a.projectId,a.file,{targetName:'encoded-speech-check.mp4'});
  const tx=await mi.transcribe(a.projectId,'encoded-speech-check.mp4',{language:'pt',model:'small'});
  const text=tx.result.segments.map(s=>s.text).join(' ');
  for(const phrase of ['Hoje eu vou te mostrar','Primeiro','configurações','Depois procure','adicionar']) assert(text.toLowerCase().includes(phrase.toLowerCase()),`Missing phrase in encoded MP4: ${phrase}`);
  audio.finalSpeech={text,transcriptFile:tx.file,note:'Synthetic local voice; confirms phrase continuity, does not replace human listening.'};
  fs.writeFileSync(path.join(OUT,'audio-report.json'),JSON.stringify(audio,null,2));console.log(JSON.stringify(audio,null,2));
}
main().catch(e=>{console.error(e);process.exitCode=1;});
