'use strict';
/**
 * Provedores de visão para a análise semântica de cenas — independentes de fornecedor e opcionais.
 *
 *   agent (padrão)      → nenhuma chamada externa: o MODELO CONECTADO ao MCP (Claude, GPT, outro) recebe
 *                          as folhas de quadros (media_semantics pending) e registra o que viu (record).
 *                          É o caminho sem custo extra e sem configuração.
 *   anthropic           → API Messages com imagens (ANTHROPIC_API_KEY).
 *   openai-compatible   → /chat/completions com image_url (OpenAI, ou servidor LOCAL compatível como
 *                          Ollama/LM Studio/vLLM com modelo de visão já instalado pelo usuário).
 * Configuração: variáveis CREATIVE_STUDIO_VISION_PROVIDER / _MODEL / _BASE_URL / _API_KEY ou as
 * mesmas chaves nas configurações do desktop (visionProvider, visionModel, visionBaseUrl). Nada é
 * baixado automaticamente e nenhum serviço pago é exigido; quadros só saem da máquina quando o
 * usuário configura um provedor remoto.
 */
const PROVIDERS = ['agent', 'anthropic', 'openai-compatible'];
const fail = (code, message, status = 400) => { throw Object.assign(new Error(message), { code, status }); };

function settings() { try { return require('./storage').getDesktopSettings() || {}; } catch { return {}; } }
function config() {
  const s = settings(), e = process.env;
  const provider = String(e.CREATIVE_STUDIO_VISION_PROVIDER || s.visionProvider || 'agent').toLowerCase();
  const p = PROVIDERS.includes(provider) ? provider : 'agent';
  const model = e.CREATIVE_STUDIO_VISION_MODEL || s.visionModel || (p === 'anthropic' ? 'claude-haiku-5-5' : null);
  const baseUrl = String(e.CREATIVE_STUDIO_VISION_BASE_URL || s.visionBaseUrl || (p === 'anthropic' ? 'https://api.anthropic.com' : p === 'openai-compatible' ? 'https://api.openai.com/v1' : '')).replace(/\/+$/, '');
  const apiKey = e.CREATIVE_STUDIO_VISION_API_KEY || (p === 'anthropic' ? e.ANTHROPIC_API_KEY : p === 'openai-compatible' ? e.OPENAI_API_KEY : null) || null;
  let local = false; try { const h = new URL(baseUrl || 'http://x').hostname; local = ['localhost', '127.0.0.1', '::1', '[::1]'].includes(h); } catch {}
  return { provider: p, model, baseUrl, apiKey, local };
}
/** Estado público (sem segredo). */
function status() {
  const c = config();
  const ready = c.provider === 'agent' || (Boolean(c.model) && (c.local || Boolean(c.apiKey)));
  return {
    provider: c.provider, model: c.model, baseUrl: c.provider === 'agent' ? undefined : c.baseUrl, local: c.local, ready,
    note: c.provider === 'agent'
      ? 'Sem provedor externo: o modelo conectado ao MCP analisa as folhas de quadros (media_semantics pending → record).'
      : ready ? `Quadros representativos serão enviados a ${c.local ? 'um servidor local' : c.baseUrl} (${c.model}).` : 'Provedor configurado sem modelo ou sem chave de API.'
  };
}

async function post(url, headers, body, timeoutMs) {
  const ac = new AbortController(); const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body), signal: ac.signal });
    const text = await res.text();
    if (!res.ok) fail('VISION_PROVIDER_HTTP', `Provedor de visão respondeu ${res.status}: ${text.slice(0, 300)}`, 502);
    try { return JSON.parse(text); } catch { fail('VISION_PROVIDER_BAD_JSON', 'Resposta do provedor não é JSON', 502); }
  } catch (err) {
    if (err.name === 'AbortError') fail('VISION_PROVIDER_TIMEOUT', `Provedor de visão sem resposta em ${Math.round(timeoutMs / 1000)} s`, 504);
    throw err;
  } finally { clearTimeout(timer); }
}

/**
 * Envia imagens + instrução e devolve o texto do modelo.
 * images: [{ data: base64, mimeType }]
 */
async function describe({ system, prompt, images = [], maxTokens = 3000, timeoutMs = 180000 } = {}) {
  const c = config();
  if (c.provider === 'agent') fail('VISION_PROVIDER_AGENT', 'Nenhum provedor de visão configurado: use media_semantics pending/record com o modelo conectado.', 409);
  if (!c.model) fail('VISION_MODEL_REQUIRED', 'Defina CREATIVE_STUDIO_VISION_MODEL (ou visionModel nas configurações).', 409);
  if (!c.local && !c.apiKey) fail('VISION_API_KEY_REQUIRED', 'Provedor remoto sem chave de API configurada.', 409);
  const started = Date.now();
  if (c.provider === 'anthropic') {
    const content = [...images.map(im => ({ type: 'image', source: { type: 'base64', media_type: im.mimeType || 'image/jpeg', data: im.data } })), { type: 'text', text: prompt }];
    const r = await post(`${c.baseUrl}/v1/messages`, { 'x-api-key': c.apiKey, 'anthropic-version': '2023-06-01' }, { model: c.model, max_tokens: maxTokens, system, messages: [{ role: 'user', content }] }, timeoutMs);
    return { text: (r.content || []).filter(b => b.type === 'text').map(b => b.text).join('\n'), usage: r.usage || null, provider: c.provider, model: r.model || c.model, ms: Date.now() - started };
  }
  const content = [{ type: 'text', text: prompt }, ...images.map(im => ({ type: 'image_url', image_url: { url: `data:${im.mimeType || 'image/jpeg'};base64,${im.data}` } }))];
  const r = await post(`${c.baseUrl}/chat/completions`, c.apiKey ? { authorization: `Bearer ${c.apiKey}` } : {}, { model: c.model, max_tokens: maxTokens, temperature: 0.2, messages: [{ role: 'system', content: system }, { role: 'user', content }] }, timeoutMs);
  return { text: r.choices?.[0]?.message?.content || '', usage: r.usage || null, provider: c.provider, model: r.model || c.model, ms: Date.now() - started };
}

/** Extrai o primeiro array/objeto JSON de uma resposta de modelo (cercas ```json toleradas). */
function parseJson(text) {
  const s = String(text || '').replace(/```(?:json)?/gi, '');
  for (const [o, cl] of [['[', ']'], ['{', '}']]) {
    const a = s.indexOf(o), b = s.lastIndexOf(cl);
    if (a >= 0 && b > a) { try { return JSON.parse(s.slice(a, b + 1)); } catch {} }
  }
  return null;
}

module.exports = { visionProviders: { config, status, describe, parseJson, PROVIDERS } };
