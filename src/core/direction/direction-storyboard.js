'use strict';

/**
 * Direção adaptativa por cena (storyboard executável) — implementação ORIGINAL do Phanes.
 *
 * Fluxo: palavras da timeline editada (reviewEvidence.editedWords) → cenas (pausas/pontuação) →
 * intenção da frase (heurística PT/EN) → importância → técnica escolhida conforme o MODO de
 * direção (orçamento por minuto, intervalo mínimo, limite de repetição, ativos disponíveis e
 * presença de apresentador) → storyboard persistido em analysis/direction/storyboard.json.
 *
 * O storyboard é revisável e editável (cada cena pode ser trocada/ignorada) e executável:
 * apply() usa as ferramentas existentes — presenter_fx (efeitos de profundidade), applyCameraMove,
 * addText — e encerra com o sound design no mesmo modo. Nada é aplicado sem o agente/usuário pedir.
 */
const fs = require('node:fs');
const path = require('node:path');
const { storage, atomicWriteJsonSync } = require('../storage');
const { timelineEngine } = require('../timeline/timeline-engine');
const { mediaService } = require('../media/media-service');
const { reviewEvidence } = require('../review/review-evidence');

const r3 = v => Math.round(v * 1000) / 1000;
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const fold = s => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
const fail = (code, message, extra = {}) => { throw Object.assign(new Error(message), { code, ...extra }); };

/* ------------------------------------------------------------------ modos */

const MODES = {
  natural: { label: 'Natural / YouTube', perMinute: 2, minGap: 8, maxRepeat: 1, families: ['text-behind', 'photo-reveal', 'screen-composition'], camera: ['push-in', 'none'], titles: true, transitions: ['cut'], look: 'minimal', sound: 'natural', maxCycles: 2, firstMoment: 3 },
  dynamic: { label: 'Dinâmico / Creator', perMinute: 5, minGap: 4, maxRepeat: 2, families: ['text-behind', 'photo-reveal', 'depth-orbit', 'screen-composition', 'cutout-freeze'], camera: ['punch-in', 'push-in'], titles: true, transitions: ['cut', 'whipleft', 'zoom'], look: 'kinetic', sound: 'dynamic', maxCycles: 3, firstMoment: 1.5 },
  motion: { label: 'Motion / Premium', perMinute: 8, minGap: 2.5, maxRepeat: 2, families: ['text-behind', 'depth-orbit', 'photo-reveal', 'hand-carousel', 'screen-composition', 'cutout-freeze', 'background-replace'], camera: ['punch-in', 'focus', 'push-in'], titles: true, transitions: ['cut', 'zoom', 'whipleft', 'slideleft'], look: 'kinetic', sound: 'motion', maxCycles: 3, firstMoment: 1 },
  cinematic: { label: 'Cinematográfico / Showcase', perMinute: 3, minGap: 6, maxRepeat: 1, families: ['text-behind', 'depth-orbit', 'background-replace', 'cutout-freeze'], camera: ['push-in', 'drift', 'ken-burns'], titles: true, transitions: ['dissolve', 'blurdissolve', 'fade'], look: 'cinematic', sound: 'cinematic', maxCycles: 2, firstMoment: 2.5 }
};

/* ------------------------------------------------------------------ intenção */

