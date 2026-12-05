'use strict';
/**
 * Refino em linguagem natural (E5): "essa parte está lenta", "não mexa no final", "a música no começo
 * está alta". Uma camada fina sobre os pedidos de direção (creative-direction requests):
 *
 *  1. localiza o trecho pelas palavras do usuário (seleção, playhead, citação da fala, tempos, começo/
 *     meio/final, sequência do plano) — com o método e a confiança declarados;
 *  2. lê a intenção (preservar, ritmo, som, imagem, remover, ênfase) sem inventar parâmetros técnicos;
 *  3. cria o pedido com linha de base (take) e, quando é um ajuste LOCAL, o escopo vale como trava para o
 *     agente: enquanto o pedido estiver aberto, mudanças do agente fora do trecho são recusadas pela mesma
 *     imposição dos trechos protegidos (ripple depois do trecho é permitido). "Não mexa" protege o trecho.
 *  4. a prévia é a própria timeline; o "antes" é renderizado em segundo plano para a comparação; rejeitar
 *     volta exatamente à revisão anterior quando não houve edição manual no meio.
 */
const { timelineEngine } = require('../timeline/timeline-engine');

const r2 = v => Math.round((Number(v) || 0) * 100) / 100;
const fold = s => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9:.,"'“”]+/g, ' ').trim();
const fail = (code, message, status = 400) => { throw Object.assign(new Error(message), { code, status }); };
const SCOPED = new Set(['open', 'in-progress']);

/** Intenção pelas palavras; vários rótulos possíveis, nada de parâmetro técnico. */
function intentOf(text) {
  const t = fold(text), out = [];
  if (/\bnao (mexa|mexe|muda|mude|toque|altere)\b|\bmantenha\b|\bdeixa (assim|como esta)\b|\bpreserv|\bnao quero que mude\b|\besta otim[oa]\b|\bperfeit[oa]\b/.test(t)) out.push('preserve');
  if (/\blent[oa]|\barrastad|\bdevagar|\bcansativ|\bmuito long|\bdemora|\benrola|\bmais rapid|\bacelera|\benxug/.test(t)) out.push('pace-faster');
  if (/\bcorrid[oa]|\bapressad|\bmuito rapid|\bmais devagar|\brespir|\bmais calm/.test(t)) out.push('pace-slower');
  if (/\bmusica|\btrilha|\bsom\b|\bvoz\b|\baudio|\bvolume|\balt[oa] demais|\bbaix[oa] demais|\bbarulho|\befeito sonoro/.test(t)) out.push('audio');
  if (/\bcor\b|\bescur|\bclar[oa]\b|\benquadr|\bzoom|\bcamera|\btexto|\btitulo|\bletra|\bimagem|\bplano\b|\bvisual|\btransic/.test(t)) out.push('visual');
  if (/\btira\b|\btirar\b|\bremov|\bcorta\b|\bcortar\b|\bapag|\bsem esse|\bsem essa/.test(t)) out.push('remove');
  if (/\bdestaq|\benfase|\bimpacto|\bmais forte|\bsem graca|\bsem emocao|\bmais emocao|\bgenéric|\bgeneric/.test(t)) out.push('emphasis');
  return out.length ? out : ['other'];
}

function parseTime(s) {
  const m = String(s).match(/^(\d+):(\d{1,2}(?:[.,]\d+)?)$/);
  if (m) return +m[1] * 60 + +m[2].replace(',', '.');
  const n = Number(String(s).replace(',', '.'));
  return Number.isFinite(n) ? n : null;
}

/**
 * Onde o usuário quer mexer. Ordem: seleção explícita > citação da fala > tempos > sequência do plano >
 * posição (começo/meio/final) > playhead ("aqui", "essa parte") > vídeo inteiro.
 */
