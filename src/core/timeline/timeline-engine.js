'use strict';
const timebase = require('../../engine/timebase');

const fs = require('node:fs');
const path = require('node:path');
const { storage, uid, safeId, atomicWriteJsonSync, atomicWriteFileSync, sweepStaleTempFiles } = require('../storage');
const compositor = require('../../engine/compositor');
const ext = require('./timeline-ops-ext');
const { bindCaptions, syncLinks } = require('./timeline-links');

// Versões automáticas: depois de editar, o projeto ganha um ponto de restauração (no máximo um a cada 10 min,
// decidido pelo serviço de backup). O temporizador não segura o processo e agrupa rajadas de operações.
const autoVersionTimers = new Map();
function scheduleAutoVersion(projectId) {
  if (process.env.CREATIVE_STUDIO_AUTO_VERSIONS === '0' || autoVersionTimers.has(projectId)) return;
  const timer = setTimeout(() => {
    autoVersionTimers.delete(projectId);
    try { require('../project/backup-recovery-service').backupRecoveryService.autoVersion(projectId); } catch {}
  }, 2000);
  timer.unref?.();
  autoVersionTimers.set(projectId, timer);
}

/**
 * Nome da edição que produziu o conteúdo de um estado da timeline. Estados criados por desfazer/refazer
 * levam "Desfazer: …" em lastSummary; o nome da edição original fica em originSummary.
 */
const HISTORY_STEP_RE = /^((Desfazer|Refazer): )+/;
function editLabel(timeline, fallback = '') {
  const last = String(timeline?.lastSummary || fallback || '');
  if (!HISTORY_STEP_RE.test(last)) return last;
  return String(timeline?.originSummary || last.replace(HISTORY_STEP_RE, ''));
}

const ASPECT_DIMENSIONS = {
  '16:9': { '1080p': [1920, 1080], '720p': [1280, 720], '4k': [3840, 2160] },
  '9:16': { '1080p': [1080, 1920], '720p': [720, 1280], '4k': [2160, 3840] },
  '1:1': { '1080p': [1080, 1080], '720p': [720, 720], '4k': [2160, 2160] },
  '4:5': { '1080p': [1080, 1350], '720p': [720, 900], '4k': [2160, 2700] }
};

function resolveDimensions(aspectRatio = '16:9', resolution = '1080p') {
  const ratioMap = ASPECT_DIMENSIONS[aspectRatio] || ASPECT_DIMENSIONS['16:9'];
  return ratioMap[resolution] || ratioMap['1080p'];
}

function defaultTracks() {
  const t = (id, name, type, role, index) => ({ id, name, type, role, index, muted: false, hidden: false, locked: false, volume: 1.0 });
  return [
    t('cap1', 'Legendas', 'caption', 'subtitles', 0),
    t('tx1', 'Texto', 'text', 'titles', 1),
    t('ov1', 'Sobreposição', 'overlay', 'motion', 2),
    t('v2', 'Vídeo 2', 'video', 'broll', 3),
    t('v1', 'Vídeo principal', 'video', 'main', 4),
    t('a1', 'Áudio / Voz', 'audio', 'voice', 5),
    t('a2', 'Música', 'audio', 'music', 6),
    t('a3', 'Efeitos sonoros', 'audio', 'sfx', 7)
  ];
}

function defaultTransform(overrides = {}) {
  return {
    scale: Number.isFinite(+overrides.scale) ? Math.max(0.05, Math.min(8, +overrides.scale)) : 1.0,
    x: Number.isFinite(+overrides.x) ? +overrides.x : 0,
    y: Number.isFinite(+overrides.y) ? +overrides.y : 0,
    rotation: Number.isFinite(+overrides.rotation) ? +overrides.rotation : 0,
    opacity: Number.isFinite(+overrides.opacity) ? Math.max(0, Math.min(1, +overrides.opacity)) : 1.0,
    cropTop: Math.max(0, Math.min(0.9, Number(overrides.cropTop) || 0)),
    cropBottom: Math.max(0, Math.min(0.9, Number(overrides.cropBottom) || 0)),
    cropLeft: Math.max(0, Math.min(0.9, Number(overrides.cropLeft) || 0)),
    cropRight: Math.max(0, Math.min(0.9, Number(overrides.cropRight) || 0)),
    fit: ['contain', 'cover', 'fill'].includes(overrides.fit) ? overrides.fit : 'contain'
  };
}

function defaultTransition(overrides = {}) {
  return ext.normTransition(overrides);
}

function defaultAudioProps(overrides = {}) {
  return {
    volume: Number.isFinite(+overrides.volume) ? Math.max(0, Math.min(3.0, +overrides.volume)) : 1.0,
    muted: Boolean(overrides.muted),
    fadeIn: Math.max(0, Math.min(10, Number(overrides.fadeIn) || 0)),
    fadeOut: Math.max(0, Math.min(10, Number(overrides.fadeOut) || 0)),
    pan: Math.max(-1, Math.min(1, Number(overrides.pan) || 0)),
    playDuringFreeze: Boolean(overrides.playDuringFreeze),
    muteOnSpeedRamp: Boolean(overrides.muteOnSpeedRamp),
    preservePitch: overrides.preservePitch !== false, loop: Boolean(overrides.loop), fitToVideo: Boolean(overrides.fitToVideo),
    ...(overrides.voice ? { voice: require('../voice/voice-processing').normalize(overrides.voice) } : {}),
    ...(overrides.cleanup ? { cleanup: require('../audio/audio-cleanup').normalize(overrides.cleanup) } : {}),
    ...(require('../audio/audio-cleanup').VOICE_FX[overrides.fx] ? { fx: overrides.fx } : {}),
    ...(overrides.match && require('../audio/audio-match').normalize(overrides.match) ? { match: require('../audio/audio-match').normalize(overrides.match) } : {})
  };
}

// Nome de exibição de um arquivo guardado no projeto: sem o prefixo que o envio põe ("m-263af14351c7_", "seg-…_",
// "vo-…_"), e só ele: "m-…_20241207_153012.mp4" (vídeo de celular Samsung) é "20241207_153012.mp4".
function autoClipLabel(mediaName) {
  if (!mediaName) return '';
  const name = String(mediaName);
  return name.replace(/^(m|seg|vo)-[a-f0-9]{12}_/i, '') || name;
}

function roundTime(v) {
  return Math.max(0, Math.round((Number(v) || 0) * 1e9) / 1e9);
}

class RevisionConflictError extends Error {
  constructor(expectedRevision, currentRevision) {
    super(`Conflito de revisão na timeline: esperado "${expectedRevision}", mas a revisão atual é "${currentRevision}". Recarregue a timeline antes de aplicar novas alterações.`);
    this.name = 'RevisionConflictError';
    this.code = 'REVISION_CONFLICT';
    this.expectedRevision = expectedRevision;
    this.currentRevision = currentRevision;
  }
}

/**
 * Texto de timeline.json com um clipe por linha, e o texto de cada clipe por id. O mesmo texto serve ao arquivo,
 * ao instantâneo da revisão e à comparação "o que mudou nesta edição" (um stringify por clipe, uma vez só).
 */
function serializeTimeline(timeline) {
  const clipText = new Map();
  const lines = [];
  for (const c of timeline.clips || []) { const s = JSON.stringify(c); clipText.set(c.id, s); lines.push(s); }
  const rest = { ...timeline };
  delete rest.clips;
  const head = JSON.stringify(rest);
  const text = `${head.length > 2 ? `${head.slice(0, -1)},` : '{'}\n"clips":[\n${lines.join(',\n')}\n]}\n`;
  return { text, clipText, unique: clipText.size === lines.length };
}

class TimelineEngine {
  /** Último texto lido/gravado por projeto (conferido por mtime+tamanho): poupa reler o arquivo a cada edição. */
  _remember(id, entry) {
    if (!this._cache) this._cache = new Map();
    this._cache.delete(id);
    this._cache.set(id, entry);
    while (this._cache.size > 3) this._cache.delete(this._cache.keys().next().value);
  }

  /** Texto de cada clipe na revisão de `timeline` (do cache da última gravação, ou calculado agora). */
  _clipTextOf(id, timeline) {
    const hit = this._cache?.get(id);
    if (hit?.clipText && hit.revision === timeline.revision) return hit.clipText;
    return new Map((timeline.clips || []).map(c => [c.id, JSON.stringify(c)]));
  }

  /** Ids dos clipes que mudaram/saíram entre o estado anterior e o que acabou de ser gravado. */
  _deltaSince(id, base, before) {
    const hit = this._cache?.get(id);
    if (!before || !hit?.clipText || !hit.unique) return null;
    const changed = [], removed = [];
    for (const [cid, s] of hit.clipText) if (before.get(cid) !== s) changed.push(cid);
    for (const cid of before.keys()) if (!hit.clipText.has(cid)) removed.push(cid);
    return { base, changed, removed };
  }

  /**
   * Resposta enxuta para o editor: a timeline sem a lista de clipes e só os clipes que mudaram. Devolve o
   * resultado inteiro quando a diferença não está disponível ou a edição mexeu em boa parte do projeto.
   */
  deltaResponse(result) {
    const d = result?.delta, tl = result?.timeline;
    if (!d || !tl || d.changed.length > Math.max(60, tl.clips.length * 0.4)) return result;
    const ids = new Set(d.changed);
    const { clips, ...rest } = tl;
    return { ...result, timeline: rest, delta: { base: d.base, removed: d.removed, clips: clips.filter(c => ids.has(c.id)), count: clips.length } };
  }

  /**
   * Quem edita pode dizer em qual sequência estava olhando (`options.sequence`). Se a ativa mudou nesse meio
   * tempo (outra janela, um agente), a edição é recusada em vez de cair na timeline errada: os números de
   * revisão são por sequência e podem coincidir.
   */
  assertSequence(projectId, sequence) {
    if (sequence === undefined || sequence === null || sequence === '') return;
    const active = storage.projectPaths(projectId).sequence;
    if (String(sequence) !== active) {
      const err = new Error('A sequência aberta mudou. Recarregue a timeline antes de editar.');
      err.code = 'SEQUENCE_CHANGED';
      err.status = 409;
      err.activeSequence = active;
      throw err;
    }
  }