const INTENT_WORDS = {
  cta: ['inscreva', 'inscrever', 'link', 'comente', 'comenta', 'siga', 'segue', 'baixe', 'baixa', 'teste gratis', 'acesse', 'clique no', 'subscribe', 'follow', 'download', 'sign up', 'try it', 'comment', 'agora mesmo'],
  demo: ['veja', 'olha', 'olhe', 'repara', 'clique', 'clica', 'aqui', 'tela', 'aplicativo', 'app', 'painel', 'botao', 'interface', 'look at', 'click', 'screen', 'dashboard', 'watch this', 'here is'],
  contrast: ['mas', 'porem', 'entretanto', 'so que', 'em vez', 'ao inves', 'diferente', 'antes', 'depois', 'but', 'however', 'instead', 'versus', 'vs'],
  list: ['primeiro', 'segundo', 'terceiro', 'primeira', 'segunda', 'terceira', 'por fim', 'tres coisas', 'dois passos', 'first', 'second', 'third', 'finally', 'step'],
  emphasis: ['nunca', 'sempre', 'muito', 'incrivel', 'segredo', 'importante', 'principal', 'enorme', 'melhor', 'pior', 'never', 'always', 'secret', 'important', 'huge', 'best', 'worst', 'crazy']
};
const NUMBER_WORDS = ['mil', 'milhao', 'milhoes', 'bilhao', 'por cento', 'dobro', 'triplo', 'metade', 'percent', 'thousand', 'million', 'billion', 'double', 'half'];
const STOP = new Set(['para', 'como', 'mais', 'isso', 'esse', 'essa', 'este', 'esta', 'voce', 'voces', 'porque', 'quando', 'muito', 'entao', 'tambem', 'sobre', 'that', 'this', 'with', 'from', 'have', 'your', 'what', 'they', 'there', 'about', 'which', 'would', 'their', 'aqui', 'onde', 'pode', 'fazer', 'vamos', 'gente', 'tipo', 'coisa', 'nossa', 'nosso', 'agora', 'ainda', 'cada', 'todo', 'toda', 'todos', 'todas', 'conheca', 'veja', 'olha', 'olhe', 'saiba', 'descubra', 'imagine', 'presta', 'check', 'meet', 'look', 'imagine']);
const IMPORTANCE = { hook: 1, cta: 0.85, number: 0.8, demo: 0.72, contrast: 0.7, list: 0.65, emphasis: 0.6, explain: 0.3 };

function intentOf(text, index) {
  const t = ` ${fold(text).replace(/[^a-z0-9% ]+/g, ' ')} `;
  const has = list => list.some(w => t.includes(` ${w} `) || (w.includes(' ') && t.includes(w)));
  if (index === 0) return 'hook';
  if (has(INTENT_WORDS.cta)) return 'cta';
  if (/\d/.test(t) || has(NUMBER_WORDS)) return 'number';
  if (has(INTENT_WORDS.demo)) return 'demo';
  if (has(INTENT_WORDS.list)) return 'list';
  if (has(INTENT_WORDS.contrast)) return 'contrast';
  if (has(INTENT_WORDS.emphasis)) return 'emphasis';
  return 'explain';
}

/** Palavra-chave visual da frase: número > palavra de ênfase > substantivo mais longo (heurística). */
function keyword(words) {
  const toks = words.map(w => ({ w, clean: String(w.text).replace(/[^\p{L}\p{N}%$]/gu, '') })).filter(x => x.clean);
  const num = toks.find(x => /\d/.test(x.clean));
  if (num) return num;
  const emph = toks.find(x => INTENT_WORDS.emphasis.includes(fold(x.clean)));
  const cand = toks.filter(x => x.clean.length >= 4 && !STOP.has(fold(x.clean)));
  const best = cand.sort((a, b) => b.clean.length - a.clean.length)[0];
  return best || emph || toks[0] || null;
}

/** Cenas: quebra em pausa ≥ 0.45 s ou pontuação final; junta trechos curtos; corta frases longas. */
function scenesFrom(words, { pause = 0.45, minDur = 1.2, maxDur = 8 } = {}) {
  const out = [];
  let cur = [];
  const flush = () => { if (cur.length) out.push(cur); cur = []; };
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (cur.length) {
      const gap = w.start - cur[cur.length - 1].end;
      const dur = w.end - cur[0].start;
      if (gap >= pause || dur > maxDur) flush();
    }
    cur.push(w);
    if (/[.!?…]$/.test(String(w.text).trim()) && w.end - cur[0].start >= minDur) flush();
  }
  flush();
  const merged = [];
  for (const s of out) {
    const last = merged[merged.length - 1];
    if (last && (s[s.length - 1].end - s[0].start < minDur) && s[0].start - last[last.length - 1].end < 0.8 && s[s.length - 1].end - last[0].start <= maxDur) last.push(...s);
    else merged.push(s);
  }
  return merged;
}

/* ------------------------------------------------------------------ persistência */

function file(pid) { return path.join(storage.projectPaths(pid).analysis, 'direction', 'storyboard.json'); }
function save(pid, sb) {
  const f = file(pid);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  atomicWriteJsonSync(f, sb);
  return sb;
}

/* ------------------------------------------------------------------ técnica por cena */

