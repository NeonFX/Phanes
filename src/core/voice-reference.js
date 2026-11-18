'use strict';
// Canonical local reference inspection: no audio/transcript content is returned or logged.
const fs = require('node:fs'), crypto = require('node:crypto');
const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };
const textHash = text => crypto.createHash('sha256').update(String(text)).digest('hex');
function inspect(file, expectedHash, referenceText, cloneMode) {
  const size = fs.statSync(file).size;
  if (size > 24 * 1024 * 1024) fail('TTS_REFERENCE_SIZE', 'Referência local excede o limite de 24 MiB');
  const b = fs.readFileSync(file), sha256 = crypto.createHash('sha256').update(b).digest('hex');
  if (sha256 !== expectedHash) fail('TTS_REFERENCE_CHANGED', 'O hash da referência diverge do perfil. Preserve o original e crie outro perfil.');
  if (b.toString('ascii', 0, 4) !== 'RIFF' || b.toString('ascii', 8, 12) !== 'WAVE') fail('TTS_REFERENCE_FORMAT', 'Referência canônica deve ser WAV PCM');
  let fmt, audio;
  for (let at = 12; at + 8 <= b.length;) {
    const len = b.readUInt32LE(at + 4), end = at + 8 + len;
    if (end > b.length) fail('TTS_REFERENCE_FORMAT', 'WAV de referência incompleto');
    const tag = b.toString('ascii', at, at + 4);
    if (tag === 'fmt ' && len >= 16) fmt = { format: b.readUInt16LE(at + 8), channels: b.readUInt16LE(at + 10), sampleRate: b.readUInt32LE(at + 12), bits: b.readUInt16LE(at + 22) };
    if (tag === 'data') audio = b.subarray(at + 8, end);
    at = end + (len % 2);
  }
  if (!fmt || !audio || fmt.channels !== 1 || fmt.sampleRate !== 24000 || fmt.format !== 1 || fmt.bits !== 16 || audio.length % 2) fail('TTS_REFERENCE_FORMAT', 'Referência deve ser a cópia canônica mono, 24 kHz, PCM16 do perfil');
  const count = audio.length / 2, duration = count / fmt.sampleRate;
  if (duration < 2 || duration > 60) fail('TTS_REFERENCE_DURATION', 'Referência deve conter entre 2 e 60 segundos');
  let peak = 0, sum = 0, quiet = 0, clipped = 0;
  for (let i = 0; i < audio.length; i += 2) { const sample = audio.readInt16LE(i) / 32768, a = Math.abs(sample); peak = Math.max(peak, a); sum += sample * sample; quiet += a < .003; clipped += a >= .999; }
  const rms = Math.sqrt(sum / count), transcript = String(referenceText || '').trim(), charactersPerSecond = transcript.length / duration;
  if (rms < .0003 || peak < .001) fail('TTS_REFERENCE_SILENT', 'A referência é silenciosa ou tem sinal insuficiente para clonagem');
  // 'prompt' (Chatterbox): só o áudio da referência condiciona a voz; nenhuma transcrição entra
  if (!['icl', 'x-vector', 'prompt'].includes(cloneMode)) fail('TTS_CLONE_MODE', 'Selecione ICL ou x-vector');
  if (cloneMode === 'icl' && !transcript) fail('TTS_REFERENCE_TEXT', 'ICL exige a transcrição exata da referência. Use x-vector se não houver transcrição confiável.');
  if (cloneMode === 'icl' && (charactersPerSecond < 1 || charactersPerSecond > 60)) fail('TTS_REFERENCE_TEXT_MISMATCH', 'O tamanho da transcrição é incompatível com a duração da referência. Confira a correspondência ou use x-vector.');
  return { sha256, bytes: size, duration, sampleRate: fmt.sampleRate, channels: fmt.channels, peak, rms, rmsDbfs: 20 * Math.log10(rms), quietFraction: quiet / count, clippingFraction: clipped / count, cloneMode, transcriptUsed: cloneMode === 'icl', transcriptHash: cloneMode === 'icl' ? textHash(transcript) : null, transcriptCharacters: cloneMode === 'icl' ? transcript.length : 0,
    correspondence: 'ICL depende de transcrição exata revisada. As verificações estruturais não certificam correspondência palavra a palavra nem semelhança vocal.', warnings: [...(clipped / count > .01 ? ['Mais de 1% das amostras estão próximas do limite digital; revise a referência.'] : []), ...(quiet / count > .8 ? ['A referência contém grande proporção de silêncio; revise a gravação.'] : [])] };
}
module.exports = { inspect, textHash };