  getTimelineFilePath(projectId) {
    const paths = storage.projectPaths(projectId);
    return path.join(paths.timeline, 'timeline.json');
  }

  normalizeRevisionId(revisionId) {
    if (revisionId === undefined || revisionId === null || revisionId === '') return null;
    const str = String(revisionId).trim();
    if (/^\d+$/.test(str)) return `revision-${str}`;
    return safeId(str);
  }

  /**
   * Confere a revisão que quem chamou viu, sem editar nada. Para operações que medem por segundos antes de
   * aplicar (calibrar voz, equilibrar): a revisão vale no começo; o plano é calculado depois sobre a timeline
   * relida e aplicado na revisão atual, então editar durante a medição não faz a operação inteira se perder.
   */
  assertRevision(projectId, expectedRevision) {
    const expectedNorm = this.normalizeRevisionId(expectedRevision);
    if (!expectedNorm) return;
    const current = this.getTimeline(projectId);
    if (expectedNorm !== current.revision) throw new RevisionConflictError(expectedRevision, current.revision);
  }

  getRevisionFilePath(projectId, revisionId) {
    const paths = storage.projectPaths(projectId);
    const cleanRev = this.normalizeRevisionId(revisionId);
    if (!cleanRev) throw new Error(`Revisão inválida: ${revisionId}`);
    return path.join(paths.revisions, `${cleanRev}.json`);
  }

  createInitialTimeline(projectId) {
    const proj = storage.getProject(projectId);
    const aspectRatio = proj?.format || '16:9';
    const resolution = proj?.resolution || '1080p';
    const [width, height] = resolveDimensions(aspectRatio, resolution);

    const timeline = {
      projectId,
      revision: 'revision-1',
      revisionNumber: 1,
      updatedAt: new Date().toISOString(),
      updatedBy: 'system-init',
      lastSummary: 'Timeline inicial criada',
      settings: {
        aspectRatio,
        resolution,
        width,
        height,
        fps: timebase.value(proj?.fpsRate ?? proj?.fps ?? 30),
        fpsRate: timebase.rate(proj?.fpsRate ?? proj?.fps ?? 30),
        backgroundColor: '#0a0a09',
        audioNormalize: false,
        clippingProtection: true,
        audioDucking: {
          enabled: false,
          mode: 'broadband',
          voiceTrackId: 'a1',
          musicTrackId: 'a2',
          thresholdDb: -24,
          reductionDb: -15,
          attackMs: 80,
          releaseMs: 350,
          carveFreqHz: 1200,
          carveQ: 1.4,
          carveDb: -9
        }
      },
      tracks: defaultTracks(),
      clips: [],
      markers: [],
      history: { undo: [], redo: [] },
      duration: 0
    };

    // Migrate legacy edit-plan.json if it exists in the project folder
    const paths = storage.projectPaths(projectId);
    const legacyPlanPath = path.join(paths.base, 'edit-plan.json');
    if (fs.existsSync(legacyPlanPath)) {
      try {
        const legacyPlan = JSON.parse(fs.readFileSync(legacyPlanPath, 'utf8'));
        if (Array.isArray(legacyPlan.clips) && legacyPlan.clips.length) {
          let cursor = 0;
          for (const [i, rawClip] of legacyPlan.clips.entries()) {
            const dur = Math.max(0.2, Number(rawClip.duration) || 3);
            const inPt = Math.max(0, Number(rawClip.start) || 0);
            timeline.clips.push({
              id: `clip-${i + 1}`,
              trackId: 'v1',
              type: 'media',
              mediaName: rawClip.file,
              label: rawClip.caption || rawClip.file,
              start: roundTime(cursor),
              duration: roundTime(dur),
              inPoint: roundTime(inPt),
              outPoint: roundTime(inPt + dur),
              speed: 1.0,
              transform: defaultTransform(),
              transitionIn: defaultTransition(),
              transitionOut: defaultTransition(),
              audio: defaultAudioProps(),
              notes: 'Migrado de edit-plan.json'
            });
            if (rawClip.caption) {
              timeline.clips.push({
                id: `cap-${i + 1}`,
                trackId: 'cap1',
                type: 'caption',
                text: String(rawClip.caption),
                label: String(rawClip.caption).slice(0, 40),
                start: roundTime(cursor),
                duration: roundTime(Math.min(dur, 3.5)),
                inPoint: 0,
                outPoint: roundTime(Math.min(dur, 3.5)),
                speed: 1.0,
                transform: defaultTransform(),
                transitionIn: defaultTransition({ type: 'fade', duration: 0.2 }),
                transitionOut: defaultTransition({ type: 'fade', duration: 0.2 }),
                audio: defaultAudioProps({ muted: true }),
                style: { preset: 'cinematic-gold', fontSize: 44, primaryColor: '#f3f0e9', accentColor: '#eeb879' }
              });
            }
            cursor += dur;
          }
        }
      } catch {}
    }

    this.recomputeDuration(timeline);
    this.saveTimelineToDisk(projectId, timeline, { saveRevisionSnapshot: true });
    return timeline;
  }

  _validateTimelineShape(tl) {
    return Boolean(tl && typeof tl === 'object' && Array.isArray(tl.clips) && Array.isArray(tl.tracks));
  }

