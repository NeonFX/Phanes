#!/usr/bin/env node
'use strict';
/**
 * Verificação de dependências (Motores › Verificar, "Verificar de novo", diagnóstico) fora da thread do servidor.
 *   - a completa roda numa worker: a thread principal não para (timer de 20 ms nunca atrasa 300 ms) e o manifesto
 *     é o mesmo do caminho antigo, todo nesta thread (CREATIVE_STUDIO_DEPS_INLINE), fora datas e espaço livre;
 *   - dois pedidos da completa ao mesmo tempo viram uma execução só;
 *   - um componente: na worker, sem parar a thread, e entra no manifesto guardado; modelos Whisper ficam na thread
 *     principal (o andamento do download fica na memória dela);
 *   - componente desconhecido: 404, sem abrir worker nem refazer a descoberta;
 *   - o diagnóstico só pede o Whisper quando falta o Whisper (as vozes opcionais não baixadas viravam esse aviso).
 * Roda a descoberta de verdade (FFmpeg, Python… desta máquina) com pasta de dados temporária.
 */
const path = require('node:path');
const assert = require('node:assert/strict');
const { makeTempDir } = require('./lib/temp-dir');

const OUT = makeTempDir('cs-depcheck-');
process.env.CREATIVE_STUDIO_APPDATA_DIR = path.join(OUT, 'appdata');
process.env.CREATIVE_STUDIO_STORAGE = path.join(OUT, 'workspace');
process.env.CREATIVE_STUDIO_LEGACY_WORKSPACE = path.join(OUT, 'legacy');
process.env.CREATIVE_STUDIO_DISABLE_SESSION_LOCK = '1';
delete process.env.CREATIVE_STUDIO_DEPS_INLINE;

const { dependencyManager: deps } = require('../../src/core/dependency-manager');

let passed = 0;
const check = async (name, fn) => { await fn(); passed++; console.log(`  ok  ${name}`); };

// Pior atraso de um timer de 20 ms enquanto `work` roda: mede se a thread principal parou.
async function worstLag(work) {
  let worst = 0, last = performance.now();
  const timer = setInterval(() => { const now = performance.now(); worst = Math.max(worst, now - last - 20); last = now; }, 20);
  try { return { result: await work(), worst }; } finally { clearInterval(timer); worst = Math.max(worst, performance.now() - last - 20); }
}
// Datas e espaço livre mudam entre duas execuções; o resto tem de ser igual.
const stable = manifest => manifest.map(({ lastVerifiedAt, ...m }) => ({ ...m, details: String(m.details).replace(/\([\d.,]+ [KMGT]?B livres\)/, '(… livres)') }));

(async () => {
  let worker;
  await check('completa na worker: a thread principal não para', async () => {
    const { result, worst } = await worstLag(() => deps.verifyAll({ quick: false }));
    worker = result;
    assert.equal(result.manifest.length, 13, '13 componentes');
    assert.ok(worst < 300, `pior atraso ${Math.round(worst)} ms`);
    assert.equal(deps.lastManifest, result.manifest, 'manifesto guardado');
  });

  await check('mesmo manifesto do caminho antigo, todo na thread principal', async () => {
    process.env.CREATIVE_STUDIO_DEPS_INLINE = '1';
    try {
      const inline = await deps.verifyAll({ quick: false });
      assert.deepEqual(stable(worker.manifest), stable(inline.manifest));
    } finally { delete process.env.CREATIVE_STUDIO_DEPS_INLINE; }
  });

  await check('dois pedidos da completa ao mesmo tempo viram um só', async () => {
    const [a, b] = await Promise.all([deps.verifyAll({ quick: false }), deps.verifyAll({ quick: false })]);
    assert.equal(a, b);
  });

  await check('um componente na worker entra no manifesto guardado', async () => {
    const { result, worst } = await worstLag(() => deps.verifyComponent('ffprobe'));
    assert.equal(result.component.id, 'ffprobe');
    assert.ok(worst < 300, `pior atraso ${Math.round(worst)} ms`);
    assert.equal(result.manifest.find(m => m.id === 'ffprobe'), result.component);
    assert.deepEqual(stable([result.component]), stable(worker.manifest.filter(m => m.id === 'ffprobe')));
  });

  await check('modelos Whisper checados na thread principal', async () => {
    const res = await deps.verifyComponent('whisper_models');
    assert.equal(res.component.id, 'whisper_models');
    assert.ok(!deps._workers || deps._workers.size === 0, 'nenhuma worker aberta');
  });

  await check('componente desconhecido: 404 sem abrir worker', async () => {
    await assert.rejects(deps.verifyComponent('nao_existe'), e => e.statusCode === 404 && e.code === 'UNKNOWN_COMPONENT');
    assert.ok(!deps._workers || deps._workers.size === 0);
  });

  await check('diagnóstico: voz opcional não baixada não vira "Baixe o modelo Whisper"', async () => {
    const item = (id, status, optional = false) => ({ id, name: id, status, optional, details: `${id} ${status}` });
    const manifest = [item('whisper_models', 'available_compatible'), item('qwen3_tts', 'requires_download', true),
      item('chatterbox_tts', 'requires_download', true), item('python_runtime', 'failed')];
    deps.verifyAll = async () => ({ ok: true, manifest, summary: deps._buildSummary(manifest), lastCheckedAt: new Date().toISOString() });
    try {
      const recs = (await deps.runFullDiagnostics()).diagnostics.recommendations;
      assert.deepEqual(recs.map(r => r.componentId), ['python_runtime']);
      manifest[0] = item('whisper_models', 'requires_download');
      const again = (await deps.runFullDiagnostics()).diagnostics.recommendations;
      assert.deepEqual(again.map(r => r.componentId), ['whisper_models', 'python_runtime']);
      assert.match(again[0].message, /Whisper "small"/);
    } finally { delete deps.verifyAll; }
  });

  console.log(`verify-dependency-check: ${passed} verificações OK`);
})().catch(err => { console.error(err); process.exitCode = 1; });
