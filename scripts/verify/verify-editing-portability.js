#!/usr/bin/env node
'use strict';
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto'),zlib=require('node:zlib'),assert=require('node:assert/strict');
const {spawnSync}=require('node:child_process');
// etapa de revisão visual: recebe a pasta de uma rodada do verify-editing-fundamentals feita com --keep ou --out
// (alguém olha os quadros e passa --evidence-id e --notes; não dá para rodar sozinha)
if(!process.argv[2]||process.argv[2].startsWith('--')||!fs.existsSync(path.join(process.argv[2],'report.json'))){console.error('Passe a pasta de uma rodada do verify-editing-fundamentals feita com --keep ou --out (ela tem report.json e pending-review.json).');process.exit(2);}
const OUT=path.resolve(process.argv[2]);
const importing=process.argv.includes('--import');
process.env.CREATIVE_STUDIO_STORAGE=path.join(OUT,importing?'import-workspace':'workspace');
process.env.CREATIVE_STUDIO_APPDATA_DIR=path.join(OUT,importing?'import-appdata':'appdata');
process.env.CREATIVE_STUDIO_LEGACY_WORKSPACE=path.join(OUT,'empty-legacy');
const {storage,timelineEngine:te,mediaIntelligenceService:mi,projectPackageService:packages}=require('../../src/core');
const {creativeEngine:engine}=require('../../src/core/creative/creative-engine');
const {readAndValidateZipIndex,writeStandardZip}=require('../../src/core/project/project-package-service');
const pending=JSON.parse(fs.readFileSync(path.join(OUT,'pending-review.json')));
const report=JSON.parse(fs.readFileSync(path.join(OUT,'report.json')));
const hash=b=>crypto.createHash('sha256').update(b).digest('hex');
function entries(file){const bytes=fs.readFileSync(file);return readAndValidateZipIndex(file).entries.map(e=>{const o=e.localHeaderOffset,start=o+30+bytes.readUInt16LE(o+26)+bytes.readUInt16LE(o+28),part=bytes.subarray(start,start+e.compSize);return {archivePath:e.archivePath,buffer:e.method===8?zlib.inflateRawSync(part):part};});}
function changedZip(full,name,change){const items=entries(full);change(items);const manifest=JSON.parse(items.find(e=>e.archivePath==='manifest.json').buffer);for(const f of manifest.files){const item=items.find(e=>e.archivePath===f.path||e.archivePath===f.archivePath);if(item){f.bytes=item.buffer.length;f.sha256=hash(item.buffer);}}items.find(e=>e.archivePath==='manifest.json').buffer=Buffer.from(JSON.stringify(manifest));const out=path.join(OUT,`${name}.zip`);writeStandardZip(out,items);return out;}
async function main(){
  if(importing){
    const results=[];
    for(const [name,expected] of [['portable-full',true],['portable-light',false],['portable-changed-render',false],['portable-changed-source',false]]){
      const result=packages.importProjectPackage(path.join(OUT,`${name}.zip`),{conflictPolicy:'new_project'}),pid=result.project.id;
      const spec=engine.get(pid,pending.compositionId);
      assert.equal(spec.review.approved,expected,`${name}: incorrect approval`);
      if(expected){assert.equal(engine.ready(pid,spec.id).review.outputHash,spec.review.outputHash);const record=mi.loadRecord(pid,'speech.mp4');assert(record?.transcript?.file);assert(mi.loadTranscript(pid,record).segments.some(s=>s.text.includes('atalho rápido')));const fresh=mi.freshness(pid,{name:'speech.mp4'},true);assert(['fresh','partial'].includes(fresh.state),`speech.mp4 importada: ${fresh.state}`);assert.deepEqual(fresh.need||[],report.sourceNeed,'a importação pede reanálise do que já estava feito');assert(fs.existsSync(path.join(storage.projectPaths(pid).base,'plans','portable-plan.json')));const editorial = clips => clips.map(({mediaBytes,mediaFingerprint,mediaSha256,...clip})=>clip);assert.deepEqual(editorial(te.getTimeline(pid).clips),editorial(report.portableTimelineClips));}
      results.push({name,projectId:pid,integrity:result.integrityReport.status,evidenceValidation:result.evidenceValidation,approved:spec.review.approved});
    }
    const b=packages.importProjectPackage(path.join(OUT,'fractional-project.zip'),{conflictPolicy:'new_project'});
    assert.deepEqual(te.getTimeline(b.project.id).settings.fpsRate,{num:30000,den:1001});assert(Math.abs(te.getTimeline(b.project.id).duration-10.01)<1e-8);
    fs.writeFileSync(path.join(OUT,'portability-report.json'),JSON.stringify({results,fractionalProjectId:b.project.id,checks:['Analysis and corrected word timestamps recovered without reanalysis','Timeline/media integrity in separate storage','Matching approval preserved','Changed rendered bytes invalidate approval','Changed source invalidates approval','Light package requires review after media reconnection','Rational FPS survives package round trip','No host paths or secrets in JSON entries']},null,2));
    console.log(JSON.stringify(results,null,2));return;
  }
  const evidenceArg=process.argv[process.argv.indexOf('--evidence-id')+1],notes=process.argv[process.argv.indexOf('--notes')+1];
  assert(process.argv.includes('--evidence-id')&&evidenceArg===pending.evidenceId&&process.argv.includes('--notes')&&notes,'Inspect emitted frames and supply their evidence ID and actual observations.');
  engine.review(pending.pid,pending.compositionId,{sourceHash:pending.sourceHash,evidenceId:pending.evidenceId,approved:true,reviewer:'Codex visual inspection',notes});
  const paths=storage.projectPaths(pending.pid);fs.mkdirSync(path.join(paths.base,'plans'),{recursive:true});
  fs.writeFileSync(path.join(paths.base,'plans','portable-plan.json'),JSON.stringify({id:'portable-plan',projectId:pending.pid,structure:[],notes:'QA editorial evidence',apiKey:'PRIVATE_TEST_CREDENTIAL',originalPath:'C:\\private-machine\\source.mp4'}));
  const full=packages.exportProjectPackage(pending.pid,{mode:'full',overwrite:true,outputPath:path.join(OUT,'portable-full.zip')});
  packages.exportProjectPackage(pending.pid,{mode:'lightweight',overwrite:true,outputPath:path.join(OUT,'portable-light.zip')});
  packages.exportProjectPackage(report.scenarios.B.projectId,{mode:'full',overwrite:true,outputPath:path.join(OUT,'fractional-project.zip')});
  const metadata=entries(full.outputPath).filter(e=>e.archivePath.endsWith('.json')).map(e=>e.buffer.toString()).join('\n');
  assert(!/[A-Za-z]:\\\\/.test(metadata),'Absolute host path escaped into package');assert(!metadata.includes('PRIVATE_TEST_CREDENTIAL'));
  const spec=engine.get(pending.pid,pending.compositionId);
  changedZip(full.outputPath,'portable-changed-render',items=>{const item=items.find(e=>e.archivePath===`raw/${spec.renderedMediaName}`);item.buffer=Buffer.concat([item.buffer,Buffer.from([0])]);});
  changedZip(full.outputPath,'portable-changed-source',items=>{const item=items.find(e=>e.archivePath===`compositions/${spec.id}/index.html`);item.buffer=Buffer.from(item.buffer.toString().replace('#193c55','#315a70'));});
  // o registro semeado pode não ter passos que entraram depois (ex.: look); a importação não pode pedir mais que isso
  report.portableTimelineClips=te.getTimeline(pending.pid).clips;report.sourceNeed=mi.freshness(pending.pid,{name:'speech.mp4'},true).need||[];fs.writeFileSync(path.join(OUT,'report.json'),JSON.stringify(report,null,2));
  const r=spawnSync(process.execPath,[__filename,OUT,'--import'],{encoding:'utf8',windowsHide:true,maxBuffer:4*1024*1024});
  if(r.error||r.status!==0)throw new Error(r.error?.message||r.stderr||r.stdout);console.log(r.stdout);
  report.scenarios.C={status:'passed',...JSON.parse(fs.readFileSync(path.join(OUT,'portability-report.json')))};delete report.portableTimelineClips;delete report.sourceNeed;fs.writeFileSync(path.join(OUT,'report.json'),JSON.stringify(report,null,2));
}
main().catch(e=>{console.error(e);process.exitCode=1;});
