#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const ROOT = path.resolve(__dirname, '../..');
const qa = require('./lib/qa');
const OUT = qa.outDir('editing-fundamentals');
process.env.CREATIVE_STUDIO_STORAGE = path.join(OUT, 'workspace');
process.env.CREATIVE_STUDIO_APPDATA_DIR = path.join(OUT, 'appdata');
process.env.CREATIVE_STUDIO_LEGACY_WORKSPACE = path.join(OUT, 'empty-legacy');
const { storage, timelineEngine: te, mediaService: media, mediaIntelligenceService: mi, projectPackageService: packages, creativePlanService: plans, qaService } = require('../../src/core');
const { creativeEngine: engine } = require('../../src/core/creative/creative-engine');
const { executeMcpTool: call } = require('../../src/mcp/tools');
const C = require('../../src/engine/compositor');
const T = require('../../src/engine/timebase');
const { exportTimelineToFile: render, renderStill } = require('../../src/core/export/frame-exporter');
const { getToolCapabilities } = require('../../src/integrations/tool-locator');
const { readAndValidateZipIndex, writeStandardZip } = require('../../src/core/project/project-package-service');
const report = { output: OUT, checks: [], scenarios: {} };
function check(name, fn) { fn(); report.checks.push(name); console.log('PASS', name); }
function ff(args, binary = getToolCapabilities().ffmpeg.path) {
  const r = spawnSync(binary, args, { windowsHide: true, encoding: 'utf8', maxBuffer: 32*1024*1024 });
  if (r.error || r.status !== 0) throw new Error(r.error?.message || r.stderr);
  return r;
}
const apply = (pid, ops) => te.applyOperations(pid, ops, { expectedRevision: te.getTimeline(pid).revision, client: 'editing-qa' });
async function imported(pid, file, name) { return (await media.importLocalMedia(pid, file, { targetName: name })).media; }
async function seedAnalysis(pid, name, sourceRecord, transcript) {
  const paths = storage.projectPaths(pid), m = (await media.listMedia(pid)).find(m => m.name === name);
  const record = JSON.parse(JSON.stringify(sourceRecord));
  record.mediaName = name; record.displayName = name; record.fingerprint = mi.fingerprint(media.resolveMediaFile(pid, name));
  record.info = { ...record.info, fps: m.fps, fpsRate: m.fpsRate, duration: m.duration };
  record.transcript.file = `${name}.whisper.small.pt.json`;
  fs.writeFileSync(path.join(paths.analysis, record.transcript.file), JSON.stringify(transcript));
  mi.saveRecord(pid, record);
}
function captionsFor(tl, name, transcript) {
  const result = [];
  for (const clip of tl.clips.filter(c => c.mediaName === name && !c.linkedAudioId && !c.audio?.muted)) {
    for (const s of transcript.segments) {
      const words = s.words.filter(w => w.start >= clip.inPoint && w.end <= clip.inPoint + C.sourceSpan(clip));
      if (!words.length) continue;
      const start = clip.start + C.localTimeForSource(clip, words[0].start);
      const end = clip.start + C.localTimeForSource(clip, words.at(-1).end);
      result.push({ text: words.map(w => w.word).join(' '), start, duration: end-start, words: words.map(w => ({w:w.word,t:clip.start+C.localTimeForSource(clip,w.start)-start,d:C.localTimeForSource(clip,w.end)-C.localTimeForSource(clip,w.start)})) });
    }
  }
  return result;
}
async function previewComparison(pid, file, times) {
  const tl = te.getTimeline(pid), comparisons = [];
  for (const requested of times) {
    const time = T.snap(requested, tl.settings.fpsRate || tl.settings.fps);
    const still = await renderStill(pid, tl, time, { width: 640, format: 'png' });
    const base = path.join(OUT, `${pid}-${time.toFixed(3)}`);
    fs.writeFileSync(`${base}-preview.png`, still.buffer);
    ff(['-v','error','-y','-ss',String(time),'-i',file,'-frames:v','1',`${base}-export.png`]);
    const compared = ff(['-hide_banner','-i',`${base}-preview.png`,'-i',`${base}-export.png`,'-lavfi','ssim','-f','null','-']);
    const ssim = Number(/All:([0-9.]+)/.exec(compared.stderr)?.[1]);
    assert(ssim > 0.93, `preview/export at ${time}: ${ssim}`);
    comparisons.push({time,ssim});
  }
  return comparisons;
}
async function main() {
  check('All eight rates retain exact frame indices over six hours', () => {
    for (const r of T.PRESETS) for (const frame of [1,300,648000,1294705]) assert.equal(T.frameIndex(T.frameTime(frame,r),r),frame);
    assert.deepEqual(T.rate(29.97),{num:30000,den:1001});
    assert.deepEqual(T.rate(30000/1001),{num:30000,den:1001});
  });
  // fala real com retomadas; a transcrição e a análise já feitas vêm junto para não rodar o Whisper aqui
  const raw = qa.fixture('speech/tutorial-bruto.mp4');
  const transcript = JSON.parse(fs.readFileSync(qa.fixture('speech/tutorial-bruto.whisper.small.pt.json')));
  const record = JSON.parse(fs.readFileSync(qa.fixture('speech/tutorial-bruto.intelligence.json')));
  const project = storage.createProject({title:'QA Editing A',fps:25,resolution:'720p'}), pid = project.id;
  const voice = await imported(pid,raw,'speech.mp4');
  await seedAnalysis(pid,voice.name,record,transcript);
  const musicFile = path.join(OUT,'music.wav');
  ff(['-v','error','-y','-f','lavfi','-i','sine=frequency=220:sample_rate=48000:duration=2','-af','volume=0.5',musicFile]);
  await imported(pid,musicFile,'music.wav');
  const processFile = path.join(OUT,'process.mp4');
  ff(['-v','error','-y','-f','lavfi','-i','testsrc2=size=640x360:rate=60000/1001:duration=8','-c:v','libx264','-preset','ultrafast',processFile]);
  await imported(pid,processFile,'process.mp4');
  apply(pid,[{type:'setSettings',width:640,height:360},
    {type:'addMedia',clipId:'A',mediaName:'speech.mp4',trackId:'v1',start:0,inPoint:0,duration:5.8},
    {type:'addMedia',clipId:'B',mediaName:'speech.mp4',trackId:'v1',start:5.8,inPoint:6.9,duration:1.9},
    {type:'addMedia',clipId:'C',mediaName:'speech.mp4',trackId:'v1',start:7.7,inPoint:17.9,duration:4.7},
    {type:'jlCut',clipId:'B',mode:'J',offset:0.6}, {type:'jlCut',clipId:'C',mode:'L',offset:0.7},
    {type:'addMedia',clipId:'pip',mediaName:'process.mp4',trackId:'v2',start:1,duration:4,audio:{muted:true}},
    {type:'applyLayout',clipId:'pip',layout:'pip-top-right',size:0.3,animation:{in:{type:'scale',duration:0.3},out:{type:'fade',duration:0.3}}},
    {type:'setKeyframe',clipId:'pip',property:'x',time:3,value:-50},
    {type:'addMedia',clipId:'ramp',mediaName:'process.mp4',trackId:'v2',start:8.5,duration:4,audio:{muted:true}},
    {type:'setSpeedRamp',clipId:'ramp',points:[{t:0,speed:1,e:'linear'},{t:0.5,speed:3,e:'ease'},{t:1,speed:0.5}]},
    {type:'applyLayout',clipId:'ramp',layout:'pip-bottom-right'},
    {type:'addMedia',clipId:'tail',mediaName:'process.mp4',trackId:'ov1',start:12,duration:1.5,inPoint:1,audio:{muted:true}},
    {type:'addText',text:'Final com trilha contínua',start:12,duration:1.5,style:{fontSize:24}},
    {type:'addMedia',clipId:'music',mediaName:'music.wav',trackId:'a2',duration:2,audio:{volume:0.2,fitToVideo:true,loop:true,fadeOut:0.3}},
    {type:'configureDucking',enabled:true,voiceTrackId:'a1',musicTrackId:'a2',thresholdDb:-30,reductionDb:-15,attackMs:60,releaseMs:500},
    {type:'setSettings',audioNormalize:true,loudnessTarget:-16,truePeakMax:-1.5}]);
  const tl = te.getTimeline(pid);
  check('J and L preserve both voices and the requested source handles',()=>{
    const A=tl.clips.find(c=>c.id==='A.aud'),B=tl.clips.find(c=>c.id==='B.aud'),D=tl.clips.find(c=>c.id==='C.aud');
    assert(Math.abs(A.duration-5.8)<1e-7); assert(Math.abs(B.start-5.2)<1e-7); assert(Math.abs(B.inPoint-6.3)<1e-7); assert(Math.abs(B.duration-3.2)<1e-7); assert.equal(D.start,7.7);
  });
  apply(pid,[{type:'addCaptions',captions:captionsFor(tl,'speech.mp4',transcript),style:{fontSize:22},transform:{y:130}}]);
  const beforeTx = fs.readFileSync(mi.transcriptFile(pid,mi.loadRecord(pid,'speech.mp4')),'utf8');
  await assert.rejects(()=>call('media_correct_transcript',{projectId:pid,mediaName:'speech.mp4',corrections:[{find:'atalho',replace:'comando',near:3.4}],expectedRevision:'revision-999'},{scopes:['read','edit']}));
  check('Revision conflict leaves transcript byte-identical',()=>assert.equal(fs.readFileSync(mi.transcriptFile(pid,mi.loadRecord(pid,'speech.mp4')),'utf8'),beforeTx));
  const corrected = await call('media_correct_transcript',{projectId:pid,mediaName:'speech.mp4',corrections:[{find:'atalho',replace:'atalho rápido',near:3.4}],expectedRevision:te.getTimeline(pid).revision},{scopes:['read','edit']});
  check('MCP correction updates words and existing styled captions',()=>{assert(corrected.ok);assert(corrected.captions.updated>0);assert(te.getTimeline(pid).clips.some(c=>c.type==='caption'&&c.text.includes('atalho rápido')));});
  const ramp = te.getTimeline(pid).clips.find(c=>c.id==='ramp'), source = C.sourceSpan(ramp), split = ramp.start+ramp.duration*0.37;
  apply(pid,[{type:'splitClip',clipId:'ramp',at:split,newClipId:'ramp2'}]);
  check('Splitting a speed curve preserves its entire source mapping',()=>{
    const clips=te.getTimeline(pid).clips,A=clips.find(c=>c.id==='ramp'),B=clips.find(c=>c.id==='ramp2');
    assert(Math.abs(C.sourceSpan(A)+C.sourceSpan(B)-source)<1e-7);
    for(const u of [0.1,0.4,0.8]) assert(Math.abs(C.sourceTime(B,B.duration*u)-C.sourceTime(ramp,ramp.duration*0.37+B.duration*u))<1e-7);
  });
  const aFile=path.join(storage.projectPaths(pid).exports,'scenario-a.mp4');
  const aRender=await render(pid,te.getTimeline(pid),aFile,{width:640,height:360,quality:'standard'});
  const aQA=await qaService.analyzeExport(pid,{exportFileName:'scenario-a.mp4'});
  report.scenarios.A={projectId:pid,file:aFile,render:aRender,qa:aQA,comparisons:await previewComparison(pid,aFile,[2.4,5.8,7.72,10,12.8])};
  check('Overlay end determines music end; encoded export has no unexpected silence/black',()=>{assert.equal(te.getTimeline(pid).duration,13.5);assert.equal(te.getTimeline(pid).clips.find(c=>c.id==='music').duration,13.5);assert(!aQA.issues.some(i=>i.severity==='error'));});
  const frac=path.join(OUT,'fractional.mp4');
  ff(['-v','error','-y','-i',raw,'-t','12','-vf','fps=30000/1001,scale=640:360','-c:v','libx264','-preset','ultrafast','-c:a','aac',frac]);
  const b=await call('project_create',{title:'QA Fractional B',fps:'30000/1001',resolution:'720p'},{scopes:['read','edit']});
  const bid=b.project?.id || b.id; assert(bid,JSON.stringify(b));
  const bm=await imported(bid,frac,'fractional.mp4'); await seedAnalysis(bid,bm.name,record,transcript);
  apply(bid,[{type:'setSettings',width:640,height:360},{type:'addMedia',clipId:'frac',mediaName:bm.name,trackId:'v1',durationFrames:300},{type:'splitClip',clipId:'frac',atFrame:60,newClipId:'frac2'}]);
  apply(bid,[{type:'addCaptions',captions:captionsFor(te.getTimeline(bid),bm.name,transcript),style:{fontSize:22}}]);
  check('29.97 import, exact frame cut, reopen and 300-frame duration',()=>{assert.deepEqual(bm.fpsRate,{num:30000,den:1001});const t=te.getTimeline(bid);assert(Math.abs(t.duration-10.01)<1e-8);assert(Math.abs(t.clips.find(c=>c.id==='frac2').start-2.002)<1e-8);});
  const bFile=path.join(storage.projectPaths(bid).exports,'scenario-b.mp4');
  const bRender=await render(bid,te.getTimeline(bid),bFile,{width:640,height:360,quality:'standard'});
  const probe=JSON.parse(ff(['-v','error','-show_streams','-of','json',bFile],getToolCapabilities().ffprobe.path).stdout);
  check('Final MP4 retains 30000/1001 and exactly 300 frames',()=>{const v=probe.streams.find(s=>s.codec_type==='video');assert.equal(v.avg_frame_rate,'30000/1001');assert.equal(Number(v.nb_frames),300);});
  report.scenarios.B={projectId:bid,file:bFile,render:bRender,comparisons:await previewComparison(bid,bFile,[1,2.002,4.004])};
  // Short real sandbox render supplies portable, hash-bound approval evidence.
  const created=await engine.create(pid,{name:'QA Portable Evidence',duration:0.8,width:640,height:360,fps:25,html:'<!doctype html><html><body style="margin:0;background:transparent"><div style="color:white;background:#193c55;padding:12px">Evidência portátil</div><script>window.__creativeRender=t=>{document.body.style.opacity=1;};</script></body></html>'});
  const comp=created.composition, evidence=await engine.render(pid,comp.id,{width:640});
  const images=evidence.diagnostics.frames.map(f=>f.file); report.reviewImages=images;
  fs.writeFileSync(path.join(OUT,'pending-review.json'),JSON.stringify({pid,compositionId:comp.id,sourceHash:comp.sourceHash,evidenceId:evidence.evidenceId,images}));
  console.log('REVIEW_IMAGES',JSON.stringify(images));
  // No approval is fabricated by this verifier. The invoking reviewer inspects
  // these frames, then runs verify-editing-portability.js to finish C with actual observations.
  report.scenarios.C={status:'awaiting visual review',compositionId:comp.id,evidenceId:evidence.evidenceId};
  fs.writeFileSync(path.join(OUT,'report.json'),JSON.stringify(report,null,2));
  console.log('REPORT',path.join(OUT,'report.json'));
  // a revisão do cenário C é feita por quem roda: a pasta precisa sobreviver ao fim deste processo
  if (!qa.argValue('out') && !process.argv.includes('--keep')) console.log('Cenário C (revisão visual) não foi feito: a pasta é temporária. Para fazer, rode com --keep (ou --out <pasta>), olhe os quadros de REVIEW_IMAGES e rode verify-editing-portability.js <pasta> --evidence-id <id> --notes "<o que viu>".');
}
main().catch(error=>{report.error=error.stack;fs.writeFileSync(path.join(OUT,'report.json'),JSON.stringify(report,null,2));console.error(error);process.exitCode=1;});
