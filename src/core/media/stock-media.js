'use strict';
/**
 * Banco de mídia dentro do painel Mídia: busca vídeos, fotos e sons com licença de uso e importa para o projeto.
 *
 * - Openverse (sem chave): fotos e sons em CC0, domínio público ou CC BY (uso comercial e modificação livres, só pede
 *   crédito); CC BY-SA fica de fora porque obrigaria o vídeo inteiro a sair na mesma licença;
 * - Pexels (chave gratuita da pessoa, guardada no cofre local): vídeos e fotos sob a licença Pexels.
 *
 * Só a busca sai da máquina (o texto digitado e a proporção do projeto). A importação baixa o arquivo indicado pela
 * resposta do provedor (guardada aqui, nunca uma URL vinda da interface), grava no projeto e registra a procedência
 * (autor, licença, página de origem, crédito) no índice de mídia e no registro de ativos do projeto.
 */
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const net = require('node:net');

const UA = 'Phanes/1.0 (local video editor)';
const PAGE = 20;
const LIMITS = { video: 600 * 1024 * 1024, image: 60 * 1024 * 1024, audio: 120 * 1024 * 1024 };
const results = new Map(); // id → item com downloadUrl (só o que o provedor devolveu nesta sessão)
const searchCache = new Map();
const downloads = new Map(); // id → { received, total, state, error, mediaName }
let pexelsKey; // undefined = ainda não lido do cofre

const fail = (message, status = 400, code = 'STOCK_ERROR') => { throw Object.assign(new Error(message), { status, statusCode: status, code }); };
const vault = () => require('../publishing/publishing-vault');

async function getPexelsKey() {
  if (process.env.PEXELS_API_KEY) return process.env.PEXELS_API_KEY;
  if (pexelsKey === undefined) { try { pexelsKey = (await vault().get('stock.pexels')) || null; } catch { pexelsKey = null; } }
  return pexelsKey;
}

