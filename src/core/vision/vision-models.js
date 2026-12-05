'use strict';

/**
 * Modelos locais de visão (segmentação de pessoa, rosto e mãos) usados pela composição em
 * profundidade. NÃO são embarcados no instalador: ficam em <appData>/models/vision e só são
 * baixados por pedido explícito (UI ou MCP com confirm=true), com tamanho e SHA-256 conferidos.
 *
 * Runtime: @mediapipe/tasks-vision (Apache-2.0, dependência npm) executado em Chromium headless
 * com delegate CPU (resultado reprodutível; GPU varia por driver). Modelos: Google MediaPipe
 * (model cards Apache-2.0).
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const https = require('node:https');

const BASE_URL = 'https://storage.googleapis.com/mediapipe-models/';
const CATALOG = [
  { id: 'person-multiclass', file: 'selfie_multiclass_256x256.tflite', url: 'image_segmenter/selfie_multiclass_256x256/float32/latest/selfie_multiclass_256x256.tflite', bytes: 16371837, sha256: 'c6748b1253a99067ef71f7e26ca71096cd449baefa8f101900ea23016507e0e0', role: 'segmentation', quality: 'high', note: 'Cabelo, pele, roupa e acessórios separados: melhor borda em cabelo.' },
  { id: 'person-fast', file: 'selfie_segmenter.tflite', url: 'image_segmenter/selfie_segmenter/float16/latest/selfie_segmenter.tflite', bytes: 249537, sha256: '191ac9529ae506ee0beefa6b2c945a172dab9d07d1e802a290a4e4038226658b', role: 'segmentation', quality: 'draft', note: 'Leve; fallback quando o multiclass não estiver instalado.' },
  { id: 'hands', file: 'hand_landmarker.task', url: 'hand_landmarker/hand_landmarker/float16/latest/hand_landmarker.task', bytes: 7819105, sha256: 'fbc2a30080c3c557093b5ddfc334698132eb341044ccee322ccf8bcf3607cde1', role: 'hands', quality: 'standard', note: '21 pontos por mão; usado por efeitos reativos às mãos.' },
  { id: 'face', file: 'blaze_face_short_range.tflite', url: 'face_detector/blaze_face_short_range/float16/latest/blaze_face_short_range.tflite', bytes: 229746, sha256: 'b4578f35940bf5a1a655214a1cce5cab13eba73c1297cd78e1a04c2380b0152f', role: 'face', quality: 'standard', note: 'Detecção barata de apresentador (amostragem de 1 quadro/s).' }
].map(m => ({ ...m, license: 'Apache-2.0 (Google MediaPipe model card)', source: BASE_URL + m.url }));

function appDataDir() {
  try { return require('../lib/desktop-settings').getAppDataDir?.() || null; } catch { return null; }
}
function modelsDir() {
  if (process.env.CREATIVE_STUDIO_VISION_MODELS) return process.env.CREATIVE_STUDIO_VISION_MODELS;
  const base = appDataDir() || path.join(process.env.LOCALAPPDATA || process.env.HOME || '.', 'CreativeStudio');
  return path.join(base, 'models', 'vision');
}

function runtimeDir() {
  try { return path.dirname(require.resolve('@mediapipe/tasks-vision')); } catch { return null; }
}

function modelPath(id) {
  const m = CATALOG.find(x => x.id === id);
  if (!m) return null;
  const file = path.join(modelsDir(), m.file);
  try { return fs.statSync(file).size === m.bytes ? file : null; } catch { return null; }
}

function status() {
  const rt = runtimeDir();
  let version = null;
  try { version = rt ? JSON.parse(fs.readFileSync(path.join(rt, 'package.json'), 'utf8')).version : null; } catch {}
  const models = CATALOG.map(m => ({ id: m.id, role: m.role, quality: m.quality, file: m.file, megabytes: Math.round(m.bytes / 1e5) / 10, installed: Boolean(modelPath(m.id)), license: m.license, note: m.note }));
  const seg = modelPath('person-multiclass') ? 'person-multiclass' : modelPath('person-fast') ? 'person-fast' : null;
  return {
    runtime: { package: '@mediapipe/tasks-vision', version, license: 'Apache-2.0', available: Boolean(rt), delegate: 'GPU (WebGL) com fallback automático para CPU (WASM); a máscara final é um arquivo, então preview e export são determinísticos' },
    dir: modelsDir(), models,
    segmentation: seg, hands: Boolean(modelPath('hands')), face: Boolean(modelPath('face')),
    ready: Boolean(rt && seg),
    note: seg ? undefined : 'Nenhum modelo de segmentação instalado. Instale com presenter_depth action=install-models (confirm=true) ou pela interface; nada é baixado automaticamente.'
  };
}

function download(url, file, expectedBytes) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { 'User-Agent': 'Phanes/1.0' } }, res => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) { res.resume(); return download(res.headers.location, file, expectedBytes).then(resolve, reject); }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error(`HTTP ${res.statusCode} ao baixar ${path.basename(file)}`)); }
      const out = fs.createWriteStream(file);
      let n = 0;
      res.on('data', c => { n += c.length; if (n > expectedBytes * 1.05) { req.destroy(new Error('Tamanho maior que o esperado')); } });
      res.pipe(out);
      out.on('finish', () => out.close(() => resolve(n)));
      out.on('error', reject);
      res.on('error', reject);
    });
    req.setTimeout(60000, () => req.destroy(new Error('Tempo esgotado no download')));
    req.on('error', reject);
  });
}

/** Instala modelos pedidos (padrão: todos). Exige confirmação explícita do chamador. */
async function install(ids, { confirm } = {}) {
  const wanted = (Array.isArray(ids) && ids.length ? ids : CATALOG.map(m => m.id)).map(String);
  const list = CATALOG.filter(m => wanted.includes(m.id));
  if (!list.length) throw Object.assign(new Error(`Modelos desconhecidos: ${wanted.join(', ')}`), { code: 'UNKNOWN_MODEL' });
  const pending = list.filter(m => !modelPath(m.id));
  const total = pending.reduce((a, m) => a + m.bytes, 0);
  if (!confirm) return { ok: false, code: 'CONFIRMATION_REQUIRED', willDownload: pending.map(m => ({ id: m.id, file: m.file, megabytes: Math.round(m.bytes / 1e5) / 10, source: m.source, license: m.license })), totalMegabytes: Math.round(total / 1e5) / 10, next: 'Repita com confirm=true para baixar.' };
  fs.mkdirSync(modelsDir(), { recursive: true });
  const installed = [];
  for (const m of pending) {
    const final = path.join(modelsDir(), m.file);
    const tmp = `${final}.${process.pid}.download`;
    try {
      await download(m.source, tmp, m.bytes);
      const hash = crypto.createHash('sha256').update(fs.readFileSync(tmp)).digest('hex');
      if (hash !== m.sha256) throw Object.assign(new Error(`SHA-256 divergente para ${m.file}; arquivo descartado.`), { code: 'MODEL_HASH_MISMATCH' });
      fs.renameSync(tmp, final);
      installed.push(m.id);
    } finally { try { fs.unlinkSync(tmp); } catch {} }
  }
  return { ok: true, installed, alreadyPresent: list.filter(m => !pending.includes(m)).map(m => m.id), status: status() };
}

module.exports = { VISION_MODELS: CATALOG, visionStatus: status, installVisionModels: install, modelPath, modelsDir, runtimeDir };
