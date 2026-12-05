'use strict';
// Headless browser automation of the real editor module, REST and MCP dispatcher. No computer use.
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict'), { spawn } = require('node:child_process');
const puppeteer = require('puppeteer-core');
const ROOT = path.resolve(__dirname, '../..'), OUT = path.join(ROOT, '.qa/voice-quality/ui');
const source = fs.readdirSync(path.join(ROOT, '.qa/voice-quality')).filter(n => n.startsWith('directed-') && fs.existsSync(path.join(ROOT, '.qa/voice-quality', n, 'validation.json'))).sort().at(-1);
assert(source, 'Run the directed validation first');
const fixture = path.join(ROOT, '.qa/voice-quality', source), runDir = path.join(OUT, String(Date.now())); fs.mkdirSync(runDir, { recursive: true });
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
const errors = [], requests = [];
const delay = ms => new Promise(r => setTimeout(r, ms));
async function main() {
  server = spawn(process.execPath, ['server.js'], { cwd: ROOT, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const log = fs.createWriteStream(path.join(runDir, 'server.log')); server.stdout.pipe(log); server.stderr.pipe(log);
  for (let i = 0; i < 100; i++) { try { if ((await fetch(base + '/api/voice?project=' + projectId)).ok) break; } catch {} await delay(200); }
  browser = await puppeteer.launch({ executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe', headless: true, pipe: true, args: ['--disable-extensions', '--disable-background-networking', '--autoplay-policy=no-user-gesture-required'] });
  const page = await browser.newPage(); await page.setViewport({ width: 1160, height: 1000 }); page.setDefaultTimeout(15000);
  page.on('pageerror', e => errors.push(e.message));
  page.on('request', req => { if (req.url().endsWith('/api/voice') && req.method() === 'POST') requests.push(JSON.parse(req.postData())); });
  await page.goto(base + '/editor/js/voices.js');
  await page.setContent('<!doctype html><html lang="pt-BR"><head><link rel="stylesheet" href="/editor/editor.css"></head><body style="display:block;overflow:auto;padding:20px"><main style="max-width:740px;margin:auto"></main></body></html>');
  await page.evaluate(async pid => { const store = await import('/editor/js/store.js'); store.state.projectId = pid; await store.reloadTimeline(); await store.refreshMedias(); const voices = await import('/editor/js/voices.js'); document.querySelector('main').append(voices.voicesTab()); }, projectId);
  await page.waitForFunction(() => document.body.innerText.includes('Idioma de geração'));
  assert(await page.evaluate(() => document.body.innerText.includes('Português brasileiro') && document.body.innerText.includes('nativo: Inglês')));
  const click = label => page.evaluate(label => { const b = [...document.querySelectorAll('button')].find(b => b.textContent.trim() === label && !b.disabled); if (!b) throw new Error('Button missing: ' + label); b.click(); }, label);
  const close = () => page.evaluate(() => document.querySelector('.modal header button')?.click());
  // Exercise editable VoiceDesign starters and the actual language/model controls.
  await page.evaluate(() => { const s = [...document.querySelectorAll('label')].find(l => l.textContent.startsWith('Checkpoint')).querySelector('select'); s.value = '1.7B-VoiceDesign'; s.dispatchEvent(new Event('change')); });
  assert(await page.evaluate(() => document.body.innerText.includes('Começar com uma descrição brasileira')));
  await page.evaluate(() => { const s = [...document.querySelectorAll('label')].find(l => l.textContent.startsWith('Começar com')).querySelector('select'); s.value = 'tutorial'; s.dispatchEvent(new Event('change')); });
  assert(await page.evaluate(() => [...document.querySelectorAll('textarea')].some(t => t.value.includes('didático'))));
  await page.evaluate(() => { const s = [...document.querySelectorAll('label')].find(l => l.textContent.startsWith('Checkpoint')).querySelector('select'); s.value = '0.6B-CustomVoice'; s.dispatchEvent(new Event('change')); });
  // Select two fixture generations and verify the playback-only gains on real audio elements.
  await page.evaluate(() => { const cards = [...document.querySelectorAll('[data-narration]')].filter(c => c.querySelector('audio') && c.textContent.includes('completed')); cards.slice(0, 2).forEach(c => c.querySelector('input[type=checkbox]').click()); });
  await click('Comparar selecionadas'); await page.waitForSelector('.modal audio');
  const gains = await page.$$eval('.modal audio', audios => audios.map(a => a.volume)); assert.equal(gains.length, 2); assert(gains.every(v => v > 0 && v <= 1)); await close();
  await click('Avaliar após ouvir'); await page.waitForSelector('.modal select');
  await page.evaluate(() => { for (const s of document.querySelectorAll('.modal select')) { s.value = '4'; s.dispatchEvent(new Event('change')); } const notes = document.querySelector('.modal textarea'); notes.value = 'QA fixture only: browser control validation'; const check = [...document.querySelectorAll('.modal label')].find(l => l.textContent.includes('Ouvi esta')); check.querySelector('input').click(); });
  await click('Salvar avaliação'); await page.waitForFunction(() => !document.querySelector('.modal'));
  if (await page.evaluate(() => document.body.innerText.includes('Desfavoritar configuração'))) { await click('Desfavoritar configuração'); await page.waitForFunction(() => !document.body.innerText.includes('Desfavoritar configuração')); }
  await click('Favoritar configuração'); await page.waitForFunction(() => document.body.innerText.includes('Desfavoritar configuração'));
  // Hide is reversible and does not delete WAVs; show hidden to restore it.
  const hiddenId = await page.$eval('[data-narration]', c => c.dataset.narration); await click('Ocultar do histórico');
  await page.waitForFunction(id => !document.querySelector(`[data-narration="${id}"]`), {}, hiddenId);
  await page.evaluate(() => [...document.querySelectorAll('label')].find(l => l.textContent.includes('Mostrar ocultos')).querySelector('input').click());
  await click('Restaurar histórico');
  await page.waitForFunction(id => !!document.querySelector(`[data-narration="${id}"]`), {}, hiddenId);
  await click('Excluir permanentemente'); await page.waitForSelector('.modal'); assert(await page.evaluate(() => /recuperável/.test(document.querySelector('.modal').innerText)));
  await click('Confirmar operação'); await page.waitForFunction(() => !document.querySelector('.modal')); await page.waitForFunction(id => !document.querySelector(`[data-narration="${id}"]`), {}, uiId);
  await page.evaluate(() => [...document.querySelectorAll('summary')].find(s => s.textContent === 'Áudios e armazenamento').click());
  assert(await page.evaluate(() => document.body.innerText.includes('cache removível:') && document.body.innerText.includes('Limpar prévias antigas')));
  await page.screenshot({ path: path.join(runDir, 'voice-studio.png'), fullPage: true });
  assert.equal(errors.length, 0, JSON.stringify(errors)); assert(requests.some(r => r.action === 'compare')); assert(requests.some(r => r.action === 'evaluate')); assert(requests.some(r => r.action === 'cleanup-plan')); assert(!requests.some(r => r.action === 'install'));
  const report = { ok: true, browser: 'Headless Chrome via Puppeteer; real editor module + REST/MCP, no native computer use', runDir, projectId, controls: ['PT-BR/native metadata', 'VoiceDesign editable starter', 'comparison playback gains', 'six personal rating fields', 'favorite', 'history hide/restore', 'cleanup dry-run/confirmation', 'storage display'], nativeTauriWindowTested: false, deletionEngine: 'covered in directed test', fixtureAudio: true, errors, actions: [...new Set(requests.map(r => r.action))] };
  fs.writeFileSync(path.join(OUT, 'ui-validation.json'), JSON.stringify(report, null, 2)); console.log(JSON.stringify(report));
}
main().catch(async e => { if (browser) { const p = (await browser.pages()).at(-1); fs.writeFileSync(path.join(runDir, 'failure.txt'), await p.evaluate(() => document.body.innerText).catch(() => 'unavailable')); await p.screenshot({ path: path.join(runDir, 'failure.png'), fullPage: true }).catch(() => {}); } console.error(e); process.exitCode = 1; }).finally(async () => { await browser?.close(); if (server) server.kill(); });
