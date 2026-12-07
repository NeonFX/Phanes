// Contratos tipados dos módulos legados do editor (web/editor/js/*.js).
// Eles não são empacotados: `legacy:<nome>` resolve para `/editor/js/<nome>.js` em tempo de execução,
// compartilhando a mesma instância de estado. Mantenha estes tipos alinhados ao JS ao alterar APIs.

declare module 'legacy:store' {
  export type StoreEvent =
    | 'project' | 'timeline' | 'medias' | 'selection' | 'save' | 'playhead' | 'playstate' | 'rendered'
    | 'livechange' | 'library-tab' | 'toggle-full' | 'desktop-settings' | 'desktop-deps'
    | 'desktop-storage' | 'desktop-whisper' | 'desktop-mcp' | 'jobs' | 'voice-ab' | 'stems' | 'cutout' | 'faces' | 'object-mask'
    | 'sync-status' | 'timeline-external' | 'creative-changed' | 'creative-jobs' | 'jobs-changed' | 'focus-text'
    | 'clean-audio' | 'audio-bypass' | 'stabilize' | 'motion-node'
    | 'open-tab' | 'range' | 'source' | 'source-range';

  export interface MediaItem {
    id?: string;
    name: string;
    displayName?: string;
    kind: 'video' | 'audio' | 'image' | string;
    duration: number;
    width?: number | null;
    height?: number | null;
    audio?: boolean;
    sampleRate?: number | null;
    sizeBytes?: number;
    createdAt?: string;
    proxy?: { status?: string; progress?: number } | null;
    missing?: boolean;
    missingMedia?: boolean;
    status?: string;
    resolvedPath?: string;
    path?: string;
    contentChangedAt?: string | null;
    duplicateOf?: string | null;
    duplicateOfLabel?: string | null;
    /** pasta da biblioteca (uma só, sem aninhar) e favorito */
    folder?: string;
    starred?: boolean;
    /** importada do banco de mídia: autor, licença e origem */
    stock?: { id: string; provider: string; title?: string; creator?: string; creatorUrl?: string; license?: string; licenseLabel?: string; licenseUrl?: string; sourceUrl?: string; attribution?: string; credit?: boolean } | null;
  }

  export type Keyframe = { t: number; v: number; e?: string };
  export interface Clip {
    id: string; trackId: string; type?: string; mediaKind?: string; mediaName?: string; start: number; duration: number;
    label?: string; text?: string; compositionId?: string; component?: string; groupId?: string;
    freeze?: boolean; speed?: number; speedRamp?: { points: Array<{ t: number; speed: number }>; preset?: string } | null;
    transform: { x: number; y: number; scale: number; rotation: number; opacity: number; fit?: string; [k: string]: any };
    audio: { volume: number; muted?: boolean; fadeIn?: number; fadeOut?: number; pan?: number; preservePitch?: boolean; fitToVideo?: boolean; loop?: boolean; [k: string]: any };
    video?: { fadeIn?: number; fadeOut?: number; radius?: number; borderWidth?: number; shadow?: number; [k: string]: any };
    color?: Record<string, any>;
    style?: Record<string, any>;
    animation?: Record<string, { type: string; duration: number; speed?: number }>;
    transitionIn?: { type: string; duration: number } | null;
    effects?: Array<{ id?: string; type: string; amount: number; enabled?: boolean; params?: Record<string, any>; preset?: string }>;
    adjustment?: { intensity?: number };
    subject?: { sourceClipId: string; segmentId?: string };
    blendMode?: string;
    fill?: { blur: number; dim: number } | null;
    mask?: { type: string; x: number; y: number; w: number; h: number; feather?: number; rotation?: number; invert?: boolean; enabled?: boolean; points?: number[][] } | null;
    chromaKey?: { enabled: boolean; color: string; tolerance: number; softness: number; spill: number } | null;
    keyframes?: Record<string, Keyframe[]>;
    jlCut?: { mode: string; offset: number } | null;
    fx?: { group?: string; [k: string]: unknown };
    [k: string]: unknown;
  }
  export interface Track { id: string; type: string; name: string; index: number; locked?: boolean; volume?: number; [k: string]: unknown }
  export interface Timeline {
    revision: string;
    revisionNumber?: number;
    updatedBy?: string;
    updatedAt?: string;
    lastSummary?: string;
    duration: number;
    clips: Clip[];
    tracks: Track[];
    settings: { aspectRatio: string; fps: number; width: number; height: number; resolution?: string; fpsRate?: string; audioDucking?: Record<string, any>; audioNormalize?: boolean; loudnessTarget?: number; clippingProtection?: boolean; [k: string]: unknown };
    history?: { undo?: unknown[]; redo?: unknown[] };
    brand?: { kitId?: string | null; name?: string; at?: string; logo?: unknown } | null;
    template?: { id: string; name: string; filled?: boolean } | null;
    cuts?: { id: string; title?: string }[];
  }
  export interface Project { id: string; title: string; [k: string]: unknown }

