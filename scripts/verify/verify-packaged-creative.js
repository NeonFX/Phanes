'use strict';
// Small bundled-runtime check; never installs over the user's application.
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');
const root = path.resolve(__dirname, '../..');
const qa = process.env.PHANES_QA_MCP_DIR || require('./lib/qa').outDir('packaged-creative');
const installDir = process.env.CREATIVE_STUDIO_INSTALL_DIR || path.join(root, 'build-runtime');
// armazenamento novo a cada execução: o pacote exportado não colide com o de uma execução anterior
const run = path.join(qa, `run-${Date.now()}`);
fs.mkdirSync(run, { recursive: true });
async function main() {
 const client = new Client({ name: 'bundled-creative-verifier', version: '1' });
 const transport = new StdioClientTransport({command:path.join(installDir,'creative-studio-mcp.exe'),args:[],env:{...process.env,PATH:'C:\\Windows\\System32;C:\\Windows',Path:'C:\\Windows\\System32;C:\\Windows',CREATIVE_STUDIO_APPDATA_DIR:path.join(run,'appdata'),CREATIVE_STUDIO_STORAGE:path.join(run,'workspace'),CREATIVE_STUDIO_DISABLE_SESSION_LOCK:'1'},stderr:'pipe'});
 transport.stderr?.on('data',b=>fs.appendFileSync(path.join(qa,'stderr.log'),b));
 const call=async(name,args)=>{const r=await client.callTool({name,arguments:args},undefined,{timeout:120000});assert(!r.isError,JSON.stringify(r));return JSON.parse(r.content.find(c=>c.type==='text').text)};
 try {
  await client.connect(transport);const tools=await client.listTools();assert(tools.tools.some(t=>t.name==='creative_composition'));assert(tools.tools.some(t=>t.name==='creative_production'));
  const caps=await call('creative_catalog',{action:'capabilities'});
  assert(caps.contract.adapters.some(a=>a.id==='hyperframes-waapi'));assert(/^[a-f0-9]{64}$/.test(caps.contract.libraries.professional));
  // biblioteca padrão distribuída: o MCP empacotado vê os mesmos recursos que o editor instalado (mesma operação)
  const res=await call('creative_catalog',{action:'resources',kind:'sound,graphic,creative-component,font',limit:1000});
  const sounds=res.items.filter(i=>i.kind==='sound');assert.equal(sounds.filter(i=>i.source==='pack').length,341,JSON.stringify(res.health));
  assert(Object.values(res.health).every(h=>!h.errors.length),JSON.stringify(res.health));
  fs.writeFileSync(path.join(qa,'catalog-ids.json'),JSON.stringify({kinds:res.facets.kind,sounds:sounds.map(i=>i.id).sort()},null,1));
  const p=await call('project_create',{title:'Packaged creative fixture',resolution:'720p',fps:12});const pid=p.project?.id||p.id;assert(pid,JSON.stringify(p));
  const c=await call('creative_composition',{projectId:pid,action:'create',width:640,height:360,duration:1,fps:12,adapter:{id:'hyperframes-waapi'},provenance:{source:'https://github.com/heygen-com/hyperframes',license:'Apache-2.0 adapter; original fixture'},html:'<div id="square" style="position:absolute;left:50px;top:100px;width:200px;height:80px;background:#b4a1ee"></div><script>document.getElementById("square").animate([{transform:"translateX(0)"},{transform:"translateX(40px)"}],{duration:1000,fill:"both"});</script>'});
  const r=await call('creative_composition',{projectId:pid,action:'render',compositionId:c.composition.id,width:640,imageLimit:1});assert(r.ok&&r.diagnostics.deterministic&&r.frameCount===12,JSON.stringify(r));
  await call('creative_composition',{projectId:pid,action:'review',compositionId:c.composition.id,sourceHash:c.composition.sourceHash,evidenceId:r.evidenceId,approved:true,reviewer:'bundled-runtime-test',notes:'Technical fixture only; verifies evidence and output hash binding, not editorial quality.'});
  const inserted=await call('creative_composition',{projectId:pid,action:'attach',compositionId:c.composition.id});assert(inserted.ok);
  const pack=await call('project_export_package',{projectId:pid,mode:'full'});
  const opened=await call('project_import_package',{packagePath:pack.outputPath,conflictPolicy:'new_project'});
  const reopened=await call('creative_composition',{projectId:opened.project.id,action:'get',compositionId:c.composition.id});assert(reopened.composition.review.approved);assert.equal(reopened.composition.provenance.source,'https://github.com/heygen-com/hyperframes');
  const report={ok:true,catalog:res.facets.kind,tools:tools.tools.length,capabilities:caps,render:{frames:r.frameCount,deterministic:r.diagnostics.deterministic,seconds:r.renderSeconds,videoPath:r.videoPath},path:'C:\\Windows\\System32;C:\\Windows',nativeWrapper:true};fs.writeFileSync(path.join(qa,'report.json'),JSON.stringify(report,null,2));console.log(JSON.stringify(report));
 } finally {await client.close()}
}
main().catch(e=>{console.error(e);process.exitCode=1});
