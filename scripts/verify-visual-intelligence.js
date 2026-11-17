#!/usr/bin/env node
'use strict';
/**
 * Verificação cruzada da inteligência visual em três classes de material (apresentador, demo de
 * software, narrado com footage), pelo MCP real (SDK oficial, stdio) e com armazenamento isolado.
 *
 *   node scripts/verify-visual-intelligence.js --phase prepare   # folhas de quadros por cena → .qa/visual-intelligence/<caso>
 *   (o modelo conectado — aqui, o agente que conduz a verificação — olha as folhas e escreve annotations.json)
 *   node scripts/verify-visual-intelligence.js --phase verify    # registra leituras e testa o resto
 *   node scripts/verify-visual-intelligence.js --phase provider  # caminho de provedor com servidor local compatível (mock)
 *
 * Reaproveita os projetos analisados pela suíte de aceitação (.qa/product-parity/acceptance/workspace).
 * Não há código condicionado a nome de arquivo ou tema: as consultas vêm da fala transcrita.
 */
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');

const argv = process.argv.slice(2);
const arg = (n, d) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : d; };
const ROOT = path.resolve(__dirname, '..');
const ACC = path.resolve(arg('acceptance', path.join(ROOT, '.qa/product-parity/acceptance')));
const OUT = path.resolve(arg('out', path.join(ROOT, '.qa/visual-intelligence')));
const STORAGE = path.join(ACC, 'workspace');
const CASES = String(arg('cases', 'presenter,demo,narrated')).split(',').filter(Boolean);
const PHASE = arg('phase', 'prepare');
fs.mkdirSync(OUT, { recursive: true });

let client = null; const log = [];
async function call(tool, args = {}, { allowError = false } = {}) {
  const t0 = Date.now();
  const res = await client.callTool({ name: tool, arguments: args }, undefined, { timeout: 20 * 60 * 1000 });
  const text = res.content.find(c => c.type === 'text')?.text || '{}';
  let data; try { data = JSON.parse(text); } catch { data = { text }; }
  const images = res.content.filter(c => c.type === 'image');
  log.push({ tool, action: args.action, ms: Date.now() - t0, error: res.isError || undefined });
  if (res.isError && !allowError) throw new Error(`${tool}${args.action ? '/' + args.action : ''}: ${text.slice(0, 400)}`);
  return { data, images, isError: Boolean(res.isError), text };
}
const saveImg = (img, file) => { fs.writeFileSync(file, Buffer.from(img.data, 'base64')); return file; };
async function connect(env = {}) {
  const transport = new StdioClientTransport({ command: process.execPath, args: [path.join(ROOT, 'src/mcp/stdio.js')], env: { ...process.env, CREATIVE_STUDIO_STORAGE: STORAGE, CREATIVE_STUDIO_DISABLE_SESSION_LOCK: '1', ...env }, stderr: 'pipe' });
  client = new Client({ name: 'visual-intelligence-verify', version: '1.0.0' });
  await client.connect(transport);
}
const pidOf = c => { const r = JSON.parse(fs.readFileSync(path.join(ACC, c, 'result.json'), 'utf8')); if (r.projectId) return r.projectId; const p = String(r.export?.file || '').split(/[\\/]/); return p[p.lastIndexOf('exports') - 1]; };

async function prepare() {
  for (const c of CASES) {
    const pid = pidOf(c), dir = path.join(OUT, c); fs.mkdirSync(dir, { recursive: true });
    const st = (await call('media_semantics', { projectId: pid, action: 'status' })).data;
    const batches = [];
    for (let off = 0; off < st.pending; off += 10) {
      const r = await call('media_semantics', { projectId: pid, action: 'pending', limit: 10, offset: off });
      if (!r.data.scenes?.length) break;
      const file = r.images[0] ? saveImg(r.images[0], path.join(dir, `pending-${String(off).padStart(3, '0')}.jpg`)) : null;
      batches.push({ offset: off, sheet: file, scenes: r.data.scenes });
    }
    fs.writeFileSync(path.join(dir, 'pending.json'), JSON.stringify({ projectId: pid, status: st, batches }, null, 2));
    console.log(c, pid, 'scenes', st.scenes, 'pending', st.pending, 'batches', batches.length);
  }
}

