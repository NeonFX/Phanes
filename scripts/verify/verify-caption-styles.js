#!/usr/bin/env node
'use strict';
/**
 * Estilos de legenda: os 13 estilos (3 deles dos visuais de corte: cap-viral, cap-boxed, cap-clean) entram pelo gerador (addCaptions stylePreset) e pelo "aplicar a todas"
 * (styleAllCaptions preset), que troca o visual inteiro sem herdar caixa/contorno do anterior. Cada estilo
 * renderiza no exportador com palavra ativa; no cap-boxed a palavra falada ganha a caixa colorida (modo "box"); com
 * QA_SHEET=<pasta> grava um PNG por estilo para conferir a olho.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');

const OUT = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-capstyles-'));
process.env.CREATIVE_STUDIO_STORAGE = path.join(OUT, 'workspace');
process.env.CREATIVE_STUDIO_APPDATA_DIR = path.join(OUT, 'appdata');
process.env.CREATIVE_STUDIO_LEGACY_WORKSPACE = path.join(OUT, 'empty-legacy');
process.env.CREATIVE_STUDIO_AUTO_VERSIONS = '0';
const ROOT = path.resolve(__dirname, '../..');
const { storage, timelineEngine: te } = require(path.join(ROOT, 'src/core'));
const compositor = require(path.join(ROOT, 'src/engine/compositor'));
const { renderStill } = require(path.join(ROOT, 'src/core/export/frame-exporter'));

let passed = 0;
const check = async (name, fn) => { await fn(); passed++; console.log(`  ok  ${name}`); };
const words = [{ w: 'Isso', t: 0, d: 0.4 }, { w: 'muda', t: 0.4, d: 0.4 }, { w: 'tudo', t: 0.8, d: 0.5, e: true }, { w: 'hoje', t: 1.3, d: 0.5 }];

(async () => {
  try {
    const pid = storage.createProject({ title: 'QA legendas', format: '16:9', resolution: '720p', fps: 30 }).id;
    const ops = list => te.applyOperations(pid, list, { client: 'teste' });
    const caps = () => te.getTimeline(pid).clips.filter(c => c.type === 'caption');
    ops([{ type: 'addText', clipId: 'bg', text: ' ', start: 0, duration: 4, trackId: 'tx1', style: { bgColor: '#2b3a55', bgOpacity: 0 } }]);

    await check('13 estilos de legenda, 10 só de legenda', () => {
      assert.equal(compositor.CAPTION_PRESETS.length, 13);
      assert.equal(compositor.CAPTION_PRESETS.filter(k => compositor.TEXT_PRESETS[k].caption).length, 10);
      for (const k of ['cap-viral', 'cap-boxed', 'cap-clean']) assert.ok(compositor.CAPTION_PRESETS.includes(k), k);
    });

    await check('gerador com cap-pop: palavra a palavra, caixa alta, escala do projeto', () => {
      ops([{ type: 'addCaptions', replaceExisting: true, stylePreset: 'cap-pop', captions: [{ id: 'c1', text: 'Isso muda tudo hoje', start: 0, duration: 2, words }] }]);
      const s = caps()[0].style;
      assert.equal(s.preset, 'cap-pop');
      assert.equal(s.kinetic.mode, 'pop');
      assert.equal(s.uppercase, true);
      assert.equal(s.fontSize, Math.round(64 * 720 / 1080 * 100) / 100);
    });

    await check('aplicar a todas troca o visual inteiro (caixa clara → karaokê tira a caixa)', () => {
      ops([{ type: 'styleAllCaptions', preset: 'cap-box' }]);
      assert.equal(caps()[0].style.bgOpacity, 0.96);
      ops([{ type: 'styleAllCaptions', preset: 'cap-karaoke' }]);
      const s = caps()[0].style;
      assert.equal(s.bgOpacity, undefined);
      assert.equal(s.kinetic.mode, 'karaoke');
      assert.equal(s.preset, 'cap-karaoke');
    });

    await check('estilo desconhecido é recusado com a lista', () => {
      assert.throws(() => ops([{ type: 'styleAllCaptions', preset: 'neon' }]), /cap-karaoke/);
    });

    await check('cada estilo renderiza com a palavra ativa', async () => {
      const sheet = process.env.QA_SHEET ? path.resolve(process.env.QA_SHEET) : null;
      if (sheet) fs.mkdirSync(sheet, { recursive: true });
      for (const key of compositor.CAPTION_PRESETS) {
        ops([{ type: 'styleAllCaptions', preset: key }]);
        const r = await renderStill(pid, te.getTimeline(pid), 0.55, { format: 'png', width: 640 });
        const data = r.canvas.getContext('2d').getImageData(0, 0, r.width, r.height).data;
        let lit = 0;
        for (let i = 0; i < data.length; i += 4) if (data[i] + data[i + 1] + data[i + 2] > 200) lit++;
        assert.ok(lit > 300, `${key}: quase nada desenhado (${lit} px)`);
        if (sheet) fs.writeFileSync(path.join(sheet, `${key}.png`), r.buffer);
      }
    });

    await check('cap-boxed: a palavra falada leva a caixa rosa, que anda com a fala', async () => {
      ops([{ type: 'styleAllCaptions', preset: 'cap-boxed' }]);
      assert.equal(caps()[0].style.kinetic.mode, 'box');
      // centro x da área rosa (#ff2e63) no quadro: anda para a direita de "muda" (0,55 s) para "hoje" (1,6 s)
      const pink = async t => {
        const r = await renderStill(pid, te.getTimeline(pid), t, { format: 'png', width: 640 });
        const d = r.canvas.getContext('2d').getImageData(0, 0, r.width, r.height).data;
        let n = 0, sx = 0;
        for (let i = 0; i < d.length; i += 4) if (d[i] > 200 && d[i + 1] < 90 && d[i + 2] > 60 && d[i + 2] < 140) { n++; sx += (i / 4) % r.width; }
        return { n, x: n ? sx / n : null };
      };
      const a = await pink(0.55), b = await pink(1.6);
      assert.ok(a.n > 400 && b.n > 400, `caixa na palavra ativa: ${a.n}, ${b.n} px`);
      assert.ok(b.x > a.x + 40, `a caixa segue a fala: x ${a.x} → ${b.x}`);
    });

    console.log(`\nverify-caption-styles: ${passed} checks ok`);
  } catch (err) {
    console.error('FALHOU:', err.stack || err);
    process.exitCode = 1;
  } finally {
    try { fs.rmSync(OUT, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {}
  }
})();