  export interface EditorState {
    projectId: string | null;
    project: Project | null;
    timeline: Timeline | null;
    medias: MediaItem[];
    playhead: number;
    playing: boolean;
    selection: Set<string>;
    saveState: 'saved' | 'saving' | 'error';
    libraryTab: string;
    busy: boolean;
    fonts: string[];
    kfClipboard: { prop: string; v: number; e: string } | null;
    activeKf: { clipId: string; prop: string; t: number } | null;
    lastCopyKind: string;
    voiceBypassClips?: Set<string>;
    motionNode?: { clipId: string; id: string } | null;
    desktop: { isTauri: boolean; [k: string]: unknown };
  }
  export const sync: { status: 'live' | 'connecting' | 'degraded' | 'offline' };
  export const C: {
    BLEND_MODES: string[]; EFFECT_TYPES: string[];
    TEXT_PRESETS: Record<string, { label: string; style: Record<string, unknown>; animation?: unknown }>;
    prop(clip: Clip, prop: string, t: number): number;
    isAnimatableProp?(prop: string): boolean;
  };
  export type Op = { type: string; [k: string]: unknown };
  export function commit(ops: Op | Op[], summary?: string): Promise<Timeline | null>;
  export function commitSoon(key: string, ops: Op | Op[], summary?: string, delay?: number): void;
  export function hasPending(): boolean;
  export function primaryClip(): Clip | null;
  export function clipById(id: string): Clip | null;
  export function trackById(id: string): Track | null;
  export function mediaByName(name: string): MediaItem | null;
  export function sortedTracks(): Track[];
  export function select(ids: string | string[] | null, opts?: { additive?: boolean; toggle?: boolean }): void;
  export function setPlayhead(t: number, opts?: { scrub?: boolean }): void;
  export function localTime(clip: Clip): number;
  export function hasKeyframes(clip: Clip, prop: string): boolean;
  export function keyframeAt(clip: Clip, prop: string, t?: number): number;
  export function valueNow(clip: Clip, prop: string): number;
  export function setLocal(clip: Clip, prop: string, value: number): void;
  export function animatableOps(clip: Clip, props: string[]): Op[];
  export function toggleKeyframe(clip: Clip, prop: string): Promise<unknown>;
  export function fmtTime(sec: number, fps?: number): string;
  export function fps(): number;

  export interface ApiOptions extends Omit<RequestInit, 'body'> { json?: unknown; body?: BodyInit | null }
  export interface ApiError extends Error { status?: number; data?: { code?: string; error?: string; [k: string]: unknown } }