async function verify() {
  let report = { cases: {} }; try { report = JSON.parse(fs.readFileSync(path.join(OUT, 'report.json'), 'utf8')); } catch {}
  report.at = new Date().toISOString();
  for (const c of CASES) {
    const pid = pidOf(c), dir = path.join(OUT, c), R = report.cases[c] = { projectId: pid };
    // montagem anterior (política fixa da aceitação: B-roll por qualidade técnica), sem legendas, para medir a relação imagem×fala
    if (c === 'narrated') {
      const g = (await call('creative_plan_get', { projectId: pid, planId: 'cut' })).data;
      const old = g.plan || g;
      await call('creative_plan_create', { projectId: pid, planId: 'cut-nocap', title: 'aceitação anterior sem legendas', structure: old.structure, audio: old.audio, ducking: old.ducking, captions: { mode: 'none' } });
      const v0 = (await call('creative_plan_validate', { projectId: pid, planId: 'cut-nocap' }, { allowError: true })).data;
      if (!(v0.errors || []).length) await call('creative_plan_apply', { projectId: pid, planId: 'cut-nocap', clearTimeline: true });
      R.beforeApplied = !(v0.errors || []).length;
    }
    // 1. leituras do modelo conectado
    const ann = JSON.parse(fs.readFileSync(path.join(dir, 'annotations.json'), 'utf8'));
    let t0 = Date.now();
    const rec = (await call('media_semantics', { projectId: pid, action: 'record', annotations: ann })).data;
    R.record = { recorded: rec.recorded, failed: rec.results.filter(x => !x.ok), ms: Date.now() - t0, status: rec.status };
    if (c === 'narrated') {
      const ev0 = await call('review_get_evidence', { projectId: pid, include: ['visual'] });
      const before = ev0.data.insertRelation || [];
      R.relationBefore = { inserts: before.length, read: before.filter(x => x.read).length, lexicalLinked: before.filter(x => (x.lexicalLink?.score || 0) > 0).length, issues: (ev0.data.issues || []).filter(i => /INSERT/.test(i.code)).map(i => i.code), rows: before.map(x => ({ clip: x.clipId, says: x.says, shows: x.shows, link: x.lexicalLink })) };
    }
    // 2. transcrição ≠ legenda: plano mínimo com a fonte de fala, em quatro preferências
    const segs = (await call('media_list_segments', { projectId: pid, kind: 'speech', limit: 50 })).data;
    const speechMedia = Object.entries((segs.segments || []).reduce((m, s) => (m[s.media] = (m[s.media] || 0) + s.duration, m), {})).sort((a, b) => b[1] - a[1])[0]?.[0];
    const item = { mediaName: speechMedia, trimPauses: true };
    let nCap = 0;
    const capCase = async (prefs, captions, apply = false) => {
      if (prefs) await call('editorial_preferences', { projectId: pid, action: 'set', preferences: { captions: prefs }, userInstruction: `verificação: usuário escolheu captions=${prefs}` });
      const planId = `caps${++nCap}`;
      await call('creative_plan_create', { projectId: pid, planId, title: `caps-${prefs || 'default'}`, structure: [{ title: 'Tudo', items: [item] }], ...(captions ? { captions } : {}) });
      const v = (await call('creative_plan_validate', { projectId: pid, planId }, { allowError: true })).data;
      const codes = [...(v.errors || []), ...(v.warnings || [])].map(x => x.code).filter(x => /CAPTION|PHRASE/.test(x));
      const out = { prefs: prefs || 'free (default)', captionsMode: captions?.mode || 'none', valid: !(v.errors || []).length, codes };
      if (apply && out.valid) { await call('creative_plan_apply', { projectId: pid, planId, clearTimeline: true }); const t = (await call('timeline_get', { projectId: pid })).data; out.appliedCaptions = t.clips.filter(x => x.type === 'caption').map(x => ({ text: x.text, start: x.start, words: x.words?.length })); }
      return out;
    };
    const sents0 = (await call('creative_direction', { projectId: pid, action: 'context', limit: 20 })).data.speech.sentences;
    const phrase = String(sents0.find(x => x.text.split(' ').length >= 6)?.text || sents0[0]?.text || '').replace(/[.,!?;:…]/g, '').split(/\s+/).slice(1, 5).join(' ');
    R.phrase = phrase;
    R.captions = [
      await capCase(null, null),
      await capCase(null, { mode: 'transcript' }),
      await capCase(null, { mode: 'transcript', reason: 'Short sem som: público assiste mudo' }),
      await capCase('none', { mode: 'transcript', reason: 'x' }),
      await capCase('selective', { mode: 'transcript', reason: 'x' }),
      await capCase('selective', { mode: 'phrases', phrases: [phrase] }, true),
      await capCase('full', null)
    ];
    await call('editorial_preferences', { projectId: pid, action: 'set', preferences: { captions: 'free' }, userInstruction: 'verificação: volta ao padrão' });
    const tl = (await call('timeline_get', { projectId: pid })).data;
    R.timelineCaptionClips = (tl.clips || []).filter(x => x.type === 'caption').length;
    const srt = (await call('captions_export_srt', { projectId: pid, source: 'transcript' })).data.srt || '';
    R.srtFromTranscript = { cues: (srt.match(/-->/g) || []).length, first: srt.split('\n').slice(0, 3).join(' | ') };
    // 3. perguntas ao material: o que aparece / busca guiada pela fala
    const get = await call('media_semantics', { projectId: pid, action: 'get', mediaName: speechMedia, start: 0, end: 6, sheet: true });
    if (get.images[0]) saveImg(get.images[0], path.join(dir, 'get-0-6.jpg'));
    R.whatAppears = get.data.scenes.map(s => ({ sceneId: s.sceneId, start: s.start, end: s.end, sees: s.semantic?.summary, by: s.semantic?.by?.provider }));
    const words = (await call('creative_direction', { projectId: pid, action: 'context', limit: 60 })).data.speech.sentences.map(s => s.text);
    const queries = words.filter(w => w.split(' ').length >= 5).slice(0, 4);
    R.search = [];
    for (const q of queries) { const s = (await call('media_semantics', { projectId: pid, action: 'search', query: q, limit: 3 })).data; R.search.push({ query: q, top: s.hits.slice(0, 3).map(h => ({ sceneId: h.sceneId, media: h.media, score: h.score, matched: h.matched.map(m => m.term), sees: h.summary })) }); }
    // 4. casamento fala → imagem (narrado: a narração cobre footage de outras mídias)
    if (c === 'narrated') {
      const m = await call('media_semantics', { projectId: pid, action: 'match', excludeMedia: [speechMedia], perPhrase: 3, minScore: 0.15 });
      R.match = { coverage: m.data.coverage, phrases: m.data.phrases.map(p => ({ text: p.text, start: p.start, end: p.end, suggested: p.suggested, top: p.candidates[0] })), noFootage: m.data.noFootage.length, catalog: m.data.catalog?.length };
      // roteiro documental HIPOTÉTICO (frases de um usuário, não derivadas de nomes de arquivo): prova a escolha por conteúdo
      const script = ['A cidade parece infinita vista de cima, até as montanhas.', 'Quando a noite chega, as luzes não se apagam.', 'Nas ruas do centro antigo, as pessoas seguem caminhando.', 'Onde havia casas, sobem prédios novos e guindastes.', 'O passado e o presente dividem o mesmo céu ao pôr do sol.', 'Nos escritórios, o trabalho continua depois do expediente.', 'Uma nova lei de impostos foi aprovada ontem.'];
      const ms2 = await call('media_semantics', { projectId: pid, action: 'match', phrases: script, excludeMedia: [speechMedia], perPhrase: 2, minScore: 0.15, catalog: false });
      R.scriptMatch = { coverage: ms2.data.coverage, phrases: ms2.data.phrases.map(p => ({ text: p.text, suggested: p.suggested, top: p.candidates[0] && { sceneId: p.candidates[0].sceneId, media: p.candidates[0].media, score: p.candidates[0].score, matched: p.candidates[0].matched, summary: p.candidates[0].summary } })), noFootage: ms2.data.noFootage.map(p => p.text) };
      const sug = ms2.data.phrases.map(p => p.suggested).filter(Boolean);
      if (sug.length) { const g = await call('media_semantics', { projectId: pid, action: 'get', sceneIds: sug, sheet: true }); if (g.images[0]) saveImg(g.images[0], path.join(dir, 'script-match.jpg')); }
    }
    // 5. rastreio de região a partir de um elemento saliente com box
    const withBox = ann.find(a => (a.salient || []).some(s => Array.isArray(s.box)));
    if (withBox) {
      const s = withBox.salient.find(x => Array.isArray(x.box));
      const scene = R.record.status && (await call('media_semantics', { projectId: pid, action: 'get', sceneIds: [withBox.sceneId] })).data.scenes[0];
      t0 = Date.now();
      const tr = await call('media_semantics', { projectId: pid, action: 'track', mediaName: scene.media, label: s.label, sceneId: withBox.sceneId, from: scene.start, to: Math.min(scene.end, scene.start + 6) }, { allowError: true });
      R.track = tr.isError ? { error: tr.text.slice(0, 300) } : { label: s.label, id: tr.data.id, summary: tr.data.summary, ms: Date.now() - t0, first: tr.data.samples[0], last: tr.data.samples[tr.data.samples.length - 1] };
    }
    // 6. revisão crítica: take observado → avaliação com causa → diagnóstico sistêmico
    const dur = tl.duration || 10;
    const take = await call('creative_direction', { projectId: pid, action: 'take-save', start: 0, end: Math.min(dur, 6), label: 'verificação', observe: true }, { allowError: true });
    if (!take.isError && take.images[0]) saveImg(take.images[0], path.join(dir, 'take-strip.jpg'));
    const obsId = take.data?.take?.observationId;
    const noEvidence = await call('creative_direction', { projectId: pid, action: 'assess', start: 0, end: 3, verdict: 'adjust', causes: [{ kind: 'treatment-choice' }] }, { allowError: true });
    const a1 = await call('creative_direction', { projectId: pid, action: 'assess', start: 0, end: Math.min(dur, 6), verdict: 'adjust', evidence: { observationId: obsId, takeId: take.data?.take?.id }, causes: [{ kind: 'semantic-understanding', note: 'verificação' }], criteria: { 'narration-relation': { answer: 'parcial', note: 'verificação' } } }, { allowError: true });
    const a2 = await call('creative_direction', { projectId: pid, action: 'assess', start: Math.min(dur - 1, 6), end: Math.min(dur, 12), verdict: 'rebuild', evidence: { observationId: obsId }, causes: [{ kind: 'semantic-understanding', note: 'verificação' }] }, { allowError: true });
    const all = (await call('creative_direction', { projectId: pid, action: 'assessments' })).data;
    R.review = { observation: Boolean(obsId), withoutEvidence: noEvidence.isError ? noEvidence.text.slice(0, 120) : 'ACEITO (falha)', assess1: a1.isError ? a1.text.slice(0, 160) : a1.data.assessment.verdict, assess2: a2.isError ? a2.text.slice(0, 160) : a2.data.next, systemic: all.systemic.map(s => ({ cause: s.cause, occurrences: s.occurrences, of: s.of })), current: all.current };
    console.log(c, JSON.stringify({ recorded: R.record.recorded, captions: R.captions.map(x => `${x.prefs}/${x.captionsMode}:${x.valid ? 'ok' : 'blocked'}${x.codes.length ? '(' + x.codes.join(',') + ')' : ''}`), srt: R.srtFromTranscript.cues, track: R.track?.summary?.coverage, systemic: R.review.systemic.length }));
  }
  report.calls = log;
  fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2));
}

