'use strict';

/**
 * Biblioteca sonora local para produção autônoma.
 *
 * Todos os sons embarcados são SINTETIZADOS aqui, de forma determinística (semente fixa), no
 * primeiro uso — portanto são originais deste projeto, sem licença de terceiros, sem download e
 * sem API paga. O catálogo traz metadados (categoria, intensidade, duração, uso recomendado) para
 * o agente escolher; "sound_library_place" materializa o arquivo como mídia real do projeto e o
 * insere na timeline. Nada é inserido se o arquivo não existir: o agente nunca recebe um caminho
 * inventado.
 *
 * Paleta sonora orientada pelo playbook do Herk Edit Kit: toques secos, ar, papel e tons quentes;
 * sem lasers, "zaps" ou quedas de tom caricatas.
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { STORAGE_ROOT } = require('../lib/storage-paths');
const { safeId } = require('../lib/ids');
const { spawnOffThread } = require('../lib/off-thread-spawn');

const SR = 48000;
const TAU = Math.PI * 2;
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// tabela de seno (síntese de trilhas longas fica ~10x mais rápida que Math.sin)
const TABLE_N = 8192;
const SIN = new Float32Array(TABLE_N + 1);
for (let i = 0; i <= TABLE_N; i++) SIN[i] = Math.sin((i / TABLE_N) * TAU);
function fsin(phase) {
  let x = phase - Math.floor(phase);
  x *= TABLE_N;
  const i = x | 0;
  return SIN[i] + (SIN[i + 1] - SIN[i]) * (x - i);
}

/* ------------------------------------------------------------------ blocos de DSP */

class Buf {
  constructor(seconds) {
    this.n = Math.max(1, Math.round(seconds * SR));
    this.L = new Float32Array(this.n);
    this.R = new Float32Array(this.n);
  }
  add(i, v, pan = 0) {
    if (i < 0 || i >= this.n) return;
    const p = (clamp(pan, -1, 1) + 1) * Math.PI / 4;
    this.L[i] += v * Math.cos(p);
    this.R[i] += v * Math.sin(p);
  }
}

/** Filtro de variável de estado (Chamberlin): passa-baixa/banda/alta com corte variável. */
function svf() {
  let low = 0, band = 0;
  return (x, cutoff, q = 0.7) => {
    const f = 2 * Math.sin(Math.PI * clamp(cutoff, 20, SR / 6) / SR);
    low += f * band;
    const high = x - low - q * band;
    band += f * high;
    return { low, band, high };
  };
}

const onePoleLP = () => { let y = 0; return (x, a) => (y += a * (x - y)); };

function bell(p) { return Math.sin(Math.PI * clamp(p, 0, 1)); }
function expDecay(t, tau) { return Math.exp(-t / tau); }

/** Reverb curto (Schroeder: 4 pentes + 2 passa-tudo) para dar cauda natural aos impactos e tons. */
function reverb(buf, mix = 0.18, size = 1) {
  const combs = [1557, 1617, 1491, 1422].map(d => Math.round(d * size));
  const aps = [225, 556];
  for (const ch of [buf.L, buf.R]) {
    const out = new Float32Array(ch.length);
    for (const d of combs) {
      const line = new Float32Array(d);
      let idx = 0, lp = 0;
      for (let i = 0; i < ch.length; i++) {
        const y = line[idx];
        lp = y * 0.7 + lp * 0.3;
        line[idx] = ch[i] + lp * 0.78;
        out[i] += y * 0.25;
        idx = (idx + 1) % d;
      }
    }
    for (const d of aps) {
      const line = new Float32Array(d);
      let idx = 0;
      for (let i = 0; i < out.length; i++) {
        const y = line[idx];
        const x = out[i];
        line[idx] = x + y * 0.5;
        out[i] = y - x * 0.5;
        idx = (idx + 1) % d;
      }
    }
    for (let i = 0; i < ch.length; i++) ch[i] = ch[i] * (1 - mix) + out[i] * mix;
  }
  return buf;
}

function normalize(buf, peakDb = -3) {
  let peak = 1e-9;
  for (let i = 0; i < buf.n; i++) peak = Math.max(peak, Math.abs(buf.L[i]), Math.abs(buf.R[i]));
  const g = Math.pow(10, peakDb / 20) / peak;
  for (let i = 0; i < buf.n; i++) { buf.L[i] *= g; buf.R[i] *= g; }
  // micro-fades evitam estalos nas bordas
  const f = Math.min(buf.n >> 2, Math.round(0.003 * SR));
  for (let i = 0; i < f; i++) { const k = i / f; buf.L[i] *= k; buf.R[i] *= k; buf.L[buf.n - 1 - i] *= k; buf.R[buf.n - 1 - i] *= k; }
  return buf;
}

function writeWav(file, buf) {
  const data = Buffer.alloc(buf.n * 4);
  for (let i = 0; i < buf.n; i++) {
    data.writeInt16LE(Math.round(clamp(buf.L[i], -1, 1) * 32767), i * 4);
    data.writeInt16LE(Math.round(clamp(buf.R[i], -1, 1) * 32767), i * 4 + 2);
  }
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + data.length, 4); h.write('WAVE', 8);
  h.write('fmt ', 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(2, 22);
  h.writeUInt32LE(SR, 24); h.writeUInt32LE(SR * 4, 28); h.writeUInt16LE(4, 32); h.writeUInt16LE(16, 34);
  h.write('data', 36); h.writeUInt32LE(data.length, 40);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, Buffer.concat([h, data]));
  fs.renameSync(tmp, file);
}

/* ------------------------------------------------------------------ sons */

function whoosh({ dur, f0, f1, f2, q = 1.4, pan = [-0.7, 0.7], seed = 7, air = 0.5 }) {
  const b = new Buf(dur);
  const rnd = mulberry32(seed);
  const flt = svf();
  const flt2 = svf();
  for (let i = 0; i < b.n; i++) {
    const p = i / b.n;
    const env = Math.pow(bell(Math.pow(p, 0.8)), 1.6);
    const cut = p < 0.5 ? f0 + (f1 - f0) * (p / 0.5) : f1 + (f2 - f1) * ((p - 0.5) / 0.5);
    const n = rnd() * 2 - 1;
    const bp = flt(n, cut, q).band;
    const hiss = flt2(n, 6000, 0.9).high * air * 0.25;
    b.add(i, (bp + hiss) * env, pan[0] + (pan[1] - pan[0]) * p);
  }
  return normalize(reverb(b, 0.12, 0.8), -4);
}

