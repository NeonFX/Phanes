'use strict';
/**
 * Looks iniciais da biblioteca de LUTs — originais do Phanes, gerados por fórmula (sem tabela de terceiros).
 *
 * Entram uma vez na pasta luts/ do workspace (marcador .starters-v1): quem apagar um look não o vê voltar, e
 * nenhum arquivo do usuário é sobrescrito. São pontos de partida discretos para o humano ou o agente aplicar com
 * intensidade; a decisão do look continua sendo editorial (color_grade luts/apply, ou igualar cor por referência).
 */
const fs = require('node:fs');
const path = require('node:path');
const LUT = require('../../engine/color-lut');

const SIZE = 25;
const MARKER = '.starters-v1';
const clamp01 = v => (v < 0 ? 0 : v > 1 ? 1 : v);
const luma = (r, g, b) => 0.2126 * r + 0.7152 * g + 0.0722 * b;
// contraste em S monotônico: mistura com smoothstep (derivada (1-k) + 6k·x(1-x) ≥ 0)
const curve = (x, k) => x + (x * x * (3 - 2 * x) - x) * k;
function saturate(c, s) { const l = luma(c[0], c[1], c[2]); return [l + (c[0] - l) * s, l + (c[1] - l) * s, l + (c[2] - l) * s]; }
function tone(c, shadows, highlights) {
  const l = clamp01(luma(c[0], c[1], c[2])), ws = (1 - l) * (1 - l), wh = l * l;
  return c.map((v, i) => v + shadows[i] * ws + highlights[i] * wh);
}
const lift = (c, black, white) => c.map(v => black + v * (white - black));

const LOOKS = [
  {
    name: 'Phanes - Quente suave.cube',
    title: 'Quente suave — pele viva, sombras neutras',
    fn: c => saturate(tone(c.map(v => curve(v, 0.3)), [0.008, 0.002, -0.012], [0.045, 0.018, -0.035]), 1.05)
  },
  {
    name: 'Phanes - Teal e laranja.cube',
    title: 'Teal e laranja — sombras frias, luzes quentes',
    fn: c => saturate(tone(c.map(v => curve(v, 0.38)), [-0.035, 0.012, 0.045], [0.05, 0.016, -0.04]), 1.07)
  },
  {
    name: 'Phanes - Filme desbotado.cube',
    title: 'Filme desbotado — pretos erguidos, cor contida',
    fn: c => tone(saturate(lift(c.map(v => curve(v, 0.22)), 0.055, 0.95), 0.82), [0.01, 0.004, 0.018], [0.02, 0.012, -0.012])
  },
  {
    name: 'Phanes - PB contraste.cube',
    title: 'Preto e branco com contraste',
    fn: c => { const l = curve(clamp01(luma(c[0], c[1], c[2])), 0.6); return [l + 0.006, l, l - 0.004]; }
  },
  {
    name: 'Phanes - Noite fria.cube',
    title: 'Noite fria — meios-tons baixos, azul nas sombras',
    fn: c => saturate(tone(c.map(v => curve(Math.pow(v, 1.12), 0.25)), [-0.018, 0.004, 0.05], [-0.01, 0.004, 0.02]), 0.84)
  },
  {
    name: 'Phanes - Vivo limpo.cube',
    title: 'Vivo limpo — tela e produto com cor firme',
    fn: c => saturate(c.map(v => curve(v, 0.18)), 1.18)
  }
];

function build(fn, n = SIZE) {
  const out = new Float32Array(n ** 3 * 3), m = n - 1;
  let o = 0;
  for (let b = 0; b < n; b++) for (let g = 0; g < n; g++) for (let r = 0; r < n; r++) {
    const v = fn([r / m, g / m, b / m]);
    out[o++] = clamp01(v[0]); out[o++] = clamp01(v[1]); out[o++] = clamp01(v[2]);
  }
  return { size: n, data: out };
}

/** Grava os looks que faltam na biblioteca, uma única vez por workspace. Retorna os nomes gravados. */
function ensureStarterLooks(dir) {
  const marker = path.join(dir, MARKER);
  if (fs.existsSync(marker)) return [];
  const written = [];
  for (const look of LOOKS) {
    const file = path.join(dir, look.name);
    if (fs.existsSync(file)) continue;
    try { fs.writeFileSync(file, LUT.serializeCube(build(look.fn), look.title), { flag: 'wx' }); written.push(look.name); } catch {}
  }
  try { fs.writeFileSync(marker, `${new Date().toISOString()}\n${LOOKS.map(l => l.name).join('\n')}\n`); } catch {}
  return written;
}

module.exports = { ensureStarterLooks, STARTER_LOOKS: LOOKS.map(({ name, title }) => ({ name, title })), _build: build };