function locate(pid, text, { selection, playhead } = {}) {
  const tl = timelineEngine.getTimeline(pid), dur = Math.max(0.1, tl.duration || 0);
  const t = fold(text);
  const cd = require('./creative-direction');
  const ws = (() => { try { const x = timelineEngine.getTimeline(pid); x.projectId = pid; return require('../review/review-evidence').reviewEvidence.editedWords(x).sort((a, b) => a.start - b.start); } catch { return []; } })();
  const sentences = cd.sentences(ws);
  const snap = (a, b) => {
    // amplia para frases inteiras que o trecho corta no meio (o usuário fala de "partes", não de quadros)
    // só frases próximas da borda (≤ 2,5 s): fala sem pontuação não pode inflar o trecho
    for (const s of sentences) { if (s.start < a && s.end > a + 0.05 && a - s.start <= 2.5) a = s.start; if (s.start < b - 0.05 && s.end > b && s.end - b <= 2.5) b = s.end; }
    return [r2(Math.max(0, a)), r2(Math.min(dur, b))];
  };
  const out = (start, end, method, confidence, extra = {}) => ({ start: r2(start), end: r2(end), method, confidence, ...extra });
  if (selection && Number.isFinite(+selection.start) && Number.isFinite(+selection.end) && +selection.end > +selection.start) return out(+selection.start, Math.min(dur, +selection.end), 'selection', 'high');
  // citação: "…" ou depois de "onde/quando (ele|ela)? (fala|diz)"
  const q = String(text).match(/["“”']([^"“”']{3,200})["“”']/) || String(text).match(/(?:onde|quando|em que|na parte (?:em )?que)\s+(?:ele |ela |eu |o narrador |a narradora )?(?:fala|diz|falo|digo)\s+(.{3,120}?)(?:[.,;!?]|$)/i);
  if (q && ws.length) {
    const a = cd.locateQuote(ws, q[1], 0, 'start'), b = a !== null ? cd.locateQuote(ws, q[1], a, 'end') : null;
    if (a !== null && b !== null) { const [s, e] = snap(a, b); return out(s, e, 'quote', 'high', { quote: q[1] }); }
  }
  const range = t.match(/\b(?:de|entre)\s+(\d+(?::\d{1,2})?(?:[.,]\d+)?)\s*s?\s*(?:a|ate|e)\s+(\d+(?::\d{1,2})?(?:[.,]\d+)?)\s*(?:s\b|seg)/);
  if (range) { const a = parseTime(range[1]), b = parseTime(range[2]); if (a !== null && b > a) return out(a, Math.min(dur, b), 'time-range', 'high'); }
  const at = t.match(/\b(?:aos|no|em|perto de|por volta de)\s+(\d+(?::\d{1,2})?(?:[.,]\d+)?)\s*(?:s\b|seg|segundos?)|\b(\d+:\d{2})\b/);
  if (at) { const c = parseTime(at[1] || at[2]); if (c !== null && c <= dur) { const [s, e] = snap(Math.max(0, c - 2.5), Math.min(dur, c + 2.5)); return out(s, e, 'time', 'medium'); } }
  try {
    const run = require('../production/autonomous-production').autonomousProduction.get(pid);
    for (const s of run.plan.sequences || []) {
      const words = [s.id, s.function, s.label].filter(Boolean).map(fold).join(' ').split(' ').filter(w => w.length >= 5);
      if (Number.isFinite(s.start) && Number.isFinite(s.end) && words.some(w => t.includes(w))) return out(s.start, Math.min(dur, s.end), 'sequence', 'medium', { sequenceId: s.id });
    }
  } catch {}
  if (/\b(o video|o filme|o curta) (todo|inteiro)\b|\bvideo inteiro\b|\btudo\b|\bno geral\b|\bcomo um todo\b/.test(t)) return out(0, dur, 'whole', 'medium', { scope: 'global' });
  const edge = Math.min(Math.max(4, dur * 0.18), dur / 2);
  if (/\b(comeco|inicio|abertura|primeiros segundos|gancho)\b/.test(t)) { const [s, e] = snap(0, edge); return out(s, e, 'position-start', 'medium'); }
  if (/\b(final|fim|encerramento|ultimos segundos|termina)\b/.test(t)) { const [s, e] = snap(dur - edge, dur); return out(s, e, 'position-end', 'medium'); }
  if (/\b(meio)\b/.test(t)) { const [s, e] = snap(dur * 0.38, dur * 0.62); return out(s, e, 'position-middle', 'low'); }
  if (Number.isFinite(+playhead)) { const p = Math.max(0, Math.min(dur, +playhead)); const [s, e] = snap(Math.max(0, p - 2.5), Math.min(dur, p + 2.5)); return out(s, e, 'playhead', /\b(aqui|essa parte|esse trecho|esse pedaco|isso)\b/.test(t) ? 'medium' : 'low'); }
  return null;
}

