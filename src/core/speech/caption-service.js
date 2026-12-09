'use strict';

/**
 * Legendas: importação de SRT e geração local com Faster-Whisper.
 * As legendas viram clipes "caption" no modelo canônico da timeline (faixa cap1),
 * portanto aparecem no preview, são editáveis e entram na exportação.
 */
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { storage, uid, getDesktopSettings } = require('../storage');
const { timelineEngine } = require('../timeline/timeline-engine');
const { mediaService } = require('../media/media-service');
const compositor = require('../../engine/compositor');
const { whisperModelManager } = require('./whisper-model-manager');
const { getToolCapabilities, getToolCapabilitiesAsync, runExecutable, resolveWhisperModelsDir } = require('../../integrations/tool-locator');
const segmenter = require('./caption-segmenter');

const round = v => Math.round(v * 1000) / 1000;
/** Nome da mídia como a biblioteca mostra ("tutorial.mp4"), não o guardado ("m-<id>_tutorial.mp4"). */
const shownName = (projectId, mediaName) =>
  mediaService.lookupMediaSync(projectId, mediaName)?.displayName || String(mediaName || '').replace(/^(m|seg|vo)-[a-f0-9]{12}_/i, '');
/** Aviso quando o reconhecimento de fala não roda: onde se conserta no app, e o que dá para fazer enquanto isso. */
const WHISPER_MISSING = 'O reconhecimento de fala (Faster-Whisper) não está pronto neste computador. Em Configurações › Sistema, use Reparar; enquanto isso, dá para importar um arquivo .srt.';
/**
 * Linha do worker (transcribe_json.py) como a pessoa lê no progresso. O worker escreve para o log ("Carregando
 * faster-whisper small (cpu, int8)", "CUDA indisponivel…"); só as que dizem algo útil viram texto, as outras ficam fora.
 */
function workerMessage(line, shown) {
  if (/^Carregando faster-whisper/i.test(line)) return `Preparando a transcrição de ${shown}`;
  if (/^CUDA indispon|^Falha em cuda/i.test(line)) return `Placa de vídeo indisponível: transcrevendo ${shown} pelo processador (mais lento)`;
  if (line === 'Revisando siglas em português') return `Conferindo siglas em ${shown}`;
  return null;
}
/** Chave de comparação de nomes: sem caixa, sem acento, sem pontuação, um espaço entre palavras. */
const vocabKey = s => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

class CaptionService {
  constructor() {
    this.jobs = new Map();
  }

  /** Importa texto SRT como legendas na timeline. `offset` desloca todos os tempos (segundos). */
  importSrt(projectId, srtText, options = {}) {
    const subs = require('./subtitle-formats');
    const format = subs.FORMATS.includes(options.format) ? options.format : subs.detect(srtText, options.fileName);
    const segments = subs.parse(srtText, format);
    if (!segments.length) throw new Error(`Nenhuma legenda válida encontrada no arquivo ${format.toUpperCase()}`);
    const offset = Number(options.offset) || 0;
    const captions = segments
      .map(s => ({ text: s.text, start: Math.max(0, s.start + offset), duration: Math.max(0.2, s.end - s.start) }))
      .filter(c => c.start >= 0);
    const result = timelineEngine.applyOperations(
      projectId,
      [{ type: 'addCaptions', trackId: options.trackId || 'cap1', replaceExisting: Boolean(options.replaceExisting), stylePreset: options.stylePreset || undefined, style: options.style, captions }],
      { expectedRevision: options.expectedRevision, client: options.client || 'web-ui', transport: options.transport, tool: 'captions_import_srt', summary: `${captions.length} legendas importadas de ${format.toUpperCase()}` }
    );
    return { ...result, imported: captions.length, format };
  }

