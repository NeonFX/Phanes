#!/usr/bin/env node
'use strict';
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
// usa o pacote que o verify-editing-portability exporta depois da revisão visual: a pasta da rodada como argumento
if(!process.argv[2]||!fs.existsSync(path.join(process.argv[2],'portable-full.zip'))){console.error('Passe a pasta de uma rodada do verify-editing-fundamentals já revisada pelo verify-editing-portability (ela tem portable-full.zip).');process.exit(2);}
const OUT=path.resolve(process.argv[2]);
process.env.CREATIVE_STUDIO_STORAGE=path.join(OUT,'workspace');process.env.CREATIVE_STUDIO_APPDATA_DIR=path.join(OUT,'appdata');process.env.CREATIVE_STUDIO_LEGACY_WORKSPACE=path.join(OUT,'empty-legacy');
const backend=process.env.CREATIVE_STUDIO_TEST_BACKEND || path.resolve(__dirname,'../..');
const {storage,timelineEngine:te,mediaIntelligenceService:mi,captionService,projectPackageService:packages}=require(path.join(backend,'src/core'));
const {correctWithCaptions}=require(path.join(backend,'src/core/speech/transcript-correction-service'));
const C=require(path.join(backend,'src/engine/compositor'));
const checks=[];const pass=name=>{checks.push(name);console.log('PASS',name);};
async function main(){
  const pid=packages.importProjectPackage(path.join(OUT,'portable-full.zip'),{conflictPolicy:'new_project'}).project.id;
  const apply=ops=>te.applyOperations(pid,ops,{expectedRevision:te.getTimeline(pid).revision,client:'contract-qa'});
  const base=te.getTimeline(pid),oldB=base.clips.find(c=>c.id==='B.aud');apply([{type:'moveClip',clipId:'B',start:6.05}]);
  assert(Math.abs(te.getTimeline(pid).clips.find(c=>c.id==='B.aud').start-oldB.start-.25)<1e-7);pass('Moving linked video preserves J/L audio offsets');te.undo(pid);
  apply([{type:'splitClip',clipId:'A',at:3.16,newClipId:'A2'},{type:'rippleDelete',clipId:'A'}]);
  let tl=te.getTimeline(pid);assert.equal(tl.clips.find(c=>c.id==='A2').start,0);assert(!tl.clips.some(c=>c.id==='A.aud'));assert(tl.clips.every(c=>!c.sourceAnchor||tl.clips.some(s=>s.id===c.sourceAnchor.clipId)));pass('Split and ripple carry linked audio/captions without orphan anchors');
  apply([{type:'setSpeedRamp',clipId:'A2',points:[{t:0,speed:1,e:'linear'},{t:.5,speed:2,e:'ease'},{t:1,speed:.8}],ripple:true}]);tl=te.getTimeline(pid);
  for(const cap of tl.clips.filter(c=>c.sourceAnchor?.clipId==='A2.aud')){const src=tl.clips.find(c=>c.id==='A2.aud');for(let i=0;i<cap.words.length;i++)assert(Math.abs(C.sourceTime(src,cap.start+cap.words[i].t-src.start)-cap.sourceAnchor.words[i].start)<1e-6);}
  pass('Speed ramp maps caption word anchors to the audible source');
  const times=tl.clips.map(c=>[c.id,c.start,c.duration,c.inPoint]);apply([{type:'setSettings',fps:'30000/1001'}]);assert.deepEqual(te.getTimeline(pid).clips.map(c=>[c.id,c.start,c.duration,c.inPoint]),times);pass('Changing project FPS preserves existing second timestamps');
  const ramp=te.getTimeline(pid).clips.find(c=>c.id==='ramp2'),old=JSON.parse(JSON.stringify(ramp)),delta=ramp.duration*.2;
  apply([{type:'trimEdge',clipId:ramp.id,edge:'left',to:ramp.start+delta}]);const after=te.getTimeline(pid).clips.find(c=>c.id===ramp.id);
  for(const u of [.1,.5,.9])assert(Math.abs(C.sourceTime(after,after.duration*u)-C.sourceTime(old,delta+after.duration*u))<1e-7);pass('Left trim preserves the original ramp integral');
  const file=mi.transcriptFile(pid,mi.loadRecord(pid,'speech.mp4')),bytes=fs.readFileSync(file);
  apply([{type:'updateTrack',trackId:'cap1',locked:true}]);
  assert.throws(()=>correctWithCaptions(pid,'speech.mp4',[{find:'editor',replace:'aplicativo',near:4.8}],{expectedRevision:te.getTimeline(pid).revision}));assert(fs.readFileSync(file).equals(bytes));pass('Locked caption causes no transcript or timeline partial write');
  apply([{type:'updateTrack',trackId:'cap1',locked:false}]);
  const cap=te.getTimeline(pid).clips.find(c=>c.sourceAnchor?.clipId==='A2.aud');if(cap){apply([{type:'setClip',clipId:cap.id,text:'Legenda editada manualmente'}]);const result=correctWithCaptions(pid,'speech.mp4',[{find:'editor',replace:'aplicativo',near:4.8}],{});assert(!result.applied);assert(fs.readFileSync(file).equals(bytes));}pass('Conflicting manual caption reports ambiguity before writing');
  // Generate actual caption words over a speed ramp using the cached source transcript.
  const generated=await captionService.generateCaptions(pid,{clipId:'A2.aud',language:'pt',model:'small',maxChars:42,replaceExisting:true});assert(generated.generated>0);assert(te.getTimeline(pid).clips.some(c=>c.type==='caption'&&c.words?.length));pass('Desktop caption generator supports ramped audio and timed words');
  apply([{type:'addMedia',clipId:'single-frame',trackId:'v2',mediaName:'speech.mp4',start:20,durationFrames:1,audio:{muted:true}},{type:'setSpeed',clipId:'single-frame',speed:2}]);
  assert(Math.abs(te.getTimeline(pid).clips.find(c=>c.id==='single-frame').duration-(1001/30000)/2)<1e-8);pass('Single-frame clips retain accurate duration after speed change');
  apply([{type:'trimClip',clipId:'single-frame',inPointFrame:25}]);assert.equal(te.getTimeline(pid).clips.find(c=>c.id==='single-frame').inPoint,1);pass('Source frame edits use the media rate rather than the project rate');
  fs.writeFileSync(path.join(OUT,'contracts-report.json'),JSON.stringify({checks,projectId:pid},null,2));
}
main().catch(e=>{console.error(e);process.exitCode=1;});