const GOALS = {
  hook: 'Prender a atenção no primeiro momento com a ideia central',
  cta: 'Deixar a chamada para ação clara e legível',
  number: 'Fixar o número/dado dito',
  demo: 'Mostrar o produto/tela enquanto é citado',
  contrast: 'Separar visualmente as duas ideias em contraste',
  list: 'Marcar o item da lista e sua sequência',
  emphasis: 'Reforçar a palavra de ênfase',
  explain: 'Manter o foco no apresentador sem distrair'
};

function chooseTechnique(scene, ctx) {
  const M = ctx.mode;
  const fam = new Set(M.families);
  const kw = scene.keyword;
  const presenter = scene.presenter;
  const img = ctx.assets.images, scr = ctx.assets.screens;
  const opts = [];
  const push = (family, params, extra = {}) => opts.push({ family, params, ...extra });
  const word = kw ? String(kw.clean) : null;
  const atWord = kw ? { atWord: kw.w.text, after: r3(Math.max(0, kw.w.start - 0.05)) } : {};
  switch (scene.intent) {
    case 'hook':
      if (presenter && word) push('text-behind', { text: word.toUpperCase(), reveal: ctx.modeId === 'cinematic' ? 'rise' : 'word' }, atWord);
      push('camera', { preset: M.camera[0] === 'none' ? 'push-in' : M.camera[0], intensity: 0.5 });
      break;
    case 'number':
      if (presenter && word) push('text-behind', { text: word.toUpperCase(), reveal: 'scale' }, atWord);
      if (word) push('title', { text: word.toUpperCase(), position: 'upper' });
      break;
    case 'demo':
      if (presenter && scr.length) push('screen-composition', { mediaName: scr[ctx.used.screen++ % scr.length], interactive: ctx.modeId === 'motion' });
      if (presenter && img.length) push('photo-reveal', { media: img.slice(0, 2) });
      push('camera', { preset: 'focus', intensity: 0.4 });
      break;
    case 'list':
      if (presenter && img.length >= 2) push(ctx.modeId === 'motion' ? 'depth-orbit' : 'photo-reveal', { media: [...new Set(img.slice(ctx.used.image, ctx.used.image + 3).concat(img))].slice(0, 3) });
      if (word) push('title', { text: scene.phrase.length <= 42 ? scene.phrase : word, position: 'lower' });
      break;
    case 'contrast':
      if (presenter && img.length >= 2) push('depth-orbit', { media: img.slice(0, 3) });
      if (presenter && word) push('cutout-freeze', { text: word.toUpperCase() }, atWord);
      push('camera', { preset: 'punch-in', intensity: 0.5 });
      break;
    case 'emphasis':
      if (presenter && word) push('text-behind', { text: word.toUpperCase(), reveal: 'word' }, atWord);
      push('camera', { preset: 'punch-in', intensity: 0.45 });
      break;
    case 'cta':
      push('title', { text: scene.phrase.length <= 48 ? scene.phrase : (word || scene.phrase).toUpperCase(), position: 'lower' });
      if (presenter && ctx.modeId === 'motion' && word) push('cutout-freeze', { text: word.toUpperCase() }, atWord);
      break;
    default:
      if (ctx.modeId === 'cinematic') push('camera', { preset: 'drift', intensity: 0.3 });
  }
  for (const o of opts) {
    if (o.family === 'camera') { if (!M.camera.includes(o.params.preset) && M.camera[0] !== 'none') o.params.preset = M.camera[0]; if (o.params.preset === 'none') continue; return o; }
    if (o.family === 'title') { if (M.titles) return o; continue; }
    if (!fam.has(o.family)) continue;
    const recent = ctx.history.slice(-M.maxRepeat);
    if (recent.length >= M.maxRepeat && recent.every(h => h === o.family)) continue;
    return o;
  }
  return null;
}

const SOUND_FOR = { 'text-behind': 'title-reveal', 'depth-orbit': 'card-in', 'photo-reveal': 'card-in', 'hand-carousel': 'slide', 'cutout-freeze': 'freeze', 'screen-composition': 'ui-confirm', 'background-replace': 'transition', camera: 'punch-in', title: 'title-reveal' };
const LAYERS_FOR = {
  'text-behind': ['fundo (vídeo base)', 'texto (depth −1)', 'apresentador recortado'],
  'depth-orbit': ['fundo', 'cards atrás (depth<0)', 'apresentador', 'cards na frente (depth≥0)'],
  'photo-reveal': ['fundo', 'fotos (depth −1)', 'apresentador'],
  'hand-carousel': ['fundo', 'carrossel seguindo a mão', 'apresentador'],
  'cutout-freeze': ['fundo congelado/escurecido', 'apresentador congelado com contorno', 'título'],
  'screen-composition': ['fundo', 'painel de tela em perspectiva', 'apresentador'],
  'background-replace': ['novo fundo (depth −2)', 'apresentador'],
  camera: ['vídeo base (keyframes de escala/posição)'],
  title: ['vídeo base', 'título']
};

