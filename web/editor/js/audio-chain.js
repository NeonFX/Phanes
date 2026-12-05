// Cadeias de áudio do preview em WebAudio, montadas a partir dos MESMOS estágios que a exportação
// traduz para FFmpeg (compositor.voiceChain / compositor.masterLimiter). Sem DOM nem estado global:
// o player usa para monitorar e scripts/verify/verify-preview-parity.js usa num OfflineAudioContext para
// medir a diferença real entre preview e exportação.

export const dbToGain = db => Math.pow(10, db / 20);

/*
 * O DynamicsCompressor do WebAudio aplica compensação automática ((1/ganho a 0 dBFS)^0,6, pela
 * especificação); acompressor/alimiter do FFmpeg não. compressorTrimDb devolve o ganho (dB) que
 * desfaz essa compensação. Joelho: o FFmpeg centra o joelho no limiar e o WebAudio começa nele, então
 * o limiar é deslocado meio joelho para baixo em setCompressor.
 */
export function compressorTrimDb(thresholdDb, kneeDb, ratio) {
  const T = thresholdDb, K = kneeDb, R = Math.max(1, ratio);
  const y0 = T + K >= 0
    ? T + (0 - T) * (1 + 1 / R) / 2
    : T + K * (1 + 1 / R) / 2 + (0 - (T + K)) / R; // saída (dB) para entrada a 0 dBFS
  return 0.6 * y0;
}

export function setCompressor(node, { thresholdDb, kneeDb, ratio, attackMs, releaseMs }) {
  node.threshold.value = Math.max(-100, Math.min(0, thresholdDb - kneeDb / 2));
  node.knee.value = Math.max(0, Math.min(40, kneeDb));
  node.ratio.value = Math.max(1, Math.min(20, ratio));
  node.attack.value = Math.max(0, Math.min(1, attackMs / 1000));
  node.release.value = Math.max(0, Math.min(1, releaseMs / 1000));
  return compressorTrimDb(node.threshold.value, node.knee.value, node.ratio.value);
}

/**
 * Nós em série para os estágios de voiceChain. Retorna a lista (vazia = passa direto).
 * O de-esser não tem nó equivalente no WebAudio: fica só na exportação (listado em `skipped`).
 */
export function buildVoiceNodes(ctx, stages) {
  const nodes = [];
  const skipped = [];
  for (const s of stages || []) {
    if (s.type === 'highpass') {
      const f = ctx.createBiquadFilter(); f.type = 'highpass'; f.frequency.value = s.freq; f.Q.value = -3.0103; nodes.push(f); // Butterworth: Q em dB no WebAudio
    } else if (s.type === 'peaking') {
      const f = ctx.createBiquadFilter(); f.type = 'peaking'; f.frequency.value = s.freq; f.Q.value = s.q; f.gain.value = s.gainDb; nodes.push(f);
    } else if (s.type === 'highshelf') {
      const f = ctx.createBiquadFilter(); f.type = 'highshelf'; f.frequency.value = s.freq; f.gain.value = s.gainDb; nodes.push(f);
    } else if (s.type === 'compressor') {
      const c = ctx.createDynamicsCompressor();
      // FFmpeg detecta por RMS; o compressor do WebAudio reage ao pico: +3 dB no limiar equivale (crista de 3 dB)
      const trimDb = setCompressor(c, { thresholdDb: s.thresholdDb + 3, kneeDb: 20 * Math.log10(s.knee), ratio: s.ratio, attackMs: s.attackMs, releaseMs: s.releaseMs });
      const g = ctx.createGain(); g.gain.value = dbToGain(trimDb);
      nodes.push(c, g);
    } else if (s.type === 'gain') {
      const g = ctx.createGain(); g.gain.value = dbToGain(s.gainDb); nodes.push(g);
    } else if (s.type === 'deesser') {
      // sem de-esser dinâmico no WebAudio: shelf com o efeito médio medido na análise da voz
      const f = ctx.createBiquadFilter(); f.type = 'highshelf'; f.frequency.value = 4500; f.gain.value = Number(s.previewShelfDb) || 0; nodes.push(f);
      skipped.push('deesser-dynamics');
    } else if (s.type === 'denoise') {
      // redução de ruído usa WAV cacheado pelo FFmpeg afftdn (paridade exata com a exportação)
      skipped.push('denoise-cached');
    } else skipped.push(s.type);
  }
  for (let i = 0; i < nodes.length - 1; i++) nodes[i].connect(nodes[i + 1]);
  return { nodes, skipped };
}

/** Configura o nó BiquadFilterNode (peaking) no barramento da música para dynamic-eq/hybrid. */
export function configureDuckingFilter(eqNode, spec = {}) {
  if (!eqNode) return;
  eqNode.type = 'peaking';
  eqNode.frequency.value = Number.isFinite(+spec.carveFreqHz) ? +spec.carveFreqHz : 1200;
  eqNode.Q.value = Number.isFinite(+spec.carveQ) ? +spec.carveQ : 1.4;
  eqNode.gain.value = 0;
}

/** Calcula ganhos instantâneos de ducking (broadband + recorte vocal peaking) a partir do sinal de voz. */
export function computeDuckingFrame(samples, spec, curBroadbandGain = 1, curCarveDb = 0) {
  if (!spec?.enabled || !samples?.length) {
    return { broadbandGain: 1, carveGainDb: 0, broadbandTau: 0.12, carveTau: 0.12 };
  }
  let sum = 0;
  for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i];
  const db = 20 * Math.log10(Math.sqrt(sum / samples.length) + 1e-7);
  const atk = (Number(spec.attackMs) || 80) / 1000 / 3;
  const rel = (Number(spec.releaseMs) || 350) / 1000 / 3;

  let broadbandGain = 1;
  let broadbandTau = 0.12;
  if (spec.broadbandEnabled) {
    const excessB = Math.max(0, db - spec.thresholdDb);
    const redB = excessB * (1 - 1 / Math.max(1.01, spec.broadbandRatio || 10));
    broadbandGain = spec.broadbandFloor + (1 - spec.broadbandFloor) * Math.pow(10, -redB / 20);
    broadbandTau = broadbandGain < curBroadbandGain ? atk : rel;
  }

  let carveGainDb = 0;
  let carveTau = 0.12;
  if (spec.carveEnabled) {
    const excessC = Math.max(0, db - spec.thresholdDb);
    const stages = Number(spec.carveStages) || 1;
    const redC = excessC * (1 - 1 / Math.max(1.01, spec.carveRatio || 20)) * stages;
    const gCarve = spec.carveFloor + (1 - spec.carveFloor) * Math.pow(10, -redC / 20);
    carveGainDb = 20 * Math.log10(Math.max(1e-4, gCarve));
    carveTau = carveGainDb < curCarveDb ? atk : rel;
  }
  return { broadbandGain, carveGainDb, broadbandTau, carveTau };
}

/** Limitador do master (mesmo teto da exportação). spec null = neutro. */
export function configureLimiter(comp, trim, spec) {
  if (!spec) {
    comp.threshold.value = 0; comp.ratio.value = 1; comp.knee.value = 0;
    trim.gain.value = 1;
    return;
  }
  const trimDb = setCompressor(comp, { thresholdDb: 20 * Math.log10(spec.ceiling), kneeDb: 0, ratio: 20, attackMs: spec.attackMs, releaseMs: spec.releaseMs });
  trim.gain.value = dbToGain(trimDb);
}
