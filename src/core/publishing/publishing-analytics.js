'use strict';

/**
 * Desempenho: métricas do canal e curva de retenção de cada vídeo, lidas da API de métricas da rede (hoje, a YouTube
 * Analytics API) com a conta que o usuário conectou.
 *
 * Tudo que chega é guardado em publishing/analytics/<conta>/ — números do próprio canal, sem nenhuma credencial. Isso
 * faz a tela abrir na hora e deixa o agente consultar mesmo quando o cofre não está neste processo (MCP por stdio):
 * nesse caso sai o último retrato guardado, marcado como `stale`.
 *
 * O que a API não tem, este módulo não inventa: não existem impressões nem taxa de cliques da miniatura.
 */
const fs = require('node:fs');
const path = require('node:path');

const TTL_MS = 30 * 60 * 1000;
const PERIODS = [7, 28, 90, 365];
/** A rede leva até dois dias para fechar os números de um dia; o período termina anteontem para não comparar dia incompleto. */
const LAG_DAYS = 2;
const TOTAL_METRICS = ['views', 'estimatedMinutesWatched', 'averageViewDuration', 'averageViewPercentage', 'subscribersGained', 'subscribersLost', 'likes', 'comments', 'shares'];
const SOURCE_LABEL = {
  YT_SEARCH: 'Busca do YouTube', RELATED_VIDEO: 'Vídeos sugeridos', SUBSCRIBER: 'Início e inscrições', EXT_URL: 'Sites externos', YT_CHANNEL: 'Página do canal',
  PLAYLIST: 'Playlists', YT_PLAYLIST_PAGE: 'Página de playlist', NOTIFICATION: 'Notificações', SHORTS: 'Feed de Shorts', NO_LINK_OTHER: 'Acesso direto',
  NO_LINK_EMBEDDED: 'Incorporado em sites', END_SCREEN: 'Telas finais', YT_OTHER_PAGE: 'Outras páginas do YouTube', ADVERTISING: 'Anúncios', HASHTAGS: 'Hashtags',
  CAMPAIGN_CARD: 'Cartões de campanha', ANNOTATION: 'Cartões', PROMOTED: 'Promoção', LIVE_REDIRECT: 'Redirecionamento de live', SOUND_PAGE: 'Página de som', VIDEO_REMIXES: 'Remixes'
};

