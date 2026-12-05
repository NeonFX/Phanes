'use strict';

/**
 * Edição orientada por texto sobre a timeline canônica editada (UI + MCP).
 *
 * - getDocument(): projeta a transcrição local (Faster-Whisper), pausas acústicas e candidatos de fala
 *   (hesitações, gaguejos, retomadas) para as coordenadas reais da timeline editada.
 * - cutRanges(): recorta trechos de palavras selecionados (com ajuste opcional ao meio do silêncio,
 *   ripple delete e preservação de vínculos de legendas/profundidade/J-L) em uma única transação atômica.
 * - removePauses() / removeCandidates(): ações em 1 clique sobre a timeline editada.
 * - highlightKeyword(): cria destaque tipográfico sincronizado à fala (presenter_fx effect="keyword").
 *
 * Regra invariante: transcrição nunca cria legendas visíveis automaticamente.
 */

const crypto = require('node:crypto');
const { timelineEngine } = require('../timeline/timeline-engine');
const { mediaService } = require('../media/media-service');
const { mediaIntelligenceService: mi } = require('../vision/media-intelligence-service');
const { speechEditingService: speech, fold } = require('./speech-editing');
const { USER_TRANSPORTS, isAgent: isAgentCtx } = require('../agent/agent-context');
const compositor = require('../../engine/compositor');
const timebase = require('../../engine/timebase');

const r3 = v => Math.round((Number(v) || 0) * 1000) / 1000;
const tokenOf = s => fold(s).replace(/^[^a-z0-9$%]+|[^a-z0-9$%]+$/g, '');
const fail = (code, message, statusCode = 400) => { throw Object.assign(new Error(message), { code, statusCode }); };
// IDs estáveis entre edições: derivados do clipe e do instante na mídia de origem. Um ID de um documento
// antigo só resolve para a MESMA palavra; se o trecho mudou, ele deixa de existir (nunca aponta para outra).
const wordId = (clipId, srcStart) => `w_${clipId}_${Math.round(Number(srcStart) * 1000)}`;
const pauseId = (clipId, srcStart, kind) => `p_${clipId}_${Math.round(Number(srcStart) * 1000)}${kind === 'leading' ? 'l' : kind === 'trailing' ? 't' : ''}`;

function snapToFrame(t, fps) {
  const f = Number(fps) > 0 ? Number(fps) : 30;
  return Math.round(Math.max(0, t) * f) / f;
}

/** Clipes que carregam a fala audível principal na timeline editada. */
function audibleSpeechClips(timeline, projectId = timeline?.projectId) {
  const tracks = new Map((timeline.tracks || []).map(t => [t.id, t]));
  return (timeline.clips || [])
    .filter(c => {
      if (!c.mediaName || c.mediaKind === 'image' || c.type === 'graphic' || c.type === 'text' || c.type === 'caption' || c.disabled) return false;
      const tr = tracks.get(c.trackId);
      if (!tr || tr.muted || (tr.hidden && tr.type !== 'audio')) return false;
      if (c.linkedAudioId) return false; // vídeo com áudio destacado fala pelo clipe ligado
      if (c.audio?.muted || (c.audio?.volume ?? 1) <= 0.01) return false;
      if (tr.type !== 'video' && tr.type !== 'audio') return false;
      if (tr.type === 'video' && tr.id !== 'v1' && !c.linkedTo) return false;
      if (tr.type === 'audio' && (tr.role === 'music' || tr.role === 'sfx' || tr.role === 'ambience' || tr.id === 'a2' || tr.id === 'a3')) return false;
      if (projectId) {
        const info = mediaService.lookupMediaSync(projectId, c.mediaName);
        if (info && info.audio === false) return false;
      }
      return true;
    })
    .sort((a, b) => a.start - b.start);
}

/** Razão de silêncio acústico em [srcA, srcB] segundo o índice de silêncios da mídia (0..1, ou null sem dados). */
function acousticSilenceRatio(rec, srcA, srcB) {
  const span = srcB - srcA;
  const silences = Array.isArray(rec?.audio?.silences) ? rec.audio.silences : (Array.isArray(rec?.silences) ? rec.silences : null);
  if (!(span > 0.01) || !silences) return null;
  let covered = 0;
  for (const s of silences) {
    const a = Math.max(srcA, Number(s.start) || 0);
    const b = Math.min(srcB, Number(s.end) || 0);
    if (b > a) covered += b - a;
  }
  return r3(Math.min(1, covered / span));
}

/**
 * Monta o documento vivo de transcrição da timeline editada.
 * Inclui blocos, palavras com IDs estáveis, pausas internas, candidatos projetados e overdubs.
 */