  /** Legendas em SRT, VTT ou ASS (mesma origem do SRT). O ASS leva o estilo da primeira legenda da timeline. */
  exportSubtitles(projectId, { format = 'srt', source = 'auto' } = {}) {
    const subs = require('./subtitle-formats');
    const fmt = subs.FORMATS.includes(format) ? format : 'srt';
    if (fmt === 'srt') return { format: fmt, mime: subs.MIME.srt, text: this.exportSrt(projectId, { source }) };
    const items = subs.parse(this.exportSrt(projectId, { source }), 'srt');
    const tl = timelineEngine.getTimeline(projectId);
    const first = tl.clips.filter(c => c.type === 'caption').sort((a, b) => a.start - b.start)[0];
    const W = tl.settings?.width || 1920, H = tl.settings?.height || 1080;
    const s = first?.style || {};
    const y = Number(first?.transform?.y) || 0;
    const style = {
      fontFamily: s.fontFamily, fontSize: s.fontSize ? Math.round(s.fontSize * Math.min(W, H) / 1080) : undefined, bold: s.bold,
      primaryColor: s.color || s.primaryColor, accentColor: s.accentColor, outlineColor: s.strokeColor,
      outlineWidth: s.strokeWidth !== undefined ? Math.min(8, s.strokeWidth / 2) : undefined,
      // mesmas alturas dos kits de marca: topo −0.3, meio 0.16, base = padrão do preset
      position: y <= -0.15 ? 'top' : y > 0.08 && y < 0.24 ? 'middle' : 'bottom'
    };
    return { format: fmt, mime: subs.MIME[fmt], text: subs.serialize(items, fmt, { width: W, height: H, style }) };
  }

  /** Exporta as legendas atuais da timeline em formato SRT. */
  exportSrt(projectId, { source = "auto" } = {}) {
    const tl = timelineEngine.getTimeline(projectId);
    const fmt = s => {
      const ms = Math.round(s * 1000);
      const h = Math.floor(ms / 3600000), m = Math.floor((ms % 3600000) / 60000), sec = Math.floor((ms % 60000) / 1000);
      return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')},${String(ms % 1000).padStart(3, '0')}`;
    };
    // SRT é um arquivo de acessibilidade/plataforma: sai das legendas visíveis quando existem e, sem
    // legendas na tela, da transcrição da fala editada (a transcrição não precisa estar visível)
    let items = tl.clips.filter(c => c.type === 'caption').sort((a, b) => a.start - b.start).map(c => ({ start: c.start, end: c.start + c.duration, text: c.text }));
    if (source === 'transcript' || (source !== 'captions' && !items.length)) {
      tl.projectId = projectId;
      const ws = require('../review/review-evidence').reviewEvidence.editedWords(tl).sort((a, b) => a.start - b.start);
      const segs = []; let cur = null;
      for (const w of ws) {
        if (cur && (w.start - cur.end > 0.6 || cur.words.length >= 12)) { segs.push(cur); cur = null; }
        if (!cur) cur = { start: w.start, end: w.end, words: [] };
        cur.words.push({ word: w.text, start: w.start, end: w.end }); cur.end = w.end;
      }
      if (cur) segs.push(cur);
      items = [];
      for (const s of segs) for (const c of this.chunkSegments([{ start: s.start, end: s.end, text: s.words.map(w => w.word).join(' '), words: s.words }], 42)) items.push({ start: c.start, end: c.end, text: c.text });
      items = segmenter.timeCaptions(items).map(c => ({ start: c.start, end: c.start + c.duration, text: c.text }));
    }
    return items.map((c, i) => `${i + 1}\n${fmt(c.start)} --> ${fmt(c.end)}\n${c.text}\n`).join('\n');
  }

  /** Nomes e termos que o usuário fala (Configurações › Transcrição): ajudam o reconhecimento a escrevê-los certo. */
  vocabulary() {
    return String(getDesktopSettings().whisperVocabulary || '').split(',').map(t => t.trim()).filter(Boolean);
  }

