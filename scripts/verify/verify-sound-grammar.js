#!/usr/bin/env node
'use strict';
/**
 * Verificação rápida (sem render, sem ffmpeg) da camada Tier S do MCP:
 * beats de composição (declarados/medidos), gramática sonora por formato, orçamentos, prompts e instruções.
 * Usa armazenamento temporário: nada toca projetos reais.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-sound-grammar-'));
// a pasta temporária some também quando a verificação falha (antes só sumia no sucesso e as sobras se acumulavam em %TEMP%); --keep preserva
process.on('exit', () => { if (!process.argv.includes('--keep')) try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {} });
process.env.CREATIVE_STUDIO_STORAGE = path.join(TMP, 'storage');
process.env.CREATIVE_STUDIO_APPDATA_DIR = path.join(TMP, 'appdata');
process.env.CREATIVE_STUDIO_DISABLE_SESSION_LOCK = '1';
const ROOT = path.resolve(__dirname, '../..');
const req = p => require(path.join(ROOT, p));

let n = 0;
const ok = (name, fn) => { fn(); n++; console.log(`ok ${n} - ${name}`); };

const ce = req('src/core/creative/composition-events.js');
ok('beats declarados: sinônimos, limites e validação', () => {
  const ev = ce.normalizeDeclared([{ t: 1.2, kind: 'impact', strength: 2 }, { t: 0.4, kind: 'whoosh' }, { t: 2, kind: 'riser', label: 'x'.repeat(90) }], 3);
  assert.deepEqual(ev.map(e => e.kind), ['pass', 'hit', 'build']);
  assert.equal(ev[1].strength, 1);
  assert.equal(ev[2].label.length, 60);
  assert.throws(() => ce.normalizeDeclared([{ t: 5, kind: 'land' }], 3), /fora da composição/);
  assert.throws(() => ce.normalizeDeclared([{ t: 1, kind: 'explode' }], 3), /desconhecido/);
});

ok('beats medidos: pop pequeno, entrada sustentada e troca de tela', () => {
  const nF = 90, cells = 18;
  const Dc = Array.from({ length: cells }, () => new Float32Array(nF));
  const D = new Float32Array(nF), C = new Float32Array(nF);
  Dc[0][20] = 0.15;                                                     // elemento pequeno surge num quadro
  for (const c of [6, 7, 8, 9]) for (let f = 40; f <= 50; f++) Dc[c][f] = 0.05 + 0.04 * Math.sin(Math.PI * (f - 40) / 10); // movimento que entra
  for (let c = 0; c < cells; c++) Dc[c][70] = 0.3;                      // troca da tela inteira
  C[70] = 0.8;
  for (let f = 0; f < nF; f++) { let s = 0; for (let c = 0; c < cells; c++) s += Dc[c][f]; D[f] = s / cells; }
  const ev = ce.eventsFromCurve({ D, C, Dc, n: nF }, 3);
  const at = t => ev.find(e => Math.abs(e.t - t) < 0.05);
  assert.equal(at(20 / 30)?.kind, 'card-in');
  assert.equal(at(45 / 30)?.kind, 'reveal');
  assert.equal(at(70 / 30)?.kind, 'swap');
  assert.ok(at(70 / 30).strength > at(20 / 30).strength, 'troca da tela inteira é mais forte que o pop');
});

const sd = req('src/core/audio/sound-design-service.js');
ok('collectEvents: beats internos respeitam inPoint/velocidade; sem beats, um reveal', () => {
  const tl = { duration: 10, tracks: [], clips: [{ id: 'c1', type: 'composition', compositionId: 'k', trackId: 'ov1', start: 2, duration: 3, inPoint: 1, speed: 1, label: 'cena' }] };
  const resolver = () => ({ declared: [{ t: 0.5, kind: 'land', strength: 0.6 }, { t: 1.5, kind: 'hit', strength: 0.9 }, { t: 3.9, kind: 'pass', strength: 0.5 }], measured: [{ t: 2.5, kind: 'card-in', strength: 0.7 }] });
  const ev = sd.collectEvents(tl, { compositionEvents: resolver });
  assert.deepEqual(ev.map(e => [e.t, e.kind]), [[2.5, 'hit'], [4.9, 'pass']]);
  const sup = sd.collectEvents(tl, { compositionEvents: resolver, supplement: true });
  assert.ok(sup.some(e => e.t === 3.5 && e.kind === 'card-in' && e.origin === 'measured'), 'medidos completam os declarados nos formatos densos');
  const none = sd.collectEvents(tl);
  assert.deepEqual(none.map(e => [e.t, e.kind]), [[2.05, 'reveal']]);
});

ok('formatos: perfis completos e inferência pela cobertura de inserts', () => {
  for (const m of ['natural', 'dynamic', 'explainer', 'motion', 'short', 'ad', 'cinematic']) {
    const P = sd.MODE_BUDGET[m];
    assert.ok(P && P.insertPerMinute >= P.perMinute && P.minSpacing > 0, m);
  }
  assert.ok(sd.MODE_BUDGET.ad.insertPerMinute >= 40, 'anúncio: ~1 efeito por beat');
  const S = sd.soundDesignService;
  const mk = (dur, ins) => ({ duration: dur, tracks: [], clips: [{ id: 'v', trackId: 'v1', start: 0, duration: dur }, { id: 'k', compositionId: 'k', type: 'composition', trackId: 'ov1', start: 0, duration: ins }] });
  assert.equal(S.inferMode(mk(20, 18)), 'ad');
  assert.equal(S.inferMode(mk(300, 280)), 'motion');
  assert.equal(S.inferMode(mk(600, 120)), 'explainer');
  assert.equal(S.inferMode(mk(600, 10)), 'dynamic');
  for (const k of ce.KINDS) assert.ok(sd.EVENT_MAP[k], `EVENT_MAP cobre ${k}`);
});

ok('MCP: instruções do servidor, guia, prompts sem tools antigas', () => {
  const { SERVER_INSTRUCTIONS, TIER_S_GUIDE } = req('src/mcp/guide.js');
  for (const s of ['sound_design', 'studio action=guide', 'audio action=balance', 'qa action=export']) assert.ok(SERVER_INSTRUCTIONS.includes(s), s);
  assert.ok(SERVER_INSTRUCTIONS.length < 4500, 'instruções curtas o bastante para todo cliente');
  assert.ok(/Gramática|gramática/.test(TIER_S_GUIDE) && TIER_S_GUIDE.includes('action=events'));
  assert.ok(fs.readFileSync(path.join(ROOT, 'src/mcp/server.js'), 'utf8').includes('instructions: SERVER_INSTRUCTIONS'));
  assert.ok(fs.readFileSync(path.join(ROOT, 'src/mcp/resources/index.js'), 'utf8').includes("'studio://guide/tier-s'"));
  const prompts = req('src/mcp/prompts/index.js');
  assert.ok(prompts.PROMPT_DEFINITIONS.some(p => p.name === 'tier-s-production'));
  for (const p of prompts.PROMPT_DEFINITIONS.filter(x => x.name !== 'contextual-selection-edit')) {
    const text = prompts.getPromptByName(p.name, { projectId: 'p', format: 'short' }).messages[0].content.text;
    assert.ok(!/motion_create_composition|motion_attach_to_timeline|audio_configure_ducking|cinematic-title/.test(text), `${p.name} sem tools antigas`);
    assert.ok(text.includes('sound_design'), `${p.name} pede som`);
  }
});

ok('MCP: schemas expõem audit/formatos e beats de composição', () => {
  const { TOOL_DEFINITIONS } = req('src/mcp/tools/index.js');
  const s = TOOL_DEFINITIONS.find(t => t.name === 'sound_design').inputSchema.properties;
  assert.ok(s.action.enum.includes('audit'));
  assert.deepEqual(s.mode.enum, ['natural', 'dynamic', 'explainer', 'motion', 'short', 'ad', 'cinematic']);
  for (const k of ['music', 'musicUnderDb', 'risers', 'dropouts']) assert.ok(s[k], k);
  const c = TOOL_DEFINITIONS.find(t => t.name === 'creative_composition').inputSchema.properties;
  assert.ok(c.action.enum.includes('events') && c.events && c.soundEvents);
});

ok('loudness: alvo padrão único de −14 LUFS', () => {
  assert.equal(req('src/core/audio/audio-levels.js').DEFAULT_MASTER_LUFS, -14);
  for (const f of ['src/core/export/frame-exporter.js', 'src/core/export/render-service.js']) assert.ok(!/loudnorm=I=-16|: -16;/.test(fs.readFileSync(path.join(ROOT, f), 'utf8')), f);
});

fs.rmSync(TMP, { recursive: true, force: true });
console.log(`\n${n} verificações de gramática sonora e orientação MCP: OK`);