function getDocument(projectId, opts = {}) {
  const tl = timelineEngine.getTimeline(projectId);
  const includePauses = opts.includePauses !== false;
  const includeCandidates = opts.includeCandidates !== false;
  const minPause = Math.max(0.2, Math.min(10, Number(opts.minPauseSeconds ?? 0.45) || 0.45));
  const speechClips = audibleSpeechClips(tl, projectId);

  const blocks = [];
  const allWords = [];
  const pauses = [];
  const candidates = [];
  const unanalyzedMedias = new Set();
  const rawCandidatesByMedia = new Map();
  let wordSeq = 0;
  const usedIds = new Set();
  const uniqueId = id => { let out = id, n = 1; while (usedIds.has(out)) out = `${id}_${++n}`; usedIds.add(out); return out; };

  for (const clip of speechClips) {
    const ownerClipId = clip.linkedTo || clip.id;
    const ownerClip = tl.clips.find(c => c.id === ownerClipId) || clip;
    const rec = mi.loadRecord(projectId, clip.mediaName);
    if (!rec?.transcript?.file) {
      if (!clip.overdub && rec?.info?.hasAudio !== false) unanalyzedMedias.add(clip.mediaName);
      if (clip.overdub) {
        const rep = String(clip.overdub.replacementText || '').trim();
        const tokens = rep ? rep.split(/\s+/).filter(Boolean) : ['(overdub)'];
        const totalChars = tokens.reduce((s, t) => s + t.length + 1, 0) || 1;
        const srcIn = Number(clip.inPoint) || 0;
        const srcSpan = compositor.sourceSpan(clip);
        let cursor = clip.start;
        const blockWords = tokens.map((tok, idx) => {
          const frac = (tok.length + 1) / totalChars;
          const wStart = idx === 0 ? clip.start : cursor;
          const wEnd = idx === tokens.length - 1 ? clip.start + clip.duration : cursor + clip.duration * frac;
          cursor = wEnd;
          const srcFracA = clip.duration > 0 ? (wStart - clip.start) / clip.duration : 0;
          const srcFracB = clip.duration > 0 ? (wEnd - clip.start) / clip.duration : 1;
          return {
            id: `w_${clip.id}_o${idx}`,
            index: wordSeq++,
            clipId: clip.id,
            ownerClipId,
            trackId: clip.trackId,
            mediaName: clip.mediaName,
            text: tok,
            token: tokenOf(tok),
            start: r3(wStart),
            end: r3(Math.max(wStart + 0.02, wEnd)),
            srcStart: r3(srcIn + srcSpan * srcFracA),
            srcEnd: r3(srcIn + srcSpan * srcFracB),
            probability: 1,
            overdub: true,
            candidateIds: []
          };
        });
        blocks.push({
          clipId: clip.id,
          ownerClipId,
          trackId: clip.trackId,
          mediaName: clip.mediaName,
          start: r3(clip.start),
          end: r3(clip.start + clip.duration),
          duration: r3(clip.duration),
          overdub: clip.overdub,
          text: rep || '(overdub)',
          words: blockWords
        });
        allWords.push(...blockWords);
      }
      continue;
    }

    const srcIn = Number(clip.inPoint) || 0;
    const srcOut = srcIn + compositor.sourceSpan(clip);
    const rawWords = mi.wordsInRange(projectId, clip.mediaName, srcIn, srcOut)
      .filter(w => Number.isFinite(w.start) && Number.isFinite(w.end) && w.end > w.start);

    if (includeCandidates && !rawCandidatesByMedia.has(clip.mediaName)) {
      try {
        rawCandidatesByMedia.set(clip.mediaName, speech.candidates(projectId, clip.mediaName, { minConfidence: opts.minConfidence || 'low' }).candidates || []);
      } catch {
        rawCandidatesByMedia.set(clip.mediaName, []);
      }
    }

    const blockWords = [];
    for (const w of rawWords) {
      // ignora palavras cujo centro caiu fora da janela recortada do clipe
      const mid = (w.start + w.end) / 2;
      if (mid < srcIn - 0.01 || mid > srcOut + 0.01) continue;
      const clampedStart = Math.max(srcIn, w.start);
      const clampedEnd = Math.min(srcOut, w.end);
      const ts = clip.start + compositor.localTimeForSource(clip, clampedStart);
      const te = clip.start + compositor.localTimeForSource(clip, clampedEnd);
      if (te - ts < 0.015) continue;
      const item = {
        id: uniqueId(wordId(clip.id, clampedStart)),
        index: wordSeq++,
        clipId: clip.id,
        ownerClipId,
        trackId: clip.trackId,
        mediaName: clip.mediaName,
        text: String(w.word || '').trim(),
        token: tokenOf(w.word),
        start: r3(ts),
        end: r3(te),
        srcStart: r3(clampedStart),
        srcEnd: r3(clampedEnd),
        probability: Number.isFinite(w.probability) ? r3(w.probability) : null,
        overdub: Boolean(clip.overdub),
        candidateIds: []
      };
      blockWords.push(item);
      allWords.push(item);
    }

    // Pausas dentro do clipe (entre palavras, no início ou no fim)
    if (includePauses && blockWords.length) {
      const checkPause = (tlA, tlB, sA, sB, kind) => {
        const dur = r3(tlB - tlA);
        if (dur < minPause) return;
        const ratio = acousticSilenceRatio(rec, sA, sB);
        pauses.push({
          id: uniqueId(pauseId(clip.id, sA, kind)),
          clipId: clip.id,
          ownerClipId,
          trackId: ownerClip.trackId,
          mediaName: clip.mediaName,
          kind,
          start: r3(tlA),
          end: r3(tlB),
          duration: dur,
          srcStart: r3(sA),
          srcEnd: r3(sB),
          acousticSilenceRatio: ratio,
          acousticSilent: ratio === null ? true : ratio >= 0.8,
          // ≥ 1 s entre palavras com som medido em boa parte: provável fala que a transcrição perdeu
          possibleSpeech: ratio !== null && ratio < 0.6 && dur >= 1 ? true : undefined
        });
      };
      if (blockWords[0].start - clip.start >= minPause) {
        checkPause(clip.start, blockWords[0].start, srcIn, blockWords[0].srcStart, 'leading');
      }
      for (let i = 1; i < blockWords.length; i++) {
        const prev = blockWords[i - 1], next = blockWords[i];
        if (next.start - prev.end >= minPause) {
          checkPause(prev.end, next.start, prev.srcEnd, next.srcStart, 'internal');
        }
      }
      const clipEnd = clip.start + clip.duration;
      const last = blockWords[blockWords.length - 1];
      if (clipEnd - last.end >= minPause) {
        checkPause(last.end, clipEnd, last.srcEnd, srcOut, 'trailing');
      }
    }

    // Candidatos de disfluência/retomada projetados neste clipe
    if (includeCandidates) {
      const rawCands = rawCandidatesByMedia.get(clip.mediaName) || [];
      for (const c of rawCands) {
        if (!c?.cut) continue;
        const a = Math.max(srcIn, c.cut.start);
        const b = Math.min(srcOut, c.cut.end);
        if (b - a < 0.04) continue;
        // candidato precisa estar majoritariamente presente neste clipe
        if ((b - a) < (c.cut.end - c.cut.start) * 0.5) continue;
        const tlStart = r3(clip.start + compositor.localTimeForSource(clip, a));
        const tlEnd = r3(clip.start + compositor.localTimeForSource(clip, b));
        const matchedWords = blockWords.filter(w => w.end > tlStart + 0.01 && w.start < tlEnd - 0.01);
        const projectedId = `${c.id}@${clip.id}`;
        for (const mw of matchedWords) mw.candidateIds.push(projectedId);
        candidates.push({
          id: projectedId,
          rawId: c.id,
          type: c.type,
          confidence: c.confidence,
          recommend: c.recommend,
          phraseSafe: Boolean(c.phraseSafe),
          clipId: clip.id,
          ownerClipId,
          mediaName: clip.mediaName,
          start: tlStart,
          end: tlEnd,
          savesSeconds: r3(tlEnd - tlStart),
          removes: c.removes,
          keeps: c.keeps || undefined,
          note: c.note,
          wordIds: matchedWords.map(w => w.id)
        });
      }
    }

    blocks.push({
      clipId: clip.id,
      ownerClipId,
      trackId: ownerClip.trackId,
      mediaName: clip.mediaName,
      start: r3(clip.start),
      end: r3(clip.start + clip.duration),
      duration: r3(clip.duration),
      overdub: clip.overdub || undefined,
      text: blockWords.map(w => w.text).join(' '),
      words: blockWords
    });
  }

  const overdubs = (tl.clips || []).filter(c => c.overdub).map(c => ({
    clipId: c.id,
    trackId: c.trackId,
    start: r3(c.start),
    end: r3(c.start + c.duration),
    duration: r3(c.duration),
    mediaName: c.mediaName,
    ...c.overdub
  }));

  // fala sem transcrição: nunca é pausa nem disfluência; candidatos que a atravessam viram "manter"
  const untranscribed = pauses.filter(p => p.possibleSpeech).map(p => ({ clipId: p.clipId, ownerClipId: p.ownerClipId, mediaName: p.mediaName, start: p.start, end: p.end, duration: p.duration, srcStart: p.srcStart, srcEnd: p.srcEnd, soundShare: r3(1 - p.acousticSilenceRatio), note: 'Som entre palavras transcritas: provável fala perdida pela transcrição (retomada, repetição). Ouça antes de cortar; não é pausa.' }));
  for (const c of candidates) {
    const hit = untranscribed.find(u => u.ownerClipId === c.ownerClipId && Math.min(u.end, c.end) - Math.max(u.start, c.start) > 0.5);
    if (hit) { c.recommend = 'keep'; c.phraseSafe = false; c.note = `atravessa ${hit.start.toFixed(2)}–${hit.end.toFixed(2)} s com som fora da transcrição: cortar apagaria fala não transcrita`; }
  }
  const recommendedCount = candidates.filter(c => c.recommend === 'cut' && c.phraseSafe).length;
  const totalPauseSavings = r3(pauses
    .filter(p => p.acousticSilent)
    .reduce((sum, p) => sum + Math.max(0, Number(p.duration || 0) - 0.16), 0));

  let whisperAvailable = false;
  try { whisperAvailable = Boolean(mi.whisperAvailable?.()); } catch {}

  return {
    ok: true,
    projectId,
    revision: tl.revision,
    duration: r3(tl.duration),
    wordCount: allWords.length,
    blockCount: blocks.length,
    pauseCount: pauses.length,
    candidateCount: candidates.length,
    recommendedCandidateCount: recommendedCount,
    estimatedPauseSavings: totalPauseSavings,
    whisperAvailable,
    unanalyzedMedias: [...unanalyzedMedias],
    blocks,
    pauses,
    candidates,
    untranscribed,
    overdubs
  };
}

