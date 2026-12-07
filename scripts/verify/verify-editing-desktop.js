#!/usr/bin/env node
'use strict';
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto'),assert=require('node:assert/strict');
const {spawnSync}=require('node:child_process');
const {Client}=require('@modelcontextprotocol/sdk/client/index.js');
const {StdioClientTransport}=require('@modelcontextprotocol/sdk/client/stdio.js');
// usa os pacotes que o verify-editing-portability exporta depois da revisão visual: a pasta da rodada como argumento
if(!process.argv[2]||!fs.existsSync(path.join(process.argv[2],'portable-full.zip'))){console.error('Passe a pasta de uma rodada do verify-editing-fundamentals já revisada pelo verify-editing-portability (ela tem portable-full.zip).');process.exit(2);}
const ROOT=path.resolve(__dirname,'../..'),OUT=path.resolve(process.argv[2]),BUILD=path.join(ROOT,'build-runtime');
const {verifyEditorModules}=require('./verify-editor-modules');
const sha=file=>crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
async function main(){
  const files=['server.js','web/editor/index.html',...['home','inspector','player','store','intelligence','exporter'].map(n=>`web/editor/js/${n}.js`),...['timebase','compositor'].map(n=>`src/engine/${n}.js`),...['timeline/timeline-links','speech/transcript-correction-service','project/portable-evidence','timeline/timeline-engine','timeline/timeline-ops-ext','export/frame-exporter','creative/creative-engine','creative/creative-render-worker','direction/creative-plan-service','speech/caption-service','project/project-package-service','media/media-service','vision/media-intelligence-service','review/qa-service'].map(n=>`src/core/${n}.js`),'src/mcp/schemas/index.js','src/mcp/schemas/production.js','src/mcp/tools/index.js','src/mcp/tools/production.js'];
  const hashes=files.map(file=>{const source=sha(path.join(ROOT,file)),packaged=sha(path.join(BUILD,'runtime/backend',file));assert.equal(source,packaged,`Packaged drift: ${file}`);return {file,sha256:source};});
  verifyEditorModules(path.join(BUILD,'runtime/backend'));
  const appdata=path.join(OUT,'desktop-appdata');fs.mkdirSync(appdata,{recursive:true});
  const env={...process.env,PATH:'C:\\Windows\\System32;C:\\Windows',Path:'C:\\Windows\\System32;C:\\Windows',CREATIVE_STUDIO_APPDATA_DIR:appdata,CREATIVE_STUDIO_STORAGE:path.join(OUT,'desktop-workspace'),CREATIVE_STUDIO_LEGACY_WORKSPACE:path.join(OUT,'empty-legacy')};
  const smoke=spawnSync(path.join(BUILD,'Phanes.exe'),['--smoke-test'],{env,windowsHide:true,encoding:'utf8',timeout:120000});
  assert.equal(smoke.status,0,smoke.stderr||smoke.stdout);const summary=JSON.parse(smoke.stdout.trim().split(/\r?\n/).at(-1));assert(summary.ok&&summary.bundledMode);assert(summary.nodePath.toLowerCase().includes('build-runtime'));
  const client=new Client({name:'editing-desktop-qa',version:'1.0.0'},{capabilities:{}});
  const transport=new StdioClientTransport({command:path.join(BUILD,'creative-studio-mcp.exe'),args:[],env});
  await client.connect(transport);let tools,created;
  try{tools=await client.listTools();const result=await client.callTool({name:'project_create',arguments:{title:'QA Packaged MCP Rational',fps:'30000/1001'}});assert(!result.isError,JSON.stringify(result));created=result;}finally{await client.close();}
  Object.assign(process.env,{CREATIVE_STUDIO_STORAGE:env.CREATIVE_STUDIO_STORAGE,CREATIVE_STUDIO_APPDATA_DIR:env.CREATIVE_STUDIO_APPDATA_DIR,CREATIVE_STUDIO_LEGACY_WORKSPACE:env.CREATIVE_STUDIO_LEGACY_WORKSPACE});
  const {projectPackageService:packages}=require(path.join(BUILD,'runtime/backend/src/core'));
  const fixtures=[['portable-full.zip','QA Desktop Edicao'],['fractional-project.zip','QA Desktop Fracionario']].map(([name,title])=>packages.importProjectPackage(path.join(OUT,name),{conflictPolicy:'new_project',customTitle:title}).project);
  const legacy=require('./lib/qa').fixtureOptional('packages/pacote-b.zip');
  if(legacy)fixtures.push(packages.importProjectPackage(legacy,{conflictPolicy:'new_project',customTitle:'QA Desktop Projeto Antigo'}).project);
  const result={ok:true,fixtures,packagedHashes:hashes,smoke:summary,mcpToolCount:tools.tools.length,mcpRationalProject:created,installer:fs.existsSync(path.join(ROOT,'dist/Phanes Setup.exe'))?{file:path.join(ROOT,'dist/Phanes Setup.exe'),bytes:fs.statSync(path.join(ROOT,'dist/Phanes Setup.exe')).size,sha256:sha(path.join(ROOT,'dist/Phanes Setup.exe'))}:null};
  fs.writeFileSync(path.join(OUT,'desktop-report.json'),JSON.stringify(result,null,2));console.log(JSON.stringify({ok:true,files:hashes.length,smoke:summary,mcpToolCount:tools.tools.length,installer:result.installer},null,2));
}
main().catch(e=>{console.error(e);process.exitCode=1;});
