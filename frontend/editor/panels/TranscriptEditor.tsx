// Editor por Texto (Estágio A1) e Overdub Local (Estágio A4) em React.
// Lê o documento vivo da fala editada (speech_edit action=document) e aplica todas as
// operações canônicas pela mesma tool MCP usada pelos agentes — preservando undo/redo e revisão.
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import {
  api, apiUrl, fmtTime, reloadTimeline, setPlayhead, state, subscribe, toast, type ApiError
} from 'legacy:store';
import { useEditorState } from '../bridge/store';
import {
  AsyncButton, Badge, Button, EmptyState, IconButton, Input, NumberField, Select, Slider, Spinner, Toggle, Tooltip
} from '../ds/components';
import { Modal } from '../ds/overlays';
import { Icon } from '../ds/Icon';
import './transcript-editor.css';

interface TranscriptWord {
  id: string;
  index: number;
  clipId: string;
  ownerClipId: string;
  trackId: string;
  mediaName: string;
  text: string;
  token: string;
  start: number;
  end: number;
  srcStart: number;
  srcEnd: number;
  probability: number | null;
  overdub: boolean;
  candidateIds: string[];
}

interface TranscriptBlock {
  clipId: string;
  ownerClipId: string;
  trackId: string;
  mediaName: string;
  start: number;
  end: number;
  duration: number;
  overdub?: {
    replacementText?: string;
    isVideo?: boolean;
    lipSync?: boolean;
    notice?: string;
  };
  text: string;
  words: TranscriptWord[];
}

interface TranscriptPause {
  id: string;
  clipId: string;
  ownerClipId: string;
  trackId: string;
  mediaName: string;
  kind: 'leading' | 'internal' | 'trailing';
  start: number;
  end: number;
  duration: number;
  acousticSilenceRatio: number | null;
  acousticSilent: boolean;
}

interface TranscriptCandidate {
  id: string;
  rawId: string;
  type: string;
  confidence: 'low' | 'medium' | 'high';
  recommend: 'cut' | 'review';
  phraseSafe: boolean;
  clipId: string;
  ownerClipId: string;
  mediaName: string;
  start: number;
  end: number;
  savesSeconds: number;
  removes: string;
  keeps?: string;
  note: string;
  wordIds: string[];
}

interface TranscriptDocument {
  ok: boolean;
  projectId: string;
  revision: string;
  duration: number;
  wordCount: number;
  blockCount: number;
  pauseCount: number;
  candidateCount: number;
  recommendedCandidateCount: number;
  estimatedPauseSavings: number;
  whisperAvailable?: boolean;
  unanalyzedMedias: string[];
  blocks: TranscriptBlock[];
  pauses: TranscriptPause[];
  candidates: TranscriptCandidate[];
}

interface OverdubVoiceProfile {
  id: string;
  name: string;
  modelId: string;
  provider: string | null;
  language: string;
  locale: string;
  cloneMode: string;
  favorite: boolean;
  hasReferenceAudio: boolean;
  modelInstalled: boolean;
  runtimeInstalled: boolean;
  ready: boolean;
}

interface OverdubPlanResult {
  ok: boolean;
  revision: string;
  target: {
    clipId: string;
    ownerClipId: string;
    trackId: string;
    mediaName: string;
    isVideo: boolean;
    start: number;
    end: number;
    duration: number;
    originalText: string;
    wordIds: string[];
    loudness: { sourceLufs: number | null; effectiveLufs: number | null };
    voiceChain: Record<string, unknown> | null;
  };
  context: {
    contextWords: number;
    before: string;
    after: string;
  };
  voices: OverdubVoiceProfile[];
  lipSync: boolean;
  videoPreserved: boolean;
  notice: string | null;
}

interface OverdubPreviewResult {
  ok: boolean;
  previewId: string;
  target: OverdubPlanResult['target'];
  context: OverdubPlanResult['context'];
  replacementText: string;
  voiceId: string | null;
  voiceName: string | null;
  modelId: string | null;
  cloneMode: string | null;
  trimMethod: string;
  baseDuration: number;
  duration: number;
  measuredLufs: number | null;
  recommendedSpeed: number;
  recommendedGainDb: number;
  tuning: {
    speed: number;
    trimIn: number;
    trimOut: number;
    gainDb: number;
    crossfadeMs: number;
    fitDuration: boolean;
    matchLoudness: boolean;
    matchVoiceChain: boolean;
  };
  audioUrl: string;
  lipSync: boolean;
  notice: string | null;
}

const TRIM_METHOD_LABEL: Record<string, string> = {
  'whisper-context-alignment': 'Recortado do contexto',
  'direct-synthesis-fallback': 'Síntese direta',
  'direct-synthesis': 'Síntese direta',
  'direct-test-audio': 'Áudio de teste'
};

const fold = (s: string) => s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');

function speechEdit<T = any>(action: string, args: Record<string, unknown> = {}): Promise<T> {
  return api<T>('/creative/speech_edit', {
    json: { projectId: state.projectId, action, ...args }
  });
}

function toApiSubpath(url: string): string {
  return url.startsWith('/api/') ? url.slice(4) : url;
}

function binarySearchActiveWord(words: Array<{ id: string; start: number; end: number }>, t: number): string | null {
  if (!words.length) return null;
  let lo = 0;
  let hi = words.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const w = words[mid];
    if (t >= w.start - 0.01 && t < w.end + 0.01) return w.id;
    if (t < w.start) hi = mid - 1;
    else lo = mid + 1;
  }
  return null;
}