/** Localiza um intervalo na transcrição editada via citação (quote). */
function resolveQuoteInDoc(doc, quote, after = 0) {
  const words = doc.blocks.flatMap(b => b.words);
  const toks = String(quote || '').split(/\s+/).map(tokenOf).filter(Boolean);
  if (!toks.length) return null;
  for (let i = 0; i + toks.length <= words.length; i++) {
    if (words[i].start < after - 0.05) continue;
    if (toks.every((t, j) => words[i + j].token === t)) {
      return words.slice(i, i + toks.length);
    }
  }
  return null;
}

/**
 * Converte intervalos na timeline editada em operações canônicas de corte (split + deleteClips).
 * Processa sempre em ordem cronológica reversa por clipe para manter IDs e tempos estáveis
 * mesmo quando há múltiplos cortes no mesmo clipe ou cortes que atravessam vários clipes.
 */
function compileCuts(timeline, doc, rawRanges, { ripple = true, snapToSilence = true, isAgent = false } = {}) {
  const fps = timebase.value(timeline.settings.fpsRate || timeline.settings.fps || 30);
  const minCut = Math.max(0.04, 1 / fps);
  const frameEps = Math.max(0.015, 0.75 / fps);
  const tracks = new Map((timeline.tracks || []).map(t => [t.id, t]));
  const protectedRanges = isAgent ? require('../timeline/range-protection').active(timeline) : [];

  // Mapa de palavras por clipe para ajuste suave ao silêncio entre palavras vizinhas
  const wordsByOwner = new Map();
  for (const b of doc.blocks) {
    const list = wordsByOwner.get(b.ownerClipId) || [];
    list.push(...b.words);
    wordsByOwner.set(b.ownerClipId, list);
  }
  for (const list of wordsByOwner.values()) list.sort((a, b) => a.start - b.start);

  // Decompor intervalos por clipe dono (ownerClipId)
  const perClip = new Map();
  const speechOwners = audibleSpeechClips(timeline, doc.projectId).map(c => {
    const owner = timeline.clips.find(x => x.id === (c.linkedTo || c.id)) || c;
    return owner;
  });
  const uniqueOwners = [...new Map(speechOwners.map(c => [c.id, c])).values()].sort((a, b) => a.start - b.start);
  const quiet = acousticQuiet(timeline, doc.projectId);
  const adjustments = [];

  for (const r of rawRanges) {
    const reqStart = Number(r.start), reqEnd = Number(r.end);
    if (!Number.isFinite(reqStart) || !Number.isFinite(reqEnd) || reqEnd <= reqStart + 0.01) continue;
    const targets = r.ownerClipId || r.clipId
      ? uniqueOwners.filter(c => c.id === (r.ownerClipId || r.clipId) || c.linkedAudioId === r.clipId)
      : uniqueOwners.filter(c => c.start < reqEnd - 0.005 && c.start + c.duration > reqStart + 0.005);

    for (const owner of targets) {
      const tr = tracks.get(owner.trackId);
      if (tr?.locked) fail('TRACK_LOCKED', `A faixa "${tr.name}" está bloqueada para edição.`, 409);
      let a = Math.max(owner.start, reqStart);
      let b = Math.min(owner.start + owner.duration, reqEnd);
      if (b - a < minCut) continue;

      // Ajuste seguro ao meio do silêncio entre palavras vizinhas (sem invadir palavras preservadas).
      // O intervalo entre palavras TRANSCRITAS não é silêncio por definição: a transcrição pode ter perdido
      // fala (retomada, frase repetida). A borda só avança pelo trecho que o áudio medido confirma silencioso.
      const reqA = a, reqB = b;
      if (snapToSilence && r.snap !== false) {
        const ws = wordsByOwner.get(owner.id) || [];
        const beforeW = ws.filter(w => w.end <= a + 0.015 && w.start < a - 0.005).pop();
        const afterW = ws.find(w => w.start >= b - 0.015 && w.end > b + 0.005);
        if (beforeW && a > beforeW.end) {
          const gap = a - beforeW.end;
          const target = beforeW.end + Math.min(0.06, gap / 2);
          a = Math.min(a, Math.max(target, quiet.reach(owner.id, a, target)));
        } else if (beforeW && a < beforeW.end && a > beforeW.start) {
          // nunca cortar no meio da palavra anterior
          a = Math.min(b - minCut, beforeW.end + 0.01);
        }
        if (afterW && b < afterW.start) {
          const gap = afterW.start - b;
          const target = afterW.start - Math.min(0.06, gap / 2);
          b = Math.max(b, Math.min(target, quiet.reach(owner.id, b, target)));
        } else if (afterW && b > afterW.start && b < afterW.end) {
          b = Math.max(a + minCut, afterW.start - 0.01);
        }
      }

      a = snapToFrame(Math.max(owner.start, a), fps);
      b = snapToFrame(Math.min(owner.start + owner.duration, b), fps);
      if (b - a < minCut) continue;

      if (protectedRanges.some(p => a < p.end && p.start < b)) {
        fail('PROTECTED_RANGE', `O trecho ${a.toFixed(2)}–${b.toFixed(2)}s está protegido pelo usuário.`, 409);
      }

      const arr = perClip.get(owner.id) || [];
      arr.push({ start: a, end: b, owner });
      perClip.set(owner.id, arr);
      // o que o ajuste mudou em relação ao pedido fica visível (nunca um corte maior em silêncio)
      const grew = r3((reqA - a) + (b - reqB));
      if (Math.abs(grew) >= 0.3) adjustments.push({ clipId: owner.id, requested: [r3(reqA), r3(reqB)], applied: [r3(a), r3(b)], grewSeconds: grew });
    }
  }

  // Mesclar intervalos sobrepostos ou com sobra de flash (< 0,08 s sem palavra) dentro do mesmo clipe
  const merged = [];
  for (const [ownerId, list] of perClip.entries()) {
    list.sort((x, y) => x.start - y.start);
    const ws = wordsByOwner.get(ownerId) || [];
    const out = [];
    for (const seg of list) {
      const prev = out[out.length - 1];
      if (prev && seg.start <= prev.end + 0.08) {
        const hasWordBetween = ws.some(w => w.start >= prev.end - 0.01 && w.end <= seg.start + 0.01);
        if (seg.start <= prev.end || !hasWordBetween) {
          prev.end = Math.max(prev.end, seg.end);
          continue;
        }
      }
      out.push({ ...seg });
    }
    merged.push(...out);
  }

  // Se um corte atinge um clipe de overdub pareado com vídeo mudo em v1, mantém o vídeo pareado sincronizado
  const pairedVideoSegs = [];
  for (const seg of merged) {
    const vId = seg.owner?.overdub?.videoClipId;
    if (!vId || perClip.has(vId)) continue;
    const vclip = (timeline.clips || []).find(x => x.id === vId);
    if (!vclip || vclip.trackId === seg.owner.trackId || !vclip.audio?.muted) continue;
    const vtr = tracks.get(vclip.trackId);
    if (vtr?.locked) fail('TRACK_LOCKED', `A faixa "${vtr.name}" está bloqueada para edição.`, 409);
    const va = Math.max(vclip.start, seg.start);
    const vb = Math.min(vclip.start + vclip.duration, seg.end);
    if (vb - va >= minCut) {
      if (protectedRanges.some(p => va < p.end && p.start < vb)) {
        fail('PROTECTED_RANGE', `O trecho ${va.toFixed(2)}–${vb.toFixed(2)}s está protegido pelo usuário.`, 409);
      }
      pairedVideoSegs.push({ start: va, end: vb, owner: vclip, paired: true });
    }
  }
  merged.push(...pairedVideoSegs);

  // Ordem estritamente reversa (fim → início): cortes tardios não deslocam tempos nem IDs dos anteriores
  merged.sort((x, y) => y.start - x.start);

  const ops = [];
  const cuts = [];
  const trackCutSpans = new Map();
  let seq = 0;
  const tag = crypto.randomBytes(3).toString('hex');
  for (const seg of merged) {
    const c = seg.owner;
    const cStart = c.start;
    const cEnd = c.start + c.duration;
    const atHead = seg.start <= cStart + frameEps;
    const atTail = seg.end >= cEnd - frameEps;
    const cutStart = atHead ? cStart : seg.start;
    const cutEnd = atTail ? cEnd : seg.end;
    if (cutEnd - cutStart < minCut) continue;

    seq++;
    if (atHead && atTail) {
      ops.push({ type: 'deleteClips', clipIds: [c.id], ripple });
    } else if (atHead) {
      const rightId = `tx_${tag}_${seq}r`;
      ops.push({ type: 'splitClip', clipId: c.id, at: cutEnd, newClipId: rightId });
      ops.push({ type: 'deleteClips', clipIds: [c.id], ripple });
    } else if (atTail) {
      const tailId = `tx_${tag}_${seq}t`;
      ops.push({ type: 'splitClip', clipId: c.id, at: cutStart, newClipId: tailId });
      ops.push({ type: 'deleteClips', clipIds: [tailId], ripple });
    } else {
      const rightId = `tx_${tag}_${seq}r`;
      const midId = `tx_${tag}_${seq}m`;
      ops.push({ type: 'splitClip', clipId: c.id, at: cutEnd, newClipId: rightId });
      ops.push({ type: 'splitClip', clipId: c.id, at: cutStart, newClipId: midId });
      ops.push({ type: 'deleteClips', clipIds: [midId], ripple });
    }
    const list = trackCutSpans.get(c.trackId) || [];
    list.push({ start: cutStart, duration: cutEnd - cutStart });
    trackCutSpans.set(c.trackId, list);
    if (!seg.paired) {
      cuts.push({ clipId: c.id, trackId: c.trackId, start: r3(cutStart), end: r3(cutEnd), duration: r3(cutEnd - cutStart) });
    }
  }

  // Overdubs downstream pareados com v1 acompanham o ripple de v1 quando não foram cortados diretamente
  if (ripple) {
    const cutClipIds = new Set(merged.map(s => s.owner.id));
    for (const ov of (timeline.clips || [])) {
      const vId = ov.overdub?.videoClipId;
      if (!vId || cutClipIds.has(ov.id) || cutClipIds.has(vId)) continue;
      const vclip = timeline.clips.find(x => x.id === vId);
      if (!vclip) continue;
      const vShift = (trackCutSpans.get(vclip.trackId) || [])
        .filter(s => s.start < vclip.start - frameEps)
        .reduce((sum, s) => sum + s.duration, 0);
      const aShift = (trackCutSpans.get(ov.trackId) || [])
        .filter(s => s.start < ov.start - frameEps)
        .reduce((sum, s) => sum + s.duration, 0);
      const netDelta = vShift - aShift;
      if (Math.abs(netDelta) > 0.005) {
        ops.push({ type: 'moveClip', clipId: ov.id, start: Math.max(0, r3(ov.start - netDelta)) });
      }
    }
  }

  return { ops, cuts, removedSeconds: r3(cuts.reduce((s, x) => s + x.duration, 0)), adjustments };
}