/* ------------------------------------------------------------------ serviço */

class DirectionStoryboard {
  modes() { return Object.entries(MODES).map(([id, m]) => ({ id, label: m.label, perMinute: m.perMinute, minGap: m.minGap, families: m.families, camera: m.camera, look: m.look, maxCycles: m.maxCycles })); }

  load(pid) { try { return JSON.parse(fs.readFileSync(file(pid), 'utf8')); } catch { return null; } }

  /** Gera (ou regenera) o storyboard. Não altera a timeline. */
  async generate(pid, opts = {}) {
    const modeId = MODES[opts.mode] ? opts.mode : 'dynamic';
    const M = MODES[modeId];
    const timeline = timelineEngine.getTimeline(pid);
    timeline.projectId = pid;
    const words = reviewEvidence.editedWords(timeline);
    if (!words.length) fail('NO_TRANSCRIPT', 'A timeline editada não tem fala transcrita. Transcreva a mídia (media_intelligence) antes de gerar a direção.');
    const groups = scenesFrom(words, opts.split || {});

    // apresentador: reutiliza detect (amostragem leve, cache); falha → sem efeitos de profundidade
    let presence = new Map(), depthNote = null;
    if (opts.depth !== false) {
      try {
        const { presenterDepthService } = require('../vision/presenter-depth-service');
        const det = await presenterDepthService.detect(pid, {});
        for (const c of det.clips) presence.set(c.clipId, c.presenter);
      } catch (e) { depthNote = `Profundidade indisponível (${e.code || e.message}); usando câmera/títulos.`; }
    }

    // ativos do projeto: imagens para cards, vídeos sem apresentador (capturas de tela) para composição
    const media = await mediaService.listMedia(pid);
    const onTimeline = new Set(timeline.clips.filter(c => c.trackId === 'v1').map(c => c.mediaName));
    const usable = m => !/^(matte_|creative_|bgplate_|sfx_|tts_)/i.test(m.name);
    const images = (opts.assets?.images || media.filter(m => m.kind === 'image' && usable(m)).map(m => m.name)).slice(0, 12);
    const screens = (opts.assets?.screens || media.filter(m => m.kind === 'video' && usable(m) && !onTimeline.has(m.name) && /screen|tela|captura|demo|app|record/i.test(m.name)).map(m => m.name)).slice(0, 6);

    const ctx = { modeId, mode: M, assets: { images, screens }, used: { image: 0, screen: 0 }, history: [] };
    const total = timeline.duration || words[words.length - 1].end;
    const budget = Math.max(1, Math.round((Math.max(total, 30) / 60) * M.perMinute)); // vídeos curtos avaliados como 30 s
    const scenes = groups.map((ws, i) => {
      const start = ws[0].start, end = ws[ws.length - 1].end;
      const phrase = ws.map(w => w.text).join(' ').replace(/\s+([,.!?;:])/g, '$1').replace(/\s+-(?=\p{L})/gu, '-').trim();
      const intent = intentOf(phrase, i);
      const clip = timeline.clips.find(c => c.id === ws[0].clipId);
      const presenter = clip?.mediaKind === 'video' && (presence.size ? presence.get(clip.id) === true : false);
      const imp = clamp(IMPORTANCE[intent] + Math.min(0.1, (end - start) / 60) + (i === groups.length - 1 ? 0.1 : 0), 0, 1);
      // gancho: a palavra precisa cair dentro do "primeiro momento" do modo
      const kw = intent === 'hook' ? keyword(ws.filter(w => w.start + 0.12 <= ws[0].start + M.firstMoment)) || keyword(ws) : keyword(ws);
      return { id: `s${String(i + 1).padStart(2, '0')}`, phrase, start: r3(start), end: r3(end), intent, importance: r3(imp), clipId: ws[0].clipId, presenter, keyword: kw, goal: GOALS[intent] };
    });

    // seleção: maior importância primeiro, respeitando orçamento e intervalo mínimo; o hook sempre entra
    const order = [...scenes].sort((a, b) => b.importance - a.importance || a.start - b.start);
    const chosen = new Set();
    for (const s of order) {
      if (chosen.size >= budget && s.intent !== 'hook') break;
      if (s.intent === 'explain' && modeId !== 'cinematic') continue;
      const near = [...chosen].some(o => Math.abs(o.start - s.start) < M.minGap);
      if (near && s.intent !== 'hook') continue;
      chosen.add(s);
    }
    const out = [];
    for (const s of scenes) {
      const entry = { id: s.id, phrase: s.phrase, start: s.start, end: s.end, intent: s.intent, importance: s.importance, goal: s.goal, clipId: s.clipId, presenter: s.presenter, keyword: s.keyword ? s.keyword.clean : null, status: 'hold' };
      if (chosen.has(s)) {
        const tech = chooseTechnique(s, ctx);
        if (tech) {
          ctx.history.push(tech.family);
          if (/orbit|reveal/.test(tech.family)) ctx.used.image += 2;
          const dur = clamp(s.end - (tech.atWord ? s.keyword.w.start : s.start) + 0.4, 1.6, tech.family === 'cutout-freeze' ? 2.6 : 4.5);
          Object.assign(entry, {
            status: 'planned',
            primary: tech.family === 'camera' ? 'apresentador (movimento de câmera)' : tech.family === 'title' ? 'título' : 'efeito de profundidade com apresentador',
            technique: { family: tech.family, params: tech.params, atWord: tech.atWord, after: tech.after, start: tech.atWord ? undefined : s.start, duration: r3(dur), at: r3(tech.atWord ? s.keyword.w.start - 0.12 : s.start) },
            motion: { intensity: r3(MODES[modeId] === MODES.cinematic ? 0.4 : modeId === 'natural' ? 0.35 : 0.7), transitionOut: M.transitions[0] },
            layers: LAYERS_FOR[tech.family],
            assets: [tech.params.mediaName, ...(tech.params.media || [])].filter(Boolean),
            sound: { event: SOUND_FOR[tech.family], mode: M.sound },
            review: this.criteria(tech.family, s.intent)
          });
        } else entry.note = 'Nenhuma técnica adequada no modo/ativos atuais; cena mantida no apresentador.';
      }
      out.push(entry);
    }
    // efeitos de profundidade consecutivos não se sobrepõem (um recorte do apresentador por instante)
    const depthScenes = out.filter(e => e.status === 'planned' && !['camera', 'title'].includes(e.technique.family));
    for (let i = 0; i < depthScenes.length - 1; i++) {
      const T = depthScenes[i].technique, next = depthScenes[i + 1].technique;
      const room = r3(next.at - T.at - 0.15);
      if (T.duration > room) { if (room >= 1) T.duration = room; else { depthScenes[i + 1].status = 'hold'; depthScenes[i + 1].note = 'Muito perto do efeito anterior; mantida no apresentador.'; } }
    }
    let estimate = 0;
    for (const e of out) if (e.status === 'planned' && !['camera', 'title'].includes(e.technique.family)) estimate += e.technique.duration * 25 * 0.22 + 4;
    const sb = { version: 1, mode: modeId, look: opts.look || M.look, createdAt: new Date().toISOString(), revision: timeline.revision, duration: r3(total), budget, assets: { images, screens }, notes: depthNote ? [depthNote] : [], cost: { depthSecondsEstimate: Math.round(estimate) }, scenes: out, cycles: 0 };
    save(pid, sb);
    return this.compact(sb);
  }

