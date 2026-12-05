'use strict';
/**
 * Preferências editoriais do projeto: o que o USUÁRIO quer da edição, separado do que o agente decide.
 *
 * Transcrição, legendas e tipografia editorial são coisas diferentes:
 *   - transcrição: texto da fala com tempos (entender, buscar, cortar, alinhar). Existe sempre que
 *     a mídia é analisada e NUNCA vira texto na tela por si só;
 *   - legendas: texto que acompanha a fala para o espectador. Só entram por decisão;
 *   - tipografia editorial: palavras, números ou frases escolhidos artisticamente (composições,
 *     destaques, títulos). Também é decisão criativa, não efeito colateral da transcrição.
 *
 * captions:
 *   free      → direção livre (padrão): o agente decide, mas legenda completa exige justificativa
 *               editorial explícita (captions.reason) — a existência de transcrição não basta;
 *   none      → nenhuma legenda (texto editorial pontual em composições continua permitido);
 *   selective → só destaques/frases escolhidas (plano captions.mode="phrases" ou itens autorais);
 *   full      → legendas completas da fala.
 * O resto (intensidade, ritmo, estilo, restrições, materiais obrigatórios) é texto/enum curto que o
 * agente lê em creative_direction context e respeita; preservação de trechos usa range-protection.
 *
 * Para quem edita, as preferências moram num lugar só (Agente → Direção → Preferências): as deste projeto
 * (este arquivo) e, logo abaixo, as que valem para todos os vídeos do workspace (editorial-learning,
 * tool creative_preferences). get/digest devolvem as duas leituras juntas em `learned`, sem mudar os
 * contratos: cada store continua com sua tool e seu histórico.
 */
const path = require('node:path');
const fs = require('node:fs');
const { atomicWriteJsonSync } = require('../lib/atomic-fs');

const CAPTIONS = ['free', 'none', 'selective', 'full'];
const INTENSITY = ['minimal', 'restrained', 'balanced', 'expressive', 'bold'];
const fail = (code, message, status = 400) => { throw Object.assign(new Error(message), { code, status }); };
const str = (v, n) => v === undefined || v === null ? null : String(v).trim().slice(0, n) || null;

/** Lições do workspace (creative_preferences) que valem para este projeto, e as propostas à espera do usuário. */
function learnedOf(pid) {
  try {
    const L = require('./editorial-learning').editorialLearning, all = L.get(pid), slim = e => ({ id: e.id, feedback: e.feedback, scope: e.scope, category: e.category, origin: e.origin?.kind || null });
    return { revision: all.revision, active: L.applicable(pid).map(slim), pending: all.pending.map(slim) };
  } catch { return null; }
}

function file(pid) {
  const { projectDir } = require('../creative/creative-engine');
  const d = path.join(projectDir(pid).analysis, 'direction'); fs.mkdirSync(d, { recursive: true });
  return path.join(d, 'preferences.json');
}
const DEFAULTS = { version: 1, revision: 0, captions: 'free', captionsNote: null, intensity: null, pace: null, style: null, goal: null, audience: null, format: null, required: [], restrictions: [], textPolicy: null, history: [] };