/**
 * Silêncio medido (índice de silêncios da mídia) projetado na timeline, por clipe dono de fala.
 * reach(owner, from, target): até onde dá para andar de `from` em direção a `target` só por áudio
 * silencioso. Sem índice de silêncios para o trecho, mantém o comportamento antigo (chega ao alvo).
 */
const REACH_GUARD = 0.1; // s de silêncio preservados antes do som medido quando o ajuste ao silêncio estende um corte
function acousticQuiet(timeline, projectId) {
  const clips = audibleSpeechClips(timeline, projectId);
  const recs = new Map();
  const recOf = name => { if (!recs.has(name)) { let r = null; try { r = mi.loadRecord(projectId, name); } catch {} recs.set(name, r); } return recs.get(name); };
  // true = silencioso, false = som, null = sem dado
  const at = (ownerId, t) => {
    const c = clips.find(x => (x.linkedTo || x.id) === ownerId && t >= x.start - 1e-6 && t < x.start + x.duration - 1e-6);
    if (!c) return true; // fora de qualquer clipe de fala: nada audível desta voz
    const rec = recOf(c.mediaName);
    const sil = Array.isArray(rec?.audio?.silences) ? rec.audio.silences : (Array.isArray(rec?.silences) ? rec.silences : null);
    if (!sil) return null;
    const src = compositor.sourceTime(c, t - c.start);
    return sil.some(s => src >= (Number(s.start) || 0) - 0.02 && src <= (Number(s.end) || 0) + 0.02);
  };
  return {
    at,
    /** Som de qualquer voz audível em t (false = som medido; true = silêncio ou nada; null = sem dado). */
    anyAt(t) {
      let unknown = false;
      for (const c of clips) {
        if (t < c.start - 1e-6 || t >= c.start + c.duration - 1e-6) continue;
        const v = at(c.linkedTo || c.id, t);
        if (v === false) return false;
        if (v === null) unknown = true;
      }
      return unknown ? null : true;
    },
    reach(ownerId, from, target) {
      const dir = target >= from ? 1 : -1;
      let t = from;
      while (dir * (target - t) > 1e-6) {
        const next = dir > 0 ? Math.min(target, t + 0.04) : Math.max(target, t - 0.04);
        // para antes da primeira amostra com som, com folga: o detector de silêncio marca o som quando ele já passou do
        // limiar (−30 dB); o ataque da sílaba começa ~50–80 ms antes (medido na retomada da prova C: −45 dB em 62,91 s,
        // limiar em 62,96 s). Nunca recua além do ponto pedido.
        if (at(ownerId, next) === false) return r3(dir > 0 ? Math.max(from, t - REACH_GUARD) : Math.min(from, t + REACH_GUARD));
        t = next;
      }
      return target;
    }
  };
}

