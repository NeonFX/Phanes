#!/usr/bin/env node
'use strict';
/**
 * Estilos de legenda: os 10 estilos entram pelo gerador (addCaptions stylePreset) e pelo "aplicar a todas"
 * (styleAllCaptions preset), que troca o visual inteiro sem herdar caixa/contorno do anterior. Cada estilo
 * renderiza no exportador com palavra ativa; com QA_SHEET=<pasta> grava um PNG por estilo para conferir a olho.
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

    await check('10 estilos de legenda, 7 novos só de legenda', () => {
      assert.equal(compositor.CAPTION_PRESETS.length, 10);
      assert.equal(compositor.CAPTION_PRESETS.filter(k => compositor.TEXT_PRESETS[k].caption).length, 7);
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

    console.log(`\nverify-caption-styles: ${passed} checks ok`);
  } catch (err) {
    console.error('FALHOU:', err.stack || err);
    process.exitCode = 1;
  } finally {
    try { fs.rmSync(OUT, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {}
  }
})();
