'use strict';
// Prévia ao vivo de composição (src/core/creative/creative-live-preview.js), num Edge/Chrome de verdade sem janela:
//   - a página isolada responde ao instante pedido e desenha o mesmo estado que o render mostraria;
//   - parâmetros trocados só na prévia aparecem sem gravar nada;
//   - uma composição que entra em laço infinito NÃO congela a página que a hospeda (processo separado), e o
//     hospedeiro percebe pelo silêncio;
//   - a página isolada não lê nada de fora, não sai para a rede e não atende por outro nome de host;
//   - a tabela de arquivos do runtime é a mesma do worker de render.
// Uso: node scripts/verify/verify-creative-live.js
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const assert = require('node:assert/strict');
const { outDir, fixture } = require('./lib/qa');
const OUT = outDir('creative-live');
process.env.CREATIVE_STUDIO_STORAGE = path.join(OUT, 'storage');
process.env.CREATIVE_STUDIO_DISABLE_SESSION_LOCK = '1';
const ROOT = path.join(__dirname, '../..');
const { storage } = require(path.join(ROOT, 'src/core/storage'));
const { creativeEngine: engine } = require(path.join(ROOT, 'src/core/creative/creative-engine'));
const { creativeLivePreview: live } = require(path.join(ROOT, 'src/core/creative/creative-live-preview'));
// o mesmo Edge/Chrome que o render usa (a janela do Phanes é o WebView2, mesmo motor do Edge)
const resolveBrowserPath = () => [process.env.CREATIVE_STUDIO_BROWSER, ...[process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA].filter(Boolean).flatMap(d => [path.join(d, 'Microsoft/Edge/Application/msedge.exe'), path.join(d, 'Google/Chrome/Application/chrome.exe')])].find(x => x && fs.existsSync(x));

let passed = 0;
async function check(name, fn) {
  try { await fn(); passed++; console.log(`ok   ${name}`); }
  catch (err) { console.error(`FAIL ${name}\n     ${err.stack || err.message}`); process.exitCode = 1; }
}

const doc = (body, script) => `<style>html,body{margin:0;width:640px;height:360px;background:#0e0f13;color:#fff;font-family:Inter}#box{position:absolute;left:0;top:100px;width:80px;height:80px;background:#e3b45a}#t{position:absolute;left:20px;top:20px;font-size:40px}</style>${body}<script type="module">${script}</script>`;
const moving = doc('<div id="box"></div><div id="t" data-slot="title">Título</div>', `import gsap from 'gsap';const tl=gsap.timeline({paused:true});tl.to('#box',{x:500,duration:2,ease:'none'},0);window.__timelines={main:tl};`);
// registra a timeline, responde ao primeiro instante e só então trava para sempre
const hanging = doc('<div id="box"></div>', `import gsap from 'gsap';const tl=gsap.timeline({paused:true});tl.to('#box',{x:500,duration:2,ease:'none'},0);window.__timelines={main:tl};addEventListener('hf-seek',e=>{if(e.detail.time>1.5)for(;;){}});`);
// tenta ler a página de fora, o storage e a rede
const nosy = doc('<div id="box"></div><div id="t">x</div>', `const out=[];try{out.push('parent:'+parent.document.title)}catch{out.push('parent:negado')}try{localStorage.setItem('a','1');out.push('storage:aberto')}catch{out.push('storage:negado')}try{await fetch('https://example.com/');out.push('rede:aberta')}catch{out.push('rede:negada')}document.getElementById('t').textContent=out.join(' ');window.__creativeRender=()=>{};`);