  export const state: EditorState;
  export function subscribe(name: StoreEvent, fn: (detail: unknown) => void): () => void;
  export function emit(name: StoreEvent, detail?: unknown): void;
  export function api<T = any>(path: string, options?: ApiOptions): Promise<T>;
  export function apiUrl(path: string): string;
  export function isTauriDesktop(): boolean;
  export function tauriInvoke<T = any>(command: string, args?: Record<string, unknown>): Promise<T>;
  export function resolveApiOrigin(): Promise<string>;
  export function toast(msg: unknown, isError?: boolean, opts?: { key?: string; sticky?: boolean; action?: { label: string; run: () => void } }): void;
  export function setToastSink(fn: ((t: { message: string; tone: 'info' | 'error'; key?: string; sticky?: boolean; action?: { label: string; run: () => void } }) => void) | null): void;
  export function undo(): Promise<void>;
  export function redo(): Promise<void>;
  export function canUndo(): boolean;
  export function canRedo(): boolean;
  export function flushDebounced(): void;
  export function whenIdle(): Promise<unknown>;
  export function loadProject(id: string, opts?: { resetView?: boolean }): Promise<void>;
  export function refreshMedias(): Promise<MediaItem[]>;
  export function reloadTimeline(force?: boolean): Promise<void>;
  export function uploadFiles(files: FileList | File[], onProgress?: (msg: string | null) => void): Promise<unknown[]>;
  /** Formatos aceitos na importação (os lidos direto e os que o servidor converte), para o accept do seletor. */
  export const MEDIA_ACCEPT: string;
  export const MEDIA_FILE_RE: RegExp;
  export function thumbUrl(name: string): string;
  export function fmtDur(sec: number): string;
  /** Vírgula decimal com casas fixas: fmtDecimal(1.5, 2) → "1,50". */
  export function fmtDecimal(v: number, digits?: number): string;
  /** Vírgula decimal sem zeros sobrando: fmtNum(29.97002997, 3) → "29,97". */
  export function fmtNum(v: number, maxDigits?: number): string;
  export function mediaUrl(name: string, proxy?: boolean): string;
  export function desktopIcon(name: string, size?: number): string;
  export function desktopOpenExternal(url: string): Promise<void>;
  export function desktopOpenPath(opts: { projectId?: string | null; mediaName?: string; targetPath?: string; reveal?: boolean }): Promise<unknown>;
  export function desktopPickPath(opts: { mode: 'file' | 'folder'; title?: string }): Promise<string | null>;
  export function openDesktopSettings(tab?: string): unknown;
  export function selectedClips(): Clip[];
  export function clipKind(clip: Clip): string;
}

declare module 'legacy:organizer' {
  export function openTeleprompter(script: { id: string; title: string; body: string }): void;
}

declare module 'legacy:icons' {
  export function icon(name: string, size?: number): string;
}

declare module 'legacy:islands' {
  export interface IslandHandle { update?(props: any): void; unmount?(): void }
  export function registerIsland(name: string, mount: (el: HTMLElement, props: any) => IslandHandle): void;
  export function hasIsland(name: string): boolean;
}

declare module 'legacy:actions' {
  import type { MediaItem } from 'legacy:store';
  export function addMedia(media: MediaItem, opts?: { trackId?: string | null; start?: number | null }): Promise<unknown>;
  export function detachAudio(): unknown;
  export function placeMedia(media: MediaItem | null, mode?: 'insert' | 'overwrite'): Promise<unknown>;
  export function holdMedia(media: MediaItem | null): void;
  export function sourceRange(name: string): { in: number; out: number } | null;
  export function setSourceRange(name: string, range: { in?: number; out?: number | null } | null): void;
  export function sourceMedia(): MediaItem | null;
  export function openSource(media: MediaItem): void;
  export function closeSource(): void;
  export function breakCompound(clip?: import('legacy:store').Clip): Promise<boolean>;
  export function editCompound(clipId: string): Promise<unknown>;
  export function breakMulticam(clip?: import('legacy:store').Clip): Promise<unknown> | null;
  export function switchAngle(clip: import('legacy:store').Clip, angle: string): Promise<unknown> | null;
  export function setMulticam(multicamId: string, patch: Record<string, unknown>): Promise<unknown>;
  export function autoMulticam(multicamId: string, opts?: { minShot?: number; wide?: string }): Promise<{ applied?: boolean; cuts?: number } | null>;
  export function compoundSelected(): Promise<boolean | unknown>;
}

declare module 'legacy:brand' {
  export function openSaveTemplateDialog(opts: { projectId: string; title?: string; onSaved?: (card: unknown) => void }): unknown;
  export function loadBrandFonts(force?: boolean): Promise<Array<{ file: string; family: string }>>;
}

declare module 'legacy:agent-focus' {
  export type FocusRange = { start: number; end: number; source: 'marks' | 'transcript' };
  export function setRange(range: { start: number; end: number } | null, source?: 'marks' | 'transcript'): void;
  export function currentRange(): FocusRange | null;
  export function copyForAgent(spec?: { start?: number; end?: number; time?: number; clipIds?: string[] }): Promise<void>;
}

declare module 'legacy:timeline' {
  export function pasteKeyframeAtPlayhead(): void;
  export function setDragItem(item: { kind: 'media'; media: import('legacy:store').MediaItem } | null): void;
}