  criteria(family, intent) {
    const c = ['legível no tamanho de exibição', 'não cobre legendas nem o rosto'];
    if (family !== 'camera' && family !== 'title') c.push('oclusão correta (bordas do cabelo/mãos limpas)', 'sincronia com a palavra falada (±80 ms)');
    if (family === 'cutout-freeze') c.push('áudio continua durante o congelamento');
    if (family === 'screen-composition') c.push('conteúdo da tela legível');
    if (intent === 'hook') c.push('impacto dentro do primeiro momento');
    return c;
  }

  compact(sb) {
    return {
      mode: sb.mode, look: sb.look, duration: sb.duration, budget: sb.budget, cycles: sb.cycles, cost: sb.cost, notes: sb.notes.length ? sb.notes : undefined,
      scenes: sb.scenes.map(s => ({ id: s.id, t: [s.start, s.end], intent: s.intent, status: s.status, phrase: s.phrase.length > 70 ? `${s.phrase.slice(0, 67)}…` : s.phrase, technique: s.technique ? `${s.technique.family}${s.technique.params?.text ? `:${s.technique.params.text}` : s.technique.params?.preset ? `:${s.technique.params.preset}` : ''}` : undefined, result: s.result, error: s.error }))
    };
  }

  get(pid, { full = false } = {}) {
    const sb = this.load(pid);
    if (!sb) fail('NO_STORYBOARD', 'Nenhum storyboard. Use direction_storyboard action=generate.');
    return full ? sb : this.compact(sb);
  }

