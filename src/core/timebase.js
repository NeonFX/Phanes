/* Shared project/source timebase. Persist seconds unchanged; convert frame indices only explicitly. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.CSTimebase = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';
  const PRESETS = ['24000/1001', '24/1', '25/1', '30000/1001', '30/1', '50/1', '60000/1001', '60/1'];
  function rate(input = 30) {
    let n, d;
    if (input && typeof input === 'object') { n = Number(input.num); d = Number(input.den); }
    else if (typeof input === 'string' && input.includes('/')) [n, d] = input.split('/').map(Number);
    else {
      const v = Number(input);
      // UI aliases are converted on input, never by rounding the running clock.
      const alias = [[23.976, 24000], [29.97, 30000], [59.94, 60000]].find(([a]) => Math.abs(v - a) < 0.000001 || Math.abs(v - (a === 23.976 ? 24000 : a === 29.97 ? 30000 : 60000) / 1001) < 0.000001);
      if (alias) { n = alias[1]; d = 1001; }
      else { n = Math.round(v * 1000000); d = 1000000; }
    }
    if (!Number.isSafeInteger(n) || !Number.isSafeInteger(d) || n <= 0 || d <= 0 || n / d < 1 || n / d > 240) throw new Error('FPS inválido: use 1–240 ou uma razão positiva num/den.');
    const gcd = (a, b) => b ? gcd(b, a % b) : a;
    const g = gcd(n, d);
    return { num: n / g, den: d / g };
  }
  const value = r => { const q = rate(r); return q.num / q.den; };
  const ffmpeg = r => { const q = rate(r); return `${q.num}/${q.den}`; };
  const frameTime = (frame, r) => { const q = rate(r); return Number(frame) * q.den / q.num; };
  const frameIndex = (seconds, r) => { const q = rate(r); return Math.round(Number(seconds) * q.num / q.den); };
  const snap = (seconds, r) => frameTime(frameIndex(seconds, r), r);
  return { PRESETS, rate, value, ffmpeg, frameTime, frameIndex, snap };
});