  _recoverCorruptedTimeline(projectId, file, originalErr) {
    const paths = storage.projectPaths(projectId);
    let corruptedBackup = null;
    try {
      const target = path.join(paths.timeline, `timeline.corrupted-${Date.now()}.json`);
      fs.copyFileSync(file, target);
      corruptedBackup = path.basename(target);
    } catch {}

    let recovered = null;
    let source = null;

    const bakFile = `${file}.bak`;
    if (fs.existsSync(bakFile)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(bakFile, 'utf8'));
        if (this._validateTimelineShape(parsed)) {
          recovered = parsed;
          source = 'timeline.json.bak';
        }
      } catch {}
    }

    // a cópia de segurança é a revisão anterior; o instantâneo mais novo do histórico costuma ter a última edição.
    // Vale o mais recente dos dois: recuperar não custa a última edição quando o histórico chegou ao disco.
    const fromBackup = recovered;
    recovered = null;
    if (fs.existsSync(paths.revisions)) {
      try {
        const revFiles = fs.readdirSync(paths.revisions)
          .map(name => {
            const m = /^revision-(\d+)\.json$/.exec(name);
            return m ? { name, num: Number(m[1]) } : null;
          })
          .filter(Boolean)
          .sort((a, b) => b.num - a.num);

        for (const item of revFiles) {
          try {
            const snap = JSON.parse(fs.readFileSync(path.join(paths.revisions, item.name), 'utf8'));
            const candidate = snap?.timeline || snap;
            if (this._validateTimelineShape(candidate)) {
              recovered = candidate;
              source = item.name;
              break;
            }
          } catch {}
        }
      } catch {}
    }
    if (fromBackup && (!recovered || !(Number(recovered.revisionNumber) > Number(fromBackup.revisionNumber)))) {
      recovered = fromBackup;
      source = 'timeline.json.bak';
    }

    if (!recovered && fs.existsSync(paths.snapshots)) {
      try {
        const snapFiles = fs.readdirSync(paths.snapshots)
          .filter(n => n.endsWith('.json'))
          .sort()
          .reverse();
        for (const fileItem of snapFiles) {
          try {
            const snap = JSON.parse(fs.readFileSync(path.join(paths.snapshots, fileItem), 'utf8'));
            if (this._validateTimelineShape(snap?.timeline)) {
              recovered = snap.timeline;
              source = `snapshots/${fileItem}`;
              break;
            }
          } catch {}
        }
      } catch {}
    }

    if (!recovered) {
      throw new Error(`Falha ao ler e recuperar timeline corrompida do projeto ${projectId}: ${originalErr.message}`);
    }

    if (!recovered.history) recovered.history = { undo: [], redo: [] };
    if (!Array.isArray(recovered.markers)) recovered.markers = [];
    this.recomputeDuration(recovered);

    try {
      atomicWriteJsonSync(file, recovered, { backup: false });
      storage.recordAudit({
        client: 'recovery',
        transport: 'internal',
        tool: 'timeline_recover',
        projectId,
        status: 'recovered',
        summary: `Timeline recuperada automaticamente de ${source} (backup corrompido: ${corruptedBackup || 'N/A'})`
      });
    } catch {}

    const at = new Date().toISOString();
    // o editor mostra este aviso uma vez ao abrir o projeto (antes a recuperação era silenciosa)
    try {
      atomicWriteJsonSync(this._recoveryNoticeFile(projectId), {
        at,
        source,
        revisionNumber: recovered.revisionNumber ?? null,
        message: 'O arquivo deste projeto estava danificado, provavelmente porque o app ou o computador fechou no meio de uma gravação. O Phanes restaurou a última versão íntegra. Confira se as últimas edições estão no lugar.'
      }, { backup: false });
    } catch {}

    Object.defineProperty(recovered, '_recoveredFromCorruption', {
      value: {
        at,
        source,
        corruptedBackup,
        error: originalErr.message
      },
      enumerable: false,
      configurable: true
    });
    return recovered;
  }

  _recoveryNoticeFile(projectId) {
    return path.join(storage.projectPaths(safeId(projectId)).timeline, 'recovery-notice.json');
  }

  /** Aviso pendente de que a timeline foi restaurada de uma cópia; clear: true apaga depois de mostrado. */
  recoveryNotice(projectId, { clear = false } = {}) {
    const file = this._recoveryNoticeFile(projectId);
    if (clear) { try { fs.unlinkSync(file); } catch {} return null; }
    try {
      const notice = JSON.parse(fs.readFileSync(file, 'utf8'));
      return notice && notice.at && notice.message ? notice : null;
    } catch { return null; }
  }

  getTimeline(projectId) {
    const id = safeId(projectId);
    if (!id) throw new Error(`ID de projeto inválido: ${projectId}`);
    const file = this.getTimelineFilePath(id);
    // primeira leitura do projeto neste processo: some com temporários de uma gravação interrompida (app morto no meio)
    if (!this._swept) this._swept = new Set();
    if (!this._swept.has(id)) {
      this._swept.add(id);
      sweepStaleTempFiles(path.dirname(file));
      try { sweepStaleTempFiles(storage.projectPaths(id).revisions); } catch {}
      // a pasta do projeto guarda o espelho project-meta.json, gravado do mesmo jeito (queda no meio deixava o .tmp lá)
      try { sweepStaleTempFiles(storage.projectPaths(id).base); } catch {}
    }
    if (!fs.existsSync(file)) {
      return this.createInitialTimeline(id);
    }
    try {
      const st = fs.statSync(file);
      const hit = this._cache?.get(id);
      const fresh = hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size;
      const rawText = fresh ? hit.text : fs.readFileSync(file, 'utf8');
      if (!rawText || !rawText.trim()) {
        throw new Error('timeline.json está vazio');
      }
      if (!fresh) this._remember(id, { mtimeMs: st.mtimeMs, size: st.size, text: rawText });
      const timeline = JSON.parse(rawText);
      if (!this._validateTimelineShape(timeline)) {
        throw new Error('Estrutura de timeline inválida');
      }
      if (!timeline.history) timeline.history = { undo: [], redo: [] };
      if (!Array.isArray(timeline.markers)) timeline.markers = [];
      this.recomputeDuration(timeline);
      this.fixTurnedMedia(id, timeline);
      // Rótulo automático dos clipes inseridos pelo agente e pelas ferramentas antes era o nome guardado
      // ("m-263af14351c7_tutorial.mp4"), e o da biblioteca cortava também "20241207_" de vídeos Samsung
      // ("153012.mp4"); na leitura vira o que a pessoa vê, sem revisão nova. Rótulo dado por alguém não muda.
      for (const c of timeline.clips) {
        if (!c.mediaName || !c.label) continue;
        const plain = autoClipLabel(c.mediaName);
        if (c.label !== plain && (c.label === c.mediaName || c.label === plain.replace(/^[a-f0-9-]{6,18}_/i, ''))) c.label = plain;
      }
      return timeline;
    } catch (err) {
      return this._recoverCorruptedTimeline(id, file, err);
    }
  }

  /**
   * Clipes inseridos antes de o índice guardar as dimensões de exibição levam as do arquivo (celular em pé gravado
   * deitado: 1920×1080 em vez de 1080×1920). Corrige na leitura, sem revisão nova, para o preview (getDims), o
   * layout e a exportação verem a mídia em pé. Só troca o que bate exatamente com as dimensões do arquivo.
   */
  fixTurnedMedia(projectId, timeline) {
    let turned;
    try { turned = require('../media/media-service').mediaService.turnedMedia(projectId); } catch { return; }
    if (!turned.size) return;
    for (const c of timeline.clips || []) {
      const e = c.mediaName ? turned.get(c.mediaName) : null;
      if (e && c.mediaWidth === e.codedWidth && c.mediaHeight === e.codedHeight) { c.mediaWidth = e.width; c.mediaHeight = e.height; }
    }
  }

  recomputeDuration(timeline) {
    let maxEnd = 0;
    for (const clip of timeline.clips || []) {
      clip.start = roundTime(clip.start);
      clip.duration = Math.max(1/240, roundTime(clip.duration));
      clip.inPoint = roundTime(clip.inPoint);
      clip.outPoint = roundTime(clip.inPoint + compositor.sourceSpan(clip));
      const end = roundTime(clip.start + clip.duration);
      if (end > maxEnd) maxEnd = end;
    }
    timeline.clips.sort((a, b) => a.start - b.start || String(a.id).localeCompare(String(b.id)));
    if (Array.isArray(timeline.markers)) {
      timeline.markers.sort((a, b) => a.time - b.time);
    }
    const effective = compositor.productionDuration(timeline);
    timeline.duration = roundTime(effective.duration);
    timeline.durationInfo = effective;
    for (const clip of timeline.clips) if (clip.audio?.fitToVideo) {
      clip.duration = Math.max(0, timeline.duration - clip.start);
      clip.outPoint = roundTime(clip.inPoint + compositor.sourceSpan(clip));
    }
    return timeline;
  }

  saveTimelineToDisk(projectId, timeline, opts = { saveRevisionSnapshot: true }) {
    const id = safeId(projectId);
    const file = this.getTimelineFilePath(id);
    this.recomputeDuration(timeline);
    // quem gravou esta revisão: o usuário (editor) ou um agente (MCP), com sessão e app do cliente
    const actor = require('../agent/agent-context').current();
    timeline.lastActor = actor?.agent ? { agent: true, client: actor.clientName, ...(actor.clientApp ? { app: actor.clientApp } : {}), ...(actor.sessionId ? { session: actor.sessionId } : {}) } : { agent: false };

    // um clipe por linha: metade do tamanho do JSON indentado, e o texto de cada clipe é reaproveitado
    const { text, clipText, unique } = serializeTimeline(timeline);
    atomicWriteFileSync(file, text, { encoding: 'utf8', backup: true });
    try {
      const st = fs.statSync(file);
      this._remember(id, { mtimeMs: st.mtimeMs, size: st.size, text, revision: timeline.revision, clipText, unique });
    } catch { this._cache?.delete(id); }

    if (opts.saveRevisionSnapshot) {
      const revFile = this.getRevisionFilePath(id, timeline.revision);
      const meta = JSON.stringify({
        revision: timeline.revision,
        revisionNumber: timeline.revisionNumber,
        projectId: id,
        savedAt: timeline.updatedAt,
        updatedBy: timeline.updatedBy || 'local',
        summary: timeline.lastSummary || '',
        by: timeline.lastActor,
        duration: timeline.duration,
        clipCount: timeline.clips.length
      });
      // instantâneo interno de revisão: os metadados e o mesmo texto da timeline, sem serializar de novo. Sem fsync: o
      // arquivo da timeline acima já é durável; um instantâneo perdido numa queda só encurta o histórico
      atomicWriteFileSync(revFile, `${meta.slice(0, -1)},"timeline":${text.trimEnd()}}`, { encoding: 'utf8', backup: false, durable: false });
    }

    // canal de eventos do editor (SSE): só revisão/autor/resumo, nunca o conteúdo nem o playhead
    try { require('../project/change-feed').publishTimeline(id, timeline); } catch { /* feed é opcional */ }
    return timeline;
  }

  getSelectionContext(projectId, customRange = null) {
    const timeline = this.getTimeline(projectId);
    const editorCtx = storage.getEditorContext(projectId);
    const range = customRange || editorCtx?.selectedRange || null;
    const selectedClipIds = new Set(editorCtx?.selectedClipIds || []);

    let overlappingClips = [];
    if (range && Number.isFinite(+range.start) && Number.isFinite(+range.end) && +range.end > +range.start) {
      const rStart = +range.start;
      const rEnd = +range.end;
      overlappingClips = timeline.clips.filter(c => {
        const cEnd = c.start + c.duration;
        return c.start < rEnd && cEnd > rStart;
      });
    } else if (selectedClipIds.size > 0) {
      overlappingClips = timeline.clips.filter(c => selectedClipIds.has(c.id));
    }

    const activeTracks = timeline.tracks.filter(t => overlappingClips.some(c => c.trackId === t.id));
    const markersInRange = range
      ? timeline.markers.filter(m => m.time >= +range.start && m.time <= +range.end)
      : timeline.markers;

    return {
      projectId,
      revision: timeline.revision,
      duration: timeline.duration,
      settings: timeline.settings,
      playheadTime: editorCtx?.playheadTime || 0,
      selectedRange: range,
      selectedClipIds: [...selectedClipIds],
      selectedTrackId: editorCtx?.selectedTrackId || null,
      notes: editorCtx?.notes || '',
      overlappingClips,
      activeTracks,
      markersInRange,
      recentHistory: this.getHistory(projectId).slice(0, 8)
    };
  }

  executeSingleOperation(timeline, rawOp) {
    if (!rawOp || typeof rawOp !== 'object') {
      throw new Error('Operação de timeline inválida');
    }
    const opAliasMap = {
      add_clip: 'addClip',
      add_media: 'addMedia',
      split_clip: 'splitClip',
      trim_clip: 'trimClip',
      move_clip: 'moveClip',
      delete_clip: 'deleteClip',
      ripple_delete: 'rippleDelete',
      set_transform: 'setTransform',
      set_transition: 'setTransition',
      set_audio: 'setAudio',
      configure_ducking: 'configureDucking',
      add_captions: 'addCaptions',
      add_marker: 'addMarker',
      remove_marker: 'removeMarker',
      clear_track: 'clearTrack',
      pack_track: 'packTrack',
      set_settings: 'setSettings', apply_layout: 'applyLayout', jl_cut: 'jlCut',
      add_track: 'addTrack',
      update_track: 'updateTrack',
      add_text: 'addText', set_clip: 'setClip', set_volume: 'setVolume', set_speed: 'setSpeed', set_speed_ramp: 'setSpeedRamp',
      set_mask: 'setMask', set_chroma_key: 'setChromaKey', set_blend: 'setBlend', set_effects: 'setEffects', set_color: 'setColor',
      duplicate_clip: 'duplicateClip', delete_clips: 'deleteClips', trim_edge: 'trimEdge', freeze_frame: 'freezeFrame',
      roll_edit: 'rollEdit', slip_clip: 'slipClip', slide_clip: 'slideClip',
      detach_audio: 'detachAudio', add_transition: 'addTransition', remove_transition: 'removeTransition',
      set_keyframe: 'setKeyframe', remove_keyframe: 'removeKeyframe', move_keyframe: 'moveKeyframe',
      apply_keyframes: 'applyKeyframes', clear_keyframes: 'clearKeyframes', group_clips: 'groupClips', ungroup_clips: 'ungroupClips',
      remove_track: 'removeTrack', reorder_track: 'reorderTrack', update_marker: 'updateMarker', style_all_captions: 'styleAllCaptions', replace_text: 'replaceText', apply_preset: 'applyPreset', shift_clips: 'shiftClips',
      add_adjustment_layer: 'addAdjustmentLayer', set_adjustment: 'setAdjustment', set_camera: 'setCamera', remove_time_ranges: 'removeTimeRanges', set_brand: 'setBrand', fill_template_slot: 'fillTemplateSlot'
    };
    for (const key of ['startFrame','durationFrames','atFrame','inPointFrame']) if (rawOp[key] !== undefined && (!Number.isSafeInteger(rawOp[key]) || rawOp[key] < (key === 'durationFrames' ? 1 : 0))) throw new Error(`${key} deve ser um índice inteiro não negativo (duração ≥ 1).`);
    const rawType = rawOp.type || rawOp.op;
    const normalizedType = opAliasMap[rawType] || rawType;
    const nested = rawOp.clip || rawOp.marker || {};
    const op = {
      ...nested,
      ...rawOp,
      type: normalizedType,
      at: rawOp.atFrame !== undefined ? timebase.frameTime(rawOp.atFrame, timeline.settings.fpsRate ?? timeline.settings.fps) : rawOp.at,
      duration: rawOp.durationFrames !== undefined ? timebase.frameTime(rawOp.durationFrames, timeline.settings.fpsRate ?? timeline.settings.fps) : (rawOp.duration ?? nested.duration),
      mediaName: rawOp.mediaName || rawOp.mediaId || nested.mediaName || nested.mediaId || rawOp.file || nested.file,
      start: rawOp.startFrame !== undefined ? timebase.frameTime(rawOp.startFrame, timeline.settings.fpsRate ?? timeline.settings.fps) : rawOp.start ?? rawOp.startTime ?? nested.start ?? nested.startTime,
      inPoint: rawOp.inPointFrame !== undefined ? timebase.frameTime(rawOp.inPointFrame, rawOp.sourceFpsRate ?? this.lookupMedia(timeline.projectId, rawOp.mediaName || timeline.clips.find(c => c.id === rawOp.clipId)?.mediaName)?.fpsRate ?? timeline.settings.fpsRate ?? timeline.settings.fps) : rawOp.inPoint ?? rawOp.sourceIn ?? nested.inPoint ?? nested.sourceIn,
      outPoint: rawOp.outPoint ?? rawOp.sourceOut ?? nested.outPoint ?? nested.sourceOut,
      replaceExisting: rawOp.replaceExisting ?? rawOp.clearExisting
    };
    if (!op.type) {
      throw new Error('Operação de timeline inválida: campo "type" ausente');
    }

    switch (op.type) {
      case 'setSettings': {
        if (op.aspectRatio && ['16:9', '9:16', '1:1', '4:5'].includes(op.aspectRatio)) {
          timeline.settings.aspectRatio = op.aspectRatio;
        }
        if (op.resolution && ['1080p', '720p', '4k'].includes(op.resolution)) {
          timeline.settings.resolution = op.resolution;
        }
        const [w, h] = resolveDimensions(timeline.settings.aspectRatio, timeline.settings.resolution);
        const prevW = timeline.settings.width;
        const prevH = timeline.settings.height;
        timeline.settings.width = Number(op.width) || (op.aspectRatio || op.resolution ? w : prevW || w);
        timeline.settings.height = Number(op.height) || (op.aspectRatio || op.resolution ? h : prevH || h);
        if (prevW && prevH && (prevW !== timeline.settings.width || prevH !== timeline.settings.height)) {
          // mantém a posição relativa dos elementos ao mudar proporção/resolução
          const kx = timeline.settings.width / prevW;
          const ky = timeline.settings.height / prevH;
          const kText = Math.min(timeline.settings.width, timeline.settings.height) / Math.min(prevW, prevH);
          for (const c of timeline.clips) {
            if (c.transform) { c.transform.x = Math.round((c.transform.x || 0) * kx); c.transform.y = Math.round((c.transform.y || 0) * ky); }
            for (const k of c.keyframes?.x || []) k.v = Math.round(k.v * kx);
            for (const k of c.keyframes?.y || []) k.v = Math.round(k.v * ky);
            if ((c.type === 'text' || c.type === 'caption') && c.style && kText !== 1) {
              for (const key of ['fontSize', 'letterSpacing', 'bgPadding', 'bgRadius', 'strokeWidth', 'shadowBlur', 'shadowX', 'shadowY']) {
                if (c.style[key]) c.style[key] = Math.round(c.style[key] * kText * 100) / 100;
              }
            }
          }
        }
        if (op.fps !== undefined || op.fpsRate !== undefined) {
          timeline.settings.fpsRate = timebase.rate(op.fpsRate ?? op.fps);
          timeline.settings.fps = timebase.value(timeline.settings.fpsRate);
        }
        if (op.finalDuration !== undefined) {
          if (op.finalDuration !== null && !(Number(op.finalDuration) > 0)) throw new Error('finalDuration deve ser positivo ou null');
          timeline.settings.finalDuration = op.finalDuration === null ? null : Number(op.finalDuration);
        }
        if (op.backgroundColor) {
          timeline.settings.backgroundColor = String(op.backgroundColor).slice(0, 20);
        }
        if (op.beatGrid !== undefined) {
          // grade de batidas da trilha (montage): bpm + fase no tempo da timeline; null remove
          const g = op.beatGrid;
          if (g === null) delete timeline.settings.beatGrid;
          else if (Number(g.bpm) >= 40 && Number(g.bpm) <= 240) timeline.settings.beatGrid = { ...(() => { /* andamento variável: a grade é a lista de batidas (s, crescente) */ if (!Array.isArray(g.times)) return {}; const ts = g.times.map(Number).filter(Number.isFinite).map(t => Math.round(t * 1000) / 1000); if (ts.length < 4 || ts.length > 4000 || ts.some((t, i) => i && t <= ts[i - 1])) throw new Error('beatGrid.times deve ter de 4 a 4000 instantes crescentes'); return { times: ts }; })(), bpm: Math.round(Number(g.bpm) * 100) / 100, offset: Math.round((Number(g.offset) || 0) * 1000) / 1000, mediaName: g.mediaName ? String(g.mediaName).slice(0, 200) : null, source: g.source ? String(g.source).slice(0, 60) : null, confidence: Number.isFinite(Number(g.confidence)) ? Number(g.confidence) : null, ...(Number.isInteger(Number(g.barPhase)) && Number(g.barPhase) > 0 ? { barPhase: Number(g.barPhase) % 4 } : {}) };
          else throw new Error('beatGrid.bpm deve estar entre 40 e 240');
        }
        if (op.audioNormalize !== undefined) {
          timeline.settings.audioNormalize = Boolean(op.audioNormalize);
        }
        if (op.clippingProtection !== undefined) {
          timeline.settings.clippingProtection = Boolean(op.clippingProtection);
        }
        if (op.loudnessTarget !== undefined && Number.isFinite(Number(op.loudnessTarget))) {
          timeline.settings.loudnessTarget = Math.min(-9, Math.max(-30, Number(op.loudnessTarget)));
        }
        if (op.truePeakMax !== undefined && Number.isFinite(Number(op.truePeakMax))) {
          timeline.settings.truePeakMax = Math.min(-0.5, Math.max(-6, Number(op.truePeakMax)));
        }
        // estilo das legendas geradas sem estilo pedido (o modelo "Vertical com legenda" escolhe a destacada); vazio volta ao da marca
        if (op.captionPreset !== undefined) {
          if (!op.captionPreset) delete timeline.settings.captionPreset;
          else if (compositor.CAPTION_PRESETS.includes(op.captionPreset)) timeline.settings.captionPreset = op.captionPreset;
          else throw new Error(`Estilo de legenda desconhecido: ${op.captionPreset}`);
        }
        return `Configurações atualizadas (${timeline.settings.aspectRatio} ${timeline.settings.width}x${timeline.settings.height} @ ${timeline.settings.fps}fps)`;
      }

      case 'addTrack': {
        const trackType = ['video', 'overlay', 'adjustment', 'text', 'caption', 'audio'].includes(op.trackType || op.kind)
          ? (op.trackType || op.kind)
          : 'video';
        const trackId = safeId(op.trackId || op.id) || uid(trackType.slice(0, 2));
        if (timeline.tracks.some(t => t.id === trackId)) {
          throw new Error(`Faixa "${trackId}" já existe na timeline`);
        }
        const newTrack = {
          id: trackId,
          name: String(op.name || `Faixa ${trackId.toUpperCase()}`).slice(0, 80),
          type: trackType,
          role: String(op.role || trackType).slice(0, 30),
          index: Number.isInteger(op.index) ? Math.max(0, Math.min(timeline.tracks.length, op.index)) : timeline.tracks.length,
          muted: Boolean(op.muted),
          hidden: Boolean(op.hidden),
          locked: Boolean(op.locked),
          volume: Number.isFinite(+op.volume) ? Math.max(0, Math.min(2, +op.volume)) : 1.0
        };
        if (Number.isInteger(op.index)) for (const t of timeline.tracks) if (t.index >= newTrack.index) t.index += 1;
        timeline.tracks.push(newTrack);
        return `Faixa "${newTrack.name}" (${newTrack.id}) adicionada`;
      }

      case 'updateTrack': {
        const track = timeline.tracks.find(t => t.id === op.trackId);
        if (!track) throw new Error(`Faixa não encontrada: ${op.trackId}`);
        if (op.name !== undefined) track.name = String(op.name).slice(0, 80);
        if (op.muted !== undefined) track.muted = Boolean(op.muted);
        if (op.hidden !== undefined) track.hidden = Boolean(op.hidden);
        if (op.locked !== undefined) track.locked = Boolean(op.locked);
        if (op.volume !== undefined) track.volume = Math.max(0, Math.min(2.5, Number(op.volume) || 0));
        return `Faixa "${track.id}" atualizada`;
      }

      case 'refreshComposition': {
        const clip = timeline.clips.find(c => c.id === op.clipId);
        if (!clip || clip.compositionId !== op.compositionId) throw new Error('Clipe/composição incompatíveis');
        const track = timeline.tracks.find(t => t.id === clip.trackId);
        if (track?.locked || clip.locked) throw new Error('Clipe ou faixa bloqueados');
        const spec = require('../creative/creative-engine').creativeEngine.ready(timeline.projectId, op.compositionId);
        if (op.sourceHash !== spec.sourceHash) throw new Error('Composição mudou durante a atualização');
        if ((clip.inPoint || 0) + clip.duration * (clip.speed || 1) > spec.duration + 0.04) throw new Error('A nova composição é menor que o corte manual. Ajuste o corte explicitamente antes de atualizar.');
        const info = this.lookupMedia(timeline.projectId, spec.renderedMediaName);
        clip.mediaName = spec.renderedMediaName; clip.mediaDuration = spec.duration;
        clip.mediaWidth = info?.width || spec.width; clip.mediaHeight = info?.height || spec.height;
        return `Fonte da composição atualizada em ${clip.id}; tempo, enquadramento e keyframes preservados`;
      }
      case 'refreshNarration': {
        if (!Number.isFinite(op.oldDuration) || !Number.isFinite(op.newDuration) || op.newDuration <= 0 || !op.mediaName || path.basename(op.mediaName) !== op.mediaName) throw new Error('Fonte de narração inválida');
        const actual = this.lookupMedia(timeline.projectId, op.mediaName);
        if (!actual?.syntheticVoice || actual.syntheticVoice.narrationId !== op.narrationId || Math.abs(actual.duration - op.newDuration) > .05) throw new Error('A duração deve corresponder ao asset de narração medido');
        const targets = timeline.clips.filter(c => c.mediaName === op.mediaName && c.syntheticVoice?.narrationId === op.narrationId);
        const affected = new Set(targets.map(c => c.id));
        for (const c of targets.sort((a, b) => b.start - a.start)) {
          const tr = timeline.tracks.find(t => t.id === c.trackId);
          if (c.locked || tr?.locked || c.inPoint > .001 || c.speedRamp || Math.abs((c.speed || 1) - 1) > .001 || Math.abs(c.duration - op.oldDuration) > .05) throw new Error('Edição manual/bloqueio requer revisão antes de regenerar');
          const end = c.start + c.duration, delta = op.newDuration - c.duration;
          for (const next of timeline.clips.filter(x => x.trackId === c.trackId && x.start >= end - .001 && x.syntheticVoice?.narrationId === op.narrationId)) {
            if (next.locked) throw new Error('Narração posterior bloqueada');
            next.start = roundTime(next.start + delta);
          }
          c.duration = op.newDuration; c.mediaDuration = op.newDuration; c.outPoint = op.newDuration;
        }
        timeline.clips = timeline.clips.filter(c => !(c.type === 'caption' && (affected.has(c.sourceAnchor?.clipId) || c.sourceAnchor?.mediaName === op.mediaName)));
        return 'Fonte da narração atualizada; tempos recalculados e legendas afetadas invalidadas';
      }
      case 'addClip':
      case 'addMedia': {
        if (op.compositionId) {
          const compId = safeId(op.compositionId);
          const specFile = path.join(storage.projectPaths(timeline.projectId).compositions, compId, 'spec.json');
          const spec = fs.existsSync(specFile) ? JSON.parse(fs.readFileSync(specFile, 'utf8')) : null;
          if (spec?.engine === 'open-creative/1') require('../creative/creative-engine').creativeEngine.ready(timeline.projectId, compId);
          if (spec?.engine === 'open-creative/1' && (!spec.review?.approved || spec.review.sourceHash !== spec.sourceHash || !spec.renderedMediaName || (op.mediaName && op.mediaName !== spec.renderedMediaName))) {
            throw Object.assign(new Error('Renderize e revise a composição atual antes de inseri-la.'), { code: 'COMPOSITION_REVIEW_REQUIRED' });
          }
        }
        const trackId = op.trackId || (op.clipType === 'audio' ? 'a1' : op.clipType === 'caption' ? 'cap1' : op.clipType === 'composition' ? 'ov1' : 'v1');
        const track = timeline.tracks.find(t => t.id === trackId);
        if (!track) throw new Error(`Faixa de destino não encontrada: ${trackId}`);
        if (track.locked) throw new Error(`A faixa "${track.name}" está bloqueada para edição`);

        let start = op.start;
        if (start === undefined || start === null || start === 'end') {
          const trackClips = timeline.clips.filter(c => c.trackId === trackId);
          start = trackClips.reduce((m, c) => Math.max(m, c.start + c.duration), 0);
        }
        start = roundTime(start);
        const inPoint = roundTime(op.inPoint ?? op.mediaStart ?? 0);
        const speed = Math.max(0.1, Math.min(8.0, Number(op.speed) || 1.0));
        const mediaName = op.mediaName || op.file || null;
        const info = mediaName ? this.lookupMedia(timeline.projectId, mediaName) : null;
        // Sem duration: vídeo e áudio entram do inPoint até o fim da gravação (antes entravam 4 s, e quem pedia
        // "põe a gravação na timeline" ficava com um pedaço sem aviso); imagem, texto e composição seguem com 4 s.
        const restOfMedia = info && !info.isImage && Number(info.duration) > 0 ? (Number(info.duration) - inPoint) / speed : 0;
        const duration = Math.max(1/240, roundTime(op.duration ?? (restOfMedia > 0 ? restOfMedia : 4.0)));
        if (mediaName && track.type === 'audio' && info && !info.audio) throw new Error(`A mídia "${mediaName}" não possui áudio`);
        if (mediaName && track.type !== 'audio' && info && !info.video && !info.isImage) throw new Error(`A mídia "${mediaName}" é somente áudio; use uma faixa de áudio`);
        if (op.text && track.type === 'audio') throw new Error('Texto não pode ser inserido em faixa de áudio');
        const clip = {
          id: safeId(op.clipId || op.id) || uid('clip'),
          trackId,
          type: track.type === 'audio' ? 'audio' : (op.clipType && op.clipType !== 'audio' ? op.clipType : (op.compositionId ? 'composition' : op.text ? 'caption' : 'media')),
          mediaName,
          mediaKind: track.type === 'audio' ? 'audio' : info?.isImage ? 'image' : mediaName ? 'video' : undefined,
          mediaDuration: info && !info.isImage ? info.duration : undefined,
          sourceFpsRate: info?.fpsRate || (info?.fps ? timebase.rate(info.fps) : undefined),
          mediaWidth: info?.width || undefined,
          mediaHeight: info?.height || undefined,
          compositionId: op.compositionId || null,
          text: op.text !== undefined ? String(op.text).slice(0, 500) : undefined,
          label: String(op.label || op.text || info?.displayName || autoClipLabel(mediaName) || op.compositionId || 'Clipe').slice(0, 100),
          start,
          duration,
          inPoint,
          outPoint: roundTime(inPoint + duration * speed),
          speed,
          transform: defaultTransform(op.transform || op),
          transitionIn: defaultTransition(op.transitionIn || (op.transition ? { type: op.transition, duration: op.transitionDuration } : {})),
          transitionOut: defaultTransition(op.transitionOut || {}),
          audio: defaultAudioProps(op.audio || { volume: op.volume, muted: op.muted, fadeIn: op.fadeIn, fadeOut: op.fadeOut }),
          style: op.style || {},
          keyframes: {},
          notes: String(op.notes || '').slice(0, 300)
        };
        if (op.extendsProduction !== undefined) clip.extendsProduction = Boolean(op.extendsProduction);
        if (op.pass) clip.pass = String(op.pass).slice(0, 20);
        if (op.origin) clip.origin = String(op.origin).slice(0, 40);
        if (op.musicFit) { const mf = ext.normMusicFit(op.musicFit); if (mf) clip.musicFit = mf; }
        if (op.stemOf?.mediaName) clip.stemOf = { mediaName: String(op.stemOf.mediaName).replace(/[\\/]/g, '').slice(0, 200), part: op.stemOf.part === 'music' ? 'music' : 'voice' };
        const extra = {};
        if (info?.syntheticVoice && !op.syntheticVoice) extra.syntheticVoice = info.syntheticVoice;
        for (const k of ['video', 'color', 'animation', 'blendMode', 'effects', 'mask', 'chromaKey', 'depth', 'subject', 'fx', 'sfx', 'scene', 'syntheticVoice', 'disabled', 'freeze', 'backdrop', 'fill', 'motionBlur', 'motionPath']) if (op[k] !== undefined) extra[k] = op[k];
        if (op.transform && (op.transform.tiltX || op.transform.tiltY)) extra.transform = { tiltX: op.transform.tiltX, tiltY: op.transform.tiltY };
        if (Object.keys(extra).length) ext.applyClipPatch(clip, extra);
        if (clip.mediaKind && clip.mediaKind !== 'image') {
          const max = ext.maxDurationFor(clip);
          if (clip.duration > max) clip.duration = roundTime(max);
        }

        // edit: 'insert' abre espaço (divide no ponto e empurra tudo depois, em todas as faixas livres);
        // 'overwrite' substitui o trecho na faixa. ripple/insert legados empurram só a faixa de destino.
        const edit = op.edit === 'insert' || op.edit === 'overwrite' ? op.edit : (op.ripple || op.insert) ? 'ripple' : null;
        if (edit) ext.makeRoom(timeline, trackId, clip.start, clip.duration, edit);
        timeline.clips.push(clip);
        return `Clipe "${clip.label}" (${clip.id}) inserido na faixa ${trackId} em ${clip.start}s`;
      }

      case 'split':
      case 'splitClip': {
        const idx = timeline.clips.findIndex(c => c.id === op.clipId);
        if (idx === -1) throw new Error(`Clipe não encontrado para corte (split): ${op.clipId}`);
        const clip = timeline.clips[idx];
        const splitTime = Number(op.at ?? op.splitTime);
        if (!Number.isFinite(splitTime)) throw new Error('Parâmetro "at" (instante na timeline em segundos) é obrigatório para split');

        const splitTrack = timeline.tracks.find(t => t.id === clip.trackId);
        if (splitTrack?.locked) throw new Error(`A faixa "${splitTrack.name}" está bloqueada para edição`);
        const secondClip = ext.splitClipAt(timeline, clip, splitTime, op.newClipId);
        return `Clipe "${clip.id}" dividido em ${splitTime}s → novo clipe "${secondClip.id}"`;
      }

      case 'trim':
      case 'trimClip': {
        const clip = timeline.clips.find(c => c.id === op.clipId);
        if (!clip) throw new Error(`Clipe não encontrado para trim: ${op.clipId}`);
        const track = timeline.tracks.find(t => t.id === clip.trackId);
        if (track?.locked) throw new Error('Faixa bloqueada para trim');
        if (clip.speedRamp && op.speed === undefined) {
          const sourceIn = Number(op.inPoint ?? clip.inPoint), sourceOut = clip.inPoint + compositor.sourceSpan(clip), oldDuration = clip.duration;
          const localFor = source => source < clip.inPoint ? (source-clip.inPoint)/compositor.speedAt(clip,0) : source > sourceOut ? oldDuration+(source-sourceOut)/compositor.speedAt(clip,1) : compositor.localTimeForSource(clip,source);
          const offset = localFor(sourceIn);
          const dur = Number(op.duration ?? (op.outPoint !== undefined ? localFor(Number(op.outPoint))-offset : oldDuration-offset));
          if (!(dur > 0)) throw new Error('Trim deve preservar duração positiva');
          clip.speedRamp = ext.sliceRamp(clip, offset/oldDuration, (offset+dur)/oldDuration);
          clip.inPoint = Math.max(0,sourceIn); clip.duration = dur;
          if (op.start !== undefined) clip.start = roundTime(op.start);
          return `Trim da rampa em "${clip.id}" preservou o mapeamento da origem`;
        }
        if (op.inPoint !== undefined) clip.inPoint = Math.max(0, roundTime(op.inPoint));
        if (op.start !== undefined) clip.start = Math.max(0, roundTime(op.start));
        if (op.duration !== undefined) {
          clip.duration = Math.max(1/240, roundTime(op.duration));
        } else if (op.outPoint !== undefined) {
          const outPt = Math.max(clip.inPoint + 0.1, roundTime(op.outPoint));
          clip.duration = roundTime((outPt - clip.inPoint) / (Number(clip.speed) || 1));
        }
        if (op.speed !== undefined) {
          clip.speed = Math.max(0.1, Math.min(8.0, Number(op.speed) || 1.0));
        }
        clip.outPoint = roundTime(clip.inPoint + clip.duration * (Number(clip.speed) || 1));
        return `Trim aplicado ao clipe "${clip.id}" (start=${clip.start}s, in=${clip.inPoint}s, dur=${clip.duration}s)`;
      }

      case 'move':
      case 'moveClip': {
        const clip = timeline.clips.find(c => c.id === op.clipId);
        if (!clip) throw new Error(`Clipe não encontrado para mover: ${op.clipId}`);
        const prevTrackId = clip.trackId;
        const prevStart = clip.start;
        if (op.trackId !== undefined) {
          const dstTrack = timeline.tracks.find(t => t.id === op.trackId);
          if (!dstTrack) throw new Error(`Faixa de destino não encontrada: ${op.trackId}`);
          if (dstTrack.locked) throw new Error(`Faixa "${dstTrack.name}" está bloqueada`);
          clip.trackId = dstTrack.id;
        }
        const srcTrack = timeline.tracks.find(t => t.id === prevTrackId);
        if (srcTrack?.locked) throw new Error(`Faixa "${srcTrack.name}" está bloqueada`);
        const dst = timeline.tracks.find(t => t.id === clip.trackId);
        if ((clip.type === 'audio') !== (dst.type === 'audio')) {
          throw new Error(clip.type === 'audio' ? 'Clipes de áudio só podem ficar em faixas de áudio' : 'Clipes visuais não podem ser movidos para faixas de áudio');
        }
        if (op.rippleSource) {
          for (const c of timeline.clips) {
            if (c.id !== clip.id && c.trackId === prevTrackId && c.start >= prevStart + clip.duration - 0.0005) c.start = roundTime(c.start - clip.duration);
          }
        }
        if (op.start !== undefined) {
          clip.start = Math.max(0, roundTime(op.start));
        }
        if (op.insert) {
          const others = ext.trackClips(timeline, clip.trackId, clip.id);
          let at = clip.start;
          const hit = others.find(o => at > o.start + 0.0005 && at < o.start + o.duration - 0.0005);
          if (hit) at = at < hit.start + hit.duration / 2 ? hit.start : roundTime(hit.start + hit.duration);
          for (const o of others) if (o.start >= at - 0.0005) o.start = roundTime(o.start + clip.duration);
          clip.start = roundTime(at);
        }
        return `Clipe "${clip.id}" movido para faixa ${clip.trackId} em ${clip.start}s`;
      }

      case 'delete':
      case 'deleteClip':
      case 'rippleDelete': {
        const idx = timeline.clips.findIndex(c => c.id === op.clipId);
        if (idx === -1) throw new Error(`Clipe não encontrado para exclusão: ${op.clipId}`);
        const [removed] = timeline.clips.splice(idx, 1);
        const ripple = op.type === 'rippleDelete' || Boolean(op.ripple);
        if (ripple) {
          for (const c of timeline.clips) {
            if (c.trackId === removed.trackId && c.start >= removed.start) {
              c.start = Math.max(0, roundTime(c.start - removed.duration));
            }
          }
        }
        return `Clipe "${removed.id}" removido${ripple ? ' (com ripple)' : ''}`;
      }

      case 'setTransform': {
        const clip = timeline.clips.find(c => c.id === op.clipId);
        if (!clip) throw new Error(`Clipe não encontrado para transformação: ${op.clipId}`);
        clip.transform = defaultTransform({
          ...clip.transform,
          ...(op.transform || op)
        });
        return `Transformação atualizada em "${clip.id}" (scale=${clip.transform.scale}, x=${clip.transform.x}, y=${clip.transform.y}, rot=${clip.transform.rotation}°)`;
      }

      case 'setTransition': {
        const clip = timeline.clips.find(c => c.id === op.clipId);
        if (!clip) throw new Error(`Clipe não encontrado para transição: ${op.clipId}`);
        const side = op.side === 'out' ? 'transitionOut' : 'transitionIn';
        clip[side] = defaultTransition({
          type: op.transitionType || op.transition || op.kind || 'fade',
          duration: op.duration ?? 0.5
        });
        return `Transição (${clip[side].type}, ${clip[side].duration}s) aplicada em "${clip.id}"`;
      }

      case 'setAudio': {
        const clip = timeline.clips.find(c => c.id === op.clipId);
        if (!clip) throw new Error(`Clipe não encontrado para ajuste de áudio: ${op.clipId}`);
        const track = timeline.tracks.find(t => t.id === clip.trackId);
        if (track?.locked) throw new Error('Faixa de áudio bloqueada para edição');
        // efeito de voz: null/'' tira; id desconhecido é erro (antes apagava o efeito em silêncio)
        const fxIn = (op.audio || op).fx;
        if (fxIn !== undefined && fxIn !== null && fxIn !== '' && !require('../audio/audio-cleanup').VOICE_FX[fxIn]) {
          throw new Error(`Efeito de voz desconhecido: ${fxIn}. Use ${Object.keys(require('../audio/audio-cleanup').VOICE_FX).join(', ')} ou null`);
        }
        clip.audio = defaultAudioProps({
          ...clip.audio,
          ...(op.audio || op)
        });
        return `Áudio ajustado em "${clip.id}" (vol=${clip.audio.volume}, fadeIn=${clip.audio.fadeIn}s, fadeOut=${clip.audio.fadeOut}s)`;
      }

      case 'configureDucking': {
        for (const k of ['thresholdDb','reductionDb','minGainDb','attackMs','releaseMs','carveFreqHz','carveQ','carveDb']) if (op[k] !== undefined && !Number.isFinite(Number(op[k]))) throw new Error(`Parâmetro inválido de ducking: ${k}`);
        for (const k of ['voiceTrackId','musicTrackId']) if (op[k] && !timeline.tracks.some(t=>t.id===op[k])) throw new Error(`Faixa de ducking não encontrada: ${op[k]}`);
        if (op.mode !== undefined && !['broadband', 'dynamic-eq', 'hybrid'].includes(op.mode)) throw new Error(`Modo de ducking inválido: ${op.mode}`);
        const prev = timeline.settings.audioDucking || {};
        const mode = op.mode !== undefined ? op.mode : (['broadband', 'dynamic-eq', 'hybrid'].includes(prev.mode) ? prev.mode : 'broadband');
        const defaultRed = (mode === 'hybrid' && prev.mode !== 'hybrid' && (prev.reductionDb === undefined || prev.reductionDb === -15))
          ? -5
          : (mode === 'broadband' && prev.mode === 'hybrid' && prev.reductionDb === -5 ? -15 : (prev.reductionDb ?? (mode === 'hybrid' ? -5 : -15)));
        const reductionDb = -Math.max(0, Math.min(40, Math.abs(Number(op.reductionDb ?? defaultRed))));
        const prevMinFallback = (op.mode !== undefined && op.reductionDb === undefined && op.minGainDb === undefined && prev.mode !== mode)
          ? reductionDb
          : (prev.minGainDb ?? reductionDb);
        const minGainDb = -Math.max(0, Math.min(60, Math.abs(Number(op.minGainDb ?? op.reductionDb ?? prevMinFallback))));
        timeline.settings.audioDucking = {
          ...prev,
          enabled: op.enabled !== undefined ? Boolean(op.enabled) : true,
          mode,
          voiceTrackId: op.voiceTrackId || prev.voiceTrackId || 'a1',
          musicTrackId: op.musicTrackId || prev.musicTrackId || 'a2',
          thresholdDb: Math.max(-60, Math.min(-1, Number(op.thresholdDb ?? prev.thresholdDb ?? -24))),
          reductionDb,
          minGainDb,
          attackMs: Math.max(0.1, Math.min(2000, Number(op.attackMs ?? prev.attackMs ?? 80))),
          releaseMs: Math.max(20, Math.min(9000, Number(op.releaseMs ?? prev.releaseMs ?? 500))),
          carveFreqHz: Math.round(Math.max(300, Math.min(4000, Number(op.carveFreqHz ?? prev.carveFreqHz ?? 1200)))),
          carveQ: Math.round(Math.max(0.4, Math.min(6, Number(op.carveQ ?? prev.carveQ ?? 1.4))) * 100) / 100,
          carveDb: -Math.max(0, Math.min(24, Math.abs(Number(op.carveDb ?? prev.carveDb ?? -9))))
        };
        return `Ducking automático configurado (enabled=${timeline.settings.audioDucking.enabled}, mode=${timeline.settings.audioDucking.mode}, reduction=${timeline.settings.audioDucking.reductionDb}dB, carve=${timeline.settings.audioDucking.carveDb}dB@${timeline.settings.audioDucking.carveFreqHz}Hz)`;
      }

      case 'addCaptions': {
        const trackId = op.trackId || 'cap1';
        if (!timeline.tracks.some(t => t.id === trackId)) {
          this.executeSingleOperation(timeline, { type: 'addTrack', trackId, name: 'Legendas', trackType: 'caption' });
        }
        if (op.replaceExisting) {
          timeline.clips = timeline.clips.filter(c => c.trackId !== trackId);
        }
        const items = Array.isArray(op.captions) ? op.captions : [];
        let added = 0;
        for (const item of items) {
          const text = String(item.text || '').trim();
          if (!text) continue;
          const start = Math.max(0, roundTime(item.start ?? item.startTime ?? 0));
          const exactDuration = op.exactDuration === true;
          const duration = Math.max(exactDuration ? 1 / 240 : 0.2, roundTime(item.duration ?? (item.end ? item.end - (item.start ?? item.startTime ?? 0) : 2.5)));
          const before = timeline.clips.length;
          ext.executeExtendedOperation(this, timeline, {
            type: 'addText', asCaption: true, trackId, clipId: safeId(item.id) || undefined, text, start, duration, exactDuration,
            preset: compositor.CAPTION_PRESETS.includes(op.stylePreset || item.stylePreset) ? (op.stylePreset || item.stylePreset) : (timeline.settings?.captionPreset || timeline.brand?.captionPreset || 'caption'),
            style: { ...(op.style || {}), ...(item.style || {}), ...(op.fontFamily ? { fontFamily: op.fontFamily } : {}), ...(op.fontSize ? { fontSize: op.fontSize } : {}), ...(op.primaryColor ? { color: op.primaryColor } : {}) },
            transform: item.transform || op.transform,
            words: item.words,
            animation: item.animation || op.animation
          });
          if (item.pass && timeline.clips.length > before) timeline.clips[timeline.clips.length - 1].pass = String(item.pass).slice(0, 20);
          if (op.sourceMedia && timeline.clips.length > before) timeline.clips[timeline.clips.length - 1].sourceMedia = String(op.sourceMedia).slice(0, 140);
          added++;
        }
        return `${added} legenda(s) inserida(s) na faixa ${trackId}`;
      }

      case 'addMarker': {
        const marker = {
          id: safeId(op.markerId || op.id) || uid('mk'),
          time: Math.max(0, roundTime(op.time ?? op.at ?? 0)),
          duration: Math.max(0, roundTime(op.duration ?? 0)),
          label: String(op.label || op.name || 'Marcador').slice(0, 100),
          color: String(op.color || '#eeb879').slice(0, 20),
          category: String(op.category || 'editorial').slice(0, 30),
          ...(op.note ? { note: String(op.note).slice(0, 1000) } : {})
        };
        timeline.markers.push(marker);
        return `Marcador "${marker.label}" adicionado em ${marker.time}s`;
      }

      case 'removeMarker': {
        const idx = timeline.markers.findIndex(m => m.id === op.markerId);
        if (idx === -1) throw new Error(`Marcador não encontrado: ${op.markerId}`);
        timeline.markers.splice(idx, 1);
        return `Marcador "${op.markerId}" removido`;
      }

      case 'clearTrack': {
        const trackId = op.trackId;
        const before = timeline.clips.length;
        timeline.clips = timeline.clips.filter(c => c.trackId !== trackId);
        return `Faixa "${trackId}" limpa (${before - timeline.clips.length} clipes removidos)`;
      }

      case 'packTrack': {
        const trackId = op.trackId || 'v1';
        const trackClips = timeline.clips.filter(c => c.trackId === trackId).sort((a, b) => a.start - b.start);
        let cursor = 0;
        for (const c of trackClips) {
          c.start = roundTime(cursor);
          cursor += c.duration;
        }
        return `Faixa "${trackId}" compactada sem buracos (${trackClips.length} clipes)`;
      }

      default: {
        const msg = ext.executeExtendedOperation(this, timeline, op);
        if (msg !== undefined) return msg;
        throw new Error(`Tipo de operação de timeline desconhecido: "${op.type}"`);
      }
    }
  }

  applyOperations(projectId, operations = [], options = {}) {
    if (!Array.isArray(operations) || operations.length === 0) {
      throw new Error('A lista "operations" deve conter pelo menos uma operação');
    }

    this.assertSequence(projectId, options.sequence);
    const current = this.getTimeline(projectId);
    const expectedNorm = this.normalizeRevisionId(options.expectedRevision);
    if (expectedNorm && expectedNorm !== current.revision) {
      throw new RevisionConflictError(options.expectedRevision, current.revision);
    }

    // getTimeline devolve uma cópia nova a cada leitura: ela é a área de trabalho da transação (nada é
    // gravado se uma operação falhar). Só o que a gravação precisa do estado anterior fica guardado antes.
    const id = safeId(projectId);
    const prev = { revision: current.revision, revisionNumber: current.revisionNumber, history: current.history };
    const clipTextBefore = options.previewOnly === true ? null : this._clipTextOf(id, current);
    const working = current;
    const appliedSummaries = [];
    bindCaptions(working);
    // Base para a verificação de trechos protegidos (depois do vínculo de legendas, para comparar igual com igual)
    const actor = require('../agent/agent-context').current();
    // (também o escopo de um pedido de ajuste local aberto, que trava o agente fora do trecho)
    if (!working.projectId) working.projectId = projectId;
    const protectionBaseline = require('./range-protection').needsEnforcement(working, actor) ? JSON.parse(JSON.stringify(working)) : null;

    for (let i = 0; i < operations.length; i++) {
      try {
        // syncLinks só compara campos de tempo/origem dos clipes: cópia rasa por clipe (rampa copiada
        // a fundo) em vez de clonar a timeline inteira a cada operação (custo quadrático em lotes).
        const before = { clips: working.clips.map(c => ({ ...c, speedRamp: c.speedRamp ? JSON.parse(JSON.stringify(c.speedRamp)) : c.speedRamp })) };
        const msg = require('./range-protection').execute(working, { ...operations[i], type: operations[i]?.type || operations[i]?.op }, actor) ?? this.executeSingleOperation(working, operations[i]);
        syncLinks(before, working, operations[i]);
        appliedSummaries.push(msg);
      } catch (err) {
        // o código do erro de dentro segue para fora (antes se perdia e tudo chegava ao agente como erro genérico)
        const missingClip = /clipe[^.]*não encontrad/i.test(err.message || '');
        throw Object.assign(new Error(`Erro transacional na operação #${i + 1} (${operations[i]?.type || 'unknown'}): ${err.message}. Nenhuma alteração foi persistida.`), {
          code: err.code || (missingClip ? 'CLIP_NOT_FOUND' : 'OPERATION_FAILED'), operationIndex: i,
          ...(err.agentHint || missingClip ? { agentHint: err.agentHint || 'Os ids mudam a cada corte: leia os atuais com timeline_get.' } : {})
        });
      }
    }

    // áudio separado (J/L-cut) acompanha o clipe de vídeo: se o vídeo foi removido, o áudio vinculado também sai
    const ids = new Set(working.clips.map(c => c.id));
    working.clips = working.clips.filter(c => !c.linkedTo || ids.has(c.linkedTo));
    // cortes (vários vídeos numa timeline): corte sem clipe sai da lista
    if (working.cuts || working.clips.some(c => c.cut)) require('./timeline-cuts').prune(working, compositor);
    if (protectionBaseline) require('./range-protection').enforce(protectionBaseline, working, actor);
    // logo da marca: do início ao fim do conteúdo (depois da verificação de proteções: não é edição do agente)
    if (working.brand?.logo || working.clips.some(c => c.brandLogo)) require('../project/brand-kits').brandKits.followLogo(this, working);
    if (options.previewOnly === true) {
      this.recomputeDuration(working);
      return { ok: true, projectId, previousRevision: prev.revision, summaries: appliedSummaries, timeline: working };
    }

    working.revisionNumber = (Number(prev.revisionNumber) || 1) + 1;
    working.revision = `revision-${working.revisionNumber}`;
    working.updatedAt = new Date().toISOString();
    working.updatedBy = options.client || 'mcp-client';
    working.lastSummary = options.summary || appliedSummaries.slice(0, 3).join(' · ');
    delete working.originSummary;
    const hist = prev.history || { undo: [], redo: [] };
    working.history = { undo: [...(hist.undo || []), Number(prev.revisionNumber) || 1].slice(-150), redo: [] };

    this.saveTimelineToDisk(projectId, working, { saveRevisionSnapshot: true });
    const delta = this._deltaSince(id, prev.revision, clipTextBefore);
    this.pruneRevisions(projectId, working);
    scheduleAutoVersion(projectId);

    storage.recordAuditSoon({
      client: options.client || 'mcp-client',
      transport: options.transport || 'core',
      tool: options.tool || 'timeline_apply_operations',
      projectId,
      status: 'ok',
      summary: working.lastSummary,
      revisionBefore: prev.revision,
      revisionAfter: working.revision
    });

    const result = {
      ok: true,
      projectId,
      previousRevision: prev.revision,
      revision: working.revision,
      operationsApplied: appliedSummaries.length,
      summaries: appliedSummaries,
      duration: working.duration,
      timeline: working
    };
    // o que mudou (ids), para o editor não receber a timeline inteira a cada edição; fora do JSON das ferramentas
    Object.defineProperty(result, 'delta', { value: delta, enumerable: false });
    return result;
  }

  lookupMedia(projectId, mediaName) {
    try {
      const { mediaService } = require('../media/media-service');
      return mediaService.lookupMediaSync(projectId, mediaName);
    } catch {
      return null;
    }
  }

  /** Desfaz (direction=-1) ou refaz (direction=+1) a última alteração usando os snapshots de revisão. */
  stepHistory(projectId, direction, options = {}) {
    this.assertSequence(projectId, options.sequence);
    const current = this.getTimeline(projectId);
    const hist = current.history || { undo: [], redo: [] };
    const from = direction < 0 ? [...(hist.undo || [])] : [...(hist.redo || [])];
    if (!from.length) throw new Error(direction < 0 ? 'Nada para desfazer' : 'Nada para refazer');
    const targetNumber = from.pop();
    let snapshot;
    try {
      snapshot = this.getRevisionSnapshot(projectId, `revision-${targetNumber}`);
    } catch {
      throw new Error('O histórico desta alteração não está mais disponível');
    }
    const restored = snapshot.timeline; // lido do disco agora: já é uma cópia só nossa
    const clipTextBefore = this._clipTextOf(safeId(projectId), current);
    this._guardRestore(current, restored);
    const other = direction < 0 ? [...(hist.redo || [])] : [...(hist.undo || [])];
    other.push(Number(current.revisionNumber) || 1);
    restored.history = direction < 0 ? { undo: from, redo: other.slice(-150) } : { undo: other.slice(-150), redo: from };
    restored.revisionNumber = (Number(current.revisionNumber) || 1) + 1;
    restored.revision = `revision-${restored.revisionNumber}`;
    restored.updatedAt = new Date().toISOString();
    restored.updatedBy = options.client || 'local';
    // O rótulo nomeia a edição desfeita/refeita, não o último passo de histórico ("Desfazer: Desfazer: X").
    // originSummary guarda o nome da edição que produziu o conteúdo de um estado restaurado.
    const label = direction < 0 ? editLabel(current) : editLabel(snapshot.timeline, snapshot.summary);
    restored.originSummary = editLabel(snapshot.timeline, snapshot.summary);
    restored.lastSummary = `${direction < 0 ? 'Desfazer' : 'Refazer'}: ${label}`.slice(0, 200);
    this.saveTimelineToDisk(projectId, restored, { saveRevisionSnapshot: true });
    const delta = this._deltaSince(safeId(projectId), current.revision, clipTextBefore);
    storage.recordAuditSoon({
      client: options.client || 'local', transport: options.transport || 'core', tool: direction < 0 ? 'timeline_undo' : 'timeline_redo',
      projectId, status: 'ok', summary: restored.lastSummary, revisionBefore: current.revision, revisionAfter: restored.revision
    });
    const result = {
      ok: true, projectId, previousRevision: current.revision, revision: restored.revision, summary: restored.lastSummary,
      canUndo: restored.history.undo.length > 0, canRedo: restored.history.redo.length > 0, timeline: restored
    };
    Object.defineProperty(result, 'delta', { value: delta, enumerable: false });
    return result;
  }

  undo(projectId, options = {}) { return this.stepHistory(projectId, -1, options); }
  redo(projectId, options = {}) { return this.stepHistory(projectId, +1, options); }

  /** Mantém o diretório de revisões enxuto por quantidade e tamanho em disco, preservando undo/redo e base. */
  pruneRevisions(projectId, timeline, options = {}) {
    const maxCount = Number.isFinite(Number(options.maxCount)) ? Number(options.maxCount) : 80;
    const maxBytes = Number.isFinite(Number(options.maxBytes)) ? Number(options.maxBytes) : 40 * 1024 * 1024;
    if (!options.force && (Number(timeline.revisionNumber) || 0) % 10 !== 0) return { removedCount: 0, freedBytes: 0 };

    let removedCount = 0;
    let freedBytes = 0;
    try {
      const paths = storage.projectPaths(projectId);
      const keep = new Set([
        ...(timeline.history?.undo || []),
        ...(timeline.history?.redo || []),
        Number(timeline.revisionNumber) || 1,
        1
      ]);
      const nowMs = Date.now();
      const revisions = [];
      for (const file of fs.readdirSync(paths.revisions)) {
        const full = path.join(paths.revisions, file);
        if (file.endsWith('.tmp')) {
          try {
            const st = fs.statSync(full);
            if (nowMs - st.mtimeMs > 5 * 60 * 1000) {
              fs.rmSync(full, { force: true });
              removedCount++;
              freedBytes += st.size;
            }
          } catch {}
          continue;
        }
        const m = /^revision-(\d+)\.json$/.exec(file);
        if (m) {
          try {
            const st = fs.statSync(full);
            revisions.push({ num: +m[1], full, size: st.size });
          } catch {}
        }
      }

      // Ordenar da mais recente para a mais antiga
      revisions.sort((a, b) => b.num - a.num);
      let totalBytes = revisions.reduce((acc, item) => acc + item.size, 0);

      for (let i = 0; i < revisions.length; i++) {
        const rev = revisions[i];
        if (keep.has(rev.num) || i < 15) continue;
        if (i >= maxCount || totalBytes > maxBytes) {
          try {
            fs.rmSync(rev.full, { force: true });
            totalBytes -= rev.size;
            removedCount++;
            freedBytes += rev.size;
          } catch {}
        }
      }
    } catch {}
    return { removedCount, freedBytes };
  }

  getHistory(projectId) {
    const paths = storage.projectPaths(projectId);
    let files = [];
    try {
      files = fs.readdirSync(paths.revisions).filter(f => /^revision-\d+\.json$/.test(f));
    } catch {
      return [];
    }

    const items = [];
    for (const f of files) {
      try {
        const full = path.join(paths.revisions, f);
        const stat = fs.statSync(full);
        const raw = JSON.parse(fs.readFileSync(full, 'utf8'));
        items.push({
          revision: raw.revision,
          revisionNumber: raw.revisionNumber || 0,
          savedAt: raw.savedAt,
          updatedBy: raw.updatedBy || 'local',
          summary: raw.summary || '',
          by: raw.by || null,
          duration: raw.duration || 0,
          clipCount: raw.clipCount || 0,
          bytes: stat.size
        });
      } catch {}
    }

    items.sort((a, b) => b.revisionNumber - a.revisionNumber);
    return items;
  }

  getRevisionSnapshot(projectId, revisionId) {
    const revFile = this.getRevisionFilePath(projectId, revisionId);
    if (!fs.existsSync(revFile)) {
      throw new Error(`Revisão "${revisionId}" não encontrada no histórico do projeto ${projectId}`);
    }
    return JSON.parse(fs.readFileSync(revFile, 'utf8'));
  }

  restoreRevision(projectId, targetRevision, options = {}) {
    this.assertSequence(projectId, options.sequence);
    const current = this.getTimeline(projectId);
    const expectedNorm = this.normalizeRevisionId(options.expectedRevision);
    if (expectedNorm && expectedNorm !== current.revision) {
      throw new RevisionConflictError(options.expectedRevision, current.revision);
    }

    const snapshot = this.getRevisionSnapshot(projectId, targetRevision);
    const restored = JSON.parse(JSON.stringify(snapshot.timeline));
    this._guardRestore(current, restored);

    restored.revisionNumber = (Number(current.revisionNumber) || 1) + 1;
    restored.revision = `revision-${restored.revisionNumber}`;
    restored.updatedAt = new Date().toISOString();
    restored.updatedBy = options.client || 'rollback';
    restored.lastSummary = String(options.summary || `Restaurado de ${targetRevision}`).slice(0, 200);
    // decisões do usuário feitas depois do ponto restaurado (trechos protegidos) continuam valendo
    if (options.keepProtectedRanges) restored.protectedRanges = JSON.parse(JSON.stringify(current.protectedRanges || []));
    restored.history = { undo: [...(current.history?.undo || []), Number(current.revisionNumber) || 1].slice(-150), redo: [] };

    this.saveTimelineToDisk(projectId, restored, { saveRevisionSnapshot: true });

    storage.recordAudit({
      client: options.client || 'mcp-client',
      transport: options.transport || 'core',
      tool: 'timeline_restore_revision',
      projectId,
      status: 'ok',
      summary: restored.lastSummary,
      revisionBefore: current.revision,
      revisionAfter: restored.revision
    });

    return {
      ok: true,
      projectId,
      restoredFrom: targetRevision,
      previousRevision: current.revision,
      revision: restored.revision,
      timeline: restored
    };
  }

  /**
   * Restaurar um snapshot (desfazer/refazer/rollback) feito por um agente não pode apagar decisões do
   * usuário: as proteções atuais são mantidas e o conteúdo protegido não pode mudar.
   */
  _guardRestore(current, restored) {
    const protection = require('./range-protection'), actor = require('../agent/agent-context').current();
    if (!actor?.agent || !protection.needsEnforcement(current, actor)) return;
    restored.protectedRanges = JSON.parse(JSON.stringify(current.protectedRanges || []));
    protection.enforce(current, restored, actor);
  }

  compareRevisions(projectId, revA, revB) {
    const snapA = revA === 'current' ? { timeline: this.getTimeline(projectId) } : this.getRevisionSnapshot(projectId, revA);
    const snapB = (!revB || revB === 'current') ? { timeline: this.getTimeline(projectId) } : this.getRevisionSnapshot(projectId, revB);
    const tlA = snapA.timeline;
    const tlB = snapB.timeline;

    const mapA = new Map(tlA.clips.map(c => [c.id, c]));
    const mapB = new Map(tlB.clips.map(c => [c.id, c]));

    const added = [];
    const removed = [];
    const modified = [];

    for (const [id, clipB] of mapB.entries()) {
      if (!mapA.has(id)) {
        added.push({ id, label: clipB.label, trackId: clipB.trackId, start: clipB.start, duration: clipB.duration });
      } else {
        const clipA = mapA.get(id);
        if (JSON.stringify(clipA) !== JSON.stringify(clipB)) {
          modified.push({
            id,
            label: clipB.label,
            trackId: clipB.trackId,
            before: { start: clipA.start, duration: clipA.duration, inPoint: clipA.inPoint, scale: clipA.transform?.scale },
            after: { start: clipB.start, duration: clipB.duration, inPoint: clipB.inPoint, scale: clipB.transform?.scale }
          });
        }
      }
    }

    for (const [id, clipA] of mapA.entries()) {
      if (!mapB.has(id)) {
        removed.push({ id, label: clipA.label, trackId: clipA.trackId, start: clipA.start, duration: clipA.duration });
      }
    }

    return {
      projectId,
      fromRevision: tlA.revision,
      toRevision: tlB.revision,
      durationBefore: tlA.duration,
      durationAfter: tlB.duration,
      durationDelta: roundTime(tlB.duration - tlA.duration),
      addedCount: added.length,
      removedCount: removed.length,
      modifiedCount: modified.length,
      added,
      removed,
      modified
    };
  }
}

const timelineEngine = new TimelineEngine();

module.exports = {
  timelineEngine,
  TimelineEngine,
  RevisionConflictError,
  resolveDimensions,
  defaultTransform,
  defaultTransition,
  defaultAudioProps
};