function tap({ dur = 0.22, freqs = [880, 2150], decay = 0.035, noise = 0.3, seed = 3, body = 1 }) {
  const b = new Buf(dur);
  const rnd = mulberry32(seed);
  const lp = onePoleLP();
  for (let i = 0; i < b.n; i++) {
    const t = i / SR;
    let v = 0;
    freqs.forEach((f, k) => { v += fsin(f * t) * expDecay(t, decay / (1 + k * 0.6)) * (k === 0 ? body : 0.45); });
    v += lp(rnd() * 2 - 1, 0.25) * expDecay(t, 0.004) * noise * 3;
    b.add(i, v, 0);
  }
  return normalize(reverb(b, 0.08, 0.5), -6);
}

function click({ dur = 0.07, tone = 3200, seed = 5 }) {
  const b = new Buf(dur);
  const rnd = mulberry32(seed);
  const flt = svf();
  for (let i = 0; i < b.n; i++) {
    const t = i / SR;
    const n = flt(rnd() * 2 - 1, 4500, 0.6).high * expDecay(t, 0.0025);
    const s = fsin(tone * t) * expDecay(t, 0.006) * 0.5;
    b.add(i, n + s, 0);
  }
  return normalize(b, -6);
}

function pop({ dur = 0.2, f0 = 320, f1 = 880, seed = 9 }) {
  const b = new Buf(dur);
  let ph = 0;
  for (let i = 0; i < b.n; i++) {
    const t = i / SR;
    const f = f0 + (f1 - f0) * (1 - expDecay(t, 0.02));
    ph += f / SR;
    b.add(i, fsin(ph) * expDecay(t, 0.045) * Math.min(1, t / 0.002), 0);
  }
  return normalize(reverb(b, 0.1, 0.5), -6);
}

function paper({ dur = 0.55, seed = 11 }) {
  const b = new Buf(dur);
  const rnd = mulberry32(seed);
  const flt = svf();
  let crackle = 0;
  for (let i = 0; i < b.n; i++) {
    const p = i / b.n;
    if (rnd() < 0.004) crackle = 1;
    crackle *= 0.995;
    const n = flt(rnd() * 2 - 1, 2500 + 2500 * p, 0.8).high;
    b.add(i, n * (0.35 + crackle * 0.8) * bell(Math.pow(p, 0.6)), -0.2 + 0.4 * p);
  }
  return normalize(b, -6);
}

function impact({ dur = 1.4, f0 = 130, f1 = 48, seed = 13, tail = 0.35, weight = 1 }) {
  const b = new Buf(dur);
  const rnd = mulberry32(seed);
  const lp = onePoleLP();
  let ph = 0;
  for (let i = 0; i < b.n; i++) {
    const t = i / SR;
    const f = f1 + (f0 - f1) * expDecay(t, 0.06);
    ph += f / SR;
    const sub = fsin(ph) * expDecay(t, 0.28 * weight) * Math.min(1, t / 0.003);
    const trans = lp(rnd() * 2 - 1, 0.12) * expDecay(t, 0.02) * 1.6;
    b.add(i, sub + trans, 0);
  }
  return normalize(reverb(b, tail, 1.2), -3);
}

function riser({ dur = 2.6, seed = 17 }) {
  const b = new Buf(dur);
  const rnd = mulberry32(seed);
  const flt = svf();
  let ph = 0;
  for (let i = 0; i < b.n; i++) {
    const p = i / b.n;
    const env = Math.pow(p, 2.2) * (p > 0.97 ? (1 - p) / 0.03 : 1);
    const n = flt(rnd() * 2 - 1, 300 + 5200 * p * p, 2.2).band;
    ph += (180 + 520 * p * p) / SR;
    b.add(i, (n * 0.8 + fsin(ph) * 0.18) * env, -0.3 + 0.6 * p);
  }
  return normalize(reverb(b, 0.2, 1), -4);
}

function chime({ dur = 2, f = 659.25, partials = [[1, 1, 1.1], [2.76, 0.35, 0.5], [5.4, 0.14, 0.25], [8.9, 0.05, 0.12]], seed = 19 }) {
  const b = new Buf(dur);
  for (let i = 0; i < b.n; i++) {
    const t = i / SR;
    let v = 0;
    for (const [m, a, tau] of partials) v += fsin(f * m * t) * a * expDecay(t, tau);
    b.add(i, v * Math.min(1, t / 0.004), 0);
  }
  return normalize(reverb(b, 0.25, 1.1), -6);
}

function twoTone({ dur = 0.7, f1 = 1046.5, f2 = 1318.5 }) {
  const b = new Buf(dur);
  for (let i = 0; i < b.n; i++) {
    const t = i / SR;
    const a = fsin(f1 * t) * expDecay(t, 0.12) * Math.min(1, t / 0.004);
    const t2 = t - 0.09;
    const c = t2 > 0 ? fsin(f2 * t2) * expDecay(t2, 0.22) * Math.min(1, t2 / 0.004) : 0;
    b.add(i, (a + c) * 0.6, 0);
  }
  return normalize(reverb(b, 0.2, 0.8), -8);
}

function ambience({ dur = 30, kind = 'room', seed = 23 }) {
  const b = new Buf(dur);
  const rndL = mulberry32(seed), rndR = mulberry32(seed + 1);
  const lpL = onePoleLP(), lpR = onePoleLP(), lp2L = onePoleLP(), lp2R = onePoleLP();
  const fL = svf(), fR = svf();
  for (let i = 0; i < b.n; i++) {
    const t = i / SR;
    const mod = 0.8 + 0.2 * fsin(t * 0.07) * fsin(t * 0.031 + 0.3);
    let l, r;
    if (kind === 'air') { l = fL(rndL() * 2 - 1, 5000, 0.7).high * 0.5; r = fR(rndR() * 2 - 1, 5200, 0.7).high * 0.5; } else {
      l = lp2L(lpL(rndL() * 2 - 1, 0.06), 0.1); r = lp2R(lpR(rndR() * 2 - 1, 0.06), 0.1);
      l += fsin(t * 50) * 0.02; r += fsin(t * 50) * 0.02;
    }
    b.L[i] = l * mod; b.R[i] = r * mod;
  }
  const fade = Math.round(Math.min(2, dur / 6) * SR);
  for (let i = 0; i < fade; i++) { const k = i / fade; b.L[i] *= k; b.R[i] *= k; b.L[b.n - 1 - i] *= k; b.R[b.n - 1 - i] *= k; }
  return normalize(b, -18);
}

/* ------------------------------------------------------------------ trilhas (beds) */

const NOTE = n => 440 * Math.pow(2, (n - 69) / 12);