declare module 'legacy:player' {
  export function requestRender(): void;
  export function play(): void;
  export function pause(): void;
  export function togglePlay(): void;
  export function startPick(mode: 'color' | 'region', hint: string, done: (v: any) => void): void;
  export function play(): void;
  export function pause(): void;
  export function setMonitorMute(muted: boolean): void;
  export function regionToClip(region: { x: number; y: number; w: number; h: number }, clip: import('legacy:store').Clip): { x: number; y: number; w: number; h: number } | null;
  export function setColorCompare(opts: { clipId?: string | null; mode?: 'off' | 'bypass' | 'split'; splitX?: number }): void;
  export function getColorCompare(): { clipId: string | null; mode: 'off' | 'bypass' | 'split'; splitX: number };
  export function samplePreviewCanvas(maxW?: number): ImageData | null;
  export function getPreviewQualityInfo(): { interactive: boolean; reduced: boolean };
}

declare module 'legacy:motion-studio' {
  import type { Clip } from 'legacy:store';
  export type MotionNode = { id: string; type: string; name?: string; parent?: string | null; visible?: boolean; locked?: boolean; text?: string; keyframes?: Record<string, Array<{ t: number; v: number | string; e?: string }>>; [k: string]: any };
  export type WorldBox = { id: string; type: string; name?: string; parent: string | null; level: number; corners: number[][]; bbox: { x: number; y: number; w: number; h: number }; alpha: number; depth: number; pivot: number[]; screenSize?: number; text?: string };
  export function available(): boolean;
  export function isMotion(clip: Clip | null | undefined): boolean;
  export function localT(clip: Clip): number;
  export function nodeById(clip: Clip, id: string): MotionNode | null;
  export function evaluate(clip: Clip): { items: Array<{ node: MotionNode; P: Record<string, any>; alpha: number; level: number; parent: string | null }>; byId: Map<string, { node: MotionNode; P: Record<string, any> }> };
  export function boxesOf(clip: Clip): WorldBox[];
  export function activeNode(clip: Clip | null): string | null;
  export function selectNode(clipId: string | null, id: string | null): void;
  export function nodeValue(clip: Clip, id: string, prop: string): any;
  export function hasNodeKeys(clip: Clip, id: string, prop: string): boolean;
  export function nodeKeyAt(clip: Clip, id: string, prop: string): number;
  export function setNodeLive(clip: Clip, id: string, prop: string, v: any): void;
  export function sendNode(clip: Clip, id: string, props: string[], summary: string, final?: boolean): void;
  export function toggleNodeKey(clip: Clip, id: string, prop: string): Promise<unknown> | undefined;
  export function setKeys(clip: Clip, id: string, prop: string, keys: Array<{ t: number; v: number | string; e?: string }>, summary?: string): Promise<unknown>;
  export function liveKeys(clip: Clip, id: string, prop: string, keys: Array<{ t: number; v: number | string; e?: string }>): void;
  export function edit(clip: Clip, ops: Array<Record<string, unknown>>, summary: string): Promise<unknown>;
  export function sampleProp(clip: Clip, id: string, prop: string, n?: number): Array<[number, number]>;
  export function setParams(clip: Clip, set: Record<string, unknown>, summary?: string, final?: boolean): void;
  export function catalog(): Array<{ id: string; label: string; category: string; duration: number; description: string; variants?: string[] }>;
  export function drawComponentPreview(canvas: HTMLCanvasElement, compId: string, t?: number): void;
  export function insertComponent(compId: string, at?: { start?: number; trackId?: string }): Promise<void>;
}

declare module 'legacy:clean-audio' {
  export interface CleanState { status: 'off' | 'unknown' | 'missing' | 'queued' | 'rendering' | 'ready' | 'failed' | string; key?: string; progress?: number | null; error?: string; url?: string }
  export function cleanupActive(spec: unknown): boolean;
  export const VOICE_FX: Array<[string, string]>;
  export function derivedSpec(audio: unknown): unknown;
  export function cleanState(mediaName: string, spec: unknown): CleanState;
  export function cleanSource(clip: import('legacy:store').Clip): string | null;
  export function retryClean(mediaName: string, spec: unknown): CleanState;
  export function audioBypassed(): boolean;
  export function setAudioBypass(v: boolean): void;
}

declare module 'legacy:stems' {
  export function stemsJob(mediaName: string): { progress: number; keep: string; clipId: string } | null;
  export function separateClip(clip: import('legacy:store').Clip, keep: 'voice' | 'music' | 'both' | 'original'): Promise<void>;
}

declare module 'legacy:cutout' {
  export function cutoutJob(clipId: string): { progress: number; estimate: number } | null;
  export function toggleCutout(clip: import('legacy:store').Clip): Promise<void>;
}