/** Recorta palavras ou intervalos da transcrição editada. */
function cutRanges(projectId, opts = {}) {
  const tl = timelineEngine.getTimeline(projectId);
  const expected = timelineEngine.normalizeRevisionId(opts.expectedRevision);
  if (expected && expected !== tl.revision) {
    fail('REVISION_CONFLICT', 'A timeline mudou em outra sessão. Recarregue antes de cortar.', 409);
  }
  const doc = getDocument(projectId, { includePauses: false, includeCandidates: false });
  const allWords = doc.blocks.flatMap(b => b.words);
  const byId = new Map(allWords.map(w => [w.id, w]));

  const rawRanges = [];
  if (Array.isArray(opts.ranges)) {
    for (const r of opts.ranges) {
      if (r && Number.isFinite(+r.start) && Number.isFinite(+r.end)) {
        rawRanges.push({ clipId: r.clipId, ownerClipId: r.ownerClipId, start: +r.start, end: +r.end, snap: r.snap });
      }
    }
  }
  if (Array.isArray(opts.wordIds) && opts.wordIds.length) {
    const missing = opts.wordIds.filter(id => !byId.has(id));
    if (missing.length) fail('WORDS_NOT_FOUND', `${missing.length} palavra(s) não existem mais na timeline editada (${missing.slice(0, 3).join(', ')}). Releia o documento (speech_edit action=document) antes de cortar.`, 409);
    const picked = opts.wordIds.map(id => byId.get(id)).sort((a, b) => a.start - b.start);
    // agrupar palavras contíguas do mesmo clipe em intervalos únicos
    for (const w of picked) {
      const prev = rawRanges[rawRanges.length - 1];
      const contiguous = prev && prev.ownerClipId === w.ownerClipId && w.index === prev._lastIndex + 1;
      if (contiguous) {
        prev.end = Math.max(prev.end, w.end);
        prev._lastIndex = w.index;
      } else {
        rawRanges.push({ clipId: w.clipId, ownerClipId: w.ownerClipId, start: w.start, end: w.end, _lastIndex: w.index });
      }
    }
  }
  if (opts.quote) {
    const matched = resolveQuoteInDoc(doc, opts.quote, Number(opts.after) || 0);
    if (!matched?.length) fail('QUOTE_NOT_FOUND', `Trecho "${opts.quote}" não encontrado na fala editada.`, 404);
    // agrupar por ownerClipId caso a citação atravesse corte
    for (const w of matched) {
      const prev = rawRanges[rawRanges.length - 1];
      if (prev && prev.ownerClipId === w.ownerClipId) prev.end = Math.max(prev.end, w.end);
      else rawRanges.push({ clipId: w.clipId, ownerClipId: w.ownerClipId, start: w.start, end: w.end });
    }
  }

  if (!rawRanges.length) fail('NO_CUT_RANGES', 'Informe ranges, wordIds ou quote válidos para cortar.');

  const isAgent = opts.transport ? !USER_TRANSPORTS.has(opts.transport) : isAgentCtx();
  const compiled = compileCuts(tl, doc, rawRanges, {
    ripple: opts.ripple !== false,
    snapToSilence: opts.snapToSilence !== false,
    isAgent
  });

  if (!compiled.ops.length) {
    return { ok: true, applied: false, dryRun: Boolean(opts.dryRun), cutCount: 0, removedSeconds: 0, revision: tl.revision, note: 'Nenhum trecho cortável encontrado no intervalo informado.' };
  }

  if (opts.dryRun) {
    return { ok: true, applied: false, dryRun: true, cutCount: compiled.cuts.length, removedSeconds: compiled.removedSeconds, cuts: compiled.cuts, operationCount: compiled.ops.length, revision: tl.revision, ...adjustNote(compiled.adjustments) };
  }

  const label = opts.summary || (compiled.cuts.length === 1 ? `Corte por texto (${compiled.removedSeconds}s)` : `Corte por texto (${compiled.cuts.length} trechos, −${compiled.removedSeconds}s)`);
  const applied = timelineEngine.applyOperations(projectId, compiled.ops, {
    expectedRevision: expected || tl.revision,
    client: opts.client || 'mcp-client',
    transport: opts.transport || 'mcp',
    tool: 'speech_edit',
    summary: label
  });

  return {
    ok: true,
    applied: true,
    dryRun: false,
    cutCount: compiled.cuts.length,
    removedSeconds: compiled.removedSeconds,
    cuts: compiled.cuts,
    previousRevision: applied.previousRevision,
    revision: applied.revision,
    duration: r3(applied.timeline.duration),
    ...adjustNote(compiled.adjustments)
  };
}