const editorialPreferences = {
  CAPTIONS, INTENSITY,
  get(pid) {
    let p = null; try { p = JSON.parse(fs.readFileSync(file(pid), 'utf8')); } catch {}
    return { ...DEFAULTS, ...(p || {}), explicit: Boolean(p) };
  },
  learned: learnedOf,
  /**
   * patch parcial. source: 'user' (interface do editor) ou 'agent' (agente registrando uma instrução do
   * usuário — exige userInstruction, a frase do usuário que motivou a mudança).
   */
  set(pid, patch = {}, { source = 'agent', by = 'agent', userInstruction, expectedRevision } = {}) {
    const cur = this.get(pid);
    if (expectedRevision !== undefined && expectedRevision !== null && Number(expectedRevision) !== cur.revision) fail('PREFERENCES_CONFLICT', `Preferências na revisão ${cur.revision}; recarregue`, 409);
    if (source !== 'user' && !str(userInstruction, 600)) fail('USER_INSTRUCTION_REQUIRED', 'Preferências são do usuário: informe userInstruction (a instrução do usuário que você está registrando).');
    const next = { ...cur }; const changed = [];
    const put = (k, v) => { if (JSON.stringify(next[k]) !== JSON.stringify(v)) { next[k] = v; changed.push(k); } };
    if (patch.captions !== undefined) { if (!CAPTIONS.includes(patch.captions)) fail('INVALID_PREFERENCE', `captions: ${CAPTIONS.join(' | ')}`); put('captions', patch.captions); }
    if (patch.intensity !== undefined) { if (patch.intensity !== null && !INTENSITY.includes(patch.intensity)) fail('INVALID_PREFERENCE', `intensity: ${INTENSITY.join(' | ')}`); put('intensity', patch.intensity); }
    for (const k of ['captionsNote', 'pace', 'style', 'goal', 'audience', 'format', 'textPolicy']) if (patch[k] !== undefined) put(k, str(patch[k], 600));
    if (patch.restrictions !== undefined) put('restrictions', (Array.isArray(patch.restrictions) ? patch.restrictions : [patch.restrictions]).map(x => str(x, 300)).filter(Boolean).slice(0, 30));
    if (patch.required !== undefined) put('required', (Array.isArray(patch.required) ? patch.required : []).map(r => typeof r === 'string' ? { mediaName: str(r, 200) } : { mediaName: str(r?.mediaName, 200), note: str(r?.note, 300) || undefined }).filter(r => r.mediaName).slice(0, 60));
    if (!changed.length) return { ok: true, changed: [], preferences: cur };
    next.revision = cur.revision + 1; next.updatedAt = new Date().toISOString(); next.updatedBy = by;
    next.history = [...(cur.history || []), { revision: next.revision, at: next.updatedAt, by, source, changed, userInstruction: str(userInstruction, 600) || undefined }].slice(-100);
    delete next.explicit;
    atomicWriteJsonSync(file(pid), next);
    return { ok: true, changed, preferences: { ...next, explicit: true } };
  },
  /**
   * Pode inserir legendas deste tipo? kind: 'full' (fala inteira) | 'selective' (frases/destaques/itens
   * autorais). Devolve null quando permitido ou { code, message } quando não.
   * userAction=true: o próprio usuário pediu pela interface (botão) — sempre permitido.
   */
  captionBlock(pid, kind, { reason, userAction = false } = {}) {
    if (userAction) return null;
    const mode = this.get(pid).captions;
    if (mode === 'none') return { code: 'CAPTIONS_DISABLED', message: 'O usuário escolheu "sem legendas" (editorial_preferences). Use tipografia editorial em composições só onde a ideia pedir, ou peça ao usuário para mudar a preferência.' };
    if (mode === 'selective' && kind === 'full') return { code: 'CAPTIONS_SELECTIVE_ONLY', message: 'O usuário quer só destaques seletivos: use captions.mode="phrases" (frases escolhidas) ou texto autoral, não a fala inteira.' };
    if (mode === 'free' && kind === 'full' && !str(reason, 400)) return { code: 'CAPTIONS_NEED_DECISION', message: 'Legenda completa é decisão editorial, não consequência da transcrição: informe reason (por que este vídeo/formato/público pede legenda da fala inteira) ou escolha outro tratamento de texto.' };
    return null;
  },
  /** Resumo curto para contexto do agente. */
  digest(pid) {
    const p = this.get(pid), learned = learnedOf(pid)?.active.map(e => e.feedback).slice(0, 20);
    return { captions: p.captions, captionsNote: p.captionsNote || undefined, intensity: p.intensity || undefined, pace: p.pace || undefined, style: p.style || undefined, goal: p.goal || undefined, audience: p.audience || undefined, format: p.format || undefined, textPolicy: p.textPolicy || undefined, restrictions: p.restrictions?.length ? p.restrictions : undefined, required: p.required?.length ? p.required : undefined, revision: p.revision, explicit: p.explicit, ...(learned?.length ? { learned } : {}) };
  }
};

module.exports = { editorialPreferences, CAPTION_PREFERENCES: CAPTIONS };
