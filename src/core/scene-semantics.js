'use strict';
/**
 * Compreensão semântica de cenas (o que ACONTECE no material, não só como ele é tecnicamente).
 *
 * Fluxo hierárquico, do barato ao caro:
 *   1. cenas = segmentos visuais já detectados pela análise (cortes/mudanças + índice técnico:
 *      tela×câmera, pessoas, enquadramento, texto, exposição, nitidez, picos de movimento);
 *   2. quadros representativos por cena (início/meio/fim, do cache de quadros da análise);
 *   3. leitura semântica desses quadros por um MODELO DE VISÃO DE VERDADE — o agente conectado
 *      (padrão, sem custo extra) ou um provedor configurado (vision-providers.js);
 *   4. cenas longas, com mudança ou marcadas needsTemporal recebem quadros densos numa segunda leitura;
 *   5. a fala e as mudanças medidas daquele trecho acompanham a evidência;
 *   6. registro com proveniência (provedor, modelo, cliente, parâmetros, hash da mídia), separando
 *      observado × hipótese × incerto;
 *   7. busca e casamento fala→imagem consultam esses registros (e alimentam media_list_segments query).
 * Cache: entrada válida enquanto o hash da mídia e a versão do esquema não mudam.
 * Nada aqui é nota estética; ranking de busca é pré-filtro lexical explicado (termos casados), a
 * escolha narrativa é do agente.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { atomicWriteJsonSync } = require('./storage');

const SCHEMA = 1;
const r3 = v => Math.round(v * 1000) / 1000;
const fail = (code, message, status = 400) => { throw Object.assign(new Error(message), { code, status }); };
const fold = s => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
const STOP = new Set(('a o e é de da do das dos em no na nos nas um uma uns umas para pra por com sem que se como mais menos muito muita ' +
  'isso isto esse essa este esta aquele aquela ele ela eles elas eu voce voces nos ja nao sim ou mas tambem entao quando onde ' +
  'ao aos as os ser estar ter vai vou foi era sao esta estao tem pode podem cada todo toda todos todas sobre entre ate depois antes ' +
  'the of and to in on at for with from by is are was be this that these those it its an or as into over under very ' +
  // vocabulário de descrição/edição (meta): diz como a leitura foi escrita, não o que a imagem mostra
  'trecho trechos cena cenas plano planos quadro quadros anterior seguinte mesmo mesma quase igual continuacao continua inicio fim depois tambem ainda parte vez lado ' +
  'scene shot frame previous next same similar continuation start end part').split(/\s+/));
const tokens = s => fold(s).replace(/[^a-z0-9%$]+/g, ' ').split(' ').filter(t => t.length > 1 && !STOP.has(t));
const STR = (v, n) => v === undefined || v === null ? undefined : String(v).trim().slice(0, n) || undefined;
const LIST = (v, n = 20, m = 80) => (Array.isArray(v) ? v : v ? [v] : []).map(x => STR(typeof x === 'object' ? x.label || x.text || JSON.stringify(x) : x, m)).filter(Boolean).slice(0, n);

const mi = () => require('./media-intelligence-service').mediaIntelligenceService;
const ms = () => require('./media-service').mediaService;
const file = pid => path.join(mi().dir(pid), 'semantics.json');
function load(pid) { try { return JSON.parse(fs.readFileSync(file(pid), 'utf8')); } catch { return { version: SCHEMA, entries: {} }; } }
function save(pid, db) { atomicWriteJsonSync(file(pid), db); }

const ANNOTATION_GUIDE = {
  separate: 'observed = só o que está visível nos quadros; hypotheses = interpretação plausível (intenção, contexto, o que provavelmente acontece entre quadros); uncertain = o que não dá para afirmar.',
  fields: {
    sceneId: 'id da cena (obrigatório)',
    summary: '1–2 frases: o que se vê e o que acontece',
    setting: 'ambiente/lugar (interior, rua à noite, IDE escura, estúdio…)',
    subjects: 'pessoas/personagens e o que as distingue', objects: 'objetos relevantes', actions: 'ações (verbos)',
    events: 'acontecimentos/mudanças importantes, com t em segundos da mídia quando souber: [{t, what}] ou texto',
    ui: 'se for tela: aplicativo, área, ação demonstrada', textOnScreen: 'textos legíveis importantes',
    salient: '[{label, box:[x,y,w,h] normalizado 0–1 no quadro, t: tempo (s) do quadro como no rótulo da folha}] — o que atrai/deve atrair o olhar (box permite rastrear e enquadrar)',
    keepVisible: 'elementos que um corte/reenquadramento não deve esconder', insertPoints: '[{t, why}] bons pontos para inserção/corte',
    needsTemporal: 'true se os quadros não bastam (ação rápida, mudança entre quadros)',
    terms: '8–20 termos de busca: objetos, ações, lugares e CONCEITOS que a cena poderia ilustrar — no idioma da narração E em inglês',
    hypotheses: 'lista', uncertain: 'lista', visualNotes: 'composição/luz/qualidade relevante para uso editorial (opcional)'
  }
};

class SceneSemantics {
  /** Cenas visuais analisadas (segmentos com quadros) de mídias com vídeo. */
  scenes(pid, { mediaNames = null, minDuration = 0 } = {}) {
    const want = mediaNames?.length ? new Set(mediaNames) : null;
    const out = [];
    for (const rec of mi().recordsFor(pid)) {
      if (want && !want.has(rec.mediaName)) continue;
      const info = ms().lookupMediaSync(pid, rec.mediaName);
      if (info && info.video === false) continue;
      const frames = rec.frames || [];
      for (const s of mi().allSegments(pid, rec.mediaName)) {
        if (['pause', 'audio', 'silence'].includes(s.kind) || !(s.end > s.start) || s.end - s.start < minDuration) continue;
        const ft = frames.filter(f => f.time >= s.start - 1e-3 && f.time <= s.end + 1e-3).map(f => f.time);
        out.push({ seg: s, record: rec, frameTimes: ft, isImage: Boolean(info?.isImage) });
      }
    }
    return out;
  }
  fresh(entry, record) { return Boolean(entry && entry.schema === SCHEMA && entry.fingerprint === record?.fingerprint?.hash); }
  /** tempos representativos: início/meio/fim (dense → 6–8 tempos espaçados). */
  pickTimes(sc, dense = false) {
    const { start, end } = sc.seg, d = end - start;
    if (sc.isImage) return [start];
    const n = dense ? Math.min(8, Math.max(4, Math.round(d / 0.75))) : d < 1.6 ? 1 : d < 4 ? 2 : 3;
    if (n === 1) return [r3(start + d / 2)];
    return Array.from({ length: n }, (_, i) => r3(start + d * (0.12 + 0.76 * i / (n - 1))));
  }
  technical(s) {
    const look = s.visual?.look || {};
    return Object.fromEntries(Object.entries({
      content: look.content, people: look.people ? { presence: look.people.presence, framing: look.people.framing?.size, maxFaces: look.people.maxFaces } : undefined,
      textLines: look.textLines, luma: look.luma, changes: look.changes?.map(c => ({ t: c.t, word: c.word })), hints: s.hints?.length ? s.hints : undefined,
      issues: s.quality?.issues?.length ? s.quality.issues : undefined, technicalScore: s.quality?.technicalScore,
      editorial: s.tags?.length || s.description ? { tags: s.tags, description: s.description } : undefined
    }).filter(([, v]) => v !== undefined));
  }
  speech(pid, s, limit = 280) {
    try { const w = mi().wordsInRange(pid, s.mediaName, s.start, s.end); const t = w.map(x => x.word).join(' ').trim(); return t ? (t.length > limit ? `${t.slice(0, limit)}…` : t) : undefined; } catch { return undefined; }
  }
  needsTemporalAuto(sc) {
    const d = sc.seg.end - sc.seg.start;
    return d > 8 || (sc.seg.visual?.look?.changes?.length || 0) >= 2;
  }

  status(pid, opts = {}) {
    const db = load(pid), list = this.scenes(pid, opts);
    const annotated = list.filter(sc => this.fresh(db.entries[sc.seg.id], sc.record));
    const stale = list.filter(sc => db.entries[sc.seg.id] && !this.fresh(db.entries[sc.seg.id], sc.record));
    const temporal = annotated.filter(sc => (db.entries[sc.seg.id].needsTemporal || this.needsTemporalAuto(sc)) && !db.entries[sc.seg.id].temporal);
    const byMedia = {};
    for (const sc of list) { const m = byMedia[sc.seg.mediaName] ||= { scenes: 0, annotated: 0 }; m.scenes++; if (this.fresh(db.entries[sc.seg.id], sc.record)) m.annotated++; }
    return { scenes: list.length, annotated: annotated.length, pending: list.length - annotated.length, stale: stale.length, temporalPending: temporal.length, byMedia, provider: require('./vision-providers').visionProviders.status() };
  }

  /** Lote de cenas sem leitura (ou que pedem leitura temporal) com folha de quadros para o modelo. */
  async pending(pid, { mediaNames = null, limit = 6, temporal = false, sceneIds = null, offset = 0 } = {}) {
    const db = load(pid);
    let list = this.scenes(pid, { mediaNames });
    if (sceneIds?.length) { const want = new Set(sceneIds); list = list.filter(sc => want.has(sc.seg.id)); }
    else if (temporal) list = list.filter(sc => { const e = db.entries[sc.seg.id]; return this.fresh(e, sc.record) && !e.temporal && (e.needsTemporal || this.needsTemporalAuto(sc)); });
    else list = list.filter(sc => !this.fresh(db.entries[sc.seg.id], sc.record));
    const total = list.length;
    const off = Math.max(0, Math.round(+offset || 0));
    list = list.slice(off, off + Math.max(1, Math.min(temporal ? 3 : 10, Number(limit) || 6)));
    if (!list.length) return { scenes: [], remaining: 0, note: temporal ? 'Nenhuma cena pede leitura temporal.' : 'Todas as cenas têm leitura semântica atual.' };
    const cells = [], scenes = [];
    for (const sc of list) {
      const times = this.pickTimes(sc, temporal), frames = [];
      for (const t of times) {
        try { const f = await mi().extractFrame(pid, sc.seg.mediaName, t, 480); cells.push({ file: f.file, label: `#${cells.length + 1} ${sc.seg.id.slice(-9)} ${t.toFixed(1)}s` }); frames.push({ n: cells.length, t }); } catch {}
      }
      scenes.push({ sceneId: sc.seg.id, media: sc.seg.mediaName, start: r3(sc.seg.start), end: r3(sc.seg.end), duration: r3(sc.seg.end - sc.seg.start), frames, technical: this.technical(sc.seg), speech: this.speech(pid, sc.seg), previous: temporal ? this.compact(db.entries[sc.seg.id]) : undefined });
    }
    const ratio = (() => { const r = list[0].record?.info; return r?.width && r?.height ? r.height / r.width : 9 / 16; })();
    const sheet = cells.length ? await mi().sheetFromFiles(cells, ratio) : null;
    return {
      scenes, remaining: Math.max(0, total - off - list.length), offset: off, temporal, sheet,
      guide: ANNOTATION_GUIDE,
      instruction: `Olhe a folha anexa (#n = quadro; cada cena tem ${temporal ? 'quadros densos' : '1–3 quadros em ordem'}). Para cada cena registre com media_semantics action=record annotations=[{sceneId, summary, setting, subjects, objects, actions, events, ui, textOnScreen, salient, keepVisible, insertPoints, needsTemporal, terms, hypotheses, uncertain}]. Descreva só o que vê; interpretação vai em hypotheses.`
    };
  }

  normalize(a, sc) {
    const salient = (Array.isArray(a.salient) ? a.salient : []).slice(0, 12).map(x => {
      const box = Array.isArray(x?.box) && x.box.length === 4 && x.box.every(v => Number.isFinite(+v)) ? x.box.map(v => r3(Math.max(0, Math.min(1, +v)))) : undefined;
      return { label: STR(x?.label || x, 80), box, frame: Number.isFinite(+x?.frame) ? Math.round(+x.frame) : undefined, t: Number.isFinite(+x?.t) ? r3(+x.t) : undefined };
    }).filter(x => x.label);
    const events = (Array.isArray(a.events) ? a.events : a.events ? [a.events] : []).slice(0, 12).map(e => typeof e === 'object' ? { t: Number.isFinite(+e.t) ? r3(+e.t) : undefined, what: STR(e.what || e.label || e.text, 160) } : { what: STR(e, 160) }).filter(e => e.what);
    const insertPoints = (Array.isArray(a.insertPoints) ? a.insertPoints : []).slice(0, 8).map(p => ({ t: Number.isFinite(+(p?.t ?? p)) ? r3(+(p?.t ?? p)) : undefined, why: STR(p?.why, 160) })).filter(p => p.t !== undefined && p.t >= sc.seg.start - 0.5 && p.t <= sc.seg.end + 0.5);
    return {
      observed: {
        summary: STR(a.summary, 400), setting: STR(a.setting, 160), subjects: LIST(a.subjects, 10), objects: LIST(a.objects, 20), actions: LIST(a.actions, 12),
        events, ui: STR(typeof a.ui === 'object' ? JSON.stringify(a.ui) : a.ui, 300), textOnScreen: LIST(a.textOnScreen, 10, 120)
      },
      salient, keepVisible: LIST(a.keepVisible, 10), insertPoints, hypotheses: LIST(a.hypotheses, 10, 240), uncertain: LIST(a.uncertain, 10, 240),
      terms: [...new Set(LIST(a.terms, 30, 40).map(t => fold(t)))], visualNotes: STR(a.visualNotes, 300), needsTemporal: a.needsTemporal === true
    };
  }

  /** Registra leituras (do agente conectado ou de um provedor). */
  record(pid, annotations = [], { client = 'mcp-client', provider = 'agent', model = null, temporal = false } = {}) {
    if (!Array.isArray(annotations) || !annotations.length) fail('ANNOTATIONS_REQUIRED', 'annotations: [{ sceneId, summary, ... }]');
    const db = load(pid), byId = new Map(this.scenes(pid).map(sc => [sc.seg.id, sc])), results = [];
    for (const a of annotations.slice(0, 60)) {
      const sc = byId.get(a?.sceneId);
      if (!sc) { results.push({ sceneId: a?.sceneId || null, ok: false, error: 'Cena inexistente (use os sceneId de pending/search)' }); continue; }
      const n = this.normalize(a, sc);
      if (!n.observed.summary && !n.observed.objects.length && !n.observed.actions.length) { results.push({ sceneId: sc.seg.id, ok: false, error: 'Leitura vazia: informe summary/objects/actions' }); continue; }
      const prev = db.entries[sc.seg.id];
      const params = { schema: SCHEMA, temporal: Boolean(temporal), frames: this.pickTimes(sc, temporal) };
      db.entries[sc.seg.id] = {
        schema: SCHEMA, mediaName: sc.seg.mediaName, start: r3(sc.seg.start), end: r3(sc.seg.end), fingerprint: sc.record.fingerprint?.hash || null,
        by: { provider, model: model || undefined, client }, paramsHash: crypto.createHash('sha1').update(JSON.stringify(params)).digest('hex').slice(0, 12),
        at: new Date().toISOString(), temporal: Boolean(temporal) || (this.fresh(prev, sc.record) && prev.temporal) || false, ...n,
        history: [...(prev?.history || []), ...(prev ? [{ at: prev.at, by: prev.by, summary: prev.observed?.summary }] : [])].slice(-5)
      };
      results.push({ sceneId: sc.seg.id, ok: true, needsTemporal: n.needsTemporal || this.needsTemporalAuto(sc) });
    }
    save(pid, db);
    return { ok: results.every(r => r.ok), recorded: results.filter(r => r.ok).length, results, status: this.status(pid) };
  }

  /** Leitura automática com o provedor configurado (orçamento: cenas e chamadas). */
  async run(pid, { mediaNames = null, maxScenes = 24, perCall = 4, temporal = false, client = 'mcp-client' } = {}) {
    const vp = require('./vision-providers').visionProviders;
    const st = vp.status(); if (st.provider === 'agent' || !st.ready) fail('VISION_PROVIDER_NOT_READY', st.note, 409);
    const out = { provider: st.provider, model: st.model, calls: 0, recorded: 0, failed: [], usage: [], ms: 0 };
    const started = Date.now();
    while (out.recorded + out.failed.length < maxScenes) {
      const batch = await this.pending(pid, { mediaNames, limit: Math.min(perCall, maxScenes - out.recorded - out.failed.length), temporal });
      if (!batch.scenes.length) break;
      const prompt = `Você analisa cenas de vídeo para um editor. A imagem anexa tem quadros numerados (#n). Cenas:\n${JSON.stringify(batch.scenes.map(s => ({ sceneId: s.sceneId, frames: s.frames, media: s.media, start: s.start, end: s.end, technical: s.technical, speech: s.speech })))}\n\nResponda SOMENTE com um array JSON, um objeto por cena, com os campos: ${JSON.stringify(ANNOTATION_GUIDE.fields)}\nRegra: ${ANNOTATION_GUIDE.separate}`;
      let res;
      try { res = await vp.describe({ system: 'Você descreve material audiovisual com precisão para edição. Nunca invente o que não está visível.', prompt, images: [{ data: batch.sheet.buffer.toString('base64'), mimeType: batch.sheet.mime }] }); }
      catch (err) { out.failed.push(...batch.scenes.map(s => ({ sceneId: s.sceneId, error: err.message }))); break; }
      out.calls++; if (res.usage) out.usage.push(res.usage);
      const arr = vp.parseJson(res.text);
      const list = Array.isArray(arr) ? arr : arr?.annotations || arr?.scenes || [];
      const ids = new Set(batch.scenes.map(s => s.sceneId));
      const valid = list.filter(a => ids.has(a?.sceneId));
      if (!valid.length) { out.failed.push(...batch.scenes.map(s => ({ sceneId: s.sceneId, error: 'Resposta sem leituras válidas' }))); break; }
      const r = this.record(pid, valid, { client, provider: res.provider, model: res.model, temporal });
      out.recorded += r.recorded;
      for (const s of batch.scenes) if (!valid.some(a => a.sceneId === s.sceneId)) out.failed.push({ sceneId: s.sceneId, error: 'Cena ausente na resposta' });
    }
    out.ms = Date.now() - started; out.status = this.status(pid, { mediaNames });
    return out;
  }

  compact(e) {
    if (!e) return undefined;
    return { summary: e.observed?.summary, setting: e.observed?.setting, subjects: e.observed?.subjects, objects: e.observed?.objects, actions: e.observed?.actions, events: e.observed?.events, ui: e.observed?.ui, textOnScreen: e.observed?.textOnScreen, salient: e.salient, keepVisible: e.keepVisible, insertPoints: e.insertPoints, hypotheses: e.hypotheses, uncertain: e.uncertain, terms: e.terms, visualNotes: e.visualNotes, temporal: e.temporal || undefined, by: e.by };
  }
  entryFor(pid, sceneId) { return load(pid).entries[sceneId] || null; }
  /** Leitura atual de um segmento (para decorar media_list_segments). */
  decorateMap(pid) {
    const db = load(pid); const out = new Map();
    for (const [id, e] of Object.entries(db.entries)) out.set(id, e);
    return out;
  }

  /** O que aparece num trecho de mídia: leituras + técnica + fala; sheet=true anexa quadros. */
  async get(pid, { mediaName, start = 0, end = Infinity, sceneIds = null, sheet = false } = {}) {
    const db = load(pid);
    let list = this.scenes(pid, { mediaNames: mediaName ? [mediaName] : null });
    if (sceneIds?.length) { const w = new Set(sceneIds); list = list.filter(sc => w.has(sc.seg.id)); }
    else list = list.filter(sc => sc.seg.end > start && sc.seg.start < end);
    list = list.slice(0, 24);
    const scenes = list.map(sc => ({ sceneId: sc.seg.id, media: sc.seg.mediaName, start: r3(sc.seg.start), end: r3(sc.seg.end), semantic: this.fresh(db.entries[sc.seg.id], sc.record) ? this.compact(db.entries[sc.seg.id]) : null, stale: Boolean(db.entries[sc.seg.id]) && !this.fresh(db.entries[sc.seg.id], sc.record), technical: this.technical(sc.seg), speech: this.speech(pid, sc.seg, 500) }));
    let img = null;
    if (sheet && list.length) {
      const cells = [];
      for (const sc of list.slice(0, 8)) for (const t of this.pickTimes(sc, list.length <= 2)) { try { const f = await mi().extractFrame(pid, sc.seg.mediaName, t, 480); cells.push({ file: f.file, label: `${sc.seg.id.slice(-9)} ${t.toFixed(1)}s` }); } catch {} }
      if (cells.length) img = await mi().sheetFromFiles(cells.slice(0, 24), list[0].record?.info?.width ? list[0].record.info.height / list[0].record.info.width : 9 / 16);
    }
    return { scenes, unannotated: scenes.filter(s => !s.semantic).map(s => s.sceneId), sheet: img };
  }

  /* ------------------------------------------------------------------ busca */
  fieldsOf(e, seg) {
    const o = e?.observed || {};
    return [
      [3, 'observed', [o.summary, o.setting, ...(o.subjects || []), ...(o.objects || []), ...(o.actions || []), ...(o.events || []).map(x => x.what), o.ui, ...(o.textOnScreen || []), ...(e?.terms || [])].filter(Boolean).join(' ')],
      [2.5, 'salient', (e?.salient || []).map(s => s.label).join(' ')],
      [2.5, 'editorial', `${(seg.tags || []).join(' ')} ${seg.description || ''} ${seg.role || ''}`],
      [1.5, 'hypothesis', (e?.hypotheses || []).join(' ')],
      [1.2, 'speech', seg.transcript?.text || ''],
      [0.5, 'uncertain', (e?.uncertain || []).join(' ')],
      [0.4, 'technical', `${(seg.hints || []).join(' ')} ${seg.visual?.look?.content || ''}`]
    ].map(([w, name, text]) => [w, name, tokens(text)]);
  }
  score(qTerms, fields) {
    let got = 0, max = 0; const matched = [];
    for (const q of qTerms) {
      max += 3; let best = 0, where = null;
      for (const [w, name, toks] of fields) {
        let m = 0;
        for (const t of toks) { if (t === q) { m = 1; break; } if (q.length >= 5 && t.length >= 5 && t.slice(0, 5) === q.slice(0, 5)) m = Math.max(m, 0.7); }
        if (m * w > best) { best = m * w; where = name; }
      }
      if (best > 0) { got += best; matched.push({ term: q, field: where }); }
    }
    return { score: max ? r3(got / max) : 0, matched };
  }
  search(pid, { query, mediaNames = null, limit = 8, content = null, excludeIssues = null, minDuration = 0, includeUnannotated = false, excludeSceneIds = null } = {}) {
    const q = [...new Set(tokens(query))];
    if (!q.length) fail('QUERY_REQUIRED', 'query: o que a imagem deve mostrar (objetos, ações, lugares, ideia)');
    const db = load(pid), ex = new Set(excludeSceneIds || []);
    let list = this.scenes(pid, { mediaNames, minDuration });
    if (content) { const want = (Array.isArray(content) ? content : String(content).split(',')).map(x => x.trim()); list = list.filter(sc => want.includes(sc.seg.visual?.look?.content)); }
    if (excludeIssues) { const bad = new Set(Array.isArray(excludeIssues) ? excludeIssues : String(excludeIssues).split(',')); list = list.filter(sc => !(sc.seg.quality?.issues || []).some(i => bad.has(i))); }
    let unannotated = 0;
    const hits = [];
    for (const sc of list) {
      if (ex.has(sc.seg.id)) continue;
      const e = this.fresh(db.entries[sc.seg.id], sc.record) ? db.entries[sc.seg.id] : null;
      if (!e) { unannotated++; if (!includeUnannotated) continue; }
      const s = this.score(q, this.fieldsOf(e, sc.seg));
      if (s.score <= 0) continue;
      hits.push({ sceneId: sc.seg.id, media: sc.seg.mediaName, start: r3(sc.seg.start), end: r3(sc.seg.end), duration: r3(sc.seg.end - sc.seg.start), score: s.score, matched: s.matched, summary: e?.observed?.summary, salient: e?.salient?.map(x => x.label), insertPoints: e?.insertPoints, keepVisible: e?.keepVisible, technicalScore: sc.seg.quality?.technicalScore, issues: sc.seg.quality?.issues?.length ? sc.seg.quality.issues : undefined, annotated: Boolean(e) });
    }
    hits.sort((a, b) => b.score - a.score || (b.technicalScore ?? 1) - (a.technicalScore ?? 1));
    return { query, terms: q, hits: hits.slice(0, Math.min(40, limit)), unannotated, note: unannotated ? `${unannotated} cena(s) sem leitura semântica não entram na busca: media_semantics pending → record (ou run com provedor).` : undefined };
  }

  /**
   * Casa a fala (frases da narração editada, ou frases dadas) com cenas que MOSTRAM o que é dito.
   * Devolve candidatos explicados por frase + uma sugestão sem reuso; frases sem imagem
   * correspondente ficam em noFootage (pedem outro tratamento: apresentador, composição, texto...).
   */
  matchNarration(pid, { phrases = null, start = 0, end = Infinity, perPhrase = 3, minScore = 0.2, mediaNames = null, excludeMedia = null, catalog = true } = {}) {
    let list = phrases;
    if (!Array.isArray(list) || !list.length) {
      const { timelineEngine } = require('./timeline-engine');
      const tl = timelineEngine.getTimeline(pid); tl.projectId = pid;
      const ws = require('./review-evidence').reviewEvidence.editedWords(tl).filter(w => w.end > start && w.start < end).sort((a, b) => a.start - b.start);
      list = []; let cur = null;
      for (const w of ws) {
        const endsSentence = cur && /[.!?…]$/.test(cur.text.trim());
        if (cur && (w.start - cur.end > 0.55 || endsSentence || cur.text.split(' ').length >= 22)) { list.push(cur); cur = null; }
        if (!cur) cur = { start: w.start, end: w.end, text: '' };
        cur.text = `${cur.text} ${w.text}`.trim(); cur.end = w.end;
      }
      if (cur) list.push(cur);
    }
    list = list.map(p => typeof p === 'string' ? { text: p } : p).filter(p => p?.text).slice(0, 80);
    const exMedia = new Set(excludeMedia || []);
    let medias = mediaNames;
    if (!medias) medias = mi().recordsFor(pid).map(r => r.mediaName).filter(n => !exMedia.has(n));
    const used = new Set();
    const rows = list.map(p => {
      if (!tokens(p.text).length) return { start: p.start !== undefined ? r3(p.start) : undefined, end: p.end !== undefined ? r3(p.end) : undefined, text: p.text, candidates: [], suggested: null };
      const r = this.search(pid, { query: p.text, mediaNames: medias, limit: perPhrase + 4 });
      const cands = r.hits.filter(h => h.score >= minScore);
      const pick = cands.find(h => !used.has(h.sceneId));
      if (pick) used.add(pick.sceneId);
      return { start: p.start !== undefined ? r3(p.start) : undefined, end: p.end !== undefined ? r3(p.end) : undefined, text: p.text, candidates: cands.slice(0, perPhrase).map(h => ({ sceneId: h.sceneId, media: h.media, start: h.start, end: h.end, score: h.score, matched: h.matched.map(m => `${m.term}@${m.field}`), summary: h.summary })), suggested: pick ? pick.sceneId : null };
    });
    const st = this.status(pid, { mediaNames: medias });
    const out = { phrases: rows, noFootage: rows.filter(r => !r.suggested).map(r => ({ start: r.start, end: r.end, text: r.text })), coverage: rows.length ? r3(rows.filter(r => r.suggested).length / rows.length) : 0, annotated: st.annotated, unannotated: st.pending,
      note: 'Ranking lexical sobre leituras de visão (observado > saliente > editorial > hipótese > fala): é pré-seleção explicada, não decisão. Confira o resumo; quando o casamento for conceitual (metáfora, ideia abstrata), use o catálogo e decida você.' };
    if (catalog) {
      const db = load(pid);
      const all = this.scenes(pid, { mediaNames: medias }).filter(sc => this.fresh(db.entries[sc.seg.id], sc.record));
      if (all.length <= 80) out.catalog = all.map(sc => ({ sceneId: sc.seg.id, media: sc.seg.mediaName, start: r3(sc.seg.start), end: r3(sc.seg.end), summary: db.entries[sc.seg.id].observed?.summary, terms: (db.entries[sc.seg.id].terms || []).slice(0, 10) }));
    }
    return out;
  }
}

const sceneSemantics = new SceneSemantics();
module.exports = { sceneSemantics, ANNOTATION_GUIDE, SEMANTICS_SCHEMA: SCHEMA, semanticTokens: tokens };