export function TranscriptEditor() {
  const { projectId, mediaCount, timelineRevision } = useEditorState(['project', 'medias', 'timeline'], s => ({
    projectId: s.projectId,
    mediaCount: s.medias.length,
    timelineRevision: s.timeline?.revision || null
  }));

  const [doc, setDoc] = useState<TranscriptDocument | null>(null);
  const [loading, setLoading] = useState(false);
  const [busyAction, setBusyAction] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [anchorId, setAnchorId] = useState<string | null>(null);
  const [analyzing, setAnalyzing] = useState(false);

  // Modais
  const [correctModalOpen, setCorrectModalOpen] = useState(false);
  const [correctDraft, setCorrectDraft] = useState('');
  const [correcting, setCorrecting] = useState(false);

  const [overdubOpen, setOverdubOpen] = useState(false);
  const [overdubLoading, setOverdubLoading] = useState(false);
  const [overdubPlan, setOverdubPlan] = useState<OverdubPlanResult | null>(null);
  const [overdubPreview, setOverdubPreview] = useState<OverdubPreviewResult | null>(null);
  const [previewBusy, setPreviewBusy] = useState(false);
  const [applyBusy, setApplyBusy] = useState(false);
  const [previewVersion, setPreviewVersion] = useState(1);
  const [ovText, setOvText] = useState('');
  const [ovUseContext, setOvUseContext] = useState(true);
  const [ovContextWords, setOvContextWords] = useState(2);
  const [ovVoiceId, setOvVoiceId] = useState('');
  const [ovSeed, setOvSeed] = useState('');
  const [ovExaggeration, setOvExaggeration] = useState(0.5);
  const [ovSpeed, setOvSpeed] = useState(1);
  const [ovCrossfadeMs, setOvCrossfadeMs] = useState(40);
  const [ovGainDb, setOvGainDb] = useState(0);
  const [ovTrimIn, setOvTrimIn] = useState(0);
  const [ovTrimOut, setOvTrimOut] = useState(0);
  const [ovFitDuration, setOvFitDuration] = useState(false);
  const [ovMatchLoudness, setOvMatchLoudness] = useState(true);
  const [ovMatchVoiceChain, setOvMatchVoiceChain] = useState(true);
  const [ovUpdateCaptions, setOvUpdateCaptions] = useState(true);
  const [ovError, setOvError] = useState<string | null>(null);

  // Refs para destaque de playhead sem re-render React durante a reprodução
  const wordElMapRef = useRef<Map<string, HTMLButtonElement>>(new Map());
  const wordRangesRef = useRef<Array<{ id: string; start: number; end: number }>>([]);
  const activeWordIdRef = useRef<string | null>(null);
  const hasSelectionRef = useRef(false);
  const reqSeqRef = useRef(0);
  const searchRef = useRef<HTMLInputElement>(null);

  const loadDocument = useCallback(async (quiet = false) => {
    const pid = state.projectId;
    if (!pid) {
      setDoc(null);
      return;
    }
    const seq = ++reqSeqRef.current;
    if (!quiet) setLoading(true);
    setError(null);
    try {
      const next = await speechEdit<TranscriptDocument>('document', {});
      if (seq !== reqSeqRef.current || state.projectId !== pid) return;
      setDoc(next);
    } catch (err) {
      if (seq !== reqSeqRef.current) return;
      setError((err as Error).message || 'Não foi possível carregar a transcrição da timeline.');
    } finally {
      if (seq === reqSeqRef.current) setLoading(false);
    }
  }, []);

  // Recarrega automaticamente quando timeline, mídias ou projeto mudam (inclui alterações do MCP via SSE)
  useEffect(() => {
    if (!projectId) {
      setDoc(null);
      return;
    }
    const timer = setTimeout(() => { void loadDocument(Boolean(doc)); }, 50);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, mediaCount, timelineRevision, loadDocument]);

  useEffect(() => {
    const unsubExt = subscribe('timeline-external', () => { void loadDocument(true); });
    return () => unsubExt();
  }, [loadDocument]);

  const allWords = useMemo(() => (doc ? doc.blocks.flatMap(b => b.words) : []), [doc]);

  // Mantém seleção consistente após cortes ou edições externas
  useEffect(() => {
    const valid = new Set(allWords.map(w => w.id));
    setSelectedIds(prev => {
      const filtered = prev.filter(id => valid.has(id));
      return filtered.length === prev.length ? prev : filtered;
    });
    if (anchorId && !valid.has(anchorId)) setAnchorId(null);
  }, [allWords, anchorId]);

  useEffect(() => {
    hasSelectionRef.current = selectedIds.length > 0;
  }, [selectedIds]);

  const syncPlayheadHighlight = useCallback((t: number) => {
    const nextId = binarySearchActiveWord(wordRangesRef.current, t);
    if (nextId === activeWordIdRef.current) return;
    if (activeWordIdRef.current) {
      wordElMapRef.current.get(activeWordIdRef.current)?.classList.remove('is-active');
    }
    if (nextId) {
      const el = wordElMapRef.current.get(nextId);
      if (el) {
        el.classList.add('is-active');
        if (state.playing && !hasSelectionRef.current) {
          el.scrollIntoView({ block: 'nearest' });
        }
      }
    }
    activeWordIdRef.current = nextId;
  }, []);

  useEffect(() => {
    wordRangesRef.current = allWords.map(w => ({ id: w.id, start: w.start, end: w.end }));
    activeWordIdRef.current = null;
    for (const el of wordElMapRef.current.values()) el.classList.remove('is-active');
    syncPlayheadHighlight(state.playhead);
  }, [allWords, syncPlayheadHighlight]);

  useEffect(() => subscribe('playhead', () => {
    syncPlayheadHighlight(state.playhead);
  }), [syncPlayheadHighlight]);

  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const selectedWords = useMemo(() => {
    if (!selectedIds.length) return [];
    const byId = new Map(allWords.map(w => [w.id, w]));
    return selectedIds.map(id => byId.get(id)).filter((w): w is TranscriptWord => Boolean(w));
  }, [allWords, selectedIds]);

  const candidateById = useMemo(() => {
    const map = new Map<string, TranscriptCandidate>();
    for (const c of doc?.candidates || []) map.set(c.id, c);
    return map;
  }, [doc]);

  const pausesByClip = useMemo(() => {
    const map = new Map<string, TranscriptPause[]>();
    for (const p of doc?.pauses || []) {
      const arr = map.get(p.clipId) || [];
      arr.push(p);
      map.set(p.clipId, arr);
    }
    return map;
  }, [doc]);

  const searchTokens = useMemo(() => {
    const q = fold(search.trim());
    return q ? q.split(/\s+/).filter(Boolean) : [];
  }, [search]);

  const matchIds = useMemo(() => {
    const set = new Set<string>();
    if (!searchTokens.length) return set;
    if (searchTokens.length === 1) {
      const q = searchTokens[0];
      for (const w of allWords) {
        if (fold(w.text).includes(q)) set.add(w.id);
      }
    } else {
      for (let i = 0; i + searchTokens.length <= allWords.length; i++) {
        if (searchTokens.every((tok, j) => fold(allWords[i + j].text).includes(tok))) {
          for (let j = 0; j < searchTokens.length; j++) set.add(allWords[i + j].id);
        }
      }
    }
    return set;
  }, [allWords, searchTokens]);

  const clearSelection = useCallback(() => {
    setSelectedIds([]);
    setAnchorId(null);
  }, []);

  const handleWordClick = useCallback((w: TranscriptWord, shiftKey: boolean) => {
    setPlayhead(w.start);
    if (shiftKey && anchorId) {
      const idxA = allWords.findIndex(x => x.id === anchorId);
      const idxB = allWords.findIndex(x => x.id === w.id);
      if (idxA >= 0 && idxB >= 0) {
        const lo = Math.min(idxA, idxB);
        const hi = Math.max(idxA, idxB);
        setSelectedIds(allWords.slice(lo, hi + 1).map(x => x.id));
        return;
      }
    }
    setAnchorId(w.id);
    setSelectedIds([w.id]);
  }, [allWords, anchorId]);

  const runMutation = useCallback(async (fn: () => Promise<void>) => {
    if (busyAction) return;
    setBusyAction(true);
    try {
      await fn();
    } catch (err) {
      const apiErr = err as ApiError;
      if (apiErr.status === 409 || apiErr.data?.code === 'REVISION_CONFLICT') {
        await reloadTimeline(true);
        await loadDocument(true);
      }
      toast(apiErr.message || 'Não foi possível concluir a edição.', true);
    } finally {
      setBusyAction(false);
    }
  }, [busyAction, loadDocument]);

  const handleCutSelection = useCallback(async () => {
    if (!selectedWords.length || !doc) return;
    await runMutation(async () => {
      const res = await speechEdit('cut', {
        wordIds: selectedWords.map(w => w.id),
        expectedRevision: state.timeline?.revision || doc.revision
      });
      await reloadTimeline(true);
      clearSelection();
      await loadDocument(true);
      if (res.applied) toast(`Trecho cortado (−${res.removedSeconds}s)`);
      else toast(res.note || 'Nenhum trecho cortado.');
    });
  }, [clearSelection, doc, loadDocument, runMutation, selectedWords]);

  const handleRemovePauses = useCallback(async (pauseIds?: string[]) => {
    if (!doc) return;
    await runMutation(async () => {
      const res = await speechEdit('remove-pauses', {
        ...(pauseIds ? { pauseIds, acousticOnly: false } : {}),
        expectedRevision: state.timeline?.revision || doc.revision
      });
      await reloadTimeline(true);
      await loadDocument(true);
      if (res.applied) toast(`Pausas encurtadas (−${res.removedSeconds}s)`);
      else toast(res.note || 'Nenhuma pausa removida.');
    });
  }, [doc, loadDocument, runMutation]);

  const handleRemoveCandidates = useCallback(async () => {
    if (!doc) return;
    await runMutation(async () => {
      const res = await speechEdit('remove-candidates', {
        mode: 'recommended',
        expectedRevision: state.timeline?.revision || doc.revision
      });
      await reloadTimeline(true);
      clearSelection();
      await loadDocument(true);
      if (res.applied) toast(`Vícios removidos (−${res.removedSeconds}s)`);
      else toast(res.note || 'Nenhum vício elegível para remover.');
    });
  }, [clearSelection, doc, loadDocument, runMutation]);

  const handleHighlightSelection = useCallback(async () => {
    if (!selectedWords.length || !doc) return;
    await runMutation(async () => {
      const text = selectedWords.map(w => w.text).join(' ');
      await speechEdit('highlight-keyword', {
        wordIds: selectedWords.map(w => w.id),
        text,
        expectedRevision: state.timeline?.revision || doc.revision
      });
      await reloadTimeline(true);
      clearSelection();
      toast(`Frase destacada: “${text.slice(0, 32)}”`);
    });
  }, [clearSelection, doc, loadDocument, runMutation, selectedWords]);

  const openCorrectModal = useCallback(() => {
    if (!selectedWords.length) return;
    setCorrectDraft(selectedWords.map(w => w.text).join(' '));
    setCorrectModalOpen(true);
  }, [selectedWords]);

  const submitCorrection = useCallback(async () => {
    const replace = correctDraft.trim();
    if (!replace || !selectedWords.length || !state.projectId) return;
    const medias = new Set(selectedWords.map(w => w.mediaName));
    if (medias.size !== 1 || selectedWords.some(w => w.overdub)) {
      toast('Selecione palavras transcritas de uma única mídia para corrigir grafia.', true);
      return;
    }
    setCorrecting(true);
    try {
      const mediaName = selectedWords[0].mediaName;
      const start = Math.max(0, Math.min(...selectedWords.map(w => w.srcStart)) - 0.01);
      const end = Math.max(...selectedWords.map(w => w.srcEnd)) + 0.01;
      const res = await api(`/projects/${encodeURIComponent(state.projectId)}/intelligence/correct-transcript`, {
        json: {
          mediaName,
          corrections: [{ start, end, replace }],
          expectedRevision: state.timeline?.revision
        }
      });
      if (!res.ok) {
        throw new Error((res.errors || []).map((e: any) => e.message).join('; ') || 'Correção não aplicada');
      }
      await reloadTimeline(true);
      await loadDocument(true);
      setCorrectModalOpen(false);
      clearSelection();
      toast(`Grafia corrigida${res.captions?.updated ? ` · ${res.captions.updated} legenda(s) atualizada(s)` : ''}`);
    } catch (err) {
      toast((err as Error).message || 'Erro ao corrigir transcrição', true);
    } finally {
      setCorrecting(false);
    }
  }, [clearSelection, correctDraft, loadDocument, selectedWords]);

  const openOverdubModal = useCallback(async () => {
    if (!selectedWords.length || !state.projectId) return;
    const owners = new Set(selectedWords.map(w => w.ownerClipId));
    if (owners.size > 1) {
      toast('Selecione palavras de um único clipe para aplicar overdub.', true);
      return;
    }
    setOverdubOpen(true);
    setOverdubLoading(true);
    setOverdubPlan(null);
    setOverdubPreview(null);
    setOvError(null);
    setOvSeed('');
    setOvSpeed(1);
    setOvCrossfadeMs(40);
    setOvGainDb(0);
    setOvTrimIn(0);
    setOvTrimOut(0);
    setOvUseContext(true);
    setOvContextWords(2);
    setOvMatchLoudness(true);
    setOvMatchVoiceChain(true);
    setOvUpdateCaptions(true);
    try {
      const p = await speechEdit<OverdubPlanResult>('overdub-plan', {
        wordIds: selectedWords.map(w => w.id),
        contextWords: 2
      });
      setOverdubPlan(p);
      setOvText(p.target.originalText || selectedWords.map(w => w.text).join(' '));
      setOvFitDuration(p.target.isVideo);
      const bestVoice = p.voices.find(v => v.ready) || p.voices[0];
      setOvVoiceId(bestVoice ? bestVoice.id : '');
    } catch (err) {
      setOvError((err as Error).message || 'Não foi possível planejar o overdub.');
    } finally {
      setOverdubLoading(false);
    }
  }, [selectedWords]);

  const generateOverdubPreview = useCallback(async (retuneExisting = false) => {
    if (!overdubPlan || !ovText.trim()) return;
    setPreviewBusy(true);
    setOvError(null);
    try {
      const effectiveCtx = ovUseContext ? ovContextWords : 0;
      const seedVal = ovSeed.trim() === '' ? null : Number(ovSeed);
      const selectedProfile = overdubPlan.voices.find(v => v.id === ovVoiceId);
      const isChatterbox = selectedProfile?.provider === 'chatterbox';
      const args: Record<string, unknown> = {
        ...(retuneExisting && overdubPreview?.previewId ? { previewId: overdubPreview.previewId } : {}),
        wordIds: overdubPlan.target.wordIds,
        replacementText: ovText.trim(),
        contextWords: effectiveCtx,
        voiceId: ovVoiceId || undefined,
        seed: Number.isInteger(seedVal) ? seedVal : null,
        ...(isChatterbox ? { sampling: { exaggeration: ovExaggeration } } : {}),
        speed: ovSpeed,
        trimIn: ovTrimIn,
        trimOut: ovTrimOut,
        gainDb: ovGainDb,
        crossfadeMs: ovCrossfadeMs,
        fitDuration: ovFitDuration,
        matchLoudness: ovMatchLoudness,
        matchVoiceChain: ovMatchVoiceChain
      };
      const res = await speechEdit<OverdubPreviewResult>('overdub-preview', args);
      setOverdubPreview(res);
      setPreviewVersion(v => v + 1);
    } catch (err) {
      setOvError((err as Error).message || 'Falha ao gerar prévia do overdub.');
    } finally {
      setPreviewBusy(false);
    }
  }, [
    ovContextWords, ovCrossfadeMs, ovExaggeration, ovFitDuration, ovGainDb,
    ovMatchLoudness, ovMatchVoiceChain, ovSeed, ovSpeed, ovText, ovTrimIn,
    ovTrimOut, ovUseContext, ovVoiceId, overdubPlan, overdubPreview
  ]);

  const applyOverdub = useCallback(async () => {
    if (!overdubPreview || !overdubPlan) return;
    setApplyBusy(true);
    setOvError(null);
    try {
      const res = await speechEdit('overdub-apply', {
        previewId: overdubPreview.previewId,
        speed: ovSpeed,
        trimIn: ovTrimIn,
        trimOut: ovTrimOut,
        gainDb: ovGainDb,
        crossfadeMs: ovCrossfadeMs,
        fitDuration: ovFitDuration,
        matchLoudness: ovMatchLoudness,
        matchVoiceChain: ovMatchVoiceChain,
        updateCaptions: ovUpdateCaptions,
        expectedRevision: state.timeline?.revision || overdubPlan.revision
      });
      await reloadTimeline(true);
      await loadDocument(true);
      setOverdubOpen(false);
      clearSelection();
      toast(`Overdub aplicado${res.isVideo ? ' (áudio substituído sem lip-sync)' : ''} · Ctrl+Z desfaz`);
      for (const w of (res.warnings || []) as string[]) toast(w);
    } catch (err) {
      const apiErr = err as ApiError;
      if (apiErr.status === 409 || apiErr.data?.code === 'REVISION_CONFLICT') {
        await reloadTimeline(true);
      }
      setOvError(apiErr.message || 'Falha ao aplicar overdub na timeline.');
    } finally {
      setApplyBusy(false);
    }
  }, [
    clearSelection, loadDocument, ovCrossfadeMs, ovFitDuration, ovGainDb,
    ovMatchLoudness, ovMatchVoiceChain, ovSpeed, ovTrimIn, ovTrimOut,
    ovUpdateCaptions, overdubPlan, overdubPreview
  ]);

  const triggerAnalysis = useCallback(async () => {
    if (!state.projectId || !doc?.unanalyzedMedias?.length || analyzing) return;
    setAnalyzing(true);
    try {
      await api(`/projects/${encodeURIComponent(state.projectId)}/intelligence/analyze`, {
        json: { mediaNames: doc.unanalyzedMedias, transcribe: true }
      });
      toast('Análise de fala iniciada…');
      // Aguarda a conclusão sem travar a UI (transcrição local de gravações longas leva minutos)
      const pid = state.projectId;
      for (let i = 0; i < 1200; i++) {
        await new Promise(r => setTimeout(r, 1500));
        if (state.projectId !== pid) return;
        const ov = await api(`/projects/${encodeURIComponent(pid)}/intelligence`);
        if (ov.status !== 'running') break;
      }
      await loadDocument(true);
    } catch (err) {
      toast((err as Error).message || 'Não foi possível iniciar a análise de fala.', true);
    } finally {
      setAnalyzing(false);
    }
  }, [analyzing, doc?.unanalyzedMedias, loadDocument]);

  const onWordListKeyDown = useCallback((e: KeyboardEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement | null;
    if (target && (['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName) || target.isContentEditable)) {
      return;
    }
    if ((e.key === 'Delete' || e.key === 'Backspace') && selectedWords.length > 0 && !busyAction) {
      e.preventDefault();
      e.stopPropagation();
      void handleCutSelection();
    } else if (e.key === 'Escape' && selectedWords.length > 0) {
      e.preventDefault();
      e.stopPropagation();
      clearSelection();
    }
  }, [busyAction, clearSelection, handleCutSelection, selectedWords.length]);

  const canCorrectSelection = useMemo(() => {
    if (!selectedWords.length) return false;
    const medias = new Set(selectedWords.map(w => w.mediaName));
    return medias.size === 1 && selectedWords.every(w => !w.overdub);
  }, [selectedWords]);

  const canOverdubSelection = useMemo(() => {
    if (!selectedWords.length) return false;
    return new Set(selectedWords.map(w => w.ownerClipId)).size === 1;
  }, [selectedWords]);

  const selectedProfile = useMemo(
    () => overdubPlan?.voices.find(v => v.id === ovVoiceId) || null,
    [ovVoiceId, overdubPlan?.voices]
  );

  if (!projectId) {
    return <EmptyState icon="doc" title="Nenhum projeto aberto">Abra um projeto para editar a fala pelo texto.</EmptyState>;
  }

  return (
    <div className="cs-tx" data-cs-keyscope="transcript-editor">
      <div className="cs-tx__head">
        <Input
          ref={searchRef}
          icon="search"
          placeholder="Buscar palavra ou frase…"
          aria-label="Buscar na transcrição editada"
          value={search}
          onChange={e => setSearch(e.target.value)}
          onKeyDown={e => {
            e.stopPropagation();
            if (e.key === 'Escape') {
              e.preventDefault();
              if (search) setSearch('');
              else searchRef.current?.blur();
            }
          }}
        />
        {search && (
          <IconButton
            size="sm"
            icon="x"
            label="Limpar busca"
            onClick={() => setSearch('')}
          />
        )}
        <IconButton
          size="sm"
          icon="refresh"
          label="Atualizar transcrição"
          onClick={() => { void loadDocument(false); }}
          disabled={loading}
        />
      </div>

      <div className="cs-tx__quick">
        <Button
          size="sm"
          icon="clock"
          disabled={!doc || doc.pauseCount === 0 || busyAction}
          title={doc?.pauseCount ? `Encurta pausas silenciosas (economia estimada: ${doc.estimatedPauseSavings}s)` : 'Sem pausas longas'}
          onClick={() => { void handleRemovePauses(); }}
        >
          Remover pausas{doc?.pauseCount ? ` (${doc.pauseCount})` : ''}
        </Button>
        <Button
          size="sm"
          icon="split"
          disabled={!doc || doc.recommendedCandidateCount === 0 || busyAction}
          title={doc?.candidateCount ? `${doc.recommendedCandidateCount} corte(s) seguro(s) · ${doc.candidateCount} candidato(s) no total` : 'Nenhum vício detectado'}
          onClick={() => { void handleRemoveCandidates(); }}
        >
          Limpar vícios ({doc?.recommendedCandidateCount ?? 0})
        </Button>
      </div>

      {doc && (
        <div className="cs-tx__meta">
          <span>{doc.wordCount} palavra(s)</span>
          <span>·</span>
          <span>{doc.blockCount} trecho(s)</span>
          {searchTokens.length > 0 && (
            <>
              <span>·</span>
              <Badge tone={matchIds.size > 0 ? 'info' : 'neutral'}>{matchIds.size} resultado(s)</Badge>
            </>
          )}
        </div>
      )}

      {doc && doc.unanalyzedMedias.length > 0 && (
        <div className="cs-tx__banner" role="status">
          <div className="cs-tx__banner-copy">
            <b>{doc.unanalyzedMedias.length} mídia(s) na timeline sem transcrição</b>
            <span>{doc.unanalyzedMedias.slice(0, 3).join(', ')}{doc.unanalyzedMedias.length > 3 ? '…' : ''}</span>
          </div>
          <AsyncButton size="sm" variant="primary" icon="insight" disabled={analyzing} onRun={triggerAnalysis}>
            {analyzing ? 'Analisando…' : 'Analisar fala'}
          </AsyncButton>
        </div>
      )}

      {error && (
        <div className="cs-callout cs-callout--danger" role="alert">
          <Icon name="alert" size={14} />
          <span>{error}</span>
          <Button size="sm" onClick={() => { void loadDocument(false); }}>Tentar de novo</Button>
        </div>
      )}

      {selectedWords.length > 0 && (
        <div className="cs-tx__selection-bar" role="region" aria-label="Ações da seleção de texto">
          <div className="cs-tx__selection-top">
            <span className="cs-tx__selection-quote">“{selectedWords.map(w => w.text).join(' ')}”</span>
            <span className="cs-tx__selection-time">
              {fmtTime(selectedWords[0].start)} – {fmtTime(selectedWords[selectedWords.length - 1].end)}
            </span>
            <IconButton size="sm" icon="x" label="Limpar seleção" onClick={clearSelection} />
          </div>
          <div className="cs-tx__selection-actions">
            <Button size="sm" variant="danger" icon="trash" kbd="Del" disabled={busyAction} onClick={() => { void handleCutSelection(); }}>
              Cortar trecho
            </Button>
            <Tooltip content={canCorrectSelection ? 'Corrige a grafia na transcrição (não altera áudio)' : 'Disponível para palavras transcritas de uma única mídia'}>
              <span>
                <Button size="sm" icon="edit" disabled={!canCorrectSelection || busyAction} onClick={openCorrectModal}>
                  Corrigir grafia
                </Button>
              </span>
            </Tooltip>
            <Tooltip content={canOverdubSelection ? 'Substituir fala localmente com voz clonada autorizada' : 'Selecione palavras dentro de um único clipe'}>
              <span>
                <Button size="sm" icon="mic" disabled={!canOverdubSelection || busyAction} onClick={() => { void openOverdubModal(); }}>
                  Overdub local
                </Button>
              </span>
            </Tooltip>
            <Button size="sm" icon="sparkles" disabled={busyAction} onClick={() => { void handleHighlightSelection(); }}>
              Destacar frase
            </Button>
          </div>
        </div>
      )}

      {loading && !doc ? (
        <div className="cs-empty">
          <Spinner size={18} />
          <b>Carregando transcrição editada…</b>
        </div>
      ) : !doc || doc.blocks.length === 0 ? (
        <EmptyState
          icon="doc"
          title="Nenhuma fala transcrita na timeline"
          action={doc?.unanalyzedMedias?.length
            ? <AsyncButton size="sm" variant="primary" onRun={triggerAnalysis}>Analisar fala</AsyncButton>
            : undefined}
        >
          Adicione um vídeo ou áudio com fala à timeline e execute a análise local para editar pelo texto.
        </EmptyState>
      ) : (
        <div
          className="cs-tx__words"
          tabIndex={0}
          role="region"
          aria-label="Transcrição interativa da timeline"
          onKeyDown={onWordListKeyDown}
          onClick={e => {
            if (e.target === e.currentTarget) clearSelection();
          }}
        >
          {doc.blocks.map(block => {
            const clipPauses = pausesByClip.get(block.clipId) || [];
            const leadingPauses = clipPauses.filter(p => p.kind === 'leading');
            const trailingPauses = clipPauses.filter(p => p.kind === 'trailing');
            const internalPauses = clipPauses.filter(p => p.kind === 'internal');

            return (
              <section key={block.clipId} className={`cs-tx__block${block.overdub ? ' is-overdub' : ''}`}>
                <header className="cs-tx__block-head">
                  <button
                    type="button"
                    className="cs-tx__tc"
                    title="Ir para o início deste trecho"
                    onClick={() => setPlayhead(block.start)}
                  >
                    {fmtTime(block.start)}
                  </button>
                  <span className="cs-tx__clip-name" title={block.mediaName}>{block.mediaName}</span>
                  {block.overdub && (
                    <Badge tone="info" title={block.overdub.notice || 'Trecho substituído por overdub local'}>
                      {block.overdub.isVideo ? 'Overdub · sem lip-sync' : 'Overdub'}
                    </Badge>
                  )}
                </header>
                <div className="cs-tx__flow">
                  {leadingPauses.map(p => (
                    <button
                      key={p.id}
                      type="button"
                      disabled={busyAction}
                      className={`cs-tx__pause${!p.acousticSilent ? ' is-noisy' : ''}`}
                      title={`Pausa inicial (${p.duration.toFixed(2)}s)${p.acousticSilent ? ' · clique para encurtar' : ' · contém som ambiente; clique para encurtar mesmo assim'}`}
                      onClick={ev => { ev.stopPropagation(); void handleRemovePauses([p.id]); }}
                    >
                      ⏸ {p.duration.toFixed(1)}s
                    </button>
                  ))}

                  {block.words.map((w, wi) => {
                    const prevWord = wi > 0 ? block.words[wi - 1] : null;
                    const betweenPauses = prevWord
                      ? internalPauses.filter(p => p.start >= prevWord.end - 0.05 && p.end <= w.start + 0.05)
                      : [];
                    const firstCand = w.candidateIds.length ? candidateById.get(w.candidateIds[0]) : null;
                    const cls = [
                      'cs-tx__word',
                      selectedSet.has(w.id) && 'is-selected',
                      matchIds.has(w.id) && 'is-match',
                      firstCand && (firstCand.recommend === 'cut' ? 'is-candidate is-candidate-cut' : 'is-candidate'),
                      w.overdub && 'is-overdub'
                    ].filter(Boolean).join(' ');

                    return (
                      <span key={w.id} style={{ display: 'contents' }}>
                        {betweenPauses.map(p => (
                          <button
                            key={p.id}
                            type="button"
                            disabled={busyAction}
                            className={`cs-tx__pause${!p.acousticSilent ? ' is-noisy' : ''}`}
                            title={`Pausa de ${p.duration.toFixed(2)}s${p.acousticSilent ? ' · clique para encurtar' : ' · ruído presente; clique para encurtar'}`}
                            onClick={ev => { ev.stopPropagation(); void handleRemovePauses([p.id]); }}
                          >
                            ⏸ {p.duration.toFixed(1)}s
                          </button>
                        ))}
                        <button
                          ref={el => {
                            if (el) wordElMapRef.current.set(w.id, el);
                            else wordElMapRef.current.delete(w.id);
                          }}
                          type="button"
                          data-word-id={w.id}
                          className={cls}
                          title={firstCand ? `${firstCand.type}: ${firstCand.note}` : `${fmtTime(w.start)} – ${fmtTime(w.end)} (Shift+clique seleciona intervalo)`}
                          onClick={ev => {
                            ev.stopPropagation();
                            handleWordClick(w, ev.shiftKey);
                          }}
                        >
                          {w.text}
                        </button>
                      </span>
                    );
                  })}

                  {trailingPauses.map(p => (
                    <button
                      key={p.id}
                      type="button"
                      disabled={busyAction}
                      className={`cs-tx__pause${!p.acousticSilent ? ' is-noisy' : ''}`}
                      title={`Pausa final (${p.duration.toFixed(2)}s)${p.acousticSilent ? ' · clique para encurtar' : ' · ruído presente; clique para encurtar'}`}
                      onClick={ev => { ev.stopPropagation(); void handleRemovePauses([p.id]); }}
                    >
                      ⏸ {p.duration.toFixed(1)}s
                    </button>
                  ))}
                </div>
              </section>
            );
          })}
        </div>
      )}

      {/* Modal: Corrigir grafia */}
      <Modal
        open={correctModalOpen}
        onOpenChange={setCorrectModalOpen}
        title="Corrigir grafia na transcrição"
        description="Atualiza a grafia salva na mídia (e legendas existentes, se houver) preservando os tempos originais."
        width={440}
        footer={(
          <>
            <Button variant="ghost" onClick={() => setCorrectModalOpen(false)}>Cancelar</Button>
            <Button variant="primary" loading={correcting} disabled={!correctDraft.trim()} onClick={() => { void submitCorrection(); }}>
              Aplicar correção
            </Button>
          </>
        )}
      >
        <div className="cs-od" onKeyDown={e => e.stopPropagation()}>
          <div className="cs-od__context">
            Original: <strong>{selectedWords.map(w => w.text).join(' ')}</strong>
          </div>
          <label className="cs-od__field">
            <span className="cs-od__label-row">Texto corrigido</span>
            <Input
              autoFocus
              value={correctDraft}
              onChange={e => setCorrectDraft(e.target.value)}
              onKeyDown={e => {
                e.stopPropagation();
                if (e.key === 'Enter') {
                  e.preventDefault();
                  void submitCorrection();
                }
              }}
            />
          </label>
        </div>
      </Modal>

      {/* Modal: Overdub Local (Estágio A4) */}
      <Modal
        open={overdubOpen}
        onOpenChange={setOverdubOpen}
        title="Overdub Local"
        description="Substituição localizada de fala com motores locais — ouça e ajuste antes de aplicar."
        width={560}
        footer={(
          <>
            <Button variant="ghost" onClick={() => setOverdubOpen(false)}>Cancelar</Button>
            <Tooltip content={overdubPreview ? 'Aplica de forma não destrutiva (1 Ctrl+Z desfaz tudo)' : 'Gere uma prévia para ouvir e conferir antes de aplicar'}>
              <span>
                <Button
                  variant="primary"
                  icon="check"
                  loading={applyBusy}
                  disabled={!overdubPreview || previewBusy}
                  onClick={() => { void applyOverdub(); }}
                >
                  Aplicar na timeline
                </Button>
              </span>
            </Tooltip>
          </>
        )}
      >
        <div className="cs-od" onKeyDown={e => e.stopPropagation()}>
          {overdubLoading ? (
            <div className="cs-empty">
              <Spinner size={18} />
              <b>Analisando contexto e loudness do trecho…</b>
            </div>
          ) : (
            <>
              {overdubPlan?.target.isVideo && (
                <div className="cs-od__warn" role="alert">
                  <Icon name="alert" size={16} />
                  <span>{overdubPlan.notice || 'Substitui apenas o áudio mantendo a imagem original — sem sincronização labial automática.'}</span>
                </div>
              )}

              {overdubPlan && (
                <div className="cs-od__context">
                  {overdubPlan.context.before && <span>… {overdubPlan.context.before}</span>}
                  <strong>{overdubPlan.target.originalText || '(trecho)'}</strong>
                  {overdubPlan.context.after && <span>{overdubPlan.context.after} …</span>}
                  <div className="cs-od__stats" style={{ marginTop: 6 }}>
                    <span>Alvo: {overdubPlan.target.duration.toFixed(2)}s</span>
                    <span>·</span>
                    <span>Loudness: {overdubPlan.target.loudness.effectiveLufs ?? '—'} LUFS</span>
                    {overdubPlan.target.voiceChain && (
                      <>
                        <span>·</span>
                        <span>Herdará Studio Sound</span>
                      </>
                    )}
                  </div>
                </div>
              )}

              <label className="cs-od__field">
                <span className="cs-od__label-row">
                  <span>Texto substituto</span>
                  <span>{ovText.length}/600</span>
                </span>
                <textarea
                  className="cs-textarea"
                  rows={2}
                  maxLength={600}
                  value={ovText}
                  placeholder="Digite exatamente o que deve ser falado neste trecho…"
                  onChange={e => {
                    setOvText(e.target.value);
                    setOverdubPreview(null);
                  }}
                />
              </label>

              <div className="cs-od__grid2">
                <div className="cs-od__field">
                  <span className="cs-od__label-row">Perfil de voz clonada autorizado</span>
                  {overdubPlan?.voices.length ? (
                    <Select
                      aria-label="Perfil de voz clonada"
                      value={ovVoiceId}
                      onChange={e => {
                        setOvVoiceId(e.target.value);
                        setOverdubPreview(null);
                      }}
                      options={overdubPlan.voices.map(v => ({
                        value: v.id,
                        label: `${v.name} (${v.provider === 'chatterbox' ? 'Chatterbox' : 'Qwen'} · ${v.cloneMode}${v.ready ? '' : ' · modelo ausente'})`
                      }))}
                    />
                  ) : (
                    <div className="cs-note cs-note--warn">
                      Nenhum perfil de clonagem autorizado. Cadastre e autorize em Vozes IA.
                    </div>
                  )}
                  {selectedProfile && !selectedProfile.ready && (
                    <div className="cs-note cs-note--warn">
                      Modelo desta voz não está instalado. Instale em Vozes IA.
                    </div>
                  )}
                </div>

                <div className="cs-od__field">
                  <span className="cs-od__label-row">Prosódia / Seed (opcional)</span>
                  <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                    <Input
                      type="number"
                      min={0}
                      max={2147483647}
                      placeholder="Aleatória"
                      aria-label="Seed de prosódia"
                      value={ovSeed}
                      onChange={e => {
                        setOvSeed(e.target.value);
                        setOverdubPreview(null);
                      }}
                    />
                    {selectedProfile?.provider === 'chatterbox' && (
                      <Tooltip content="Expressividade (exaggeration, 0.25–2.0)">
                        <span>
                          <NumberField
                            label="Expressividade"
                            min={0.25}
                            max={2}
                            step={0.05}
                            precision={2}
                            value={ovExaggeration}
                            onChange={v => {
                              setOvExaggeration(v);
                              setOverdubPreview(null);
                            }}
                          />
                        </span>
                      </Tooltip>
                    )}
                  </div>
                </div>
              </div>

              <div className="cs-od__grid2" style={{ alignItems: 'center' }}>
                <Toggle
                  label="Usar contexto na geração"
                  checked={ovUseContext}
                  onChange={v => {
                    setOvUseContext(v);
                    setOverdubPreview(null);
                  }}
                />
                {ovUseContext && (
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, justifyContent: 'flex-end' }}>
                    <span style={{ fontSize: 'var(--cs-fs-sm)', color: 'var(--cs-text-2)' }}>Janela:</span>
                    <Select
                      aria-label="Palavras de contexto"
                      value={String(ovContextWords)}
                      onChange={e => {
                        setOvContextWords(Number(e.target.value));
                        setOverdubPreview(null);
                      }}
                      options={[
                        { value: '1', label: '±1 palavra' },
                        { value: '2', label: '±2 palavras' },
                        { value: '4', label: '±4 palavras' },
                        { value: '6', label: '±6 palavras' }
                      ]}
                    />
                  </div>
                )}
              </div>

              {ovError && (
                <div className="cs-callout cs-callout--danger" role="alert">
                  <Icon name="alert" size={14} />
                  <span>{ovError}</span>
                </div>
              )}

              <div className="cs-od__audio-row">
                <Button
                  variant={overdubPreview ? 'default' : 'primary'}
                  icon="mic"
                  loading={previewBusy}
                  disabled={!ovText.trim() || !overdubPlan || !selectedProfile?.ready}
                  onClick={() => { void generateOverdubPreview(false); }}
                >
                  Gerar prévia
                </Button>
                {overdubPreview && (
                  <Button
                    size="sm"
                    icon="refresh"
                    loading={previewBusy}
                    onClick={() => { void generateOverdubPreview(true); }}
                  >
                    Atualizar prévia com ajustes
                  </Button>
                )}
              </div>

              {overdubPreview && (
                <div className="cs-od__preview-box">
                  <audio
                    controls
                    className="native-audio cs-tx-audio"
                    src={`${apiUrl(toApiSubpath(overdubPreview.audioUrl))}&v=${previewVersion}`}
                  />
                  <div className="cs-od__stats">
                    <span>Prévia: {overdubPreview.duration.toFixed(2)}s</span>
                    <span>·</span>
                    <span>Alvo: {overdubPreview.target.duration.toFixed(2)}s</span>
                    <span>·</span>
                    <span>{overdubPreview.measuredLufs ?? '—'} LUFS</span>
                    <span>·</span>
                    <span>{TRIM_METHOD_LABEL[overdubPreview.trimMethod] || overdubPreview.trimMethod}</span>
                  </div>

                  <div className="cs-od__tune">
                    <div className="cs-od__tune-row">
                      <span>Velocidade</span>
                      <Slider
                        label="Velocidade"
                        min={0.75}
                        max={1.35}
                        step={0.01}
                        value={ovSpeed}
                        onChange={setOvSpeed}
                      />
                      <NumberField
                        label="Velocidade"
                        min={0.75}
                        max={1.35}
                        step={0.01}
                        precision={2}
                        unit="x"
                        value={ovSpeed}
                        onChange={setOvSpeed}
                      />
                    </div>
                    <div className="cs-od__tune-row">
                      <span>Transição</span>
                      <Slider
                        label="Transição ms"
                        min={0}
                        max={500}
                        step={5}
                        value={ovCrossfadeMs}
                        onChange={setOvCrossfadeMs}
                      />
                      <NumberField
                        label="Transição ms"
                        min={0}
                        max={500}
                        step={5}
                        precision={0}
                        unit="ms"
                        value={ovCrossfadeMs}
                        onChange={setOvCrossfadeMs}
                      />
                    </div>
                    <div className="cs-od__tune-row">
                      <span>Ganho</span>
                      <Slider
                        label="Ganho dB"
                        min={-18}
                        max={18}
                        step={0.5}
                        value={ovGainDb}
                        onChange={setOvGainDb}
                      />
                      <NumberField
                        label="Ganho dB"
                        min={-18}
                        max={18}
                        step={0.5}
                        precision={1}
                        unit="dB"
                        value={ovGainDb}
                        onChange={setOvGainDb}
                      />
                    </div>
                    <div className="cs-od__grid2">
                      <div className="cs-od__field">
                        <span className="cs-od__label-row">Trim início (s)</span>
                        <NumberField
                          label="Trim início"
                          min={0}
                          max={Math.max(0, overdubPreview.baseDuration - 0.1)}
                          step={0.01}
                          precision={2}
                          unit="s"
                          value={ovTrimIn}
                          onChange={setOvTrimIn}
                        />
                      </div>
                      <div className="cs-od__field">
                        <span className="cs-od__label-row">Trim fim (s)</span>
                        <NumberField
                          label="Trim fim"
                          min={0}
                          max={Math.max(0, overdubPreview.baseDuration - ovTrimIn - 0.08)}
                          step={0.01}
                          precision={2}
                          unit="s"
                          value={ovTrimOut}
                          onChange={setOvTrimOut}
                        />
                      </div>
                    </div>

                    <div className="cs-od__toggles">
                      <Toggle label="Ajustar duração ao trecho original" checked={ovFitDuration} onChange={setOvFitDuration} />
                      <Toggle label="Igualar loudness ao clipe original" checked={ovMatchLoudness} onChange={setOvMatchLoudness} />
                      <Toggle label="Herdar tratamento Studio Sound do clipe" checked={ovMatchVoiceChain} onChange={setOvMatchVoiceChain} />
                      <Toggle label="Atualizar legendas existentes (se houver)" checked={ovUpdateCaptions} onChange={setOvUpdateCaptions} />
                    </div>
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      </Modal>
    </div>
  );
}