  /** Edita cenas (troca técnica/parâmetros, ignora ou reativa) sem regenerar. */
  edit(pid, changes = []) {
    const sb = this.load(pid);
    if (!sb) fail('NO_STORYBOARD', 'Nenhum storyboard.');
    for (const ch of changes) {
      const s = sb.scenes.find(x => x.id === ch.id);
      if (!s) fail('SCENE_NOT_FOUND', `Cena inexistente: ${ch.id}`);
      if (ch.status === 'skip') { s.status = 'skipped'; continue; }
      if (ch.technique) {
        const fam = ch.technique.family;
        const known = ['camera', 'title', ...Object.keys(require('../creative/presenter-fx').PRESENTER_EFFECTS)];
        if (!known.includes(fam)) fail('UNKNOWN_TECHNIQUE', `Técnica desconhecida: ${fam}. Opções: ${known.join(', ')}`);
        s.technique = { ...(s.technique || {}), ...ch.technique, params: { ...(s.technique?.family === fam ? s.technique.params : {}), ...(ch.technique.params || {}) } };
        if (!s.technique.duration) s.technique.duration = r3(clamp(s.end - s.start + 0.3, 1.5, 4.5));
        s.layers = LAYERS_FOR[fam]; s.review = this.criteria(fam, s.intent); s.sound = { event: SOUND_FOR[fam], mode: sb.mode };
      }
      if (ch.status === 'plan' || ch.technique) s.status = s.technique ? 'planned' : 'hold';
    }
    save(pid, sb);
    return this.compact(sb);
  }