  /**
   * Guarda nomes que o usuário corrigiu na transcrição ("Fanes" → "Phanes") para as próximas transcrições.
   * Só entram palavras com cara de nome: maiúscula no meio ("CapCut"), letra com número ("4K") ou inicial
   * maiúscula. Devolve os termos novos.
   */
  learnVocabulary(texts) {
    const known = this.vocabulary();
    const have = new Set(known.map(t => t.toLowerCase()));
    const added = [];
    for (const text of texts || []) {
      const clean = String(text || '').replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '').replace(/\s+/g, ' ');
      const nameLike = clean.split(' ').every(t => /^\p{Lu}/u.test(t) || /^(de|da|do|dos|das|e)$/.test(t)) || /\p{Ll}\p{Lu}|\p{L}\d|\d\p{L}/u.test(clean);
      if (clean.length < (/\d/.test(clean) ? 2 : 3) || clean.length > 48 || clean.split(' ').length > 4 || !nameLike || have.has(clean.toLowerCase())) continue;
      have.add(clean.toLowerCase()); added.push(clean);
    }
    if (added.length) require('../lib/desktop-settings').saveDesktopSettings({ whisperVocabulary: [...added, ...known].join(', ') });
    return added;
  }

  /**
   * Guarda como o reconhecedor ouviu um nome do vocabulário ("Fano" → "Phanes"): na próxima transcrição, o
   * mesmo engano já sai corrigido. Só vale para nomes que estão em "Nomes e termos" (tirar o nome de lá
   * desliga a troca) e só quando o que foi ouvido é diferente de fato, não só na caixa.
   */
  learnAliases(pairs) {
    const terms = new Map(this.vocabulary().map(t => [vocabKey(t), t]));
    const aliases = { ...(getDesktopSettings().whisperAliases || {}) };
    let added = 0;
    for (const { from, to } of pairs || []) {
      const heard = vocabKey(from), term = terms.get(vocabKey(to));
      if (!term || !heard || heard === vocabKey(term) || heard.replace(/ /g, '') === vocabKey(term).replace(/ /g, '') || heard.split(' ').length > 3 || aliases[heard] === term) continue;
      aliases[heard] = term; added++;
    }
    if (added) require('../lib/desktop-settings').saveDesktopSettings({ whisperAliases: aliases });
    return added;
  }

  /**
   * Escreve os nomes do vocabulário do jeito do usuário numa transcrição recém-feita:
   *  - mesma palavra com outra caixa ou sem acento ("capcut", "CAPCut" → "CapCut");
   *  - nome partido em pedaços ("CAP CUT" → "CapCut");
   *  - engano que o usuário já corrigiu antes ("Fano" → "Phanes"), quando o reconhecedor o escreve como nome.
   * A pontuação colada e o tempo das palavras são mantidos.
   */
  applyVocabularySpelling(result, terms, aliases = {}, { literalAliases = false } = {}) {
    const whole = new Map(terms.map(t => [vocabKey(t), t]));
    const glued = new Map(terms.filter(t => !/\s/.test(t)).map(t => [vocabKey(t), t]));
    const heard = new Map(Object.entries(aliases || {}).filter(([, to]) => whole.has(vocabKey(to))));
    if (!whole.size) return result;
    const split = w => /^([^\p{L}\p{N}]*)(.*?)([^\p{L}\p{N}]*)$/u.exec(String(w || ''));
    for (const seg of result.segments || []) {
      const words = seg.words || [];
      let changed = false;
      for (let i = 0; i < words.length; i++) {
        for (let n = Math.min(4, words.length - i); n >= 1; n--) {
          const parts = words.slice(i, i + n).map(w => split(w.word));
          // pontuação só nas pontas do trecho: "São Paulo," casa; "São, Paulo" não
          if (parts.some((p, k) => !p || !p[2] || (k > 0 && p[1]) || (k < n - 1 && p[3]))) continue;
          const cores = parts.map(p => p[2]);
          const spaced = vocabKey(cores.join(' '));
          const names = cores.every(c => /^\p{Lu}/u.test(c));
          const linked = !literalAliases || words.slice(i + 1, i + n).every((w, k) => !w.startsSentence && w.start - words[i + k].end < 0.5);
          const term = linked && (whole.get(spaced) || (n > 1 ? glued.get(spaced.replace(/ /g, '')) : null) || (names || literalAliases ? heard.get(spaced) : null));
          if (!term || term === cores.join(' ')) continue;
          const out = term.split(' ');
          const lead = parts[0][1], trail = parts[n - 1][3];
          if (out.length === n) out.forEach((t, k) => { words[i + k].word = (k ? '' : lead) + t + (k === n - 1 ? trail : ''); });
          else {
            // número de palavras diferente: o trecho vira as palavras do nome, dividindo o mesmo intervalo
            const a = words[i].start, b = words[i + n - 1].end, each = (b - a) / out.length;
            words.splice(i, n, ...out.map((t, k) => ({ ...words[i], ...(k && words[i].startsSentence ? { startsSentence: false } : {}),
              word: (k ? '' : lead) + t + (k === out.length - 1 ? trail : ''), start: Math.round((a + each * k) * 1000) / 1000, end: Math.round((a + each * (k + 1)) * 1000) / 1000 })));
          }
          changed = true; i += out.length - 1;
          break;
        }
      }
      if (changed) seg.text = words.map(w => w.word).join(' ').replace(/\s+([,.!?;:%])/g, '$1');
    }
    return result;
  }

  channelSpelling(words, vocabulary) {
    if (!vocabulary?.length) return words;
    const aliases = Object.fromEntries(vocabulary.map(({ from, to }) => [vocabKey(from), to]));
    const terms = [...new Set(Object.values(aliases))];
    const result = { segments: [{ words: words.map(w => ({ ...w, word: w.text })) }] };
    this.applyVocabularySpelling(result, terms, aliases, { literalAliases: true });
    return result.segments[0].words.map(({ word, ...w }) => ({ ...w, text: word }));
  }

  whisperStatus() {
    const caps = getToolCapabilities();
    const list = whisperModelManager.listModels();
    const readyModels = list.models.filter(m => m.status === 'ready').map(m => m.id);
    const gpu = require('./whisper-cuda').inspectWhisperGpu();
    return {
      available: Boolean(caps.python.available && caps.python.fasterWhisper),
      python: caps.python.path || null,
      defaultModel: list.defaultModel,
      modelsDir: resolveWhisperModelsDir(),
      modelsReady: readyModels,
      device: gpu.effectiveDevice || caps.python.recommendedDevice || 'cpu',
      gpu
    };
  }

  /** Transcreve uma mídia (com cache em analysis/<nome>.whisper.json). */
  async transcribeFile(projectId, mediaName, { language = 'auto', model, signal, onProgress, localFilesOnly, reuseExisting = false, force = false } = {}) {
    // a legenda automática começa logo depois da primeira importação, quando a descoberta das ferramentas pode estar
    // rodando na worker: espera sem travar, senão whisperStatus (síncrona) refaria a descoberta na thread do servidor
    await getToolCapabilitiesAsync().catch(() => null);
    const status = this.whisperStatus();
    if (!status.available) {
      throw Object.assign(new Error(WHISPER_MISSING), { code: 'WHISPER_UNAVAILABLE' });
    }
    const selectedModel = model || getDesktopSettings().whisperDefaultModel || 'small';
    const resolvedModel = whisperModelManager.resolveModelPath(selectedModel);
    const paths = storage.projectPaths(projectId);
    const filePath = mediaService.resolveMediaFile(projectId, mediaName);
    const outFile = path.join(paths.analysis, `${path.basename(mediaName)}.whisper.${selectedModel}.${language}.json`);
    const syncIntel = (filePathOnDisk, data) => {
      try { require('../vision/media-intelligence-service').mediaIntelligenceService.syncTranscriptFile(projectId, mediaName, filePathOnDisk, data); } catch {}
      return data;
    };
    if (fs.existsSync(outFile)) {
      try {
        const saved = JSON.parse(await fsp.readFile(outFile, 'utf8'));
        if (!force || saved.corrections?.length) return syncIntel(outFile, await this.ensureWordTiming(projectId, filePath, outFile, saved, signal));
      } catch {}
    }
    // sem modelo escolhido: a fala já transcrita (pela análise automática da importação, com outro modelo) serve
    if (reuseExisting && !force) {
      const base = `${path.basename(mediaName)}.whisper.`;
      let names = []; try { names = fs.readdirSync(paths.analysis); } catch {}
      const other = names.filter(n => n.startsWith(base) && (language === 'auto' || n.endsWith(`.${language}.json`) || n.endsWith('.auto.json')) && n.endsWith('.json'))
        .map(n => path.join(paths.analysis, n)).sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];
      if (other) { try { return syncIntel(other, await this.ensureWordTiming(projectId, filePath, other, JSON.parse(await fsp.readFile(other, 'utf8')), signal)); } catch {} }
    }
    const script = path.resolve(__dirname, '..', '..', '..', 'transcribe_json.py');
    const tmp = `${outFile}.${uid('whisper')}.tmp`;
    const pyArgs = [script, filePath, tmp, language, selectedModel];
    if (localFilesOnly) {
      if (!resolvedModel?.path) throw Object.assign(new Error('Instale um modelo local de transcrição em Configurações para analisar esta mídia.'), { code: 'WHISPER_MODEL_LOCAL_REQUIRED' });
      pyArgs.push('--local-files-only');
    }
    if (resolvedModel?.path) {
      pyArgs.push('--model-dir', resolvedModel.path);
    }
    const terms = this.vocabulary();
    if (terms.length) pyArgs.push('--hotwords', terms.join(', '));
    let release;
    const shown = shownName(projectId, mediaName);
    let transcribing = false;
    const requestedDevice = process.env.CREATIVE_STUDIO_WHISPER_DEVICE || getDesktopSettings().whisperDevice || 'auto';
    if (requestedDevice === 'cpu') {
      pyArgs.push('--device', 'cpu');
    } else {
      try {
        release = require('../gpu-lease').acquire('whisper');
        if (requestedDevice === 'cuda') pyArgs.push('--device', 'cuda');
      }
      catch (error) {
        if (error.code !== 'GPU_BUSY') throw error;
        pyArgs.push('--device', 'cpu');
      }
    }
    try {
      const cudaEnv = require('./whisper-cuda').buildCudaEnv({
        PYTHONIOENCODING: 'utf-8',
        PYTHONUTF8: '1',
        CREATIVE_STUDIO_FFMPEG: getToolCapabilities().ffmpeg.path || 'ffmpeg',
        CREATIVE_STUDIO_WHISPER_MODELS_DIR: resolveWhisperModelsDir()
      });
      await runExecutable(status.python, pyArgs, {
        timeout: 2 * 60 * 60 * 1000,
        signal,
        env: cudaEnv,
        onStdoutLine: line => {
          if (!onProgress) return;
          const t = line.trim();
          const m = /^PROGRESS\s+([0-9.]+)/.exec(t);
          // o primeiro avanço troca "Preparando…" por "Transcrevendo…"; os seguintes só mexem na porcentagem
          if (m) {
            onProgress(Math.min(1, +m[1]), transcribing ? null : `Transcrevendo ${shown}`);
            transcribing = true;
            return;
          }
          const msg = t && workerMessage(t, shown);
          if (msg) onProgress(null, msg);
        }
      });
      if (terms.length) {
        try { await fsp.writeFile(tmp, JSON.stringify(this.applyVocabularySpelling(JSON.parse(await fsp.readFile(tmp, 'utf8')), terms, getDesktopSettings().whisperAliases))); } catch { /* a transcrição segue como veio */ }
      }
      // Uma correção feita no editor enquanto o modelo rodava continua valendo.
      const current = force ? await fsp.readFile(outFile, 'utf8').then(JSON.parse).catch(() => null) : null;
      if (current?.corrections?.length) return current;
      await fsp.rename(tmp, outFile);
    } finally {
      release?.();
      await fsp.rm(tmp, { force: true }).catch(() => {});
    }
    return syncIntel(outFile, JSON.parse(await fsp.readFile(outFile, 'utf8')));
  }

  /**
   * Transcrição feita antes do ajuste fino do tempo das palavras: ajusta agora, sem transcrever de novo
   * (só relê o áudio; texto e correções do usuário ficam como estão). Se algo falhar, a transcrição segue como era.
   */
  async ensureWordTiming(projectId, mediaPath, file, data, signal) {
    if (!data || Number(data.wordTiming) >= 2 || !(data.segments || []).some(s => s.words?.length)) return data;
    await getToolCapabilitiesAsync().catch(() => null);
    const status = this.whisperStatus();
    if (!status.available) return data;
    const tmp = `${file}.${uid('retime')}.tmp`;
    try {
      await fsp.copyFile(file, tmp);
      await runExecutable(status.python, [path.resolve(__dirname, '..', '..', '..', 'transcribe_json.py'), mediaPath, tmp, '--retime'], {
        timeout: 20 * 60 * 1000, signal,
        env: { PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1', CREATIVE_STUDIO_FFMPEG: getToolCapabilities().ffmpeg.path || 'ffmpeg' }
      });
      const next = JSON.parse(await fsp.readFile(tmp, 'utf8'));
      if (Number(next.wordTiming) < 2 || (next.segments || []).length !== data.segments.length) return data;
      await fsp.rename(tmp, file);
      try { const { mediaIntelligenceService: mi } = require('../vision/media-intelligence-service'); mi.recordCache?.clear?.(); mi.wordCache = null; } catch { /* sem índice carregado */ }
      return next;
    } catch {
      return data;
    } finally {
      await fsp.rm(tmp, { force: true }).catch(() => {});
    }
  }

  /**
   * Quebra segmentos da transcrição em legendas usando os tempos por palavra (ver caption-segmenter):
   * fecha em fim de frase, pausa ou vírgula, sem artigo ou preposição pendurado. Segmento sem palavras
   * (transcrição antiga, SRT) passa inteiro.
   */
  chunkSegments(segments, maxChars = 42) {
    const out = [];
    for (const seg of segments) {
      const words = Array.isArray(seg.words) ? seg.words : [];
      if (!words.length) { out.push({ start: seg.start, end: seg.end, text: seg.text, words }); continue; }
      out.push(...segmenter.segmentWords(words, { maxChars }));
    }
    return out;
  }

  /**
   * Quanto texto cabe numa legenda deste projeto com este estilo: no máximo duas linhas na largura real
   * (fonte, tamanho, caixa alta e formato do projeto contam). Sem o medidor de texto, vale o limite pedido.
   * Devolve { maxChars, lines(text) → número de linhas, ou null }.
   */
  captionLimit(timeline, options = {}) {
    const requested = Math.max(8, Math.min(120, Math.round(Number(options.maxChars) || 42)));
    try {
      if (!this.measureCtx) {
        const lib = require('@napi-rs/canvas');
        require('../fonts').registerBundledFonts(lib);
        this.measureCtx = lib.createCanvas(8, 8).getContext('2d');
      }
      const presetKey = compositor.CAPTION_PRESETS.includes(options.stylePreset) ? options.stylePreset : (timeline.settings?.captionPreset || timeline.brand?.captionPreset || 'caption');
      const style = { ...require('../timeline/timeline-ops-ext').presetStyle(timeline, presetKey), ...(options.style || {}) };
      const lines = (text, words) => compositor.layoutClipText(this.measureCtx, { type: 'caption', text, words, style }, timeline).lines.length;
      // largura média de um caractere neste estilo, medida num texto corrido
      const sample = 'A legenda precisa aparecer junto com a fala e quebrar no lugar certo';
      const wide = compositor.layoutText(this.measureCtx, { type: 'text', text: sample, style: { ...style, maxWidth: 1 } }, { settings: { width: 100000 } });
      const lineChars = Math.floor((timeline.settings.width * Math.min(1, Math.max(0.1, Number(style.maxWidth) || 0.86))) / (wide.textW / sample.length));
      return { maxChars: Math.max(10, Math.min(requested, Math.floor(lineChars * 2 * 0.92))), lines };
    } catch {
      return { maxChars: requested, lines: null };
    }
  }

  /** Divide as palavras em legendas que cabem em duas linhas; a que passar disso é dividida de novo. */
  fitChunks(words, limit, depth = 0) {
    const out = [];
    for (const c of segmenter.segmentWords(words, { maxChars: limit.maxChars })) {
      if (limit.lines && depth < 3 && c.words.length > 1 && limit.lines(c.text, c.words) > 2) out.push(...this.fitChunks(c.words, { ...limit, maxChars: Math.max(8, Math.floor(c.text.length * 0.72)) }, depth + 1));
      else out.push(c);
    }
    return out;
  }

  /** Clipes da timeline cujo áudio deve ser transcrito. */
  resolveTargets(timeline, options = {}) {
    const trackMap = new Map(timeline.tracks.map(t => [t.id, t]));
    let clips = timeline.clips.filter(c => c.mediaName && c.mediaKind !== 'image' && c.type !== 'text' && c.type !== 'caption' && !c.freeze);
    if (options.clipId) clips = clips.filter(c => c.id === options.clipId);
    else if (Array.isArray(options.clipIds)) clips = clips.filter(c => options.clipIds.includes(c.id));
    else if (options.trackId) clips = clips.filter(c => c.trackId === options.trackId);
    else {
      clips = clips.filter(c => {
        const tr = trackMap.get(c.trackId);
        return tr && !tr.muted && !c.audio?.muted && !['music', 'sfx'].includes(tr.role);
      });
    }
    return clips.filter(c => {
      const info = mediaService.lookupMediaSync(timeline.projectId, c.mediaName);
      return !info || info.audio;
    });
  }

  async generateCaptions(projectId, options = {}, hooks = {}) {
    timelineEngine.assertSequence(projectId, options.sequence);
    timelineEngine.assertRevision(projectId, options.expectedRevision);
    const sequence = storage.projectPaths(projectId).sequence;
    const timeline = timelineEngine.getTimeline(projectId);
    if (!options.clipId && Array.isArray(options.clipIds) && !options.clipIds.length) {
      throw new Error('Selecione pelo menos um clipe com fala para gerar legendas.');
    }
    const targets = this.resolveTargets(timeline, options);
    if (!targets.length) throw new Error('Nenhum clipe com áudio de fala encontrado na timeline para gerar legendas');
    const medias = [...new Set(targets.map(c => c.mediaName))];
    const transcripts = new Map();
    for (let i = 0; i < medias.length; i++) {
      // "Transcrevendo" só quando o worker começa a avançar (transcribeFile troca o texto)
      hooks.onProgress?.(i / medias.length, `Preparando a transcrição de ${shownName(projectId, medias[i])}`);
      const tr = await this.transcribeFile(projectId, medias[i], {
        language: options.language || 'auto',
        model: options.model || getDesktopSettings().whisperDefaultModel || 'small',
        reuseExisting: !options.model,
        signal: hooks.signal,
        onProgress: (p, msg) => hooks.onProgress?.(p !== null ? (i + p) / medias.length : null, msg)
      });
      transcripts.set(medias[i], tr);
    }

    hooks.signal?.throwIfAborted();
    const limit = this.captionLimit(timeline, options);
    const selectedOnly = Boolean(options.clipId) || Array.isArray(options.clipIds);
    const contentEnd = compositor.productionDuration({ ...timeline, clips: timeline.clips.filter(c => c.type !== 'caption') }).duration;
    const items = [];
    for (const clip of targets) {
      if (clip.start >= contentEnd) continue;
      const tr = transcripts.get(clip.mediaName);
      const srcIn = clip.inPoint;
      const srcOut = srcIn + compositor.sourceOffset(clip, Math.min(clip.duration, contentEnd - clip.start));
      const toTimeline = t => clip.start + compositor.localTimeForSource(clip, Math.min(srcOut, Math.max(srcIn, t)));
      const bounds = selectedOnly
        ? { minStart: clip.start, maxEnd: Math.min(contentEnd, clip.start + clip.duration) }
        : { maxEnd: contentEnd };
      const segments = tr.segments || [];
      // a fala do trecho usado, palavra a palavra (a legenda não depende de onde o reconhecedor cortou os segmentos)
      const words = segments.flatMap(s => s.words || []).filter(w => (w.start + w.end) / 2 >= srcIn && (w.start + w.end) / 2 <= srcOut);
      for (const c of this.fitChunks(words, limit)) {
        const start = toTimeline(c.start);
        items.push({ ...bounds, text: c.text, start, end: toTimeline(c.end), words: c.words.map(w => ({ w: w.word, t: Math.max(0, toTimeline(w.start) - start), d: Math.max(0.001, toTimeline(w.end) - toTimeline(w.start)) })) });
      }
      // segmentos sem tempo por palavra (transcrições antigas): entram pelo texto do segmento
      for (const s of segments) {
        if ((s.words || []).length || s.end <= srcIn + 0.05 || s.start >= srcOut - 0.05) continue;
        items.push({ ...bounds, text: s.text, start: toTimeline(s.start), end: toTimeline(s.end) });
      }
    }
    const captions = segmenter.timeCaptions(items.filter(c => c.end - c.start > 0.001 || c.words?.length));
    if (!captions.length) throw new Error('A transcrição não encontrou fala nos trechos usados na timeline');

    const trackId = timeline.tracks.find(t => t.id === options.trackId)?.type === 'caption' ? options.trackId : 'cap1';
    const replaceExisting = options.replaceExisting !== false;
    const operations = [];
    if (selectedOnly && replaceExisting) {
      const clipIds = timeline.clips.filter(c => c.type === 'caption' && c.trackId === trackId &&
        targets.some(t => c.start < round(t.start + t.duration) && round(c.start + c.duration) > t.start)).map(c => c.id);
      if (clipIds.length) operations.push({ type: 'deleteClips', clipIds });
    }
    operations.push({ type: 'addCaptions', trackId, replaceExisting: replaceExisting && !selectedOnly, exactDuration: true, stylePreset: options.stylePreset, style: options.style, captions });
    const result = timelineEngine.applyOperations(projectId, operations, {
      sequence, expectedRevision: timeline.revision, client: options.client || 'web-ui', transport: options.transport,
      tool: 'captions_generate', summary: `${captions.length} legendas geradas com Faster-Whisper`
    });
    return { ok: true, generated: captions.length, language: [...transcripts.values()][0]?.language || null, revision: result.revision, timeline: result.timeline };
  }

  /** Versão assíncrona com acompanhamento (usada pela interface web). */
  startGenerateJob(projectId, options = {}) {
    const job = { id: uid('capjob'), projectId, status: 'running', progress: 0, step: 'Preparando transcrição', error: null, result: null, createdAt: new Date().toISOString() };
    const controller = new AbortController();
    job.cancel = () => controller.abort();
    this.jobs.set(job.id, job);
    this.generateCaptions(projectId, options, {
      signal: controller.signal,
      onProgress: (p, msg) => {
        if (p !== null && Number.isFinite(p)) job.progress = Math.round(p * 100);
        if (msg) job.step = msg;
      }
    }).then(res => {
      job.status = 'completed';
      job.progress = 100;
      job.step = `${res.generated} legendas geradas`;
      job.result = { generated: res.generated, language: res.language, revision: res.revision };
    }).catch(err => {
      job.status = controller.signal.aborted ? 'cancelled' : 'failed';
      job.error = String(err.message || err).slice(0, 600);
      job.step = job.status === 'cancelled' ? 'Cancelado' : 'Falha na geração de legendas';
    });
    return this.publicJob(job);
  }

  publicJob(job) {
    if (!job) return null;
    const { cancel, ...rest } = job;
    return rest;
  }

  getJob(id) { return this.publicJob(this.jobs.get(id)); }

  cancelJob(id) {
    const job = this.jobs.get(id);
    if (job && job.status === 'running') job.cancel();
    return this.publicJob(job);
  }
}

const captionService = new CaptionService();
module.exports = { captionService, CaptionService, workerMessage };