declare module 'legacy:object-mask' {
  export function objectJob(clipId: string): { progress: number; estimate: number } | null;
  export function pickingObject(): string | null;
  export function pickObject(clip: import('legacy:store').Clip): Promise<void>;
  export function retrackObject(clip: import('legacy:store').Clip): Promise<void>;
}

declare module 'legacy:faces' {
  export function facesJob(clipId: string): { progress: number; estimate: number } | null;
  export function detectFaces(clip: import('legacy:store').Clip): Promise<void>;
  export function faceThumbUrl(name: string): string;
}

declare module 'legacy:addons' {
  export interface AddonState { id: string; label: string; about: string; bytes: number; diskBytes: number; state: 'absent' | 'installing' | 'ready' | 'failed' | 'outdated'; installed: boolean; license: string; progress: { bytes: number; total: number; file: string } | null; error: { message: string } | null }
  export function loadAddons(): Promise<unknown>;
  export function addonState(id: string): AddonState | null;
  export function addonReady(id: string): boolean;
  export function onAddons(fn: () => void): () => void;
  export function ensureAddon(id: string, then?: () => unknown): Promise<unknown>;
  export function addonProgress(a: AddonState | null): { pct: number; label: string } | null;
}

declare module 'legacy:stabilize' {
  export interface StabState { status: 'off' | 'unknown' | 'missing' | 'queued' | 'rendering' | 'ready' | 'failed' | string; key?: string; offset?: number; end?: number; progress?: number | null; error?: string; url?: string }
  export function stabilizeActive(clip: import('legacy:store').Clip): boolean;
  export function stabState(clip: import('legacy:store').Clip): StabState;
  export function stabSource(clip: import('legacy:store').Clip): { url: string; offset: number; end: number } | null;
  export function retryStabilize(clip: import('legacy:store').Clip): StabState;
}

declare module 'legacy:inspector' {
  import type { Clip } from 'legacy:store';
  export type SlotName = 'speed' | 'tracking' | 'graphic' | 'depth-source' | 'depth-layer' | 'image-clean';
  export function legacySlot(name: SlotName, clip: Clip | null, rerender: () => void): Node | Node[] | null;
  export function refreshLegacySlots(): void;
}

declare module 'legacy:creative' {
  export interface ParamSchema {
    type?: string; title?: string; description?: string; enum?: unknown[]; minimum?: number; maximum?: number;
    maxLength?: number; default?: unknown; format?: string; multipleOf?: number; [k: string]: unknown;
  }
  export interface Composition {
    id: string; name: string; mode: string; duration: number; sourceHash: string; width: number;
    parameters?: Record<string, unknown>; parameterSchema?: { properties?: Record<string, ParamSchema>; required?: string[] } | null;
    review?: { approved?: boolean; sourceHash?: string } | null; renderedMediaName?: string | null;
    createdBy?: string; updatedBy?: string; updatedAt?: string; [k: string]: unknown;
  }
  export interface SyncState { stale: boolean; changed?: string[]; needsAnalysis?: string[] }
  export interface CompositionJob {
    id: string; status: string; quality?: string; error?: string; cached?: boolean;
    live?: { phase?: string; percent?: number | null; elapsedMs?: number; etaMs?: number | null; frames?: { done: number; total: number } };
  }
  export const compositionApi: {
    get(id: string): Promise<{ composition: Composition; syncState?: SyncState | null; assetsChanged?: string[]; lastJob?: CompositionJob | null }>;
    saveParameters(c: Composition, patch: Record<string, unknown>): Promise<unknown>;
    draft(c: Composition): Promise<void>;
    render(c: Composition): Promise<void>;
    review(c: Composition): Promise<void>;
    versions(c: Composition): Promise<void>;
    resync(c: Composition): Promise<void>;
    refreshClips(c: Composition): Promise<void>;
    cancel(jobId: string): Promise<unknown>;
    openInEngine(c: Composition): Promise<void>;
    canResync(s: SyncState | null | undefined): boolean;
    job(compositionId: string): { quality: string; active: boolean; job: CompositionJob } | null;
    track(c: Composition, job: CompositionJob | null | undefined): void;
    dismissJob(compositionId: string): void;
    PHASE: Record<string, string>;
  };
}

declare module 'legacy:realtime' {
  export const syncStats: Record<string, number>;
  export function simulateDrop(ms?: number): void;
}