/** Bordas que o ajuste ao silêncio moveu (≥ 0,3 s) — o agente confere antes de seguir. */
function adjustNote(adjustments = []) {
  if (!adjustments.length) return {};
  const grew = adjustments.filter(a => a.grewSeconds > 0);
  return { adjustments, warnings: grew.length ? [`O ajuste ao silêncio aumentou ${grew.length} corte(s) em ${r3(grew.reduce((s, a) => s + a.grewSeconds, 0))} s além do pedido (só por áudio silencioso medido). Confira com dryRun ou use snapToSilence:false.`] : [] };
}

/** Pausas longas da fala editada e o trecho de cada uma que sai (fica um respiro de keepBreath). */
function pauseCuts(projectId, opts = {}) {
  const minDuration = Math.max(0.25, Math.min(10, Number(opts.minDuration ?? 0.55) || 0.55));
  const keepBreath = Math.max(0.04, Math.min(minDuration - 0.05, Number(opts.keepBreath ?? 0.16)));
  const acousticOnly = opts.acousticOnly !== false;
  const doc = getDocument(projectId, { includePauses: true, includeCandidates: false, minPauseSeconds: minDuration });
  const selectedIds = Array.isArray(opts.pauseIds) && opts.pauseIds.length ? new Set(opts.pauseIds) : null;
  const pauses = doc.pauses.filter(p => {
    if (selectedIds && !selectedIds.has(p.id)) return false;
    if (acousticOnly && !p.acousticSilent) return false;
    if (opts.includeEdges === false && p.kind !== 'internal') return false;
    return p.duration - keepBreath >= 0.08;
  });
  const half = keepBreath / 2;
  const ranges = pauses.map(p => {
    if (p.kind === 'leading') return { ownerClipId: p.ownerClipId, start: p.start, end: Math.max(p.start + 0.04, p.end - keepBreath), snap: false };
    if (p.kind === 'trailing') return { ownerClipId: p.ownerClipId, start: Math.min(p.end - 0.04, p.start + keepBreath), end: p.end, snap: false };
    return { ownerClipId: p.ownerClipId, start: p.start + half, end: p.end - half, snap: false };
  });
  return { doc, pauses, ranges };
}