  /** Executa as cenas planejadas (ou as indicadas) e termina com o sound design no modo do storyboard. */
  async apply(pid, opts = {}, ctx = {}) {
    const sb = this.load(pid);
    if (!sb) fail('NO_STORYBOARD', 'Nenhum storyboard. Use direction_storyboard action=generate.');
    const { presenterFx } = require('../creative/presenter-fx');
    const ids = opts.sceneIds?.length ? new Set(opts.sceneIds) : null;
    const results = [];
    const cameraClips = new Set();
    for (const s of sb.scenes) {
      if (!s.technique || (ids ? !ids.has(s.id) : s.status !== 'planned')) continue;
      const T = s.technique;
      try {
        if (opts.dryRun) { results.push({ id: s.id, family: T.family, dryRun: true }); continue; }
        if (T.family === 'camera') {
          const tl = timelineEngine.getTimeline(pid);
          const clip = tl.clips.find(c => c.trackId === 'v1' && c.start <= s.start + 0.01 && c.start + c.duration > s.start);
          if (!clip) fail('CLIP_REQUIRED', 'Sem clipe principal na cena.');
          // um movimento por clipe e nunca por cima de um punch-in de efeito (keyframes de escala)
          if (cameraClips.has(clip.id) || clip.keyframes?.scale?.length) fail('CAMERA_CONFLICT', `"${clip.id}" já tem keyframes de escala/câmera; movimento ignorado para não sobrescrever.`);
          const at = r3(Math.max(0, s.start - clip.start - 0.1));
          const r = timelineEngine.applyOperations(pid, [{ type: 'applyCameraMove', clipId: clip.id, preset: T.params.preset, intensity: T.params.intensity ?? 0.5, at, duration: r3(Math.min(T.duration, clip.duration - at)) }], { client: ctx.clientName || 'direction', transport: ctx.transport, tool: 'direction_storyboard', summary: `Direção ${s.id}: câmera ${T.params.preset}` });
          cameraClips.add(clip.id);
          s.result = { camera: clip.id, revision: r.revision };
        } else if (T.family === 'title') {
          const tl = timelineEngine.getTimeline(pid);
          const look = require('./style-profiles').resolveLook(sb.look, pid) || {};
          const H = tl.settings.height, W = tl.settings.width;
          const size = Math.round(Math.min(W, H) * (String(T.params.text).length > 24 ? 0.055 : 0.075));
          const y = T.params.position === 'upper' ? -Math.round(H * 0.3) : Math.round(H * 0.24);
          const clipId = `dir-${s.id}-title`;
          if (tl.clips.some(c => c.id === clipId)) timelineEngine.applyOperations(pid, [{ type: 'deleteClips', clipIds: [clipId] }], { client: 'direction', tool: 'direction_storyboard', summary: `Direção ${s.id}: título substituído` });
          const ops = [];
          if (!tl.tracks.some(t => t.id === 'tx1')) ops.push({ type: 'addTrack', id: 'tx1', trackType: 'overlay', role: 'titles', name: 'Títulos', index: Math.max(0, ...tl.tracks.filter(t => t.type === 'caption').map(t => t.index + 1)) });
          ops.push({ type: 'addText', clipId, trackId: 'tx1', text: T.params.text, start: r3(s.start), duration: r3(Math.max(1.4, Math.min(T.duration, s.end - s.start + 0.6))), preset: 'minimal', style: { fontFamily: look.display || 'Inter', fontSize: size, bold: true, color: look.ink || '#ffffff', align: 'center', shadowColor: '#000000', shadowBlur: Math.round(size * 0.18), shadowOpacity: 0.45 }, transform: { x: 0, y }, animation: { in: { type: (look.captions?.kinetic === 'pop' ? 'scale' : 'fade'), duration: 0.28 }, out: { type: 'fade', duration: 0.22 } } });
          const r = timelineEngine.applyOperations(pid, ops, { client: ctx.clientName || 'direction', transport: ctx.transport, tool: 'direction_storyboard', summary: `Direção ${s.id}: título` });
          s.result = { clip: clipId, revision: r.revision };
        } else {
          if (s.result?.group) { try { presenterFx.remove(pid, s.result.group, ctx); } catch {} }
          const r = await presenterFx.apply(pid, { effect: T.family, clipId: s.clipId, start: T.start, atWord: T.atWord, after: T.after, duration: T.duration, params: T.params, quality: opts.quality || 'final', look: sb.look }, ctx);
          s.result = { group: r.group, window: r.window, revision: r.revision, notes: r.notes };
        }
        s.status = 'applied'; delete s.error;
        results.push({ id: s.id, family: T.family, ok: true, ...s.result });
      } catch (e) {
        s.status = 'failed'; s.error = { code: e.code || 'ERROR', message: String(e.message).slice(0, 200) };
        results.push({ id: s.id, family: T.family, ok: false, error: s.error });
      }
    }
    save(pid, sb);
    let sound = null;
    if (!opts.dryRun && opts.sound !== false) {
      try { const { soundDesignService } = require('../audio/sound-design-service'); const r = await soundDesignService.design(pid, { mode: sb.mode, music: 'keep' }, ctx); sound = { placed: r.placed?.length ?? r.placements?.length, skipped: r.skipped?.length, unavailable: r.unavailable }; } catch (e) { sound = { error: e.code || e.message }; }
    }
    return { mode: sb.mode, applied: results.filter(r => r.ok).length, failed: results.filter(r => r.ok === false).length, results, sound };
  }

  /** Revisão adaptativa (delegada ao adaptive-qa) com contagem de ciclos limitada pelo modo. */
  async review(pid, opts = {}) {
    const sb = this.load(pid);
    const { adaptiveQa } = require('../review/adaptive-qa');
    const res = await adaptiveQa.review(pid, { ...opts, mode: sb?.mode || opts.mode, storyboard: sb });
    if (sb && opts.countCycle !== false) { sb.cycles = (sb.cycles || 0) + 1; save(pid, sb); }
    const max = MODES[sb?.mode]?.maxCycles || 3;
    return { ...res, cycle: sb?.cycles || 1, maxCycles: max, stop: (sb?.cycles || 1) >= max ? 'Limite de ciclos de revisão atingido: corrija só bloqueios restantes e exporte.' : undefined };
  }
}

const directionStoryboard = new DirectionStoryboard();
module.exports = { directionStoryboard, DIRECTION_MODES: MODES, intentOf, scenesFrom, keyword };