async function getJson(url, headers = {}) {
  let res;
  try { res = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json', ...headers }, signal: AbortSignal.timeout(15000) }); }
  catch { fail('Sem conexão com o banco de mídia. Confira a internet e tente de novo.', 502, 'STOCK_OFFLINE'); }
  if (res.status === 401 || res.status === 403) fail('A chave do Pexels não foi aceita.', 401, 'STOCK_KEY');
  if (res.status === 429) fail('Muitas buscas em pouco tempo. Espere um minuto.', 429, 'STOCK_RATE');
  if (!res.ok) fail(`O banco de mídia respondeu HTTP ${res.status}.`, 502, 'STOCK_PROVIDER');
  const text = await res.text();
  if (text.length > 6 * 1024 * 1024) fail('Resposta grande demais do banco de mídia.', 502);
  return JSON.parse(text);
}

const CC_LABEL = l => {
  const k = String(l || '').toLowerCase();
  if (k === 'cc0') return 'CC0';
  if (k === 'pdm') return 'Domínio público';
  return `CC ${k.toUpperCase()}`;
};
// CC que exige crédito ao autor (BY e variantes); CC0/PDM e Pexels não exigem, mas o crédito é guardado mesmo assim
const needsCredit = (provider, license) => provider === 'openverse' && !/^(cc0|pdm)$/i.test(String(license || ''));

function orientationOf(aspect) {
  const a = Number(aspect) || 16 / 9;
  return a > 1.15 ? 'landscape' : a < 0.87 ? 'portrait' : 'square';
}

function remember(items) {
  for (const it of items) results.set(it.id, it);
  while (results.size > 1500) results.delete(results.keys().next().value);
  return items.map(({ downloadUrl, ...pub }) => pub);
}

async function searchPexels(kind, query, page, orientation) {
  const key = await getPexelsKey();
  if (!key) fail('Adicione sua chave gratuita do Pexels para buscar vídeos.', 412, 'STOCK_NEEDS_KEY');
  const qs = `query=${encodeURIComponent(query)}&per_page=${PAGE}&page=${page}&orientation=${orientation}`;
  if (kind === 'video') {
    const data = await getJson(`https://api.pexels.com/videos/search?${qs}`, { Authorization: key });
    // arquivo: o maior MP4 até 1080p no lado menor (4K pesa demais para baixar dentro do editor)
    const pick = v => (v.video_files || []).filter(f => f.file_type === 'video/mp4' && f.link && Math.min(f.width || 0, f.height || 0) <= 1080)
      .sort((a, b) => (b.width * b.height) - (a.width * a.height))[0];
    return { total: data.total_results || 0, items: (data.videos || []).map(v => {
      const f = pick(v);
      const small = (v.video_files || []).filter(x => x.file_type === 'video/mp4' && x.link).sort((a, b) => a.width - b.width)[0];
      return f && {
        id: `pexels-v-${v.id}`, provider: 'pexels', kind: 'video', title: titleFromUrl(v.url) || `Vídeo ${v.id}`,
        thumb: v.image, preview: small?.link || null, width: f.width, height: f.height, duration: v.duration,
        creator: v.user?.name || '', creatorUrl: v.user?.url || '', license: 'pexels', licenseLabel: 'Pexels', licenseUrl: 'https://www.pexels.com/license/',
        sourceUrl: v.url, attribution: `Vídeo de ${v.user?.name || 'autor'} no Pexels`, credit: false, downloadUrl: f.link, ext: 'mp4'
      };
    }).filter(Boolean) };
  }
  const data = await getJson(`https://api.pexels.com/v1/search?${qs}`, { Authorization: key });
  return { total: data.total_results || 0, items: (data.photos || []).map(p => ({
    id: `pexels-p-${p.id}`, provider: 'pexels', kind: 'image', title: p.alt || titleFromUrl(p.url) || `Foto ${p.id}`,
    thumb: p.src?.medium, width: p.width, height: p.height,
    creator: p.photographer || '', creatorUrl: p.photographer_url || '', license: 'pexels', licenseLabel: 'Pexels', licenseUrl: 'https://www.pexels.com/license/',
    sourceUrl: p.url, attribution: `Foto de ${p.photographer || 'autor'} no Pexels`, credit: false, downloadUrl: p.src?.large2x || p.src?.original, ext: 'jpg'
  })).filter(i => i.downloadUrl) };
}

function titleFromUrl(u) {
  const m = /\/(?:video|photo)\/([a-z0-9-]+?)-\d+\/?$/i.exec(String(u || ''));
  return m ? m[1].replace(/-/g, ' ').replace(/^./, c => c.toUpperCase()) : '';
}

async function searchOpenverse(kind, query, page, orientation) {
  const audio = kind === 'audio';
  const aspect = { landscape: 'wide', portrait: 'tall', square: 'square' }[orientation];
  const qs = `q=${encodeURIComponent(query)}&page_size=${PAGE}&page=${page}&license=by,cc0,pdm&mature=false${audio ? '' : `&aspect_ratio=${aspect}`}`;
  const data = await getJson(`https://api.openverse.org/v1/${audio ? 'audio' : 'images'}/?${qs}`);
  const extOf = (r) => {
    const t = String(r.filetype || '').toLowerCase() || (/\.([a-z0-9]{3,4})(?:[?#]|$)/i.exec(r.url || '')?.[1] || '').toLowerCase();
    const e = t === 'jpeg' ? 'jpg' : t;
    return (audio ? ['mp3', 'wav', 'ogg', 'flac', 'm4a', 'aac'] : ['jpg', 'png', 'webp', 'gif']).includes(e) ? e : null;
  };
  return { total: data.result_count || 0, items: (data.results || []).map(r => {
    const ext = extOf(r);
    if (!ext || !/^https:\/\//i.test(r.url || '')) return null;
    return {
      id: `openverse-${audio ? 'a' : 'i'}-${r.id}`, provider: 'openverse', kind: audio ? 'audio' : 'image', title: String(r.title || '').replace(/\.(wav|mp3|flac|ogg|aiff?)$/i, '').slice(0, 120) || 'Sem título',
      thumb: r.thumbnail || null, preview: audio ? r.url : null, width: r.width || null, height: r.height || null, duration: r.duration ? r.duration / 1000 : null,
      creator: r.creator || '', creatorUrl: r.creator_url || '', license: r.license, licenseLabel: `${CC_LABEL(r.license)}${r.license_version && !/^(cc0|pdm)$/i.test(r.license) ? ` ${r.license_version}` : ''}`,
      licenseUrl: r.license_url || '', sourceUrl: r.foreign_landing_url || '', attribution: r.attribution || '', credit: needsCredit('openverse', r.license),
      origin: r.source || r.provider || '', downloadUrl: r.url, ext
    };
  }).filter(Boolean) };
}

class StockMedia {
  async providers() {
    return { pexels: Boolean(await getPexelsKey()), openverse: true, page: PAGE };
  }

  /** Busca: vídeo só no Pexels; foto no Pexels (com chave) ou Openverse; som no Openverse. */
  async search({ kind = 'video', query = '', page = 1, aspect, provider } = {}) {
    kind = ['video', 'image', 'audio'].includes(kind) ? kind : 'video';
    const q = String(query || '').trim().slice(0, 120);
    if (!q) fail('Digite o que procura.', 400, 'STOCK_QUERY');
    page = Math.max(1, Math.min(50, Math.floor(Number(page) || 1)));
    const orientation = orientationOf(aspect);
    const hasKey = Boolean(await getPexelsKey());
    const prov = provider === 'openverse' || provider === 'pexels' ? provider
      : kind === 'video' ? 'pexels' : kind === 'audio' ? 'openverse' : hasKey ? 'pexels' : 'openverse';
    if (prov === 'openverse' && kind === 'video') fail('O Openverse não tem vídeos.', 400);
    if (prov === 'pexels' && kind === 'audio') fail('O Pexels não tem sons.', 400);
    const key = JSON.stringify([prov, kind, q.toLowerCase(), page, orientation]);
    const hit = searchCache.get(key);
    if (hit && Date.now() - hit.at < 15 * 60 * 1000) { remember(hit.items); return { ...hit.out, cached: true }; }
    const r = prov === 'pexels' ? await searchPexels(kind, q, page, orientation) : await searchOpenverse(kind, q, page, orientation);
    const out = { provider: prov, kind, query: q, page, orientation, total: r.total, items: remember(r.items), hasMore: page * PAGE < r.total };
    searchCache.set(key, { at: Date.now(), out, items: r.items });
    if (searchCache.size > 200) searchCache.delete(searchCache.keys().next().value);
    return out;
  }

  async setKey(provider, key) {
    if (provider !== 'pexels') fail('Provedor sem chave.');
    const k = String(key || '').trim();
    if (!k) { pexelsKey = null; try { vault().remove('stock.pexels'); } catch {} searchCache.clear(); return { ok: true, pexels: false }; }
    if (!/^[\w-]{20,120}$/.test(k)) fail('Essa chave não parece do Pexels.', 400, 'STOCK_KEY');
    // confere a chave com uma busca mínima antes de guardar
    const res = await fetch('https://api.pexels.com/v1/search?query=sky&per_page=1', { headers: { Authorization: k, 'User-Agent': UA }, signal: AbortSignal.timeout(15000) }).catch(() => null);
    if (!res) fail('Sem conexão para conferir a chave.', 502, 'STOCK_OFFLINE');
    if (res.status === 401 || res.status === 403) fail('O Pexels recusou essa chave.', 400, 'STOCK_KEY');
    if (!res.ok) fail(`O Pexels respondeu HTTP ${res.status}.`, 502);
    await vault().put('stock.pexels', k);
    pexelsKey = k;
    searchCache.clear();
    return { ok: true, pexels: true };
  }

  downloadsState() { return Object.fromEntries(downloads); }

  /**
   * Baixa um resultado da busca e importa no projeto. `id` precisa ter vindo de uma busca desta sessão: a URL do
   * arquivo é a que o provedor devolveu, nunca uma enviada pela interface.
   */
  async importItem(projectId, id) {
    const item = results.get(String(id || ''));
    if (!item) fail('Resultado expirado. Busque de novo.', 404, 'STOCK_GONE');
    const running = downloads.get(item.id);
    if (running?.state === 'downloading') fail('Já está baixando.', 409, 'STOCK_BUSY');
    const { mediaService } = require('./media-service');
    // já importado neste projeto: devolve a mídia existente
    const existing = (await mediaService.listMedia(projectId)).find(m => m.stock?.id === item.id && !m.missing);
    if (existing) return { ok: true, media: existing, already: true };

    const url = new URL(item.downloadUrl);
    if (url.protocol !== 'https:' || net.isIP(url.hostname) || /^(localhost|.*\.local|.*\.internal)$/i.test(url.hostname)) fail('Endereço de download recusado.', 400, 'STOCK_URL');
    const slug = String(item.title || item.provider).normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || item.kind;
    const targetName = `${slug}-${item.provider}-${crypto.createHash('sha1').update(item.id).digest('hex').slice(0, 6)}.${item.ext}`;
    const tmp = path.join(os.tmpdir(), `phanes-stock-${process.pid}-${Date.now()}-${targetName}`);
    const st = { state: 'downloading', received: 0, total: 0, kind: item.kind };
    downloads.set(item.id, st);
    try {
      const res = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(10 * 60 * 1000) });
      if (!res.ok || !res.body) fail(`Download falhou (HTTP ${res.status}).`, 502, 'STOCK_DOWNLOAD');
      if (!/^https:/i.test(res.url || url.href)) fail('Download redirecionado para endereço inseguro.', 502, 'STOCK_URL');
      const type = String(res.headers.get('content-type') || '').toLowerCase();
      const want = item.kind === 'video' ? /^(video\/|application\/octet-stream|binary\/)/ : item.kind === 'audio' ? /^(audio\/|application\/(octet-stream|ogg)|video\/ogg|binary\/)/ : /^(image\/|application\/octet-stream|binary\/)/;
      if (type && !want.test(type)) fail('O arquivo não é do tipo esperado.', 502, 'STOCK_TYPE');
      st.total = Number(res.headers.get('content-length')) || 0;
      const limit = LIMITS[item.kind];
      if (st.total > limit) fail('Arquivo grande demais para importar.', 413, 'STOCK_SIZE');
      const out = fs.createWriteStream(tmp);
      const reader = res.body.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          st.received += value.length;
          if (st.received > limit) { await reader.cancel(); fail('Arquivo grande demais para importar.', 413, 'STOCK_SIZE'); }
          if (!out.write(Buffer.from(value))) await new Promise(r => out.once('drain', r));
        }
      } finally { await new Promise(r => out.end(r)); }
      st.state = 'importing';
      const r = await mediaService.importLocalMedia(projectId, tmp, { targetName });
      const name = r.media.name || targetName;
      const stock = { id: item.id, provider: item.provider, title: item.title, creator: item.creator, creatorUrl: item.creatorUrl, license: item.license, licenseLabel: item.licenseLabel, licenseUrl: item.licenseUrl, sourceUrl: item.sourceUrl, attribution: item.attribution, credit: item.credit, importedAt: new Date().toISOString() };
      const index = mediaService.loadIndex(projectId);
      if (index[name]) { index[name].stock = stock; index[name].displayName = String(item.title || name).slice(0, 100); mediaService.saveIndex(projectId, index); }
      // procedência no registro de ativos (MCP: ledger, decisões de seleção)
      try {
        await require('../creative/creative-assets').creativeAssets.register(projectId, { mediaName: name, origin: item.provider, license: `${item.licenseLabel} (${item.licenseUrl})`, licenseUrl: item.licenseUrl, sourceUrl: item.sourceUrl, creator: item.creator, attribution: item.attribution, description: item.title, rightsConfirmed: true });
      } catch {}
      st.state = 'done'; st.mediaName = name;
      setTimeout(() => { if (downloads.get(item.id) === st) downloads.delete(item.id); }, 30000);
      const media = (await mediaService.listMedia(projectId)).find(m => m.name === name) || r.media;
      return { ok: true, media };
    } catch (err) {
      st.state = 'failed'; st.error = err.message;
      setTimeout(() => { if (downloads.get(item.id) === st) downloads.delete(item.id); }, 30000);
      throw err;
    } finally {
      fsp.rm(tmp, { force: true }).catch(() => {});
    }
  }

  /** Créditos das mídias do banco usadas na timeline (para a descrição da publicação). */
  credits(projectId, timeline) {
    const { mediaService } = require('./media-service');
    const index = mediaService.loadIndex(projectId);
    const used = new Set((timeline?.clips || []).map(c => c.mediaName).filter(Boolean));
    const seen = new Set();
    const out = [];
    for (const name of used) {
      const s = index[name]?.stock;
      if (!s || seen.has(s.id)) continue;
      seen.add(s.id);
      out.push({ mediaName: name, ...s, line: s.provider === 'pexels' ? `${s.title} — ${s.creator || 'autor'} (Pexels)` : `“${s.title}” — ${s.creator || 'autor desconhecido'}, ${s.licenseLabel}${s.licenseUrl ? ` (${s.licenseUrl})` : ''}` });
    }
    return out;
  }
}

module.exports = { stockMedia: new StockMedia(), orientationOf };