/** Trilha de fundo gerada: pads com progressão harmônica, baixo e (opcional) bateria suave. */
function musicBed({ dur = 90, bpm = 72, chords, drums = false, arp = false, drone = false, seed = 29, brightness = 0.5 }) {
  const b = new Buf(dur);
  const rnd = mulberry32(seed);
  const beat = 60 / bpm;
  const bar = beat * 4;
  const chordDur = bar * 2;
  const padLP = [onePoleLP(), onePoleLP()];
  const hatF = svf();
  const voices = [];
  // pré-calcula as notas do pad por acorde (4 vozes, 3 parciais suaves, leve desafinação estéreo)
  for (let i = 0; i < b.n; i++) {
    const t = i / SR;
    const ci = Math.floor(t / chordDur) % chords.length;
    const tc = t % chordDur;
    const chord = chords[ci];
    const xf = Math.min(1, tc / 0.8) * Math.min(1, (chordDur - tc) / 0.6 + 0.35);
    let l = 0, r = 0;
    for (let v = 0; v < chord.length; v++) {
      const f = NOTE(chord[v]);
      const s1 = fsin(f * t * 1.0015) + 0.35 * fsin(f * 2 * t) + 0.12 * fsin(f * 3 * t);
      const s2 = fsin(f * t * 0.9985 + 0.25) + 0.35 * fsin(f * 2 * t + 0.1) + 0.12 * fsin(f * 3 * t + 0.2);
      l += s1; r += s2;
    }
    const swell = 0.75 + 0.25 * fsin(t / (chordDur * 2));
    const a = 0.05 + 0.1 * brightness;
    l = padLP[0](l, a) * 0.16 * xf * swell;
    r = padLP[1](r, a) * 0.16 * xf * swell;
    // baixo na fundamental
    const root = NOTE(chord[0] - 12);
    const bt = t % beat;
    const bass = fsin(root * t) * (drums ? 0.32 * expDecay(bt, 0.35) + 0.08 : 0.12) * xf;
    l += bass; r += bass;
    if (drone) { const dr = fsin(NOTE(chords[0][0] - 24) * t) * 0.1 * (0.7 + 0.3 * fsin(t * 0.05)); l += dr; r += dr; }
    if (arp) {
      const step = beat / 2;
      const si = Math.floor(t / step);
      const ts = t - si * step;
      const nf = NOTE(chord[si % chord.length] + 12);
      const pl = fsin(nf * t) * expDecay(ts, 0.18) * 0.07;
      const pan = (si % 2 ? 0.4 : -0.4);
      l += pl * (1 - pan); r += pl * (1 + pan);
    }
    if (drums) {
      const tb = t % beat;
      const beatIdx = Math.floor(t / beat) % 4;
      if (beatIdx === 0 || beatIdx === 2) { const k = fsin((45 + 90 * expDecay(tb, 0.03)) * tb) * expDecay(tb, 0.12) * 0.45; l += k; r += k; }
      const th = t % (beat / 2);
      const h = hatF(rnd() * 2 - 1, 8000, 0.8).high * expDecay(th, 0.018) * 0.06;
      l += h * 0.8; r += h * 1.2;
      if (beatIdx === 1 || beatIdx === 3) { const sn = (rnd() * 2 - 1) * expDecay(tb, 0.05) * 0.08; l += sn; r += sn; }
    }
    voices.length = 0;
    b.L[i] = l; b.R[i] = r;
  }
  const fi = Math.round(1.5 * SR), fo = Math.round(Math.min(4, dur / 5) * SR);
  for (let i = 0; i < fi; i++) { const k = i / fi; b.L[i] *= k; b.R[i] *= k; }
  for (let i = 0; i < fo; i++) { const k = i / fo; b.L[b.n - 1 - i] *= k; b.R[b.n - 1 - i] *= k; }
  return normalize(reverb(b, 0.22, 1.3), -6);
}

/* ------------------------------------------------------------------ catálogo */


/* ---------------------------------------------- kit moderno (Shorts/retenção): graves, cortes e interface */

const sat = (x, drive) => Math.tanh(x * drive) / Math.tanh(drive);

/** Sub-drop: seno que despenca (90→30 Hz) com saturação leve — "peso" sob títulos e viradas. */
function subDrop({ dur = 1.8, f0 = 92, f1 = 30, drive = 2.2, seed = 61 }) {
  const b = new Buf(dur); const rnd = mulberry32(seed); const lp = onePoleLP();
  let ph = 0;
  for (let i = 0; i < b.n; i++) {
    const t = i / SR;
    ph += (f1 + (f0 - f1) * expDecay(t, 0.32)) / SR;
    const env = Math.min(1, t / 0.004) * expDecay(t, dur * 0.42);
    const click = lp(rnd() * 2 - 1, 0.35) * expDecay(t, 0.006) * 0.8;
    b.add(i, sat(fsin(ph) * env, drive) * 0.95 + click, 0);
  }
  return normalize(b, -2);
}

/** Boom de trailer: impacto grave saturado + ruído de corpo + cauda longa. */
function bassBoom({ dur = 2.6, seed = 63 }) {
  const b = new Buf(dur); const rnd = mulberry32(seed); const lp = onePoleLP(); const lp2 = onePoleLP();
  let ph = 0;
  for (let i = 0; i < b.n; i++) {
    const t = i / SR;
    ph += (38 + 120 * expDecay(t, 0.05)) / SR;
    const sub = sat(fsin(ph) * expDecay(t, 0.55), 3) * Math.min(1, t / 0.002);
    const body = lp(rnd() * 2 - 1, 0.05) * expDecay(t, 0.18) * 2.2;
    const crack = lp2(rnd() * 2 - 1, 0.6) * expDecay(t, 0.012) * 0.7;
    b.add(i, sub + body + crack, (rnd() - 0.5) * 0.1);
  }
  return normalize(reverb(b, 0.32, 1.5), -2);
}

/** Soco curto e seco (kick + estalo): texto que "bate" na tela, contador que trava. */
function punch({ dur = 0.5, seed = 65 }) {
  const b = new Buf(dur); const rnd = mulberry32(seed); const hp = svf();
  let ph = 0;
  for (let i = 0; i < b.n; i++) {
    const t = i / SR;
    ph += (55 + 180 * expDecay(t, 0.025)) / SR;
    const kick = sat(fsin(ph) * expDecay(t, 0.11), 2.5);
    const snap = hp(rnd() * 2 - 1, 2500, 0.8).high * expDecay(t, 0.018) * 0.9;
    b.add(i, kick + snap, 0);
  }
  return normalize(reverb(b, 0.08, 0.6), -2);
}

/** Swell reverso: sopro que cresce e corta seco no ponto (o "sugar" antes de uma revelação). */
function reverseSwell({ dur = 1.6, seed = 67 }) {
  const b = new Buf(dur); const rnd = mulberry32(seed); const flt = svf(); const flt2 = svf();
  for (let i = 0; i < b.n; i++) {
    const p = i / b.n;
    const env = Math.pow(p, 3.2) * (p > 0.985 ? (1 - p) / 0.015 : 1);
    const n = rnd() * 2 - 1;
    const v = flt(n, 400 + 7000 * p * p, 1.2).band * 0.9 + flt2(n, 9000, 0.9).high * 0.25 * p;
    b.add(i, v * env, Math.sin(p * 9) * 0.4 * p);
  }
  return normalize(b, -3);
}

