'use strict';
// Tela de vozes no navegador: o módulo real do editor (voices.js) com REST e MCP de verdade, em Chrome headless (nada
// aparece na tela). Cobre o que a tela oferece sem modelo instalado: modelo, idioma e voz; voz descrita a partir de um
// exemplo; favoritar; comparar no mesmo volume; avaliar só depois de ouvir; ocultar e mostrar de novo; excluir com plano
// e confirmação; limpar prévias parando no plano; armazenamento e motores. Nada é instalado.
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict'), { spawn } = require('node:child_process');
const puppeteer = require('puppeteer-core');
const qa = require('./lib/qa');
const ROOT = path.resolve(__dirname, '../..'), runDir = qa.outDir('voice-quality-ui'), OUT = runDir;
// estado de partida: uma rodada do verify-voice-quality (sem modelo real). --from <pasta dela>, ou roda aqui dentro
const fixture = qa.argValue('from') ? path.resolve(qa.argValue('from')) : path.join(runDir, 'directed');
if (!qa.argValue('from')) qa.prepareWith('verify-voice-quality.js', ['--out', fixture]);
assert(fs.existsSync(path.join(fixture, 'validation.json')), `Sem validation.json do verify-voice-quality em ${fixture}`);
for (const dir of ['appdata', 'workspace', 'optional']) fs.cpSync(path.join(fixture, dir), path.join(runDir, dir), { recursive: true });
// Rebind copied trusted paths, and keep only this disposable UI root in its catalog.
const settingsPath = path.join(runDir, 'appdata/config/desktop-settings.json');
if (fs.existsSync(settingsPath)) { const s = JSON.parse(fs.readFileSync(settingsPath)); for (const k of ['projectsDir', 'assetsDir', 'exportsDir']) if (s[k]) s[k] = s[k].replaceAll(fixture, runDir); fs.writeFileSync(settingsPath, JSON.stringify(s)); }
const libraryFile = path.join(runDir, 'optional/voices/library/catalog.json'), lib = JSON.parse(fs.readFileSync(libraryFile)); lib.roots = [path.join(runDir, 'workspace/projects')]; fs.writeFileSync(libraryFile, JSON.stringify(lib));
const env = { ...process.env, PORT: '4191', CREATIVE_STUDIO_APPDATA_DIR: path.join(runDir, 'appdata'), CREATIVE_STUDIO_STORAGE: path.join(runDir, 'workspace'), CREATIVE_STUDIO_LEGACY_WORKSPACE: path.join(runDir, 'no-legacy'), CREATIVE_STUDIO_TTS_HOME: path.join(runDir, 'optional') };
const stateFile = path.join(runDir, 'workspace/db/studio-state.json'), state = JSON.parse(fs.readFileSync(stateFile)), projectId = state.projects.find(p => p.title === 'QA Voice audio lifecycle').id;
// One unused disposable generation makes the editor's actual delete confirmation testable.
const projectBase = path.join(runDir, 'workspace/projects', projectId), narrationDir = path.join(projectBase, 'analysis/narrations');
const template = fs.readdirSync(narrationDir).filter(n => n.endsWith('.json')).map(n => JSON.parse(fs.readFileSync(path.join(narrationDir, n)))).find(n => n.status === 'completed');
const uiId = 'tts-ui-delete-fixture', uiSeg = 'seg-ui-fixture', uiRecord = { ...template, id: uiId, title: 'UI unused deletion fixture', createdAt: new Date().toISOString(), segments: [{ ...template.segments[0], id: uiSeg, result: { ...template.segments[0].result, mediaName: `tts-${uiId}-${uiSeg}.wav` } }], mediaName: `tts-${uiId}-narration.wav` }; delete uiRecord.personal;
const indexFile = path.join(projectBase, 'analysis/media-index.json'), index = JSON.parse(fs.readFileSync(indexFile));
for (const [from, to] of [[template.mediaName, uiRecord.mediaName], [template.segments[0].result.mediaName, uiRecord.segments[0].result.mediaName]]) { fs.copyFileSync(path.join(projectBase, 'raw', from), path.join(projectBase, 'raw', to)); index[to] = { ...index[from], name: to, syntheticVoice: { provider: 'qwen3-tts', synthetic: true, narrationId: uiId, modelId: '0.6B-CustomVoice' } }; }
fs.writeFileSync(indexFile, JSON.stringify(index)); fs.writeFileSync(path.join(narrationDir, uiId + '.json'), JSON.stringify(uiRecord));
const base = 'http://127.0.0.1:4191'; let server, browser;
const errors = [], requests = [], responses = {};
const delay = ms => new Promise(r => setTimeout(r, ms));
const steps = [];
async function step(name, fn) { await fn(); steps.push(name); console.log(`ok  ${name}`); }