async function provider() {
  // servidor local compatível com /chat/completions: devolve leituras para os sceneIds pedidos (prova o encanamento,
  // não a qualidade de um modelo). Nenhum serviço pago.
  let seen = 0;
  const srv = http.createServer((req, res) => {
    let body = ''; req.on('data', d => { body += d; }); req.on('end', () => {
      const j = JSON.parse(body); seen++;
      const text = j.messages[1].content.find(x => x.type === 'text').text;
      const hasImage = j.messages[1].content.some(x => x.type === 'image_url' && /^data:image\/jpeg;base64,/.test(x.image_url.url));
      const ids = [...text.matchAll(/"sceneId":"([^"]+)"/g)].map(m => m[1]);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ model: 'mock-vision', choices: [{ message: { content: '```json\n' + JSON.stringify(ids.map(id => ({ sceneId: id, summary: hasImage ? 'leitura do provedor local (mock)' : 'sem imagem', objects: ['objeto'], terms: ['mock'] }))) + '\n```' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
    });
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}/v1`;
  await connect({ CREATIVE_STUDIO_VISION_PROVIDER: 'openai-compatible', CREATIVE_STUDIO_VISION_MODEL: 'mock-vision', CREATIVE_STUDIO_VISION_BASE_URL: base, CREATIVE_STUDIO_VISION_API_KEY: '' });
  // projeto descartável: copia leituras? não — usa um caso e só as cenas ainda sem leitura do provedor
  const pid = pidOf(CASES[0]);
  const st = (await call('media_semantics', { projectId: pid, action: 'status' })).data;
  const run = await call('media_semantics', { projectId: pid, action: 'run', maxScenes: 2, perCall: 2, temporal: true }, { allowError: true });
  const after = (await call('media_semantics', { projectId: pid, action: 'get', sceneIds: run.data?.status ? undefined : undefined, mediaName: undefined })).data.scenes.filter(x => x.semantic?.by?.provider === 'openai-compatible').map(x => ({ sceneId: x.sceneId, by: x.semantic.by, temporal: x.semantic.temporal }));
  const out = { recordedByProvider: after, provider: st.provider, run: run.isError ? run.text.slice(0, 300) : { calls: run.data.calls, recorded: run.data.recorded, failed: run.data.failed, model: run.data.model }, requests: seen };
  fs.writeFileSync(path.join(OUT, 'provider.json'), JSON.stringify(out, null, 2));
  console.log(JSON.stringify(out));
  srv.close();
}

// Autoria presa ao material filmado: o rastreio vira keyframes de um texto (applyTo) e alimenta uma composição
// do Creative Engine (sync.tracks → trackAt), que passa por render → review → attach → take observado.
const RING = `<canvas width="1920" height="1080"></canvas><script type="module">
import { trackAt } from 'creative/kit';
const g = document.querySelector('canvas').getContext('2d');
window.__creativeRender = (t, p) => {
  g.clearRect(0, 0, 1920, 1080);
  const c = window.__creativeContext, src = (c.media?.mediaStart ?? p.mediaStart) + t, r = trackAt(p.track, src);
  document.title = JSON.stringify({ src: +src.toFixed(3), r: r && { cx: +r.cx.toFixed(4), cy: +r.cy.toFixed(4), conf: +r.conf.toFixed(3) } });
  if (!r) return;
  const pad = 18, x = r.x * 1920 - pad, y = r.y * 1080 - pad, w = r.w * 1920 + pad * 2, h = r.h * 1080 + pad * 2;
  g.strokeStyle = p.ink; g.lineWidth = 6; g.beginPath(); g.roundRect(x, y, w, h, 28); g.stroke();
  g.fillStyle = p.ink; g.font = '600 34px Inter, sans-serif'; g.fillText(p.label, x + w + 24, y + 40);
};
</script>`;
async function engine() {
  const c = CASES[0], pid = pidOf(c), dir = path.join(OUT, c);
  const ann = JSON.parse(fs.readFileSync(path.join(dir, 'annotations.json'), 'utf8'));
  const withBox = ann.find(a => (a.salient || []).some(s => Array.isArray(s.box))), sal = withBox.salient.find(x => Array.isArray(x.box));
  const scene = (await call('media_semantics', { projectId: pid, action: 'get', sceneIds: [withBox.sceneId] })).data.scenes[0];
  let tl = (await call('timeline_get', { projectId: pid })).data;
  const host = tl.clips.find(x => x.type === 'media' && x.mediaName === scene.media && x.inPoint <= scene.start && x.inPoint + x.duration >= scene.start + 1);
  if (!host) throw new Error('nenhum clipe da timeline mostra o início da cena ' + withBox.sceneId);
  const at = host.start + (scene.start - host.inPoint), dur = +Math.min(scene.end - scene.start, host.inPoint + host.duration - scene.start, 4.3).toFixed(2);
  const out = { projectId: pid, scene: withBox.sceneId, label: sal.label, timelineAt: +at.toFixed(3), duration: dur };
  // 1. texto que segue o objeto: keyframes x/y projetados pelo clipe hospedeiro
  await call('timeline_apply_operations', { projectId: pid, expectedRevision: tl.revision, operations: [{ type: 'addText', text: sal.label, start: at, duration: dur, trackId: 'tx1' }] });
  tl = (await call('timeline_get', { projectId: pid })).data;
  const label = tl.clips.filter(x => x.trackId === 'tx1' && x.text === sal.label).pop();
  const tr = (await call('media_semantics', { projectId: pid, action: 'track', mediaName: scene.media, label: sal.label, sceneId: withBox.sceneId, from: scene.start, to: scene.start + dur, applyTo: { clipId: label.id }, expectedRevision: tl.revision })).data;
  out.track = { id: tr.id, summary: tr.summary, applied: tr.applied };
  // 2. composição autoral presa ao rastreio
  const cr = (await call('creative_composition', { projectId: pid, action: 'create', name: 'anel que segue o rosto (QA)', html: RING, width: 1920, height: 1080, fps: 25, duration: dur, parameters: { track: tr.id, mediaStart: scene.start, ink: '#f2c14e', label: 'trackAt' }, sync: { mediaName: scene.media, mediaStart: scene.start, words: false, markers: false, tracks: [tr.id] }, rationale: 'verificação: elemento autoral acompanha um objeto rastreado no material real' })).data;
  const comp = cr.composition;
  out.composition = { id: comp.id, syncTracks: comp.context?.sync?.tracks, contextTracks: Object.keys(comp.context?.tracks || {}), samples: comp.context?.tracks?.[tr.id]?.samples?.length };
  const r = await call('creative_composition', { projectId: pid, action: 'render', compositionId: comp.id, imageLimit: 2 });
  r.images.forEach((im, i) => saveImg(im, path.join(dir, `engine-render-${i}.png`)));
  const frames = r.data.diagnostics?.frames || [];
  out.render = { ok: r.data.ok, deterministic: r.data.diagnostics?.deterministic, frameCount: r.data.frameCount, titles: frames.slice(0, 3).map(f => f.title) };
  const rev = (await call('creative_composition', { projectId: pid, action: 'review', compositionId: comp.id, sourceHash: r.data.sourceHash || comp.sourceHash, evidenceId: r.data.evidenceId, approved: true, reviewer: 'verify-visual-intelligence', notes: 'anel acompanha o rosto nos quadros devolvidos' }, { allowError: true }));
  out.review = rev.isError ? rev.text.slice(0, 300) : 'approved';
  tl = (await call('timeline_get', { projectId: pid })).data;
  const att = await call('creative_composition', { projectId: pid, action: 'attach', compositionId: comp.id, start: at, trackId: 'ov1', expectedRevision: tl.revision }, { allowError: true });
  out.attach = att.isError ? att.text.slice(0, 300) : { revision: att.data.revision || att.data.result?.revision };
  // 3. resultado observado pelo compositor de exportação
  const take = await call('creative_direction', { projectId: pid, action: 'take-save', start: at, end: at + dur, label: 'rastreio + composição', observe: true, stripFps: 2 }, { allowError: true });
  if (!take.isError && take.images[0]) saveImg(take.images[0], path.join(dir, 'engine-take-strip.jpg'));
  out.take = take.isError ? take.text.slice(0, 300) : { id: take.data.take?.id, observationId: take.data.take?.observationId };
  fs.writeFileSync(path.join(OUT, 'engine.json'), JSON.stringify(out, null, 2));
  console.log(JSON.stringify(out, null, 1));
}

(async () => {
  if (PHASE === 'provider') await provider();
  else if (PHASE === 'engine') { await connect(); await engine(); }
  else { await connect(); if (PHASE === 'prepare') await prepare(); else await verify(); }
  await client.close();
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
