'use strict';
process.env.CREATIVE_STUDIO_TTS_VERIFY_TEXT ||= '0'; // áudio de teste não é fala: sem conferência por transcrição aqui
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const OUT=path.resolve(__dirname,'../../.qa/tts/privacy');fs.mkdirSync(OUT,{recursive:true});
process.env.CREATIVE_STUDIO_APPDATA_DIR=path.join(OUT,'appdata');process.env.CREATIVE_STUDIO_STORAGE=path.join(OUT,'workspace');process.env.CREATIVE_STUDIO_LEGACY_WORKSPACE=path.join(OUT,'empty-legacy');process.env.CREATIVE_STUDIO_TTS_HOME=path.join(OUT,'optional');
async function main(){
 const {storage}=require('../../src/core/storage'),{mediaService}=require('../../src/core/media/media-service'),{voiceService:voice}=require('../../src/core/voice/voice-service'),{projectPackageService:packages}=require('../../src/core/project/project-package-service');
 const p=storage.createProject({title:'QA Synthetic reference privacy'});
 const media=await mediaService.importLocalMedia(p.id,path.resolve(__dirname,'../../.qa/tts/fast-pt-BR.wav'),{targetName:'qa-synthetic-reference.wav'});
 // Reference is an already generated synthetic QA asset, never a private person's recording.
 const profile=await voice.saveVoice({projectId:p.id,modelId:'0.6B-Base',name:'QA synthetic reference (no Base inference)',mediaName:media.media.name,referenceText:'Hoje vamos montar um vídeo completo, do roteiro até a exportação.',authorized:true});
 const base={mode:'full',overwrite:true};
 const excluded=packages.exportProjectPackage(p.id,{...base,outputPath:path.join(OUT,'default-private-excluded.zip')});assert(!excluded.manifest.files.some(f=>f.archivePath==='raw/'+media.media.name));
 const included=packages.exportProjectPackage(p.id,{...base,outputPath:path.join(OUT,'explicit-private-included.zip'),includePrivateVoiceReferences:true});assert(included.manifest.files.some(f=>f.archivePath==='raw/'+media.media.name));
 await voice.deleteVoice(profile.voice.id);assert(!fs.existsSync(path.join(process.env.CREATIVE_STUDIO_TTS_HOME,'voices',profile.voice.id+'.wav')));assert(fs.existsSync(mediaService.resolveMediaFile(p.id,media.media.name)));
 const runtime=path.join(process.env.CREATIVE_STUDIO_TTS_HOME,'runtime');fs.mkdirSync(runtime,{recursive:true});fs.writeFileSync(path.join(runtime,'qa-marker.txt'),'disposable removal fixture');
 const models=require('../../src/core/voice/tts-model-manager');assert.equal((await models.remove(null,{runtime:true})).code,'CONFIRMATION_REQUIRED');await models.remove(null,{runtime:true,confirm:true});assert(!fs.existsSync(runtime));
 const report={ok:true,privateReferenceExcludedByDefault:true,explicitOptInIncludesReference:true,profileDeletionPreservesImportedProjectAsset:true,optionalRuntimeRemoval:'filesystem fixture only; real installed Qwen runtime preserved',cloneInference:false,reference:'existing synthetic Qwen QA asset'};
 fs.writeFileSync(path.join(OUT,'privacy-validation.json'),JSON.stringify(report,null,2));console.log(JSON.stringify(report));
}
main().catch(e=>{console.error(e);process.exitCode=1});