async function main() {
  server = spawn(process.execPath, ['server.js'], { cwd: ROOT, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const log = fs.createWriteStream(path.join(runDir, 'server.log')); server.stdout.pipe(log); server.stderr.pipe(log);
  let voice;
  for (let i = 0; i < 100 && !voice; i++) { try { const r = await fetch(`${base}/api/voice?project=${projectId}`); if (r.ok) voice = await r.json(); } catch {} if (!voice) await delay(200); }
  assert(voice, 'o servidor não respondeu /api/voice');
  const done = voice.narrations.filter(n => n.status === 'completed' && !n.hiddenAt && n.id !== uiId);
  assert(done.length >= 2, `o estado de partida precisa de duas narrações prontas (tem ${done.length})`);
  const design = voice.models.find(m => m.mode === 'design'), starter = voice.designStarters?.[0];
  assert(design && starter, 'o catálogo tem um modelo de voz descrita e exemplos para começar');

  browser = await puppeteer.launch({ executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe', headless: true, pipe: true, args: ['--disable-extensions', '--disable-background-networking', '--autoplay-policy=no-user-gesture-required'] });
  const page = await browser.newPage(); await page.setViewport({ width: 1160, height: 1000 }); page.setDefaultTimeout(15000);
  page.on('pageerror', e => errors.push(e.message));
  page.on('request', req => { if (req.url().endsWith('/api/voice') && req.method() === 'POST') requests.push(JSON.parse(req.postData())); });
  page.on('response', async res => { if (!res.url().endsWith('/api/voice') || res.request().method() !== 'POST') return; const { action } = JSON.parse(res.request().postData()); try { responses[action] = { status: res.status(), body: await res.json() }; } catch {} });
  await page.goto(base + '/editor/js/voices.js');
  // #toasts recebe os avisos de erro dos botões (o run() da tela mostra o erro como toast)
  await page.setContent('<!doctype html><html lang="pt-BR"><head><link rel="stylesheet" href="/editor/tokens.css"><link rel="stylesheet" href="/editor/editor.css"></head><body style="display:block;overflow:auto;padding:20px"><main style="max-width:740px;margin:auto"></main><div id="toasts"></div></body></html>');
  await page.evaluate(async pid => { const store = await import('/editor/js/store.js'); store.state.projectId = pid; await store.reloadTimeline(); await store.refreshMedias(); const voices = await import('/editor/js/voices.js'); document.querySelector('main').append(voices.voicesTab()); }, projectId);

  // ajudantes pelos rótulos que a pessoa vê
  const fieldOptions = label => page.evaluate(label => { const f = [...document.querySelectorAll('.voice-studio label.pn-field')].find(l => l.querySelector(':scope > span')?.textContent === label); return f ? [...f.querySelectorAll('option')].map(o => ({ value: o.value, text: o.textContent, selected: o.selected })) : null; }, label);
  const setField = (label, value) => page.evaluate(({ label, value }) => { const f = [...document.querySelectorAll('.voice-studio label.pn-field')].find(l => l.querySelector(':scope > span')?.textContent === label); if (!f) throw new Error('Campo ausente: ' + label); const s = f.querySelector('select'); s.value = value; if (s.value !== value) throw new Error(`Opção ${value} ausente em ${label}`); s.dispatchEvent(new Event('change')); }, { label, value });
  const waitField = label => page.waitForFunction(label => [...document.querySelectorAll('.voice-studio label.pn-field')].some(l => l.querySelector(':scope > span')?.textContent === label), {}, label);
  const click = (label, scope = 'body') => page.evaluate(({ label, scope }) => { const b = [...document.querySelector(scope).querySelectorAll('button')].find(b => b.textContent.trim() === label && !b.disabled); if (!b) throw new Error('Botão ausente: ' + label); b.click(); }, { label, scope });
  const menu = async (narrationId, label) => {
    await page.evaluate(id => { const b = document.querySelector(`[data-narration="${id}"] button[aria-label="Mais ações"]`); if (!b) throw new Error('Sem menu na narração ' + id); b.click(); }, narrationId);
    await page.waitForSelector('.menu');
    await page.evaluate(label => { const b = [...document.querySelectorAll('.menu button')].find(b => b.textContent.trim() === label); if (!b || b.disabled) throw new Error('Item de menu ausente: ' + label); b.click(); }, label);
  };
  const toasts = () => page.$$eval('#toasts .toast.err', els => els.map(e => e.textContent));
  const noModal = () => page.waitForFunction(() => !document.querySelector('.modal'));

  await step('gerador: modelo, idioma em português do Brasil e vozes prontas com o idioma nativo', async () => {
    await waitField('Modelo');
    const text = await page.evaluate(() => document.querySelector('.voice-studio').innerText);
    assert(text.includes('Nova narração') && text.includes('Narrações'));
    const language = await fieldOptions('Idioma');
    assert(language?.find(o => o.selected)?.text === 'Português do Brasil', `idioma: ${JSON.stringify(language?.find(o => o.selected))}`);
    const voices = await fieldOptions('Voz');
    assert(voices?.length && voices.some(o => o.text.includes('nativo:')), 'as vozes prontas dizem o idioma nativo');
  });

  const model = (await fieldOptions('Modelo')).find(o => o.selected).value;
  await step('voz descrita: escolher um exemplo preenche a descrição, que continua editável', async () => {
    await setField('Modelo', design.id);
    await waitField('Começar de um exemplo');
    await setField('Começar de um exemplo', starter.id);
    await page.waitForFunction(text => [...document.querySelectorAll('.voice-studio textarea')].some(t => t.value === text), {}, starter.instructions);
    await setField('Modelo', model); await waitField('Voz');
  });

  await step('favoritar a voz pronta e desfazer', async () => {
    const label = () => page.evaluate(() => [...document.querySelectorAll('.voice-studio button')].map(b => b.textContent.trim()).find(t => t === '☆ Favoritar' || t === '★ Favorita'));
    const before = await label(); assert(before, 'botão de favoritar ausente');
    const after = before === '☆ Favoritar' ? '★ Favorita' : '☆ Favoritar';
    await click(before); await page.waitForFunction(t => [...document.querySelectorAll('.voice-studio button')].some(b => b.textContent.trim() === t), {}, after);
    await click(after); await page.waitForFunction(t => [...document.querySelectorAll('.voice-studio button')].some(b => b.textContent.trim() === t), {}, before);
    assert.equal(requests.filter(r => r.action === 'favorite').length, 2);
  });

  await step('comparar duas narrações no mesmo volume', async () => {
    for (const n of done.slice(0, 2)) { await page.evaluate(id => document.querySelector(`[data-narration="${id}"] input[type=checkbox]`).click(), n.id); await page.waitForSelector(`[data-narration="${n.id}"].is-active`); }
    await click('Comparar (2)');
    await page.waitForFunction(() => document.querySelector('.modal')?.innerText.includes('Comparar vozes') && document.querySelectorAll('.modal .mini-player').length === 2);
    const r = responses.compare?.body; assert(r, 'sem resposta do compare');
    assert.equal(r.samples.length, 2); assert(Number.isFinite(r.targetLufs)); assert(r.samples.every(s => s.playbackGain > 0 && s.playbackGain <= 1), JSON.stringify(r.samples.map(s => s.playbackGain)));
    await page.evaluate(() => document.querySelector('.modal header button').click()); await noModal();
    for (const n of done.slice(0, 2)) { await page.evaluate(id => document.querySelector(`[data-narration="${id}"] input[type=checkbox]`).click(), n.id); await page.waitForSelector(`[data-narration="${n.id}"]:not(.is-active)`); }
  });

  await step('avaliar: recusa sem ouvir; com "ouvi" grava as seis notas', async () => {
    await menu(done[0].id, 'Avaliar esta voz');
    await page.waitForFunction(() => document.querySelectorAll('.modal select').length === 6);
    await page.evaluate(() => { for (const s of document.querySelectorAll('.modal select')) { s.value = '4'; s.dispatchEvent(new Event('change')); } document.querySelector('.modal textarea').value = 'QA: só controle da tela, sem julgamento de qualidade'; });
    const before = (await toasts()).length;
    await click('Salvar avaliação', '.modal');
    await page.waitForFunction(n => document.querySelectorAll('#toasts .toast.err').length > n, {}, before);
    assert((await toasts()).at(-1).includes('ouviu'), 'a tela pede para ouvir antes de avaliar');
    assert(!requests.some(r => r.action === 'evaluate'), 'avaliou sem ouvir');
    await page.evaluate(() => [...document.querySelectorAll('.modal label.pn-check')].find(l => l.textContent.includes('Ouvi a amostra')).querySelector('input').click());
    await click('Salvar avaliação', '.modal'); await noModal();
    const sent = requests.find(r => r.action === 'evaluate');
    assert(sent?.listened === true && Object.keys(sent.scores).length === 6 && Object.values(sent.scores).every(v => v === 4), JSON.stringify(sent));
    assert(responses.evaluate?.status === 200, JSON.stringify(responses.evaluate));
  });

  await step('ocultar da lista e mostrar de novo, sem apagar', async () => {
    const id = done[1].id;
    await menu(id, 'Ocultar da lista'); await page.waitForFunction(id => !document.querySelector(`[data-narration="${id}"]`), {}, id);
    await page.evaluate(() => [...document.querySelectorAll('.voice-studio label.pn-check')].find(l => l.textContent.startsWith('Ocultas (')).querySelector('input').click());
    await page.waitForSelector(`[data-narration="${id}"].is-muted`);
    await menu(id, 'Mostrar na lista'); await page.waitForSelector(`[data-narration="${id}"]:not(.is-muted)`);
    const now = await (await fetch(`${base}/api/voice?project=${projectId}`)).json();
    assert(now.narrations.find(n => n.id === id && !n.hiddenAt), 'a narração voltou para a lista');
  });

  await step('excluir para sempre: plano com o espaço recuperável, confirmação e a narração sai', async () => {
    await menu(uiId, 'Excluir para sempre');
    await page.waitForFunction(() => document.querySelector('.modal')?.innerText.includes('Excluir áudios'));
    assert(await page.evaluate(() => /recuperável/.test(document.querySelector('.modal').innerText)));
    await click('Confirmar operação', '.modal'); await noModal();
    await page.waitForFunction(id => !document.querySelector(`[data-narration="${id}"]`), {}, uiId);
    assert(responses.cleanup?.status === 200 && responses.cleanup.body.removed.length >= 1, JSON.stringify(responses.cleanup));
    const now = await (await fetch(`${base}/api/voice?project=${projectId}`)).json();
    assert(!now.narrations.some(n => n.id === uiId), 'a narração excluída não volta');
  });

  await step('armazenamento: limpar prévias mostra o plano e cancelar não apaga', async () => {
    await page.evaluate(() => [...document.querySelectorAll('.voice-studio summary')].find(s => s.textContent === 'Armazenamento').click());
    await page.waitForFunction(() => document.querySelector('.voice-studio').innerText.includes('Cache (dá para limpar)'));
    const cleanups = requests.filter(r => r.action === 'cleanup').length;
    await click('Limpar prévias sem uso'); await page.waitForSelector('.modal');
    assert(requests.some(r => r.action === 'cleanup-plan' && r.previewsOnly === true));
    await click('Cancelar', '.modal'); await noModal();
    // o botão volta a ficar ativo quando a tela termina de recarregar
    await page.waitForFunction(() => [...document.querySelectorAll('.voice-studio button')].some(b => b.textContent.trim() === 'Limpar prévias sem uso' && !b.disabled));
    assert.equal(requests.filter(r => r.action === 'cleanup').length, cleanups, 'cancelar não pode apagar');
  });

  await step('motores e modelos listados, nada instalado', async () => {
    await page.evaluate(() => [...document.querySelectorAll('.voice-studio summary')].find(s => s.textContent === 'Motores e modelos').click());
    await page.waitForSelector('[data-voice-engine] [data-voice-model]');
    const engines = await page.$$eval('[data-voice-engine]', els => els.map(e => e.dataset.voiceEngine));
    for (const p of voice.providers || [{ id: 'qwen3-tts' }]) assert(engines.includes(p.id), `motor ${p.id} fora da lista`);
  });

  await page.screenshot({ path: path.join(runDir, 'voice-studio.png'), fullPage: true });
  const errorToasts = (await toasts()).filter(t => !t.includes('ouviu'));
  assert.equal(errors.length, 0, JSON.stringify(errors)); assert.deepEqual(errorToasts, [], 'erros mostrados na tela');
  const forbidden = ['install', 'setup-runtime', 'remove', 'remove-runtime', 'generate'];
  assert(!requests.some(r => forbidden.includes(r.action)), `ação que não deveria: ${requests.filter(r => forbidden.includes(r.action)).map(r => r.action)}`);
  const report = { ok: true, browser: 'Chrome headless via Puppeteer; módulo real do editor + REST/MCP', runDir, projectId, steps, nativeTauriWindowTested: false, fixtureAudio: true, errors, actions: [...new Set(requests.map(r => r.action))] };
  fs.writeFileSync(path.join(OUT, 'ui-validation.json'), JSON.stringify(report, null, 2)); console.log(`\n${steps.length} etapas da tela de vozes ok`);
}
main().catch(async e => { if (browser) { const p = (await browser.pages()).at(-1); fs.writeFileSync(path.join(runDir, 'failure.txt'), await p.evaluate(() => document.body.innerText).catch(() => 'unavailable')); await p.screenshot({ path: path.join(runDir, 'failure.png'), fullPage: true }).catch(() => {}); } console.error(e); process.exitCode = 1; }).finally(async () => { await browser?.close(); if (server) server.kill(); });
