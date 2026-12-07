'use strict';
process.env.CREATIVE_STUDIO_TTS_VERIFY_TEXT ||= '0'; // áudio de teste não é fala: sem conferência por transcrição aqui
// Metadata fixture: no fabricated inference or claim of visually approved media.
const path=require('node:path'),assert=require('node:assert/strict'),fs=require('node:fs');
const qa=require('./lib/qa'),FROM=qa.argValue('from'),OUT=FROM?path.resolve(FROM):qa.outDir('voice-invalidation');
// parte do projeto que o verify-qwen-tts gera (modelo real instalado): --from <pasta dela>, ou roda aqui dentro
if(!fs.existsSync(path.join(OUT,'validation.json')))qa.prepareWith('verify-qwen-tts.js',['--out',OUT]);
process.env.CREATIVE_STUDIO_APPDATA_DIR=path.join(OUT,'appdata');process.env.CREATIVE_STUDIO_STORAGE=path.join(OUT,'workspace');
process.env.CREATIVE_STUDIO_TTS_HOME ||= path.join(process.env.LOCALAPPDATA,'CreativeStudio/optional/qwen3-tts');
async function main(){
 const r=require(path.join(OUT,'validation.json')),{voiceService:voice}=require('../../src/core/voice/voice-service'),{creativeEngine:engine}=require('../../src/core/creative/creative-engine'),{storage,atomicWriteJsonSync}=require('../../src/core/storage');
 const pid=r.segments.projectId,n=voice.get(pid,r.segments.narrationId),spec=engine.get(pid,engine.list(pid)[0].id);
 spec.review={approved:true,sourceHash:spec.sourceHash,evidenceId:'metadata-fixture-only',notes:'Fixture, not visual approval'};spec.renderEvidenceId='metadata-fixture-only';atomicWriteJsonSync(path.join(storage.projectPaths(pid).compositions,spec.id,'spec.json'),spec);engine.syncIndex(pid,spec);
 const before=n.segments.map(s=>s.result.sha256);
 voice.resume(pid,n.id,[{segmentId:n.segments[1].id,text:'Nesta versão, o modelo gerou quinze verificações, e todas foram revisadas antes da publicação.',fresh:true}]);await voice.wait();const regenerated=voice.get(pid,n.id);assert.equal(regenerated.status,'completed',JSON.stringify(regenerated.error));assert.equal(regenerated.segments[0].result.sha256,before[0]);assert.equal(regenerated.segments[2].result.sha256,before[2]);assert.notEqual(regenerated.segments[1].result.sha256,before[1]);
 const next=engine.get(pid,spec.id);assert.equal(next.review.approved,false);assert.equal(next.renderEvidenceId,null);assert.equal(next.review.invalidatedBy.reason,'narration-content-changed');
 const proof={ok:true,metadataFixture:true,realAudioRegenerated:true,unaffectedAudioPreserved:true,realInferenceMocked:false,visuallyApprovedRenderTested:false,approvalInvalidated:true,renderEvidenceInvalidated:true,existingStaleAudioTest:'validation.json → segments.regeneration.stale'};fs.writeFileSync(path.join(OUT,'invalidation-validation.json'),JSON.stringify(proof,null,2));console.log(JSON.stringify(proof));
}
main().catch(e=>{console.error(e);process.exitCode=1});
