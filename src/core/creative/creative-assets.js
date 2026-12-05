'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { storage, atomicWriteJsonSync, uid } = require('../storage');
const { mediaService, computeFileSha256 } = require('../media/media-service');
const { projectDir, readJson, sha, fail, validId } = require('./creative-engine');
const fileOf = pid => path.join(projectDir(pid).analysis, 'creative-assets.json');
const fold = s => String(s || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
const PROVIDERS = [
  { id: 'local', available: true, kinds: ['video', 'image', 'audio'], license: 'User supplied; verify per asset' },
  { id: 'pexels', available: Boolean(process.env.PEXELS_API_KEY), keyEnv: 'PEXELS_API_KEY', kinds: ['video', 'image'], terms: 'https://www.pexels.com/api/documentation/', attribution: 'Pexels and photographer credit required by API guidelines', downloadHosts: ['images.pexels.com', 'videos.pexels.com'] },
  { id: 'openverse', available: true, kinds: ['image', 'audio'], terms: 'https://docs.openverse.org/api/', attribution: 'Per-result license/creator/attribution must be checked', downloadHosts: [] },
  { id: 'pixabay', available: false, reason: 'API evaluated; download/cache/redistribution terms require provider-specific implementation', terms: 'https://pixabay.com/api/docs/' },
  { id: 'freesound', available: false, reason: 'OAuth download and per-sound license review required; no uniform commercial license', terms: 'https://freesound.org/docs/api/' },
  { id: 'wikimedia', available: false, reason: 'Per-file license, attribution and opt-out tags require review', terms: 'https://commons.wikimedia.org/wiki/Commons:API' }
];
const searchCache = new Map();
async function getJson(url, headers = {}) {
  const response = await fetch(url, { headers: { 'User-Agent': 'Phanes/1.0 (local media editor)', ...headers }, signal: AbortSignal.timeout(15000), redirect: 'error' });
  if (!response.ok) fail('PROVIDER_ERROR', `Provider returned HTTP ${response.status}`, 502);
  const length = Number(response.headers.get('content-length') || 0);
  if (length > 4 * 1024 * 1024) fail('PROVIDER_LIMIT', 'Provider response too large');
  const reader = response.body.getReader(); let total = 0, parts = [];
  while (true) { const { done, value } = await reader.read(); if (done) break; total += value.length; if (total > 4 * 1024 * 1024) { await reader.cancel(); fail('PROVIDER_LIMIT', 'Provider response too large'); } parts.push(Buffer.from(value)); }
  return JSON.parse(Buffer.concat(parts).toString('utf8'));
}
class CreativeAssets {
  providers() { return { providers: PROVIDERS.map(({ downloadHosts, ...p }) => p), onlineDefault: false, uploads: false, paidGeneration: 'External agent only, with a persisted explicit budget authorization; local completion imports a licensed file.' }; }
  load(pid) { return readJson(fileOf(pid), { version: 1, items: [], generationRequests: [], decisions: [] }); }
  save(pid, data) { atomicWriteJsonSync(fileOf(pid), data); }
  ledger(pid) {
    const data = this.load(pid), timeline = require('../timeline/timeline-engine').timelineEngine.getTimeline(pid);
    const entries = timeline.clips.filter(c => c.mediaName).map(c => ({ clipId: c.id, trackId: c.trackId, mediaName: c.mediaName, timelineStart: c.start, timelineEnd: c.start + c.duration, sourceIn: c.inPoint || 0, sourceOut: (c.inPoint || 0) + c.duration * (c.speed || 1), sha256: data.items.find(a => a.mediaName === c.mediaName)?.sha256 || null, provenance: data.items.find(a => a.mediaName === c.mediaName) || null }));
    const repetitions = [], broll = entries.filter(e => !['a1', 'a2', 'a3'].includes(e.trackId));
    for (let i = 0; i < broll.length; i++) for (let j = i + 1; j < broll.length; j++) {
      const a = broll[i], b = broll[j]; if (!(a.mediaName === b.mediaName || a.sha256 && a.sha256 === b.sha256)) continue;
      const repeatedSeconds = Math.min(a.sourceOut, b.sourceOut) - Math.max(a.sourceIn, b.sourceIn);
      if (repeatedSeconds > .1) repetitions.push({ clipA: a.clipId, clipB: b.clipId, repeatedSeconds: Math.round(repeatedSeconds * 1000) / 1000, judgment: 'Measured source overlap; agent decides whether repetition serves the narrative.' });
    }
    return { revision: timeline.revision, entries, repetitions };
  }
  async search(pid, opts = {}) {
    const provider = opts.provider || 'local';
    if (provider === 'local') {
      const data = this.load(pid), medias = await mediaService.listMedia(pid);
      let items = medias.map(m => ({ ...m, provenance: data.items.find(a => a.mediaName === m.name) || { status: 'unverified', origin: 'project', license: null } }));
      const terms = fold(opts.query).split(/\s+/).filter(Boolean);
      items = items.filter(m => (!opts.kind || m.kind === opts.kind) && terms.every(t => fold(`${m.name} ${m.displayName} ${m.provenance.description || ''} ${(m.provenance.tags || []).join(' ')}`).includes(t)));
      const offset = Math.max(0, +opts.offset || 0), limit = Math.max(1, Math.min(100, +opts.limit || 30));
      return { provider, total: items.length, items: items.slice(offset, offset + limit), nextOffset: offset + limit < items.length ? offset + limit : null, matching: 'Text/tags and technical metadata. Relevance and continuity are decisions for the external agent.' };
    }
    if (opts.allowOnline !== true) fail('ONLINE_NOT_AUTHORIZED', 'Set allowOnline=true for this search. Only the query is sent; recordings are never uploaded.');
    const p = PROVIDERS.find(p => p.id === provider);
    if (!p?.available) fail('PROVIDER_UNAVAILABLE', p?.reason || `Configure ${p?.keyEnv || 'provider'} first`);
    const query = String(opts.query || '').trim().slice(0, 200); if (!query) fail('INVALID_QUERY', 'Search query required');
    const key = JSON.stringify([provider, query, opts.kind]), cached = searchCache.get(key);
    if (cached && Date.now() - cached.at < 10 * 60 * 1000) return { ...cached.data, cached: true };
    let items;
    if (provider === 'pexels') {
      const video = opts.kind !== 'image';
      const data = await getJson(`https://api.pexels.com/v1/${video ? 'videos/search' : 'search'}?query=${encodeURIComponent(query)}&per_page=15`, { Authorization: process.env.PEXELS_API_KEY });
      items = (data.videos || data.photos || []).map(a => ({ id: `pexels-${a.id}`, kind: video ? 'video' : 'image', sourceUrl: a.url, creator: a.user?.name || a.photographer, creatorUrl: a.user?.url || a.photographer_url, license: 'Pexels License', licenseUrl: 'https://www.pexels.com/license/', width: a.width, height: a.height, duration: a.duration, attribution: `Media by ${a.user?.name || a.photographer} on Pexels`, downloadUrl: video ? a.video_files?.filter(f => f.width <= 1920 && f.file_type === 'video/mp4').sort((a, b) => b.width - a.width)[0]?.link : a.src?.large2x, needsRightsReview: true }));
    } else {
      const kind = opts.kind === 'audio' ? 'audio' : 'images';
      const data = await getJson(`https://api.openverse.org/v1/${kind}/?q=${encodeURIComponent(query)}&page_size=15`);
      items = (data.results || []).map(a => ({ id: `openverse-${a.id}`, kind: kind === 'audio' ? 'audio' : 'image', sourceUrl: a.foreign_landing_url, creator: a.creator, creatorUrl: a.creator_url, license: `${a.license}-${a.license_version}`, licenseUrl: a.license_url, attribution: a.attribution, width: a.width, height: a.height, duration: a.duration ? a.duration / 1000 : undefined, downloadUrl: a.url, needsRightsReview: true, importPolicy: 'Download manually from source after reviewing the file license; arbitrary-host downloads are not enabled.' }));
    }
    const result = { provider, query, items, licensing: 'Search results do not authorize redistribution. Inspect source and license before importing.' };
    searchCache.set(key, { at: Date.now(), data: result });
    return result;
  }
  async register(pid, input) {
    const media = (await mediaService.listMedia(pid)).find(m => m.name === input.mediaName);
    if (!media) fail('MEDIA_NOT_FOUND', 'Import the media into this project first');
    const origin = input.origin || 'local';
    if (!['local', 'generated', 'pexels', 'openverse', 'wikimedia', 'freesound', 'pixabay'].includes(origin)) fail('INVALID_ORIGIN', 'Unknown asset origin');
    if (!input.license || !input.rightsConfirmed || (origin !== 'local' && !input.sourceUrl && !input.generationRequestId)) fail('RIGHTS_REQUIRED', 'State license, provenance and rights confirmation before registering an external asset');
    const file = mediaService.resolveMediaFile(pid, media.name), hash = await computeFileSha256(file);
    const data = this.load(pid);
    const duplicate = data.items.find(a => a.sha256 === hash && a.mediaName !== media.name);
    const entry = { id: uid('asset'), mediaName: media.name, sha256: hash, origin, license: String(input.license).slice(0, 300), licenseUrl: String(input.licenseUrl || '').slice(0, 2000), sourceUrl: String(input.sourceUrl || '').slice(0, 2000), creator: String(input.creator || '').slice(0, 300), attribution: String(input.attribution || '').slice(0, 1000), description: String(input.description || '').slice(0, 2000), tags: (input.tags || []).map(String).slice(0, 40), rightsConfirmed: true, registeredAt: new Date().toISOString(), generationRequestId: input.generationRequestId || null, duplicateOf: duplicate?.mediaName || null };
    data.items = data.items.filter(a => a.mediaName !== media.name); data.items.push(entry); this.save(pid, data);
    return { ok: true, asset: entry, duplicate: duplicate?.mediaName || null };
  }
  decision(pid, input) {
    const data = this.load(pid), tl = require('../timeline/timeline-engine').timelineEngine.getTimeline(pid);
    const selected = (input.mediaNames || []).map(n => { const item = data.items.find(a => a.mediaName === n); if (!item) fail('UNREGISTERED_ASSET', `Register provenance for ${n} first`); return item; });
    if (!selected.length || !input.rationale) fail('RATIONALE_REQUIRED', 'Select assets and state their editorial relationship to the subject');
    const repeated = selected.map(a => ({ mediaName: a.mediaName, uses: tl.clips.filter(c => c.mediaName === a.mediaName).map(c => ({ clipId: c.id, start: c.start, duration: c.duration })) })).filter(a => a.uses.length);
    const decision = { id: uid('selection'), mediaNames: selected.map(a => a.mediaName), rationale: String(input.rationale).slice(0, 2000), continuity: String(input.continuity || '').slice(0, 2000), revision: tl.revision, repeated, at: new Date().toISOString() }; data.decisions.push(decision); this.save(pid, data);
    return { ok: true, decision, repetitionWarning: repeated.length > 0 };
  }
  generation(pid, input) {
    if (input.authorized !== true || !(+input.maxCost >= 0) || !input.currency || !input.provider || !input.prompt) fail('COST_AUTHORIZATION_REQUIRED', 'Generation requires an explicit provider, prompt, currency and authorized maximum cost');
    const data = this.load(pid), request = { id: uid('gen'), state: 'pending-external-agent', provider: String(input.provider).slice(0, 80), kind: input.kind, prompt: String(input.prompt).slice(0, 8000), maxCost: +input.maxCost, currency: String(input.currency).slice(0, 8), authorizedAt: new Date().toISOString(), note: 'No external request or charge is made by Phanes. The authorized external agent must enforce this budget and import the result with provenance.' }; data.generationRequests.push(request); this.save(pid, data); return { ok: true, request };
  }
}
module.exports = { creativeAssets: new CreativeAssets() };
