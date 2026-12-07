'use strict';
// Real editor -> REST -> MCP -> service -> verified cached Base result; no native computer use.
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto'), assert = require('node:assert/strict'), { spawn } = require('node:child_process');
const puppeteer = require('puppeteer-core');
const qa = require('./lib/qa');
const ROOT = path.resolve(__dirname, '../..'), OUT = qa.outDir('clone-ui');
// parte de uma rodada do verify-qwen-base-clone (modelo Base instalado e perfil "Minha voz"): --from <pasta dela>, ou roda aqui dentro
const BASE = qa.argValue('from') ? path.resolve(qa.argValue('from')) : path.join(OUT, 'base-clone');
if (!qa.argValue('from')) qa.prepareWith('verify-qwen-base-clone.js', ['--out', BASE]);
const real = JSON.parse(fs.readFileSync(path.join(BASE, 'validation.json'))), projectId = real.projectId;
fs.cpSync(path.join(BASE, 'workspace'), path.join(OUT, 'workspace'), { recursive: true });
const ttsHome = path.join(process.env.LOCALAPPDATA, 'CreativeStudio/optional/qwen3-tts');
const env = { ...process.env, PORT: '4192', CREATIVE_STUDIO_TTS_HOME: ttsHome, CREATIVE_STUDIO_STORAGE: path.join(OUT, 'workspace'), CREATIVE_STUDIO_APPDATA_DIR: path.join(OUT, 'appdata'), CREATIVE_STUDIO_LEGACY_WORKSPACE: path.join(OUT, 'empty') }; Object.assign(process.env, env);
const sha = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const referenceFile = path.join(ttsHome, 'voices', real.profileId + '.wav'), profileFile = path.join(ttsHome, 'voices', real.profileId + '.json'), baseline = [sha(referenceFile), sha(profileFile)];
const base = 'http://127.0.0.1:4192', delay = ms => new Promise(r => setTimeout(r, ms));
let browser, server, createdProfile;
const requests = [], errors = [];
async function post(body) { const r = await fetch(base + '/api/voice', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); const data = await r.json(); if (!r.ok) throw Error(data.error || 'Request failed'); return data; }
async function main() {
  const { mediaService } = require('../../src/core/media/media-service');
  await mediaService.importLocalMedia(projectId, qa.fixture('speech/fast-pt-BR.wav'), { targetName: 'qa-synthetic-reference.wav' });
  server = spawn(process.execPath, ['server.js'], { cwd: ROOT, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }); const log = fs.createWriteStream(path.join(OUT, 'server.log')); server.stdout.pipe(log); server.stderr.pipe(log);
  for (let i = 0; i < 100; i++) { try { if ((await fetch(base + '/api/voice?project=' + projectId)).ok) break; } catch {} await delay(200); }
  browser = await puppeteer.launch({ executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe', headless: true, pipe: true, args: ['--disable-extensions', '--disable-background-networking'] });
  const page = await browser.newPage(); await page.setViewport({ width: 1160, height: 1000 }); page.setDefaultTimeout(20000); page.on('pageerror', e => errors.push(e.message));
  await page.goto(base + '/editor/js/voices.js'); await page.setContent('<!doctype html><html lang="pt-BR"><head><link rel="stylesheet" href="/editor/editor.css"></head><body style="display:block;overflow:auto;padding:20px"><main style="max-width:740px;margin:auto"></main></body></html>');
  await page.evaluate(async pid => { const store = await import('/editor/js/store.js'); store.state.projectId = pid; await store.reloadTimeline(); await store.refreshMedias(); const v = await import('/editor/js/voices.js'); document.querySelector('main').append(v.voicesTab()); }, projectId);
  await page.waitForFunction(() => document.body.innerText.includes('Idioma de geração'));
  const choose = (label, value) => page.evaluate(({ label, value }) => { const element = [...document.querySelectorAll('label')].find(l => l.textContent.startsWith(label)).querySelector('select'); element.value = value; element.dispatchEvent(new Event('change', { bubbles: true })); }, { label, value });
  const fill = (label, value) => page.evaluate(({ label, value }) => { const element = [...document.querySelectorAll('label')].find(l => l.textContent.startsWith(label)).querySelector('input, textarea'); element.value = value; element.dispatchEvent(new Event('input', { bubbles: true })); }, { label, value });
  const click = async label => { await page.waitForFunction(label => [...document.querySelectorAll('button')].some(b => b.textContent.trim() === label && !b.disabled), {}, label); return page.evaluate(label => { const b = [...document.querySelectorAll('button')].find(b => b.textContent.trim() === label && !b.disabled); if (!b) throw Error('Button missing: ' + label); b.click(); }, label); };
  await choose('Checkpoint', '1.7B-Base'); await choose('Referência autorizada', real.profileId); await choose('Modo de clonagem', 'icl'); await fill('Texto da narração', real.newPhrase); await fill('Seed (opcional)', '151126');
  let held = null, holdGenerate = true, downloadFixture = false, runtimeFixture = false;
  await page.setRequestInterception(true);
  page.on('request', async req => {
    try {
      if (req.url().endsWith('/api/voice') && req.method() === 'POST') {
        const a = JSON.parse(req.postData()); requests.push({ action: a.action, tool: a.tool, modelId: a.modelId, voiceId: a.voiceId, cloneMode: a.cloneMode, hasSpeaker: Object.hasOwn(a, 'speaker') });
        if (a.action === 'generate' && holdGenerate) { held = req; return; }
      }
      if (req.url().includes('/api/voice?') && (downloadFixture || runtimeFixture)) {
        const payload = await (await fetch(req.url())).json();
        payload.installation = runtimeFixture ? { kind: 'runtime-install', status: 'running', progress: 37, step: 'QA fixture: instalação do runtime' } : { kind: 'model-install', status: 'running', bytes: 5000000, totalBytes: 10000000, progress: 99, file: 'QA byte-count fixture' };
        await req.respond({ status: 200, contentType: 'application/json', body: JSON.stringify(payload) }); return;
      }
      await req.continue();
    } catch (e) { errors.push(e.message); }
  });
  await click('Gerar narração'); await page.waitForFunction(() => document.body.innerText.includes('Submetendo narração'));
  for (let i = 0; i < 100 && !held; i++) await delay(20); assert(held, 'Generate request must be visible');
  const submitted = JSON.parse(held.postData()); assert.equal(submitted.modelId, '1.7B-Base'); assert.equal(submitted.voiceId, real.profileId); assert.equal(submitted.cloneMode, 'icl'); assert(!Object.hasOwn(submitted, 'speaker'));
  const response = page.waitForResponse(r => r.request() === held); holdGenerate = false; await held.continue(); const submittedResult = await (await response).json(); const jobId = submittedResult.job.id;
  await page.waitForFunction(id => document.querySelector(`[data-narration="${id}"]`)?.textContent.includes('parâmetros verificados'), {}, jobId);
  const status = await post({ tool: 'voice_narration', action: 'status', projectId, narrationId: jobId }); assert(status.narration.identity.verified); assert.equal(status.narration.identity.voiceName, 'Minha voz'); assert(status.narration.segments[0].result.cached); assert.equal(status.narration.segments[0].result.usage.jobId, jobId);
  assert(!await page.$eval(`[data-narration="${jobId}"]`, c => c.textContent.includes('Ryan')));
  await page.evaluate(async () => { const p = document.querySelector('.voice-studio'); p.remove(); const v = await import('/editor/js/voices.js'); document.querySelector('main').append(v.voicesTab()); });
  await page.waitForFunction(id => document.body.innerText.includes(id) && document.body.innerText.includes('1/1 segmentos prontos'), {}, jobId);
  downloadFixture = true; await click('Atualizar'); await page.waitForFunction(() => document.body.innerText.includes('5.00 MB / 10.00 MB (50%)')); assert(!await page.evaluate(() => document.body.innerText.includes('99%')));
  await page.evaluate(async () => { document.querySelector('.voice-studio').remove(); const v = await import('/editor/js/voices.js'); document.querySelector('main').append(v.voicesTab()); }); await page.waitForFunction(() => document.body.innerText.includes('(50%)'));
  downloadFixture = false; runtimeFixture = true; await click('Atualizar'); await page.waitForFunction(() => document.body.innerText.includes('QA fixture: instalação do runtime')); assert(!await page.evaluate(() => document.body.innerText.includes('37%'))); runtimeFixture = false; await click('Atualizar');
  // Create and then remove only our own synthetic profile. Never rewrite the user's reference.
  await page.evaluate(() => [...document.querySelectorAll('summary')].find(s => s.textContent === 'Salvar perfil de voz').click());
  await choose('Modo de clonagem', 'x-vector'); await choose('Áudio de referência importado', 'qa-synthetic-reference.wav'); await fill('Nome do perfil', 'QA descartável · seleção automática');
  await page.evaluate(() => [...document.querySelectorAll('label')].find(l => l.textContent.includes('Esta voz é minha')).querySelector('input').click());
  const savedResponse = page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith('/api/voice') && JSON.parse(r.request().postData()).action === 'save'); await click('Salvar perfil reutilizável'); const saved = await (await savedResponse).json(); createdProfile = saved.voice.id; assert.notEqual(createdProfile, real.profileId); assert.equal(saved.voice.cloneMode, 'x-vector'); assert(!saved.voice.speaker);
  await page.waitForFunction(id => [...document.querySelectorAll('label')].find(l => l.textContent.startsWith('Referência autorizada')).querySelector('select').value === id, {}, createdProfile);
  await choose('Referência autorizada', real.profileId); await choose('Modo de clonagem', 'icl');
  await post({ tool: 'voice_library', action: 'delete', voiceId: createdProfile }); createdProfile = null;
  await page.evaluate(() => { const s = [...document.querySelectorAll('summary')].find(s => s.textContent === 'Salvar perfil de voz'); if (s.parentElement.open) s.click(); });
  await page.screenshot({ path: path.join(OUT, 'clone-history.png'), fullPage: true }); assert.equal(errors.length, 0, JSON.stringify(errors)); assert.deepEqual([sha(referenceFile), sha(profileFile)], baseline);
  const report = { ok: true, browser: 'Chrome headless / Puppeteer; no computer use or native Tauri UI automation', projectId, jobId, actualCachedBaseThroughUiRestMcp: true, correctProfileAndModeWithoutSpeaker: true, historyUsesVerifiedProfileName: true, submitAndCompletionVisible: true, progressRetainedAfterTabChange: true, profileSavedAndAutoSelected: true, downloadProgressByteFixtureOnly: true, runtimeUsesPhaseWithoutInventedPercent: true, noNewDownloads: true, protectedProfileUnchanged: true, errors, requests, artifactDir: OUT };
  fs.writeFileSync(path.join(OUT, 'ui-validation.json'), JSON.stringify(report, null, 2)); console.log(JSON.stringify({ ok: true, projectId, jobId, profileSavedAndAutoSelected: true, noComputerUse: true }));
}
main().catch(e => { console.error(e.message); process.exitCode = 1; }).finally(async () => { if (createdProfile) await post({ tool: 'voice_library', action: 'delete', voiceId: createdProfile }).catch(() => {}); await browser?.close(); server?.kill(); });