const refinement = {
  intentOf, locate,

  /** Pedido de ajuste em linguagem natural. Do usuário (UI) ou do agente repassando as palavras do usuário. */
  async request(pid, input = {}, actor = {}) {
    const instruction = String(input.instruction || input.text || '').trim();
    if (!instruction) fail('INSTRUCTION_REQUIRED', 'Escreva o ajuste em linguagem natural (ex.: "essa parte está lenta").');
    const intents = intentOf(instruction);
    const loc = locate(pid, instruction, { selection: input.selection || (Number.isFinite(+input.start) && Number.isFinite(+input.end) ? { start: +input.start, end: +input.end } : null), playhead: input.playhead });
    if (!loc) return { located: null, intents, needsUser: true, question: 'Em que parte? Selecione o trecho na timeline, posicione o cursor ou cite uma frase da fala.' };
    const preserve = intents.includes('preserve') && intents.filter(i => i !== 'preserve' && i !== 'other').length === 0;
    const scope = loc.scope === 'global' ? 'global' : 'local';
    const cd = require('./creative-direction').creativeDirection;
    const res = await cd.createRequest(pid, { start: loc.start, end: loc.end, instruction, preserve, intent: intents.join(','), scope, locator: { method: loc.method, confidence: loc.confidence, quote: loc.quote, sequenceId: loc.sequenceId } }, actor);
    const req = res.request;
    // o "antes" renderizado para a comparação, sem segurar a resposta
    if (!req.preserve && input.observeBaseline !== false) setImmediate(() => this.observeBaseline(pid, req.id).catch(() => {}));
    return {
      request: req, located: loc, intents, scope,
      next: req.preserve ? 'Trecho protegido: ninguém (nem o agente) muda esse conteúdo sem você liberar.'
        : scope === 'local' ? `O agente atende só ${loc.start.toFixed(1)}–${loc.end.toFixed(1)} s (fora disso a timeline fica travada para ele enquanto o pedido estiver aberto; o que vem depois pode só deslocar). Depois: aceitar, desfazer (volta ao antes) ou pedir outra versão.`
          : 'Ajuste no vídeo inteiro: o agente pode mexer em qualquer parte, exceto trechos protegidos.'
    };
  },

  async observeBaseline(pid, requestId) {
    const cd = require('./creative-direction').creativeDirection;
    const r = cd.requests(pid).requests.find(x => x.id === requestId); if (!r || r.baselineObservationId) return;
    const tl = timelineEngine.getTimeline(pid);
    const pad = 1.5, s = Math.max(0, r.start - pad), e = Math.min(tl.duration, r.end + pad);
    const obs = await require('../review/perceptual-review').perceptualReview.observe(pid, { start: s, end: e, label: 'antes do ajuste' });
    cd.patchRequest(pid, requestId, { baselineObservationId: obs.id, baselineObservedRange: { start: r2(s), end: r2(e) } });
  },

  /** Trechos que o agente não pode tocar agora: tudo fora dos pedidos locais abertos. */
  agentScopes(pid, duration) {
    let reqs = []; try { reqs = require('./creative-direction').creativeDirection.requests(pid).requests; } catch { return []; }
    const open = reqs.filter(r => r.scope === 'local' && !r.preserve && SCOPED.has(r.status));
    if (!open.length) return [];
    const allowed = open.map(r => [r.start, r.end]).sort((a, b) => a[0] - b[0]);
    const merged = []; for (const [a, b] of allowed) { const l = merged[merged.length - 1]; if (l && a <= l[1] + 0.05) l[1] = Math.max(l[1], b); else merged.push([a, b]); }
    const ids = open.map(r => r.id).join(', ');
    const out = []; let cur = 0;
    for (const [a, b] of merged) { if (a - cur > 0.05) out.push({ id: `scope-${out.length + 1}`, start: cur, end: a, virtual: true, note: `fora do pedido de ajuste aberto (${ids})` }); cur = b; }
    out.push({ id: `scope-${out.length + 1}`, start: cur, end: Math.max(cur + 1, (duration || 0) + 3600), virtual: true, note: `fora do pedido de ajuste aberto (${ids})` });
    return out;
  }
};

module.exports = { refinement, intentOf, locate };