/** Primeiro corte de uma gravação falada: tira retomadas e hesitações recomendadas e encurta as pausas longas numa transação só. */
function firstCut(projectId, opts = {}) {
  const cands = getDocument(projectId, { includePauses: true, includeCandidates: true, minConfidence: 'low' }).candidates.filter(c => c.recommend === 'cut' && c.phraseSafe);
  const { doc, pauses, ranges: pauseRanges } = pauseCuts(projectId, opts);
  const ranges = [...cands.map(c => ({ ownerClipId: c.ownerClipId, start: c.start, end: c.end, snap: false })), ...pauseRanges];
  if (!ranges.length) {
    return { ok: true, applied: false, dryRun: Boolean(opts.dryRun), cutCount: 0, removedSeconds: 0, retakes: 0, pauses: 0, revision: doc.revision, note: 'A fala já está limpa: nenhuma retomada nem pausa longa para tirar.' };
  }
  const parts = [cands.length && `${cands.length} retomada(s)/hesitação(ões)`, pauses.length && `${pauses.length} pausa(s)`].filter(Boolean).join(', ');
  return { ...cutRanges(projectId, { ...opts, ranges, snapToSilence: false, summary: `Primeiro corte (${parts})` }), retakes: cands.length, pauses: pauses.length };
}

/** Remove ou encurta pausas longas na timeline editada. */
function removePauses(projectId, opts = {}) {
  const { doc, pauses: targetPauses, ranges } = pauseCuts(projectId, opts);
  if (!targetPauses.length) {
    return { ok: true, applied: false, dryRun: Boolean(opts.dryRun), cutCount: 0, removedSeconds: 0, revision: doc.revision, note: 'Nenhuma pausa elegível para encurtar.' };
  }

  return cutRanges(projectId, {
    ...opts,
    ranges,
    snapToSilence: false,
    summary: `Remover pausas (${targetPauses.length} pausa(s))`
  });
}

/** Remove candidatos de disfluência/retomada diretamente na timeline editada. */
function removeCandidates(projectId, opts = {}) {
  const mode = opts.mode || 'recommended';
  const doc = getDocument(projectId, { includePauses: true, includeCandidates: true, minConfidence: opts.minConfidence || 'low' }); // pausas: a fala sem transcrição protege candidatos
  const explicitIds = Array.isArray(opts.ids) && opts.ids.length ? new Set(opts.ids) : null;
  const allowedTypes = Array.isArray(opts.types) && opts.types.length ? new Set(opts.types) : null;

  const picked = doc.candidates.filter(c => {
    if (explicitIds) return explicitIds.has(c.id) || explicitIds.has(c.rawId);
    if (allowedTypes && !allowedTypes.has(c.type)) return false;
    if (mode === 'all') return !/fora da transcrição/.test(c.note || '');
    if (mode === 'high') return c.confidence === 'high' && c.phraseSafe;
    return c.recommend === 'cut' && c.phraseSafe;
  });

  if (!picked.length) {
    return { ok: true, applied: false, dryRun: Boolean(opts.dryRun), cutCount: 0, removedSeconds: 0, revision: doc.revision, note: 'Nenhum candidato elegível encontrado na fala editada.' };
  }

  const ranges = picked.map(c => ({ ownerClipId: c.ownerClipId, start: c.start, end: c.end, snap: false }));
  return cutRanges(projectId, {
    ...opts,
    ranges,
    snapToSilence: false,
    summary: `Limpar vícios de fala (${picked.length} trecho(s))`
  });
}