(async () => {
  const p = storage.createProject({ title: 'Prévia ao vivo', resolution: '720p', fps: 30 });
  const make = async (html, extra = {}) => (await engine.create(p.id, { html, width: 640, height: 360, fps: 30, duration: 2, ...extra })).composition;

  await check('tabela de arquivos do runtime é a mesma do worker de render', () => {
    const worker = fs.readFileSync(path.join(ROOT, 'src/core/creative/creative-render-worker.js'), 'utf8');
    const inWorker = new Set([...worker.matchAll(/\['(runtime\/[\w.-]+\.js)',/g)].map(m => m[1]));
    const here = new Set([...live.runtimeFiles().keys()].filter(k => k.startsWith('runtime/')));
    here.delete('runtime/live-preview.js'); // só da prévia
    assert.deepEqual([...here].sort(), [...inWorker].sort());
    for (const f of live.runtimeFiles().values()) assert.ok(fs.existsSync(f.path), `falta ${f.path}`);
  });

  // página que faz as vezes do editor, em 127.0.0.1: a prévia vem por pXXXX.localhost (outro site para o navegador)
  const hostServer = http.createServer((req, res) => { res.setHeader('content-type', 'text/html'); res.end('<!doctype html><title>editor de teste</title><body></body>'); });
  await new Promise(r => hostServer.listen(0, '127.0.0.1', r));
  const editorHost = `127.0.0.1:${hostServer.address().port}`;
  const puppeteer = require('puppeteer-core');
  // se o navegador não abrir, o servidor de teste não pode segurar o processo
  let browser;
  try { browser = await puppeteer.launch({ executablePath: resolveBrowserPath(), headless: true, args: ['--no-first-run', '--disable-extensions', '--mute-audio'] }); }
  catch (err) { hostServer.close(); throw err; }
  const page = await browser.newPage();
  await page.goto(`http://${editorHost}/`);
  // o mesmo que o painel faz: iframe isolado + mensagens
  await page.evaluate(() => {
    window.liveLog = [];
    addEventListener('message', e => { if (e.data?.source === 'phanes-live' && e.source === window.liveFrame?.contentWindow) window.liveLog.push(e.data); });
    window.mount = url => { window.liveFrame?.remove(); window.liveLog = []; const f = document.createElement('iframe'); f.setAttribute('sandbox', 'allow-scripts'); f.style.cssText = 'width:640px;height:360px;border:0'; f.src = url; document.body.append(f); window.liveFrame = f; };
    window.send = m => window.liveFrame.contentWindow.postMessage({ source: 'phanes-host', ...m }, '*');
  });
  const mount = async url => { await page.evaluate(u => window.mount(u), url); await page.waitForFunction(() => window.liveLog.some(m => m.type === 'ready'), { timeout: 15000 }); };
  const seek = async (t, id) => { await page.evaluate((t, id) => window.send({ type: 'seek', t, id }), t, id); await page.waitForFunction(id => window.liveLog.some(m => m.type === 'frame' && m.id === id), { timeout: 8000 }, id); };
  const inner = () => page.frames().find(f => /\/composition$/.test(f.url()));

  let session;
  await check('abre por outro host, responde ao instante pedido e bate com a posição do render', async () => {
    const comp = await make(moving);
    session = await live.open(engine, p.id, comp.id);
    assert.match(session.url, /^http:\/\/p[a-f0-9]{12}\.localhost:\d+\/[a-f0-9]{48}\/composition$/, 'a prévia tem de vir por um nome de host próprio');
    await mount(session.url);
    assert.equal((await page.evaluate(() => window.liveLog.find(m => m.type === 'ready'))).contract, true);
    await seek(1, 1);
    const x1 = await inner().evaluate(() => Math.round(document.getElementById('box').getBoundingClientRect().left));
    assert.equal(x1, 250, `em 1 s a caixa está na metade do caminho (veio ${x1})`);
    await seek(0.5, 2); // voltar no tempo dá o mesmo estado: posiciona, não toca
    assert.equal(await inner().evaluate(() => Math.round(document.getElementById('box').getBoundingClientRect().left)), 125);
    assert.equal(await inner().evaluate(() => Date.now()), 500, 'o relógio da página é o tempo da composição, como no render');
  });

  await check('parâmetro trocado só na prévia aparece sem gravar na composição', async () => {
    const comp = await make(moving, { parameters: { title: 'Original' }, parameterSchema: { type: 'object', properties: { title: { type: 'string' } } } });
    const s = await live.open(engine, p.id, comp.id, { parameters: { title: 'Trocado ao vivo' } });
    assert.equal(s.parametersOverridden, true);
    await mount(s.url); await seek(0, 1);
    assert.equal(await inner().evaluate(() => document.getElementById('t').textContent), 'Trocado ao vivo');
    assert.equal(engine.get(p.id, comp.id).parameters.title, 'Original');
    assert.equal(engine.get(p.id, comp.id).sourceHash, comp.sourceHash);
  });

  await check('isolada: não lê a página de fora, não tem storage, não sai para a rede', async () => {
    const s = await live.open(engine, p.id, (await make(nosy)).id);
    await mount(s.url);
    const text = await inner().evaluate(() => document.getElementById('t').textContent);
    assert.equal(text, 'parent:negado storage:negado rede:negada');
  });

  await check('vídeo dentro da composição: vai ao instante pedido sem a espera longa do render', async () => {
    const { mediaService } = require(path.join(ROOT, 'src/core/media/media-service'));
    const imp = await mediaService.importLocalMedia(p.id, fixture('footage/mixkit-2028-1080.mp4'));
    const comp = await make('<style>html,body{margin:0;width:640px;height:360px;background:#000}video{width:100%;height:100%;object-fit:cover}</style><video muted playsinline src="asset:clip"></video><script>window.__creativeRender=()=>{}</script>', { assets: [{ id: 'clip', mediaName: imp.media?.name || imp.name }] });
    const s = await live.open(engine, p.id, comp.id);
    await mount(s.url); await seek(1, 1);
    const t0 = Date.now(); await seek(1.5, 2); const ms = Date.now() - t0;
    const v = await inner().evaluate(() => { const v = document.querySelector('video'); return { ct: v.currentTime, w: v.videoWidth }; });
    assert.ok(Math.abs(v.ct - 1.5) < 0.05 && v.w > 0, JSON.stringify(v));
    assert.ok(ms < 1200, `instante com vídeo levou ${ms} ms`);
  });

  await check('endereço só vale com o token e por nome local; sessão antiga da mesma composição morre', async () => {
    const get = (url, headers = {}) => new Promise(resolve => { const u = new URL(url); http.get({ host: '127.0.0.1', port: u.port, path: u.pathname, headers: { host: u.host, ...headers } }, r => { r.resume(); resolve(r.statusCode); }); });
    assert.equal(await get(session.url.replace(/\/[a-f0-9]{48}\//, `/${'0'.repeat(48)}/`)), 404);
    assert.equal(await get(session.url, { host: `evil.example:${new URL(session.url).port}` }), 403);
    assert.equal(await get(session.url.replace('/composition', '/runtime/../../../package.json')), 404);
    const again = await live.open(engine, p.id, session.compositionId);
    assert.equal(await get(session.url), 404, 'a sessão anterior continua servindo');
    assert.equal(await get(again.url), 200);
  });

  await check('composição que trava: a página do editor continua respondendo e percebe o silêncio', async () => {
    const s = await live.open(engine, p.id, (await make(hanging)).id);
    await mount(s.url);
    await seek(1, 1);
    await page.evaluate(() => { window.send({ type: 'seek', t: 1.8, id: 2 }); window.send({ type: 'ping', id: 99 }); window.ticks = 0; const loop = () => { window.ticks++; requestAnimationFrame(loop); }; loop(); });
    await new Promise(r => setTimeout(r, 1500));
    // se a prévia estivesse no mesmo processo, este evaluate nem voltaria e os quadros parariam
    const state = await Promise.race([page.evaluate(() => ({ ticks: window.ticks, pong: window.liveLog.some(m => m.type === 'pong' && m.id === 99), frame: window.liveLog.some(m => m.type === 'frame' && m.id === 2) })), new Promise(r => setTimeout(() => r(null), 4000))]);
    assert.ok(state, 'a página do editor congelou junto com a composição');
    assert.ok(state.ticks > 20, `a página do editor parou de desenhar (${state.ticks} quadros em 1,5 s)`);
    assert.equal(state.pong, false, 'a composição travada não deveria responder');
    assert.equal(state.frame, false);
    // tirar o iframe encerra a composição travada; abrir de novo vem por outro nome de host (processo novo) e responde
    await page.evaluate(() => window.liveFrame.remove());
    const again = await live.open(engine, p.id, s.compositionId);
    assert.notEqual(new URL(again.url).host, new URL(s.url).host);
    await mount(again.url); await seek(1, 5);
  });

  await browser.close().catch(() => {});
  hostServer.close();
  console.log(`\nverify-creative-live: ${passed} verificações ok${process.exitCode ? ' (com falhas)' : ''}`);
})().catch(err => { console.error(err); process.exitCode = 1; });