/** Swipe curto e brilhante: cortes rápidos, cards deslizando, troca de palavra. */
function swipe({ dur = 0.24, f0 = 1800, f1 = 7500, seed = 69, dir = 1 }) {
  const b = new Buf(dur); const rnd = mulberry32(seed); const flt = svf();
  for (let i = 0; i < b.n; i++) {
    const p = i / b.n;
    const env = Math.pow(bell(Math.pow(p, 0.55)), 1.3);
    const v = flt(rnd() * 2 - 1, f0 + (f1 - f0) * p, 1.6).band;
    b.add(i, v * env, dir * (-0.8 + 1.6 * p));
  }
  return normalize(b, -4);
}

/** Glitch digital: blocos de sample-and-hold, bitcrush e repetições (stutter). */
function glitch({ dur = 0.45, seed = 71 }) {
  const b = new Buf(dur); const rnd = mulberry32(seed);
  let i = 0;
  while (i < b.n) {
    const len = Math.round(SR * (0.012 + rnd() * 0.05));
    const kind = rnd(); const f = 120 + rnd() * 2400; const hold = 4 + Math.floor(rnd() * 40); const bits = 3 + Math.floor(rnd() * 4);
    const gate = rnd() < 0.18 ? 0 : 1; const pan = (rnd() - 0.5) * 1.4;
    const reps = rnd() < 0.35 ? 2 + Math.floor(rnd() * 3) : 1;
    const seg = new Float32Array(len); let held = 0;
    for (let k = 0; k < len; k++) {
      if (k % hold === 0) held = kind < 0.4 ? rnd() * 2 - 1 : kind < 0.75 ? Math.sign(fsin((k * f) / SR)) : fsin((k * f) / SR);
      const q = Math.pow(2, bits); seg[k] = Math.round(held * q) / q * gate;
    }
    for (let r = 0; r < reps && i < b.n; r++) for (let k = 0; k < len && i < b.n; k++, i++) b.add(i, seg[k] * (1 - (r * 0.18)) * Math.min(1, k / 30, (len - k) / 30), pan);
  }
  return normalize(b, -5);
}

/** Rajada de digitação: teclas mecânicas em ritmo humano (prompt sendo escrito). */
function typing({ dur = 1.4, rate = 13, seed = 73 }) {
  const b = new Buf(dur); const rnd = mulberry32(seed);
  let t = 0.01;
  while (t < dur - 0.08) {
    const i0 = Math.round(t * SR); const tone = 2200 + rnd() * 2600; const amp = 0.55 + rnd() * 0.45; const hp = svf(); const pan = (rnd() - 0.5) * 0.5;
    for (let k = 0; k < SR * 0.05; k++) {
      const tt = k / SR;
      const v = hp(rnd() * 2 - 1, tone, 1.4).band * expDecay(tt, 0.006) + fsin((tt * 180)) * expDecay(tt, 0.012) * 0.35;
      b.add(i0 + k, v * amp, pan);
    }
    t += (1 / rate) * (0.55 + rnd() * 0.9) + (rnd() < 0.1 ? 0.12 : 0);
  }
  return normalize(reverb(b, 0.06, 0.5), -6);
}

/** Obturador: dois estalos mecânicos (print, "foto" de tela, congelamento de quadro). */
function shutter({ dur = 0.32, seed = 75 }) {
  const b = new Buf(dur); const rnd = mulberry32(seed); const f1 = svf(); const f2 = svf();
  for (let i = 0; i < b.n; i++) {
    const t = i / SR;
    const a = f1(rnd() * 2 - 1, 3200, 1.2).band * expDecay(t, 0.008);
    const t2 = t - 0.065; const c = t2 > 0 ? f2(rnd() * 2 - 1, 2100, 1.4).band * expDecay(t2, 0.014) * 0.85 : 0;
    b.add(i, a + c, 0);
  }
  return normalize(reverb(b, 0.08, 0.5), -4);
}

/** Notificação suave (marimba de duas notas): mensagem, conquista, item desbloqueado. */
function notify({ dur = 0.9, f1 = 880, f2 = 1318.5 }) {
  const b = new Buf(dur);
  for (let i = 0; i < b.n; i++) {
    const t = i / SR;
    const n1 = (fsin(t * f1) + fsin(t * f1 * 3.98) * 0.18) * expDecay(t, 0.16) * Math.min(1, t / 0.002);
    const t2 = t - 0.11; const n2 = t2 > 0 ? (fsin(t2 * f2) + fsin(t2 * f2 * 3.98) * 0.18) * expDecay(t2, 0.22) * Math.min(1, t2 / 0.002) : 0;
    b.add(i, n1 * 0.7 + n2, 0.15);
  }
  return normalize(reverb(b, 0.14, 0.7), -5);
}

/** Whoosh que termina em impacto (transição completa: movimento + chegada). Pico em ~0,55 s. */
function whooshHit({ seed = 77 }) {
  const w = whoosh({ dur: 0.6, f0: 400, f1: 5200, f2: 2600, q: 1.2, seed, air: 0.7 });
  const h = punch({ dur: 0.9, seed: seed + 1 });
  const b = new Buf(1.4); const at = Math.round(0.52 * SR);
  for (let i = 0; i < w.n; i++) { b.L[i] += w.L[i] * 0.8; b.R[i] += w.R[i] * 0.8; }
  for (let i = 0; i < h.n && at + i < b.n; i++) { b.L[at + i] += h.L[i]; b.R[at + i] += h.R[i]; }
  return normalize(b, -2);
}

