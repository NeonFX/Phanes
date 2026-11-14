'use strict';
// Small bundled-runtime check; never installs over the user's application.
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');
const root = path.resolve(__dirname, '..'), qa = path.join(root, '.qa/open-engine/packaged');
fs.mkdirSync(qa, { recursive: true });
async function main() {
 const client = new Client({ name: 'bundled-creative-verifier', version: '1' });
 const transport = new StdioClientTransport({command:path.join(root,'build-runtime/creative-studio-mcp.exe'),args:[],env:{...process.env,PATH:'C:\\Windows\\System32;C:\\Windows',Path:'C:\\Windows\\System32;C:\\Windows',CREATIVE_STUDIO_APPDATA_DIR:path.join(qa,'appdata'),CREATIVE_STUDIO_STORAGE:path.join(qa,'workspace'),CREATIVE_STUDIO_DISABLE_SESSION_LOCK:'1'},stderr:'pipe'});
 transport.stderr?.on('data',b=>fs.appendFileSync(path.join(qa,'stderr.log'),b));
 const call=async(name,args)=>{const r=await client.callTool({name,arguments:args},undefined,{timeout:120000});assert(!r.isError,JSON.stringify(r));return JSON.parse(r.content.find(c=>c.type==='text').text)};
 try {
  await client.connect(transport);const tools=await client.listTools();assert(tools.tools.some(t=>t.name==='creative_composition'));
  const caps=await call('creative_catalog',{action:'capabilities'});
  const p=await call('project_create',{title:'Packaged creative fixture',resolution:'720p',fps:12});const pid=p.project?.id||p.id;assert(pid,JSON.stringify(p));
  const c=await call('creative_composition',{projectId:pid,action:'create',width:640,height:360,duration:1,fps:12,html:'<canvas width="640" height="360"></canvas><script>const x=document.querySelector("canvas").getContext("2d");window.__creativeRender=t=>{x.clearRect(0,0,640,360);x.fillStyle="#b4a1ee";x.fillRect(50+t*40,100,200,80)};</script>'});
  const r=await call('creative_composition',{projectId:pid,action:'render',compositionId:c.composition.id,width:640,imageLimit:1});assert(r.ok&&r.diagnostics.deterministic&&r.frameCount===12,JSON.stringify(r));
  await call('creative_composition',{projectId:pid,action:'review',compositionId:c.composition.id,sourceHash:c.composition.sourceHash,evidenceId:r.evidenceId,approved:true,reviewer:'bundled-runtime-test',notes:'Technical fixture only; verifies evidence and output hash binding, not editorial quality.'});
  const inserted=await call('creative_composition',{projectId:pid,action:'attach',compositionId:c.composition.id});assert(inserted.ok);
  const report={ok:true,tools:tools.tools.length,capabilities:caps,render:{frames:r.frameCount,deterministic:r.diagnostics.deterministic,seconds:r.renderSeconds,videoPath:r.videoPath},path:'C:\\Windows\\System32;C:\\Windows',nativeWrapper:true};fs.writeFileSync(path.join(qa,'report.json'),JSON.stringify(report,null,2));console.log(JSON.stringify(report));
 } finally {await client.close()}
}
main().catch(e=>{console.error(e);process.exitCode=1});