const iso = () => new Date().toISOString();
const dayStr = date => date.toISOString().slice(0, 10);
const addDays = (key, n) => { const d = new Date(`${key}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return dayStr(d); };
const round = (value, digits = 0) => { const f = 10 ** digits; return Math.round((Number(value) || 0) * f) / f; };

function totalsOf(row) {
  const n = key => Number(row?.[key]) || 0;
  return { views: n('views'), watchMinutes: round(n('estimatedMinutesWatched')), averageViewDuration: round(n('averageViewDuration')), averageViewPercentage: round(n('averageViewPercentage'), 1),
    subscribersGained: n('subscribersGained'), subscribersLost: n('subscribersLost'), subscribersNet: n('subscribersGained') - n('subscribersLost'), likes: n('likes'), comments: n('comments'), shares: n('shares') };
}
function sourcesOf(rows) {
  const list = rows.map(r => ({ id: String(r.insightTrafficSourceType), label: SOURCE_LABEL[r.insightTrafficSourceType] || String(r.insightTrafficSourceType), views: Number(r.views) || 0, watchMinutes: round(Number(r.estimatedMinutesWatched)) })).filter(s => s.views > 0);
  const total = list.reduce((sum, s) => sum + s.views, 0);
  return list.map(s => ({ ...s, share: total ? round(s.views / total, 3) : 0 }));
}

/**
 * O que a curva diz, em poucos pontos: quanto do público passa da abertura, onde estão as maiores quedas e os trechos
 * revistos. `points` = [{ ratio 0..1, watch }]; os tempos saem em segundos do vídeo.
 */
function insightsOf(points, durationSeconds) {
  const duration = Number(durationSeconds) || 0;
  if (!Array.isArray(points) || points.length < 10 || !duration) return null;
  const at = ratio => round(ratio * duration, 1);
  const span = Math.max(2, Math.round(points.length * 0.03));
  const introRatio = duration > 60 ? Math.min(0.5, 30 / duration) : 0.25;
  let introIndex = 0;
  points.forEach((pt, i) => { if (Math.abs(pt.ratio - introRatio) < Math.abs(points[introIndex].ratio - introRatio)) introIndex = i; });
  const pick = (score, min, max) => {
    const all = [];
    for (let i = Math.max(1, introIndex); i + span < points.length; i++) all.push({ i, delta: score(points[i].watch, points[i + span].watch) });
    all.sort((a, b) => b.delta - a.delta);
    const out = [];
    for (const c of all) {
      if (c.delta < min) break;
      if (out.some(o => Math.abs(o.i - c.i) <= span * 2)) continue;
      out.push(c);
      if (out.length >= max) break;
    }
    return out.sort((a, b) => a.i - b.i).map(c => ({ at: at(points[c.i].ratio), until: at(points[c.i + span].ratio), from: round(points[c.i].watch, 3), to: round(points[c.i + span].watch, 3), change: round(c.delta, 3) }));
  };
  return {
    intro: { at: at(points[introIndex].ratio), watch: round(points[introIndex].watch, 3) },
    end: { watch: round(points[points.length - 1].watch, 3) },
    drops: pick((a, b) => a - b, 0.03, 3),
    peaks: pick((a, b) => b - a, 0.02, 2)
  };
}

module.exports = function createAnalytics({ rootDir, readState, findAccount, provider, tokenFor, fail, atomicWriteJsonSync }) {
  const dir = accountId => path.join(rootDir, 'analytics', path.basename(String(accountId)));
  const read = file => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };
  const write = (file, data) => { try { fs.mkdirSync(path.dirname(file), { recursive: true }); atomicWriteJsonSync(file, data); } catch { /* o retrato é só conveniência */ } };

  /** Lê do disco se ainda está fresco; senão busca. Sem rede ou sem cofre, devolve o último retrato marcado como antigo. */
  async function cached(file, { refresh = false, ttl = TTL_MS } = {}, fetcher) {
    const prior = read(file);
    if (prior && !refresh && Date.now() - Date.parse(prior.fetchedAt) < ttl) return prior;
    try {
      const fresh = { ...(await fetcher()), fetchedAt: iso() };
      write(file, fresh);
      return fresh;
    } catch (err) {
      if (prior && (err.code === 'VAULT_UNAVAILABLE' || err.code === 'NETWORK' || err.retryable === true)) return { ...prior, stale: true, staleReason: err.message };
      throw err;
    }
  }

  function context(accountId) {
    const state = readState();
    const capable = state.accounts.filter(a => typeof provider(a.provider).analyticsReport === 'function');
    let account = null;
    if (accountId) account = findAccount(state, String(accountId)) || fail('ACCOUNT_NOT_FOUND', 'Conta não encontrada. Use action=accounts para ver as contas conectadas.', 404);
    else if (capable.length === 1) account = capable[0];
    else if (!capable.length) fail('ACCOUNT_REQUIRED', 'Nenhuma conta conectada. As métricas vêm da conta que o usuário conecta na página Publicação.', 409);
    else fail('ACCOUNT_AMBIGUOUS', `Há ${capable.length} contas conectadas. Informe accountId: ${capable.map(a => `${a.id} (${a.title})`).join(', ')}.`, 409);
    const p = provider(account.provider);
    if (typeof p.analyticsReport !== 'function') fail('PROVIDER_ASSISTED', `${p.label} não oferece métricas por aqui.`, 409);
    if (!p.capabilitiesOf(account.scopes).analytics) fail('ANALYTICS_PERMISSION', 'Esta conta foi conectada sem a permissão de ver as métricas. O usuário conecta de novo na página Publicação, com “Ver o desempenho do canal” marcado.', 403);
    return { state, account, p, ctx: { token: opts => tokenFor(account.id, opts) } };
  }

  /** Liga cada vídeo da rede à publicação e ao projeto locais (calculado na hora: o retrato em disco não guarda isso). */
  function localLinks(state) {
    const byVideo = new Map();
    for (const pub of state.publications) if (pub.remote?.id && !byVideo.has(pub.remote.id)) byVideo.set(pub.remote.id, pub);
    return videoId => { const pub = byVideo.get(videoId); return pub ? { publicationId: pub.id, projectId: pub.projectId || null } : {}; };
  }

  /** Números do canal num período (7, 28, 90 ou 365 dias), com o período anterior para comparar, a série diária, os vídeos mais vistos e de onde veio o público. */
  async function channelPerformance({ accountId, days = 28, refresh = false } = {}) {
    const span = PERIODS.includes(Number(days)) ? Number(days) : fail('INVALID_ARGUMENTS', `days deve ser um de: ${PERIODS.join(', ')}.`);
    const { state, account, p, ctx } = context(accountId);
    const report = await cached(path.join(dir(account.id), `channel-${span}.json`), { refresh }, async () => {
      const to = addDays(dayStr(new Date()), -LAG_DAYS), from = addDays(to, -(span - 1));
      const prevTo = addDays(from, -1), prevFrom = addDays(prevTo, -(span - 1));
      const [current, previous, daily, top, sources] = await Promise.all([
        p.analyticsReport(ctx, { startDate: from, endDate: to, metrics: TOTAL_METRICS }),
        p.analyticsReport(ctx, { startDate: prevFrom, endDate: prevTo, metrics: TOTAL_METRICS }),
        p.analyticsReport(ctx, { startDate: from, endDate: to, metrics: ['views', 'estimatedMinutesWatched', 'subscribersGained', 'subscribersLost'], dimensions: 'day', sort: 'day' }),
        p.analyticsReport(ctx, { startDate: from, endDate: to, metrics: ['views', 'estimatedMinutesWatched', 'averageViewDuration', 'averageViewPercentage', 'subscribersGained'], dimensions: 'video', sort: '-views', maxResults: 10 }),
        p.analyticsReport(ctx, { startDate: from, endDate: to, metrics: ['views', 'estimatedMinutesWatched'], dimensions: 'insightTrafficSourceType', sort: '-views' })
      ]);
      // série diária sem buracos no meio; os dias do fim que a rede ainda não fechou ficam de fora (não viram zero)
      const byDay = new Map(daily.map(r => [String(r.day), r]));
      const lastDay = daily.length ? String(daily[daily.length - 1].day) : null;
      const series = [];
      for (let day = from; lastDay && day <= lastDay; day = addDays(day, 1)) {
        const r = byDay.get(day);
        series.push({ day, views: Number(r?.views) || 0, watchMinutes: round(Number(r?.estimatedMinutesWatched)), subscribersNet: (Number(r?.subscribersGained) || 0) - (Number(r?.subscribersLost) || 0) });
      }
      const details = top.length ? await p.videoDetails(ctx, top.map(r => r.video)).catch(() => new Map()) : new Map();
      const videos = top.map(r => {
        const d = details.get(String(r.video)) || {};
        return { videoId: String(r.video), title: d.title || String(r.video), publishedAt: d.publishedAt || null, durationSeconds: d.durationSeconds || null, url: `https://www.youtube.com/watch?v=${encodeURIComponent(r.video)}`,
          views: Number(r.views) || 0, watchMinutes: round(Number(r.estimatedMinutesWatched)), averageViewDuration: round(Number(r.averageViewDuration)), averageViewPercentage: round(Number(r.averageViewPercentage), 1), subscribersGained: Number(r.subscribersGained) || 0 };
      });
      return { days: span, from, to, totals: totalsOf(current[0]), previous: totalsOf(previous[0]), daily: series, videos, sources: sourcesOf(sources) };
    });
    const link = localLinks(state);
    return { account: { id: account.id, title: account.title, provider: account.provider }, ...report, videos: (report.videos || []).map(v => ({ ...v, ...link(v.videoId) })) };
  }

  /** Um vídeo: números desde a publicação, os últimos 28 dias, a curva de retenção com as quedas e as fontes de tráfego. */
  async function videoPerformance({ accountId, videoId, refresh = false, ttl } = {}) {
    const id = String(videoId || '');
    if (!/^[\w-]{3,64}$/.test(id)) fail('INVALID_ARGUMENTS', 'Informe o vídeo (videoId, ou a publicação que o enviou).');
    const { state, account, p, ctx } = context(accountId);
    const report = await cached(path.join(dir(account.id), `video-${id}.json`), { refresh, ttl }, async () => {
      const details = (await p.videoDetails(ctx, [id])).get(id) || fail('REMOTE_NOT_FOUND', 'Vídeo não encontrado neste canal.', 404);
      const today = dayStr(new Date());
      const start = /^\d{4}-\d{2}-\d{2}/.test(details.publishedAt || '') ? details.publishedAt.slice(0, 10) : addDays(today, -365);
      const recentTo = addDays(today, -LAG_DAYS), recentFrom = [addDays(recentTo, -27), start].sort().pop();
      const filters = `video==${id}`;
      const [totals, daily, retention, sources] = await Promise.all([
        p.analyticsReport(ctx, { startDate: start, endDate: today, metrics: TOTAL_METRICS, filters }),
        recentFrom <= recentTo ? p.analyticsReport(ctx, { startDate: recentFrom, endDate: recentTo, metrics: ['views', 'estimatedMinutesWatched'], dimensions: 'day', sort: 'day', filters }) : [],
        p.analyticsReport(ctx, { startDate: start, endDate: today, metrics: ['audienceWatchRatio', 'relativeRetentionPerformance'], dimensions: 'elapsedVideoTimeRatio', sort: 'elapsedVideoTimeRatio', filters }),
        p.analyticsReport(ctx, { startDate: start, endDate: today, metrics: ['views', 'estimatedMinutesWatched'], dimensions: 'insightTrafficSourceType', sort: '-views', filters })
      ]);
      const points = retention.map(r => ({ ratio: round(Number(r.elapsedVideoTimeRatio), 4), watch: round(Number(r.audienceWatchRatio), 4), relative: r.relativeRetentionPerformance === null || r.relativeRetentionPerformance === undefined ? null : round(Number(r.relativeRetentionPerformance), 3) }))
        .filter(pt => Number.isFinite(pt.ratio) && Number.isFinite(pt.watch)).sort((a, b) => a.ratio - b.ratio);
      return { videoId: id, title: details.title, publishedAt: details.publishedAt, durationSeconds: details.durationSeconds, privacy: details.privacy,
        url: `https://www.youtube.com/watch?v=${encodeURIComponent(id)}`, studioUrl: `https://studio.youtube.com/video/${encodeURIComponent(id)}/analytics`,
        totals: totalsOf(totals[0]), daily: daily.map(r => ({ day: String(r.day), views: Number(r.views) || 0, watchMinutes: round(Number(r.estimatedMinutesWatched)) })),
        retention: points.length ? { points, insights: insightsOf(points, details.durationSeconds) } : null, sources: sourcesOf(sources) };
    });
    return { account: { id: account.id, title: account.title, provider: account.provider }, ...report, ...localLinks(state)(id) };
  }

  /** O que foi dito na timeline do projeto perto de um instante (para o agente ligar a queda ao conteúdo). */
  function spokenAround(words, seconds) {
    const near = words.filter(w => w.start >= seconds - 2 && w.start <= seconds + 4);
    return near.length ? near.map(w => w.text).join(' ').replace(/\s+/g, ' ').trim().slice(0, 180) : null;
  }

  /**
   * A retenção real do vídeo publicado de um projeto (ou de uma publicação), já em segundos do vídeo, para cruzar com a
   * timeline. Devolve { available: false, reason, message } quando ainda não há o que mostrar — isso não é erro.
   */
  async function retentionFor({ projectId, publicationId, refresh = false, ttl = 6 * 60 * 60 * 1000 } = {}) {
    const state = readState();
    const sent = pub => pub.mode === 'api' && pub.remote?.id && !pub.remote.missing;
    let pub = null;
    if (publicationId) pub = state.publications.find(x => x.id === String(publicationId)) || fail('PUBLICATION_NOT_FOUND', `Publicação não encontrada: ${String(publicationId).slice(0, 60)}.`, 404);
    else if (projectId) pub = state.publications.filter(x => x.projectId === String(projectId) && sent(x)).sort((a, b) => String(b.publishedAt || b.updatedAt).localeCompare(String(a.publishedAt || a.updatedAt)))[0] || null;
    else fail('INVALID_ARGUMENTS', 'Informe publication ou projectId.');
    const none = (reason, message) => ({ available: false, reason, message, projectId: pub?.projectId || projectId || null, publicationId: pub?.id || null });
    if (!pub || !sent(pub)) return none('NOT_PUBLISHED', 'Este projeto ainda não tem vídeo enviado pela conta conectada.');
    const account = findAccount(state, pub.accountId);
    if (!account) return none('ACCOUNT_REQUIRED', 'A conta que enviou este vídeo foi desconectada.');
    if (!provider(account.provider).capabilitiesOf(account.scopes).analytics) return none('ANALYTICS_PERMISSION', 'A conta foi conectada sem a permissão de ver as métricas. O usuário conecta de novo na página Publicação.');
    const report = await videoPerformance({ accountId: account.id, videoId: pub.remote.id, refresh, ttl });
    const duration = Number(report.durationSeconds) || Number(pub.source?.durationSeconds) || 0;
    const points = report.retention?.points || [];
    if (!points.length || !duration) return { ...none('NO_DATA', 'A rede ainda não tem a curva de retenção deste vídeo (ela aparece depois das primeiras visualizações).'), videoId: report.videoId, title: report.title, url: report.url, views: report.totals?.views || 0, fetchedAt: report.fetchedAt };
    const insights = report.retention.insights || insightsOf(points, duration);
    // o que se fala em cada queda, quando a timeline ainda é a do vídeo publicado
    let timelineChanged = null;
    if (pub.projectId && insights) {
      try {
        const tl = require('../timeline/timeline-engine').timelineEngine.getTimeline(pub.projectId);
        timelineChanged = Math.abs((Number(tl.duration) || 0) - duration) > 1;
        if (!timelineChanged) {
          tl.projectId = pub.projectId;
          let words = [];
          try { words = require('../review/review-evidence').reviewEvidence.editedWords(tl) || []; } catch { words = []; }
          // sem transcrição, as legendas do projeto dizem o que está na tela/sendo dito naquele instante
          if (!words.length) words = (tl.clips || []).filter(c => c.type === 'caption' && c.text).map(c => ({ start: c.start, end: c.start + c.duration, text: String(c.text) }));
          for (const item of [...insights.drops, ...insights.peaks]) {
            const said = spokenAround(words, item.at) || (words.find(w => w.start <= item.at && (w.end ?? w.start) >= item.at)?.text || null);
            if (said) item.spoken = said.slice(0, 180);
          }
        }
      } catch { /* sem transcrição: as quedas saem só com o tempo */ }
    }
    return { available: true, projectId: pub.projectId || null, publicationId: pub.id, accountId: account.id, videoId: report.videoId, title: report.title, url: report.url, studioUrl: report.studioUrl, durationSeconds: duration,
      views: report.totals?.views || 0, averageViewPercentage: report.totals?.averageViewPercentage ?? null, averageViewDuration: report.totals?.averageViewDuration ?? null,
      points: points.map(pt => ({ t: round(pt.ratio * duration, 2), watch: pt.watch, relative: pt.relative })), insights,
      ...(timelineChanged === null ? {} : { timelineChanged }), fetchedAt: report.fetchedAt, ...(report.stale ? { stale: true, staleReason: report.staleReason } : {}) };
  }

  /**
   * Aberturas dos vídeos já enviados, só com o que está em disco (sem rede): quanto do público ainda assistia no fim da
   * introdução (30 s, ou 25% num vídeo curto) e no fim. Os retratos chegam quando alguém abre o desempenho do vídeo.
   */
  function openingHistory({ limit = 20 } = {}) {
    const state = readState();
    const out = [];
    for (const pub of state.publications) {
      if (pub.mode !== 'api' || !pub.remote?.id || !pub.accountId) continue;
      const rep = read(path.join(dir(pub.accountId), `video-${path.basename(String(pub.remote.id))}.json`));
      const points = rep?.retention?.points || [];
      const duration = Number(rep?.durationSeconds) || 0;
      if (!points.length || !duration) continue;
      const ins = rep.retention.insights || insightsOf(points, duration);
      if (!ins) continue;
      out.push({ publicationId: pub.id, projectId: pub.projectId || null, videoId: rep.videoId, title: rep.title, publishedAt: rep.publishedAt || null, durationSeconds: duration,
        views: rep.totals?.views || 0, intro: ins.intro, end: ins.end, firstDrop: ins.drops?.[0] || null, fetchedAt: rep.fetchedAt || null });
    }
    return out.sort((a, b) => String(b.publishedAt).localeCompare(String(a.publishedAt))).slice(0, Math.max(1, Math.min(60, limit)));
  }

  /** Apaga os retratos de uma conta (ao desconectar). */
  function forgetAccount(accountId) { try { fs.rmSync(dir(accountId), { recursive: true, force: true }); } catch { /* nada a apagar */ } }

  return { PERIODS, channelPerformance, videoPerformance, retentionFor, openingHistory, forgetAccount, insightsOf };
};
module.exports.insightsOf = insightsOf;
module.exports.PERIODS = PERIODS;