const CATALOG = [
  { id: 'whoosh-soft', category: 'whoosh', intensity: 2, duration: 0.75, use: 'Movimento espacial real na tela (slide, entrada de cartão, troca de cena). Discreto.', build: () => whoosh({ dur: 0.75, f0: 350, f1: 2600, f2: 700, seed: 7 }) },
  { id: 'whoosh-fast', category: 'whoosh', intensity: 3, duration: 0.45, use: 'Whip/transição rápida ou entrada enérgica de título.', build: () => whoosh({ dur: 0.45, f0: 500, f1: 4200, f2: 1200, q: 1.1, seed: 8 }) },
  { id: 'whoosh-air-long', category: 'whoosh', intensity: 2, duration: 1.4, use: 'Transição suave entre blocos ou capítulos.', build: () => whoosh({ dur: 1.4, f0: 250, f1: 1800, f2: 400, q: 1.8, seed: 9, air: 0.8 }) },
  { id: 'tap-soft', category: 'tap', intensity: 1, duration: 0.22, use: 'Item de lista que aparece, logo que assenta, marcador.', build: () => tap({ freqs: [880, 2150], seed: 3 }) },
  { id: 'tap-wood', category: 'tap', intensity: 2, duration: 0.22, use: 'Variação de toque para listas (alterne com tap-soft).', build: () => tap({ freqs: [520, 1350], decay: 0.045, seed: 4 }) },
  { id: 'tap-glass', category: 'tap', intensity: 1, duration: 0.3, use: 'Terceira variação de toque, mais brilhante.', build: () => tap({ freqs: [1560, 3900], decay: 0.06, noise: 0.15, seed: 6 }) },
  { id: 'click-dry', category: 'click', intensity: 1, duration: 0.07, use: 'Clique de interface, botão, seleção.', build: () => click({ seed: 5 }) },
  { id: 'click-soft', category: 'click', intensity: 1, duration: 0.07, use: 'Clique mais grave e suave.', build: () => click({ tone: 1900, seed: 12 }) },
  { id: 'ui-pop', category: 'pop', intensity: 2, duration: 0.2, use: 'Elemento de interface/bolha que surge; destaque de palavra.', build: () => pop({ seed: 9 }) },
  { id: 'paper-swipe', category: 'paper', intensity: 2, duration: 0.55, use: 'Documento, cartão ou página que entra.', build: () => paper({ seed: 11 }) },
  { id: 'impact-soft', category: 'impact', intensity: 3, duration: 1.4, use: 'Título que assenta, revelação de número; use com parcimônia.', build: () => impact({ seed: 13 }) },
  { id: 'impact-deep', category: 'impact', intensity: 4, duration: 2.2, use: 'Clímax, abertura de capítulo importante. No máximo 1–2 por vídeo.', build: () => impact({ dur: 2.2, f0: 110, f1: 38, seed: 14, tail: 0.45, weight: 1.6 }) },
  { id: 'riser-air', category: 'riser', intensity: 3, duration: 2.6, use: 'Tensão antes de uma revelação; termina no ponto do corte (alinhe o fim).', build: () => riser({ seed: 17 }) },
  { id: 'chime-warm', category: 'chime', intensity: 2, duration: 2, use: 'Confirmação positiva, resultado alcançado.', build: () => chime({ seed: 19 }) },
  { id: 'confirm-tone', category: 'chime', intensity: 1, duration: 0.7, use: 'Check/acerto curto; marca de "certo" em comparações.', build: () => twoTone({}) },
  { id: 'stop-dry', category: 'ui', intensity: 2, duration: 0.3, use: 'Marca de "errado"/X, interrupção seca.', build: () => tap({ dur: 0.3, freqs: [180, 420], decay: 0.05, noise: 0.5, seed: 21, body: 1.2 }) },
  // kit moderno: graves, cortes rápidos e interface para Shorts e vídeos de alta retenção
  { id: 'sub-drop', category: 'impact', intensity: 3, duration: 1.8, use: 'Sub-drop: peso grave sob a virada principal, título que entra ou mudança de bloco. Sentido mais que ouvido; 2–4 por Short.', build: () => subDrop({}) },
  { id: 'sub-drop-short', category: 'impact', intensity: 2, duration: 0.9, use: 'Sub-drop curto para viradas menores (alterne com sub-drop).', build: () => subDrop({ dur: 0.9, f0: 110, f1: 40, seed: 62 }) },
  { id: 'bass-boom', category: 'impact', intensity: 4, duration: 2.6, use: 'Boom de trailer: a grande revelação / payoff. No máximo 1 por vídeo curto.', build: () => bassBoom({}) },
  { id: 'punch-hit', category: 'impact', intensity: 3, duration: 0.5, use: 'Soco seco: palavra ou número que bate na tela, contador que trava, corte no beat.', build: () => punch({}) },
  { id: 'punch-hit-2', category: 'impact', intensity: 3, duration: 0.5, use: 'Variação do soco seco (alterne para não repetir).', build: () => punch({ seed: 66 }) },
  { id: 'reverse-swell', category: 'riser', intensity: 3, duration: 1.6, use: 'Sugada reversa que corta seco no fim: alinhe o FIM no corte/revelação (pico no final).', build: () => reverseSwell({}) },
  { id: 'reverse-swell-short', category: 'riser', intensity: 2, duration: 0.8, use: 'Sugada reversa curta antes de uma palavra-chave.', build: () => reverseSwell({ dur: 0.8, seed: 68 }) },
  { id: 'swipe-short', category: 'whoosh', intensity: 2, duration: 0.24, use: 'Swipe curto e brilhante: corte rápido, card deslizando, troca de palavra.', build: () => swipe({}) },
  { id: 'swipe-short-2', category: 'whoosh', intensity: 2, duration: 0.24, use: 'Swipe curto na direção oposta (alterne com swipe-short).', build: () => swipe({ seed: 70, dir: -1, f0: 1400, f1: 6200 }) },
  { id: 'whoosh-hit', category: 'whoosh', intensity: 3, duration: 1.4, use: 'Transição completa (movimento + chegada com soco). Use syncPeak: o pico é a chegada.', build: () => whooshHit({}) },
  { id: 'glitch-stutter', category: 'glitch', intensity: 3, duration: 0.45, use: 'Glitch digital: erro na tela, falha, troca brusca de estado, interface corrompida.', build: () => glitch({}) },
  { id: 'glitch-stutter-2', category: 'glitch', intensity: 2, duration: 0.3, use: 'Glitch curto (alterne com glitch-stutter).', build: () => glitch({ dur: 0.3, seed: 72 }) },
  { id: 'typing-burst', category: 'click', intensity: 1, duration: 1.4, use: 'Digitação: prompt/código sendo escrito na tela (cubra só o trecho que digita).', build: () => typing({}) },
  { id: 'typing-burst-short', category: 'click', intensity: 1, duration: 0.6, use: 'Digitação curta (algumas teclas).', build: () => typing({ dur: 0.6, seed: 74 }) },
  { id: 'shutter', category: 'ui', intensity: 2, duration: 0.32, use: 'Obturador: print de tela, quadro congelado, "foto" de um resultado.', build: () => shutter({}) },
  { id: 'notify-soft', category: 'chime', intensity: 1, duration: 0.9, use: 'Notificação suave: mensagem, conquista, item desbloqueado.', build: () => notify({}) },
  { id: 'ambience-room', category: 'ambience', intensity: 1, duration: 30, variableDuration: true, use: 'Tom de sala sob B-roll sem som ou para colar cortes secos.', build: d => ambience({ dur: d || 30, kind: 'room' }) },
  { id: 'ambience-air', category: 'ambience', intensity: 1, duration: 30, variableDuration: true, use: 'Ar/externo suave sob planos abertos.', build: d => ambience({ dur: d || 30, kind: 'air', seed: 31 }) },
  { id: 'bed-calm', category: 'music', mood: 'calm', bpm: 72, intensity: 1, duration: 90, variableDuration: true, use: 'Fundo calmo para explicações e métodos (pads + arpejo leve).', build: d => musicBed({ dur: d || 90, bpm: 72, chords: [[57, 60, 64, 67], [53, 57, 60, 64], [48, 52, 55, 59], [55, 59, 62, 64]], arp: true, seed: 29 }) },
  { id: 'bed-drive', category: 'music', mood: 'drive', bpm: 100, intensity: 2, duration: 90, variableDuration: true, use: 'Fundo confiante e pulsante para vídeos dinâmicos e shorts (bateria suave).', build: d => musicBed({ dur: d || 90, bpm: 100, chords: [[50, 57, 60, 65], [46, 53, 58, 62], [53, 57, 60, 64], [48, 55, 60, 64]], drums: true, seed: 41, brightness: 0.7 }) },
  { id: 'bed-cinematic', category: 'music', mood: 'cinematic', bpm: 60, intensity: 2, duration: 120, variableDuration: true, use: 'Pads largos com drone grave para documentário e aberturas.', build: d => musicBed({ dur: d || 120, bpm: 60, chords: [[50, 57, 62, 65], [46, 53, 58, 62], [53, 57, 60, 65], [48, 55, 60, 64]], drone: true, seed: 53, brightness: 0.35 }) }
];