/** Cria destaque tipográfico sobre o apresentador (presenter_fx effect="keyword") a partir de palavras da transcrição. */
async function highlightKeyword(projectId, opts = {}) {
  const tl = timelineEngine.getTimeline(projectId);
  const expected = timelineEngine.normalizeRevisionId(opts.expectedRevision);
  if (expected && expected !== tl.revision) {
    fail('REVISION_CONFLICT', 'A timeline mudou em outra sessão. Recarregue antes de destacar.', 409);
  }
  const doc = getDocument(projectId, { includePauses: false, includeCandidates: false });
  const allWords = doc.blocks.flatMap(b => b.words);
  const byId = new Map(allWords.map(w => [w.id, w]));
  let start = Number(opts.start);
  let end = Number(opts.end);
  let text = String(opts.text || '').trim();
  let matchedWords = [];

  if (Array.isArray(opts.wordIds) && opts.wordIds.length) {
    const missing = opts.wordIds.filter(id => !byId.has(id));
    if (missing.length) fail('WORDS_NOT_FOUND', `${missing.length} palavra(s) não existem mais na timeline editada. Releia o documento antes de destacar.`, 409);
    const picked = opts.wordIds.map(id => byId.get(id)).sort((a, b) => a.start - b.start);
    start = picked[0].start;
    end = picked[picked.length - 1].end;
    if (!text) text = picked.map(w => w.text).join(' ');
    matchedWords = picked;
  } else if (opts.quote && (!Number.isFinite(start) || !Number.isFinite(end))) {
    const matched = resolveQuoteInDoc(doc, opts.quote, Number(opts.after) || 0);
    if (!matched?.length) fail('QUOTE_NOT_FOUND', `Trecho "${opts.quote}" não encontrado na fala editada.`, 404);
    start = matched[0].start;
    end = matched[matched.length - 1].end;
    if (!text) text = matched.map(w => w.text).join(' ');
    matchedWords = matched;
  }

  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
    fail('INVALID_RANGE', 'Informe wordIds, quote ou start/end válidos para destacar.');
  }
  if (!text) {
    const inSpan = allWords.filter(w => w.end > start + 0.02 && w.start < end - 0.02);
    text = inSpan.map(w => w.text).join(' ').trim();
    matchedWords = inSpan;
  }
  if (!text) fail('KEYWORD_TEXT_REQUIRED', 'Não foi possível determinar o texto do destaque.');

  const duration = Math.max(0.8, r3(end - start + 0.25));
  const dim = opts.dim !== undefined ? Number(opts.dim) : 0.65;
  const hasVideoBase = Boolean(opts.clipId) || tl.clips.some(x =>
    x.mediaKind === 'video' && !x.subject && !x.fx && !x.disabled && x.type !== 'audio' &&
    x.start <= start + 0.05 && x.start + x.duration >= start + 0.5
  );

  if (hasVideoBase) {
    const { presenterFx } = require('../creative/presenter-fx');
    return presenterFx.apply(projectId, {
      effect: 'keyword',
      clipId: opts.clipId,
      start: r3(start),
      duration,
      params: {
        text,
        dim,
        ...(opts.params && typeof opts.params === 'object' ? opts.params : {})
      },
      dryRun: Boolean(opts.dryRun),
      expectedRevision: opts.expectedRevision
    }, { clientName: opts.client || 'mcp-client', transport: opts.transport || 'mcp' });
  }

  // Fallback para timelines somente áudio (sem clipe de vídeo base): cria texto cinético equivalente
  const toks = text.split(/\s+/).filter(Boolean);
  const words = (matchedWords.length === toks.length ? matchedWords : toks).map((item, idx) => {
    if (typeof item === 'string') return { w: item, t: r3(0.05 + idx * 0.16), d: 0.3 };
    return { w: toks[idx] || item.text, t: r3(Math.max(0, item.start - start)), d: r3(Math.max(0.12, item.end - item.start)) };
  });
  const clipId = `kw_${crypto.randomBytes(3).toString('hex')}`;
  const op = {
    type: 'addText',
    clipId,
    text,
    start: r3(start),
    duration,
    preset: 'minimal',
    style: {
      fontFamily: 'Inter',
      fontSize: Math.round(Math.min(tl.settings.width || 1920, tl.settings.height || 1080) * 0.08),
      bold: true,
      uppercase: true,
      color: '#ffffff',
      align: 'center',
      kinetic: { mode: 'heat', activeColor: '#ff3b30', emphasisColor: '#ff3b30', lead: 0.04, cool: 0.4 }
    },
    words,
    backdrop: dim > 0 ? { dim: 0.3 + 0.6 * dim, blur: 0.15 + 0.45 * dim, desaturate: 0.5 * dim, glow: '#ff3b30', fadeIn: 0.3, fadeOut: 0.35 } : undefined
  };
  if (opts.dryRun) {
    return { ok: true, dryRun: true, effect: 'keyword', window: [r3(start), r3(start + duration)], depth: null, text };
  }
  const res = timelineEngine.applyOperations(projectId, [op], {
    expectedRevision: expected || tl.revision,
    client: opts.client || 'mcp-client',
    transport: opts.transport || 'mcp',
    tool: 'speech_edit',
    summary: `Destaque de palavra-chave "${text.slice(0, 40)}"`
  });
  return { ok: true, effect: 'keyword', window: [r3(start), r3(start + duration)], clips: [clipId], revision: res.revision, previousRevision: res.previousRevision };
}

module.exports = {
  textEditingService: {
    getDocument,
    cutRanges,
    removePauses,
    firstCut,
    removeCandidates,
    highlightKeyword,
    audibleSpeechClips,
    acousticQuiet,
    resolveQuoteInDoc,
    tokenOf
  }
};
