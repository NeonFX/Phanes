'use strict';
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict'),crypto=require('node:crypto'),{spawnSync}=require('node:child_process');
const {Client}=require('@modelcontextprotocol/sdk/client/index.js');
const {StdioClientTransport}=require('@modelcontextprotocol/sdk/client/stdio.js');
const ROOT=path.resolve(__dirname,'../..'),OUT=require('./lib/qa').outDir('tts-desktop'),INSTALL=path.resolve(require('./lib/qa').argValue('install')||path.join(OUT,'clean-install'));
if(!fs.existsSync(path.join(INSTALL,'Phanes.exe'))){console.error('Falta uma instalação limpa do Phanes: passe --install <pasta com Phanes.exe e runtime/>.');process.exit(2);}
const sha=f=>crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
async function main(){
 const env={...process.env,PATH:'C:\\Windows\\System32;C:\\Windows',Path:'C:\\Windows\\System32;C:\\Windows',CREATIVE_STUDIO_APPDATA_DIR:path.join(OUT,'clean-appdata'),CREATIVE_STUDIO_STORAGE:path.join(OUT,'clean-workspace'),CREATIVE_STUDIO_LEGACY_WORKSPACE:path.join(OUT,'no-legacy'),CREATIVE_STUDIO_TTS_HOME:path.join(OUT,'empty-optional')};
 const smoke=spawnSync(path.join(INSTALL,'Phanes.exe'),['--smoke-test'],{env,windowsHide:true,encoding:'utf8',timeout:120000});assert.equal(smoke.status,0,smoke.stderr||smoke.stdout);const smokeResult=JSON.parse(smoke.stdout.trim().split(/\r?\n/).at(-1));assert(smokeResult.ok&&smokeResult.bundledMode);
 const payload=require('./verify-tts-package').verifyOptionalTtsExcluded(path.join(INSTALL,'runtime'));
 const files=['src/core/voice/voice-reference.js','src/core/voice/voice-identity.js','src/core/voice/voice-catalog.js','src/core/voice/voice-audio-management.js','server.js','src/core/voice/voice-service.js','src/core/voice/tts-model-manager.js','src/core/voice/tts-provider.js','src/core/gpu-lease.js','src/core/audio/audio-service.js','src/tts/qwen_worker.py','src/tts/runtime-constraints.txt','src/core/media/media-service.js','src/core/timeline/timeline-engine.js','src/core/timeline/timeline-ops-ext.js','src/core/export/render-service.js','src/core/project/project-package-service.js','src/mcp/schemas/voice.js','src/mcp/tools/voice.js','web/editor/js/voices.js','web/editor/js/library.js','web/editor/js/home.js'];
 const hashes=files.map(file=>{assert.equal(sha(path.join(ROOT,file)),sha(path.join(INSTALL,'runtime/backend',file)),`Packaged drift ${file}`);return{file,sha256:sha(path.join(ROOT,file))};});
 const client=new Client({name:'qwen-clean-desktop-validation',version:'1.0.0'},{capabilities:{}});const transport=new StdioClientTransport({command:path.join(INSTALL,'creative-studio-mcp.exe'),args:[],env});await client.connect(transport);
 let modelStatus,missingError,toolCount;
 try{
  const tools=await client.listTools();toolCount=tools.tools.length;for(const name of ['voice_models','voice_library','voice_narration'])assert(tools.tools.some(t=>t.name===name));
  const result=await client.callTool({name:'voice_models',arguments:{action:'status'}});assert(!result.isError);modelStatus=JSON.parse(result.content.find(c=>c.type==='text').text);assert.equal(modelStatus.runtime.installed,false);assert(modelStatus.models.every(m=>!m.installed));
  const p=await client.callTool({name:'project_create',arguments:{title:'QA MCP sem Qwen instalado'}});assert(!p.isError);const created=JSON.parse(p.content.find(c=>c.type==='text').text);const projectId=created.project?.id||created.id;
  const missing=await client.callTool({name:'voice_narration',arguments:{action:'generate',projectId,text:'Teste local sem download.'}});assert(missing.isError);missingError=JSON.parse(missing.content.find(c=>c.type==='text').text);assert.equal(missingError.code,'TTS_MODEL_MISSING');
  const catalog=await client.callTool({name:'voice_library',arguments:{action:'catalog',language:'Portuguese',locale:'pt-BR'}});assert(!catalog.isError);const discovery=JSON.parse(catalog.content.find(c=>c.type==='text').text);assert.equal(discovery.speakers.length,9);assert(discovery.speakers.every(s=>s.nativeLocale!=='pt-BR'&&s.supportsPortuguese));assert.equal(discovery.evaluations.length,0);
  const conflict=await client.callTool({name:'voice_narration',arguments:{action:'preview',projectId,modelId:'1.7B-Base',speaker:'Ryan'}});assert(conflict.isError);assert.equal(JSON.parse(conflict.content.find(c=>c.type==='text').text).code,'TTS_MODE_CONFLICT');
  const plan=await client.callTool({name:'voice_models',arguments:{action:'setup-runtime'}});assert.equal(JSON.parse(plan.content.find(c=>c.type==='text').text).code,'CONFIRMATION_REQUIRED');
 } finally {await client.close();}
 const installer=path.join(ROOT,'dist/Phanes Setup.exe');const report={ok:true,checkedAt:new Date().toISOString(),installation:{path:INSTALL,mode:'NSIS /S /QA; payload real, registro/atalhos preservados',freshOptionalDirectory:env.CREATIVE_STUDIO_TTS_HOME},smoke:smokeResult,payload,hashes,mcpToolCount:toolCount,missingModelError:missingError.code,noImplicitDownloads:true,installer:{file:installer,bytes:fs.statSync(installer).size,sha256:sha(installer)}};
 fs.writeFileSync(path.join(OUT,'desktop-validation.json'),JSON.stringify(report,null,2));console.log(JSON.stringify({ok:true,payload,installer:report.installer,mcpToolCount:toolCount,missingModelError:missingError.code}));
}
main().catch(e=>{console.error(e);process.exitCode=1});