/* Pacotes CC0 vendorizados (gravações reais, Kenney): src/assets/sound-packs/catalog.json.
   Ficam no mesmo catálogo — o agente escolhe pelo uso, não pela origem — com licença e fonte por item. */
const PACK_DIR = path.join(__dirname, '..', '..', 'assets', 'sound-packs');
// Estado do carregamento: a interface e o MCP distinguem "sem pacotes" de "pacotes quebrados na instalação".
const PACK_STATUS = { dir: PACK_DIR, loaded: 0, missingFiles: 0, error: null };
try {
  const packs = JSON.parse(fs.readFileSync(path.join(PACK_DIR, 'catalog.json'), 'utf8')).items || [];
  for (const it of packs) if (it && typeof it.id === 'string' && typeof it.file === 'string' && !it.file.includes('..')) {
    const packFile = path.join(PACK_DIR, it.file);
    if (!fs.existsSync(packFile)) { PACK_STATUS.missingFiles++; continue; }
    CATALOG.push({ ...it, packFile }); PACK_STATUS.loaded++;
  }
} catch (e) { PACK_STATUS.error = e.code === 'ENOENT' ? 'Catálogo de pacotes CC0 ausente nesta instalação' : `Catálogo de pacotes CC0 ilegível: ${e.message}`; }
const BY_ID = new Map(CATALOG.map(s => [s.id, s]));
const LIB_DIR = path.join(STORAGE_ROOT, 'library', 'sounds');

function publicEntry(s) {
  const { build, packFile, file, ...rest } = s;
  if (packFile) return { ...rest, source: 'pack', origin: s.source, sourceUrl: s.sourceUrl, license: s.license, recorded: true };
  return { ...rest, source: 'generated', license: 'Original — sintetizado localmente pelo Phanes (sem restrições de terceiros)' };
}

function list(filter = {}) {
  let items = CATALOG.map(publicEntry);
  if (filter.category) {
    const cats = String(filter.category).split(',').map(s => s.trim()).filter(Boolean);
    items = items.filter(s => cats.includes(s.category));
  }
  if (filter.mood) items = items.filter(s => s.mood === filter.mood);
  if (Number.isFinite(+filter.maxIntensity)) items = items.filter(s => s.intensity <= +filter.maxIntensity);
  if (filter.source) items = items.filter(s => s.source === filter.source);
  if (filter.query) {
    const norm = v => String(v || '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase();
    const terms = norm(filter.query).split(/\s+/).filter(Boolean);
    items = items.filter(s => { const hay = norm(`${s.id} ${s.category} ${s.use} ${s.mood || ''} ${s.origin || ''}`); return terms.every(t => hay.includes(t)); });
  }
  if (Number.isFinite(+filter.limit) && +filter.limit > 0) items = items.slice(0, Math.min(400, +filter.limit));
  return items;
}

function ffmpegPath() {
  try { return require('../../integrations/tool-locator').getToolCapabilities().ffmpeg?.path || null; } catch { return null; }
}

const coded = (code, message) => Object.assign(new Error(message), { code });

/** Onde o som fica no cache da biblioteca (existindo ou não). Trilhas longas vão para AAC. */
function target(s, duration) {
  if (s.packFile) { const wav = path.join(LIB_DIR, `${s.id}.wav`); return { wav, file: wav, long: false, duration: s.duration }; }
  const dur = s.variableDuration ? clamp(Math.round(Number(duration) || s.duration), 5, 1200) : s.duration;
  const stem = s.variableDuration ? `${s.id}-${dur}s` : s.id;
  const wav = path.join(LIB_DIR, `${stem}.wav`), m4a = path.join(LIB_DIR, `${stem}.m4a`);
  const long = Boolean(s.variableDuration && dur > 20);
  return { wav, m4a, long, file: long ? m4a : wav, duration: dur };
}

/** Argumentos da conversão de uma gravação do pacote para WAV 48 kHz estéreo (mesmo formato dos sintetizados). */
const packConvertArgs = (s, out) => ['-hide_banner', '-loglevel', 'error', '-y', '-i', s.packFile, '-ar', String(SR), '-ac', '2', '-c:a', 'pcm_s16le', out];
// temporário único: prévia e inserção simultâneas do mesmo som não disputam o mesmo arquivo
const packTmp = wav => `${wav}.${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}.tmp.wav`;
function packConverted(s, wav, tmp, ok) {
  if (!ok || !fs.existsSync(tmp)) { try { fs.rmSync(tmp, { force: true }); } catch {} throw coded('SOUND_CONVERT_FAILED', `Falha ao converter ${s.id}`); }
  try { fs.renameSync(tmp, wav); } catch (e) { fs.rmSync(tmp, { force: true }); if (!fs.existsSync(wav)) throw e; }
}

/**
 * Garante o arquivo do som no cache da biblioteca e devolve seu caminho real.
 * Trilhas e ambientes aceitam duração; trilhas longas são gravadas em AAC.
 * opts.measure=false não mede a loudness (materializeAsync mede depois, sem travar).
 */
function materialize(soundId, opts = {}) {
  const s = BY_ID.get(soundId);
  if (!s) throw coded('SOUND_NOT_FOUND', `Som inexistente na biblioteca: "${soundId}". Use sound_library_list.`);
  const loud = f => opts.measure === false ? undefined : measure(f);
  fs.mkdirSync(LIB_DIR, { recursive: true });
  const { wav, m4a, long, duration: dur } = target(s, opts.duration);
  if (s.packFile) { // gravação CC0: converte uma vez
    if (fs.existsSync(wav)) return { file: wav, fileName: path.basename(wav), duration: s.duration, cached: true, loudness: loud(wav), license: s.license };
    const ff = ffmpegPath();
    if (!ff) throw coded('FFMPEG_UNAVAILABLE', 'FFmpeg indisponível para converter o som do pacote');
    const tmp = packTmp(wav);
    packConverted(s, wav, tmp, spawnSync(ff, packConvertArgs(s, tmp), { windowsHide: true }).status === 0);
    return { file: wav, fileName: path.basename(wav), duration: s.duration, cached: false, loudness: loud(wav), license: s.license };
  }
  if (long && fs.existsSync(m4a)) return { file: m4a, fileName: path.basename(m4a), duration: dur, cached: true, loudness: loud(m4a) };
  if (!long && fs.existsSync(wav)) return { file: wav, fileName: path.basename(wav), duration: dur, cached: true, loudness: loud(wav) };
  const started = Date.now();
  writeWav(wav, s.build(dur));
  if (long) {
    const ff = ffmpegPath();
    if (ff) {
      const r = spawnSync(ff, ['-hide_banner', '-loglevel', 'error', '-y', '-i', wav, '-c:a', 'aac', '-b:a', '192k', m4a], { windowsHide: true });
      if (r.status === 0 && fs.existsSync(m4a)) { try { fs.unlinkSync(wav); } catch {} return { file: m4a, fileName: path.basename(m4a), duration: dur, cached: false, synthSeconds: (Date.now() - started) / 1000, loudness: loud(m4a) }; }
    }
  }
  return { file: wav, fileName: path.basename(wav), duration: dur, cached: false, synthSeconds: (Date.now() - started) / 1000, loudness: loud(wav) };
}

const loudnessArgs = file => ['-hide_banner', '-nostats', '-i', file, '-af', 'ebur128=peak=true', '-f', 'null', '-'];
function parseLoudness(txt) {
  const sum = txt.slice(txt.lastIndexOf('Summary:'));
  const I = /I:\s*(-?[0-9.]+)\s*LUFS/.exec(sum);
  const P = /Peak:\s*(-?[0-9.]+)\s*dBFS/.exec(sum);
  return { integratedLufs: I && +I[1] > -69 ? +I[1] : null, truePeakDbfs: P ? +P[1] : null };
}

/** Loudness integrada (LUFS) e pico do arquivo gerado, medidos uma vez e guardados ao lado do arquivo. */
function measure(file) {
  const meta = `${file}.json`;
  try { return JSON.parse(fs.readFileSync(meta, 'utf8')); } catch {}
  const ff = ffmpegPath();
  if (!ff) return null;
  const r = spawnSync(ff, loudnessArgs(file), { windowsHide: true, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
  const out = parseLoudness(String(r.stderr || ''));
  try { fs.writeFileSync(meta, JSON.stringify(out)); } catch {}
  return out;
}

/**
 * Roda o FFmpeg sem travar o processo: assíncrono e criado fora da thread principal (no Windows o CreateProcess do
 * ffmpeg.exe prende quem chama ~1 s). Devolve { code, stdout: Buffer, stderr: string }.
 */
function ffmpegAsync(args, { stdout = false } = {}) {
  const ff = ffmpegPath();
  if (!ff) return Promise.resolve(null);
  return new Promise(resolve => {
    const p = spawnOffThread(ff, args, { windowsHide: true });
    const out = []; let err = '';
    if (stdout) p.stdout.on('data', d => out.push(d)); else p.stdout.resume();
    p.stderr.setEncoding('utf8');
    p.stderr.on('data', d => { if (err.length < 32 * 1024 * 1024) err += d; });
    p.on('error', () => resolve({ code: -1, stdout: Buffer.alloc(0), stderr: err }));
    p.on('close', code => resolve({ code, stdout: Buffer.concat(out), stderr: err }));
  });
}

/** measure sem travar (FFmpeg assíncrono), com o mesmo cache ao lado do arquivo. */
async function measureAsync(file) {
  const meta = `${file}.json`;
  try { return JSON.parse(fs.readFileSync(meta, 'utf8')); } catch {}
  const r = await ffmpegAsync(loudnessArgs(file));
  if (!r) return null;
  const out = parseLoudness(r.stderr);
  try { fs.writeFileSync(meta, JSON.stringify(out)); } catch {}
  return out;
}

/** Instante (s) do pico de energia de um efeito curto — usado para alinhar o impacto ao corte. Determinístico. */
const PEAK_CACHE = new Map();
// cache em disco: sem ele, cada processo novo decodificava os ~340 sons gravados (minutos no primeiro sound_design)
const PEAK_FILE = () => path.join(LIB_DIR, 'peak-times.json');
let peakDisk = null, peakDirty = false;
const peakKey = s => s.packFile ? (() => { try { const st = fs.statSync(s.packFile); return `${st.size}:${Math.round(st.mtimeMs)}`; } catch { return null; } })() : 'gen';
function savePeaks() { if (!peakDirty) return; peakDirty = false; try { fs.mkdirSync(LIB_DIR, { recursive: true }); const tmp = `${PEAK_FILE()}.${process.pid}.tmp`; fs.writeFileSync(tmp, JSON.stringify(peakDisk)); fs.renameSync(tmp, PEAK_FILE()); } catch {} }
/** Pico já conhecido (memória ou disco), sem decodificar nada: número, null (som sem pico) ou undefined (falta medir). */
function knownPeakTime(soundId) {
  const s = BY_ID.get(soundId);
  if (!s || s.variableDuration) return null;
  if (PEAK_CACHE.has(soundId)) return PEAK_CACHE.get(soundId);
  if (!peakDisk) { try { peakDisk = JSON.parse(fs.readFileSync(PEAK_FILE(), 'utf8')); } catch { peakDisk = {}; } }
  const key = peakKey(s), hit = peakDisk[soundId];
  if (hit && key && hit.k === key && Number.isFinite(hit.t)) { PEAK_CACHE.set(soundId, hit.t); return hit.t; }
  return undefined;
}
// decodificação da gravação (PCM float estéreo 48 kHz) para achar o pico real
const peakDecodeArgs = s => ['-hide_banner', '-loglevel', 'error', '-i', s.packFile, '-ar', String(SR), '-ac', '2', '-f', 'f32le', '-'];
function stereoOf(bytes) {
  // Float32Array pede deslocamento múltiplo de 4 (buffers pequenos podem vir do pool do Node)
  const al = bytes.byteOffset % 4 === 0;
  const f = new Float32Array(al ? bytes.buffer : new Uint8Array(bytes).buffer, al ? bytes.byteOffset : 0, Math.floor(bytes.length / 4));
  const buf = { n: f.length >> 1, L: new Float32Array(f.length >> 1), R: new Float32Array(f.length >> 1) };
  for (let i = 0; i < buf.n; i++) { buf.L[i] = f[2 * i]; buf.R[i] = f[2 * i + 1]; }
  return buf;
}
/** Instante do pico (janelas de 10 ms) de um sinal; guarda em memória e no disco. */
function storePeak(s, buf) {
  const win = Math.max(1, Math.round(SR * 0.01));
  let best = 0, at = 0;
  for (let i = 0; i + win <= buf.n; i += win) {
    let e = 0;
    for (let j = i; j < i + win; j++) e += buf.L[j] * buf.L[j] + buf.R[j] * buf.R[j];
    if (e > best) { best = e; at = i; }
  }
  const t = Math.round(((at + win / 2) / SR) * 1000) / 1000;
  PEAK_CACHE.set(s.id, t);
  const key = peakKey(s);
  if (key) { peakDisk[s.id] = { k: key, t }; if (!peakDirty) { peakDirty = true; setImmediate(savePeaks); } }
  return t;
}
function peakTime(soundId) {
  const known = knownPeakTime(soundId);
  if (known !== undefined) return known;
  const s = BY_ID.get(soundId);
  if (s.packFile) {
    const ff = ffmpegPath(); if (!ff) return null;
    const r = spawnSync(ff, peakDecodeArgs(s), { windowsHide: true, maxBuffer: 256 * 1024 * 1024 });
    if (r.status !== 0 || !r.stdout?.length) return null;
    return storePeak(s, stereoOf(r.stdout));
  }
  return storePeak(s, s.build(s.duration));
}

/**
 * peakTime sem travar o processo: a gravação do pacote é decodificada por um FFmpeg assíncrono (a síncrona custava
 * ~1 s por som, e o catálogo inteiro na primeira vez travava o servidor por minutos). Pedidos simultâneos do mesmo
 * som esperam a mesma decodificação.
 */
const PEAK_PENDING = new Map();
function peakTimeAsync(soundId) {
  const known = knownPeakTime(soundId);
  if (known !== undefined) return Promise.resolve(known);
  if (PEAK_PENDING.has(soundId)) return PEAK_PENDING.get(soundId);
  const s = BY_ID.get(soundId);
  const p = (async () => {
    if (!s.packFile) { await new Promise(r => setImmediate(r)); return storePeak(s, s.build(s.duration)); }
    const r = await ffmpegAsync(peakDecodeArgs(s), { stdout: true });
    if (!r || r.code !== 0 || !r.stdout.length) return null;
    return storePeak(s, stereoOf(r.stdout));
  })().finally(() => PEAK_PENDING.delete(soundId));
  PEAK_PENDING.set(soundId, p);
  return p;
}

/** Executa fn(item) para cada item, no máximo n de cada vez. */
async function eachLimited(items, n, fn) {
  const queue = items.slice();
  await Promise.all(Array.from({ length: Math.min(n, queue.length) }, async () => { while (queue.length) await fn(queue.shift()); }));
}

/** Aquece o pico de vários sons (FFmpeg assíncrono, alguns por vez); depois knownPeakTime responde de imediato. */
function peakTimesAsync(ids, { concurrency = 6 } = {}) {
  return eachLimited([...new Set(ids)].filter(id => knownPeakTime(id) === undefined), concurrency, id => peakTimeAsync(id).catch(() => null));
}

/** Nome da mídia no projeto para um som da biblioteca (estável: reaproveita a importação). */
function projectMediaName(soundId, duration) {
  const s = BY_ID.get(soundId);
  const stem = s?.variableDuration ? `${soundId}-${clamp(Math.round(Number(duration) || s.duration), 5, 1200)}s` : soundId;
  return `lib-${safeId(stem)}${s?.variableDuration && (Number(duration) || s.duration) > 20 ? '.m4a' : '.wav'}`;
}

const matError = (id, e) => ({ id, error: String(e?.message || e).slice(0, 160), code: e?.code || 'SOUND_MATERIALIZE_FAILED' });

/** Síntese (sem medir) numa worker thread: trilhas de dezenas de segundos levam segundos de CPU. Sem worker, gera aqui. */
function synthInWorker(list) {
  const inline = () => list.map(({ id, duration }) => { try { const m = materialize(id, { duration, measure: false }); return { id, duration: m.duration, file: m.file }; } catch (e) { return matError(id, e); } });
  return new Promise(resolve => {
    let w;
    try { w = new (require('node:worker_threads').Worker)(path.join(__dirname, 'sound-warm-worker.js'), { workerData: { sounds: list } }); } catch { return resolve(inline()); }
    let done = false;
    const end = v => { if (!done) { done = true; resolve(v); } };
    w.once('message', end);
    // só gera aqui se a worker caiu antes de responder
    w.once('error', () => { if (!done) end(inline()); });
    w.once('exit', () => { if (!done) end(inline()); });
  });
}

async function convertPackAsync(s, wav) {
  const tmp = packTmp(wav);
  const r = await ffmpegAsync(packConvertArgs(s, tmp));
  if (!r) throw coded('FFMPEG_UNAVAILABLE', 'FFmpeg indisponível para converter o som do pacote');
  packConverted(s, wav, tmp, r.code === 0);
}

/**
 * materialize de vários sons sem travar o processo: gravações do pacote são convertidas e todos os sons medidos por
 * FFmpeg assíncrono (alguns por vez); sons sintetizados que ainda não existem são gerados numa worker thread.
 * sounds: [{ id, duration? }]. Responde na mesma ordem: [{ id, duration, file, loudness } | { id, error, code }].
 */
async function materializeAsync(sounds, { concurrency = 4 } = {}) {
  const list = (sounds || []).filter(s => s && BY_ID.has(s.id));
  const out = new Array(list.length), packs = [], synth = [];
  try { fs.mkdirSync(LIB_DIR, { recursive: true }); } catch {}
  list.forEach(({ id, duration }, i) => {
    const s = BY_ID.get(id), t = target(s, duration);
    if (fs.existsSync(t.file)) out[i] = { id, duration: t.duration, file: t.file };
    else (s.packFile ? packs : synth).push(i);
  });
  await Promise.all([
    eachLimited(packs, concurrency, async i => {
      const s = BY_ID.get(list[i].id), { wav } = target(s);
      try { await convertPackAsync(s, wav); out[i] = { id: s.id, duration: s.duration, file: wav }; } catch (e) { out[i] = matError(s.id, e); }
    }),
    synth.length ? synthInWorker(synth.map(i => list[i])).then(r => r.forEach((m, k) => { out[synth[k]] = m; })) : null
  ]);
  // loudness ao lado do arquivo (o mesmo cache de measure)
  await eachLimited(out.filter(m => m?.file), concurrency, async m => { m.loudness = (await measureAsync(m.file)) || null; });
  return out;
}

module.exports = { PACK_STATUS, SOUND_CATALOG: CATALOG, listSounds: list, materializeSound: materialize, materializeAsync, measureSound: measure, measureSoundAsync: measureAsync, projectMediaName, peakTime, peakTimeAsync, peakTimesAsync, knownPeakTime, LIB_DIR, publicEntry, getSound: id => BY_ID.get(id) };
