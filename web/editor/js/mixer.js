// Mixer: uma faixa por canal (fader em dB, mudo, solo de escuta e medidor) e o master com pico e loudness.
// O fader é o volume da faixa (updateTrack.volume): a prévia e a exportação usam o mesmo número. O solo é só escuta.
// "Equilibrar" chama o balanceamento de áudio (audio_balance), o mesmo que o agente usa pelo MCP.
import { state, h, on, api, toast, commit, commitSoon, sortedTracks, mediaByName, reloadTimeline, cleanUiErrorMessage, fmtDecimal } from './store.js';
import { icon } from './icons.js';
import { openMenu } from './ui.js';
import { readMeters, isSolo, setSolo, clearSolo, requestRender } from './player.js';

const OPEN_KEY = 'cs-editor-mixer';
let open = (() => { try { return localStorage.getItem(OPEN_KEY) === '1'; } catch { return false; } })();
let host = null, stripsEl = null, masterEl = null, soloBtn = null, onToggleCb = null;
let raf = null, draggingTrack = null;
const holds = new Map(); // id -> { db, at }

export const mixerOpen = () => open;
export function toggleMixer(force) {
  open = typeof force === 'boolean' ? force : !open;
  try { localStorage.setItem(OPEN_KEY, open ? '1' : '0'); } catch {}
  if (host) { host.hidden = !open; if (open) { renderStrips(); startMeters(); } else stopMeters(); }
  onToggleCb?.();
}

/* ── escalas ── */
const toDb = g => (g > 1e-5 ? 20 * Math.log10(g) : -Infinity);
const fromDb = db => (Number.isFinite(db) ? 10 ** (db / 20) : 0);
const MAX_GAIN = 2.5; // limite do volume de faixa no núcleo (≈ +8 dB)
const MAX_DB = toDb(MAX_GAIN);
// curva de console: mais resolução perto do 0 dB
const FADER = [[-Infinity, 0], [-60, 0.03], [-40, 0.14], [-20, 0.36], [-10, 0.55], [-5, 0.66], [0, 0.78], [MAX_DB, 1]];
function dbToPos(db) {
  if (!Number.isFinite(db)) return 0;
  for (let i = 1; i < FADER.length; i++) {
    const [d1, p1] = FADER[i], [d0, p0] = FADER[i - 1];
    if (db <= d1) return Number.isFinite(d0) ? p0 + ((db - d0) / (d1 - d0)) * (p1 - p0) : p1 * Math.max(0, (db + 90) / 30);
  }
  return 1;
}
function posToDb(pos) {
  if (pos <= 0.012) return -Infinity;
  for (let i = 1; i < FADER.length; i++) {
    const [d1, p1] = FADER[i], [d0, p0] = FADER[i - 1];
    if (pos <= p1) return Number.isFinite(d0) ? d0 + ((pos - p0) / (p1 - p0)) * (d1 - d0) : -60;
  }
  return MAX_DB;
}
const meterPos = db => (Number.isFinite(db) ? Math.max(0, Math.min(1, (db + 60) / 66)) : 0);
const fmt = db => (Number.isFinite(db) ? `${db > 0.05 ? '+' : db < -0.05 ? '−' : ''}${fmtDecimal(Math.abs(db), 1)}` : '−∞');

/* ── quais faixas aparecem: as de áudio e as de vídeo que têm som ── */
function audibleTracks() {
  const tl = state.timeline;
  if (!tl) return [];
  return sortedTracks().filter(t => {
    if (t.type === 'audio') return true;
    if (t.type !== 'video' && t.type !== 'overlay') return false;
    return tl.clips.some(c => c.trackId === t.id && c.mediaName && !c.audio?.muted && mediaByName(c.mediaName)?.audio);
  });
}
const SHORT = { 'Vídeo principal': 'Principal', 'Vídeo 2': 'B-roll', 'Sobreposição': 'Sobrepor', 'Áudio / Voz': 'Voz', 'Efeitos sonoros': 'Efeitos' };
const COLOR = t => (t.type === 'audio' ? (t.role === 'music' ? 'var(--c-music)' : 'var(--c-audio)') : 'var(--c-video)');

function fader(track) {
  const thumb = h('i', { class: 'mx-thumb' });
  const fill = h('i', { class: 'mx-rail-fill' });
  const el = h('div', { class: 'mx-fader', tabindex: 0, role: 'slider', 'aria-label': `Volume de ${track.name}`, 'aria-valuemin': -60, 'aria-valuemax': Math.round(MAX_DB) },
    h('i', { class: 'mx-rail' }, fill),
    ...[6, 0, -6, -12, -24, -48].map(d => h('span', { class: `mx-tick${d === 0 ? ' zero' : ''}`, style: { bottom: `${dbToPos(d) * 100}%` } }, d > 0 ? `+${d}` : String(d))),
    thumb);
  const paint = () => {
    const db = toDb(track.volume ?? 1);
    const p = dbToPos(db);
    thumb.style.bottom = `${p * 100}%`;
    fill.style.height = `${p * 100}%`;
    el.setAttribute('aria-valuenow', Number.isFinite(db) ? db.toFixed(1) : '-Infinity');
    el.setAttribute('aria-valuetext', `${fmt(db)} dB`);
    el.closest('.mx-strip')?.querySelector('.mx-val')?.replaceChildren(`${fmt(db)} dB`);
  };
  const set = (gain, { final = false } = {}) => {
    const g = Math.max(0, Math.min(MAX_GAIN, Math.round(gain * 10000) / 10000));
    track.volume = g;
    paint();
    requestRender();
    const op = { type: 'updateTrack', trackId: track.id, volume: g };
    if (final) commit(op, 'Volume da faixa'); else commitSoon(`trk:${track.id}`, op, 'Volume da faixa');
  };
  el.addEventListener('pointerdown', ev => {
    if (ev.button !== 0) return;
    ev.preventDefault();
    el.focus();
    if (ev.altKey) return set(1, { final: true });
    const rect = el.getBoundingClientRect();
    const onThumb = ev.target === thumb;
    const startY = ev.clientY, startPos = dbToPos(toDb(track.volume ?? 1));
    draggingTrack = track.id;
    // no botão: arrasta relativo (Shift = ajuste fino); no trilho: o botão vai até o ponteiro e segue
    const move = e => {
      const pos = onThumb ? startPos - ((e.clientY - startY) / rect.height) * (e.shiftKey ? 0.25 : 1) : 1 - (e.clientY - rect.top) / rect.height;
      let db = posToDb(Math.max(0, Math.min(1, pos)));
      if (Math.abs(db) < 0.4) db = 0; // ímã no 0 dB
      set(fromDb(db));
    };
    if (!onThumb) move(ev);
    const up = () => { draggingTrack = null; window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  });
  el.addEventListener('dblclick', () => set(1, { final: true }));
  el.addEventListener('wheel', ev => {
    ev.preventDefault();
    const db = toDb(track.volume ?? 1);
    const next = (Number.isFinite(db) ? db : -60) + (ev.deltaY < 0 ? 0.5 : -0.5);
    set(fromDb(Math.min(MAX_DB, next <= -60 ? -Infinity : next)));
  }, { passive: false });
  el.addEventListener('keydown', ev => {
    const db = toDb(track.volume ?? 1), base = Number.isFinite(db) ? db : -60;
    const step = ev.shiftKey ? 0.1 : 1;
    if (ev.key === 'ArrowUp' || ev.key === 'ArrowRight') { ev.preventDefault(); ev.stopPropagation(); set(fromDb(Math.min(MAX_DB, base + step))); }
    else if (ev.key === 'ArrowDown' || ev.key === 'ArrowLeft') { ev.preventDefault(); ev.stopPropagation(); set(fromDb(base - step <= -60 ? -Infinity : base - step)); }
    else if (ev.key === '0' || ev.key === 'Home') { ev.preventDefault(); ev.stopPropagation(); set(1, { final: true }); }
  });
  el._paint = paint;
  return el;
}

function valueEditor(track, valEl) {
  valEl.addEventListener('dblclick', () => {
    const db = toDb(track.volume ?? 1);
    const input = h('input', { type: 'text', class: 'mx-val-in', value: Number.isFinite(db) ? fmtDecimal(db, 1) : '-inf', 'aria-label': 'Volume em dB' });
    const done = ok => {
      if (ok) {
        const raw = input.value.trim().replace(',', '.').replace('−', '-');
        const v = /inf/i.test(raw) ? -Infinity : Number.parseFloat(raw);
        if (Number.isFinite(v) || v === -Infinity) {
          track.volume = Math.max(0, Math.min(MAX_GAIN, fromDb(Math.min(MAX_DB, v))));
          requestRender();
          commit({ type: 'updateTrack', trackId: track.id, volume: track.volume }, 'Volume da faixa');
        }
      }
      renderStrips();
    };
    input.addEventListener('keydown', e => { e.stopPropagation(); if (e.key === 'Enter') done(true); else if (e.key === 'Escape') done(false); });
    input.addEventListener('blur', () => done(true));
    valEl.replaceChildren(input);
    input.focus(); input.select();
  });
}

function strip(track) {
  const meterFill = h('i', { class: 'mx-meter-fill' }), meterHold = h('i', { class: 'mx-meter-hold' });
  const upd = patch => commit({ type: 'updateTrack', trackId: track.id, ...patch }, 'Faixa atualizada');
  const val = h('div', { class: 'mx-val', title: 'Duplo clique para digitar o valor' });
  const f = fader(track);
  const el = h('div', { class: `mx-strip${track.muted ? ' is-muted' : ''}${isSolo(track.id) ? ' is-solo' : ''}`, dataset: { track: track.id } },
    h('div', { class: 'mx-name', title: track.name }, h('i', { style: { background: COLOR(track) } }), h('span', {}, SHORT[track.name] || track.name)),
    h('div', { class: 'mx-body' }, h('div', { class: 'mx-meter', dataset: { meter: track.id } }, meterFill, meterHold), f),
    val,
    h('div', { class: 'mx-btns' },
      h('button', { type: 'button', class: `mx-btn m${track.muted ? ' on' : ''}`, title: track.muted ? 'Ativar som da faixa' : 'Silenciar a faixa (vale na exportação)', 'aria-pressed': String(Boolean(track.muted)), onclick: () => upd({ muted: !track.muted }) }, 'M'),
      h('button', { type: 'button', class: `mx-btn s${isSolo(track.id) ? ' on' : ''}`, title: 'Solo: ouvir só esta faixa (só na escuta; não muda a exportação)', 'aria-pressed': String(isSolo(track.id)), onclick: e => { if (!e.ctrlKey && !e.metaKey) for (const t of audibleTracks()) if (t.id !== track.id && isSolo(t.id)) setSolo(t.id, false); setSolo(track.id, !isSolo(track.id)); } }, 'S')));
  el._meter = { fill: meterFill, hold: meterHold };
  queueMicrotask(() => f._paint());
  valueEditor(track, val);
  return el;
}

function masterStrip() {
  const mk = () => ({ fill: h('i', { class: 'mx-meter-fill' }), hold: h('i', { class: 'mx-meter-hold' }) });
  const L = mk(), R = mk();
  const target = Number.isFinite(state.timeline?.settings?.loudnessTarget) ? state.timeline.settings.loudnessTarget : -14;
  const el = h('div', { class: 'mx-master' },
    h('div', { class: 'mx-name' }, h('span', {}, 'Master')),
    h('div', { class: 'mx-body' },
      h('div', { class: 'mx-meter wide' }, L.fill, L.hold), h('div', { class: 'mx-meter wide' }, R.fill, R.hold),
      h('div', { class: 'mx-lufs' },
        h('b', { class: 'mx-lufs-m', title: 'Loudness momentânea (400 ms), K-ponderada' }, '—'),
        h('span', { class: 'mx-unit' }, 'LUFS'),
        h('span', { class: 'mx-lufs-s', title: 'Loudness de curto prazo (3 s)' }, '—'),
        h('span', { class: 'mx-target', title: 'Alvo de loudness da exportação' }, `alvo ${fmt(target)}`),
        h('span', { class: 'mx-peak', title: 'Pico da mixagem (dBFS)' }, '—'))));
  el._meters = { L, R, target };
  return el;
}

function renderStrips() {
  if (!stripsEl || !open) return;
  if (draggingTrack) return;
  const tracks = audibleTracks();
  stripsEl.replaceChildren(...(tracks.length ? tracks.map(strip) : [h('div', { class: 'mx-empty' }, h('span', { html: icon('audio', 18) }), 'Sem som na timeline')]));
  const m = masterStrip();
  masterEl.replaceWith(m);
  masterEl = m;
  updateSoloBtn();
}
function updateSoloBtn() {
  if (!soloBtn) return;
  const any = audibleTracks().some(t => isSolo(t.id));
  soloBtn.hidden = !any;
}

function paintMeter(m, db, key) {
  const now = performance.now();
  const hold = holds.get(key);
  let hDb = hold && now - hold.at < 1200 ? hold.db : -Infinity;
  if (db >= hDb) { hDb = db; holds.set(key, { db, at: now }); }
  m.fill.style.clipPath = `inset(${((1 - meterPos(db)) * 100).toFixed(2)}% 0 0 0)`;
  m.hold.style.bottom = `${meterPos(hDb) * 100}%`;
  m.hold.classList.toggle('hot', hDb > -1);
  m.hold.hidden = !Number.isFinite(hDb);
}

function tick() {
  raf = null;
  if (!open || !host?.isConnected) return;
  if (!document.hidden) {
    const r = readMeters();
    for (const s of stripsEl.querySelectorAll('.mx-strip')) {
      const v = r.tracks.get(s.dataset.track);
      paintMeter(s._meter, r.playing && v ? v.peakDb : -Infinity, s.dataset.track);
    }
    const M = masterEl._meters;
    if (M) {
      const mm = r.master;
      paintMeter(M.L, r.playing && mm ? mm.peakL : -Infinity, '#L');
      paintMeter(M.R, r.playing && mm ? mm.peakR : -Infinity, '#R');
      const mEl = masterEl.querySelector('.mx-lufs-m'), sEl = masterEl.querySelector('.mx-lufs-s'), pEl = masterEl.querySelector('.mx-peak');
      const mom = mm?.momentary ?? -Infinity, st = mm?.shortTerm ?? -Infinity;
      const show = Number.isFinite(mom) && mom > -70 && r.playing;
      mEl.textContent = show ? fmt(mom) : '—';
      sEl.textContent = Number.isFinite(st) && st > -70 && r.playing ? `curto ${fmt(st)}` : 'curto —';
      const diff = Number.isFinite(st) && r.playing ? st - M.target : null;
      mEl.dataset.tone = diff === null ? '' : diff > 2 ? 'hot' : diff < -4 ? 'low' : 'ok';
      const pk = Math.max(mm?.peakL ?? -Infinity, mm?.peakR ?? -Infinity);
      pEl.textContent = r.playing && Number.isFinite(pk) ? `pico ${fmt(pk)}` : 'pico —';
      pEl.classList.toggle('hot', r.playing && pk > -1);
    }
  }
  raf = requestAnimationFrame(tick);
}
function startMeters() { if (!raf) raf = requestAnimationFrame(tick); }
function stopMeters() { if (raf) cancelAnimationFrame(raf); raf = null; }

async function balance(preset, label) {
  if (!state.projectId) return;
  toast(`Equilibrando para ${label}…`);
  try {
    const r = await api(`/projects/${state.projectId}/director/audio_balance`, { json: { preset } });
    await reloadTimeline(true);
    renderStrips();
    const before = r.voiceBefore?.effectiveLufs, after = r.targets?.voiceLufs;
    toast(r.changes ? `Voz ${Number.isFinite(before) ? fmt(before) : '?'} → ${fmt(after)} LUFS · trilha e efeitos acompanharam` : 'O áudio já estava equilibrado');
  } catch (err) { toast(cleanUiErrorMessage(err), true); }
}

export function mountMixer(el, { onToggle } = {}) {
  host = el;
  onToggleCb = onToggle || null;
  stripsEl = h('div', { class: 'mx-strips' });
  masterEl = h('div', { class: 'mx-master' });
  soloBtn = h('button', { type: 'button', class: 'mx-chip', hidden: true, title: 'Tirar todos os solos', onclick: () => { clearSolo(); } }, 'Solo');
  const balanceBtn = h('button', { type: 'button', class: 'mx-chip accent', title: 'Leva a voz ao alvo de loudness do formato e move trilha e efeitos junto (o mesmo que o agente usa)',
    onclick: e => {
      const r = e.currentTarget.getBoundingClientRect();
      openMenu(r.left, r.bottom + 4, [['shorts', 'Shorts e Reels'], ['youtube', 'YouTube'], ['podcast', 'Podcast'], ['cinematic', 'Cinema']].map(([id, label]) => ({ label, action: () => balance(id, label) })));
    } }, 'Equilibrar');
  el.append(
    h('header', { class: 'mx-head' }, h('b', {}, 'Mixer'), h('span', { class: 'sp' }), soloBtn, balanceBtn,
      h('button', { type: 'button', class: 'ib', title: 'Fechar o mixer (Shift+M)', 'aria-label': 'Fechar o mixer', html: icon('x', 13), onclick: () => toggleMixer(false) })),
    h('div', { class: 'mx-desk' }, stripsEl, masterEl));
  el.hidden = !open;
  on('timeline', renderStrips);
  on('medias', renderStrips);
  on('solo', () => { if (!open) return; for (const s of stripsEl.querySelectorAll('.mx-strip')) { const on2 = isSolo(s.dataset.track); s.classList.toggle('is-solo', on2); const b = s.querySelector('.mx-btn.s'); b?.classList.toggle('on', on2); b?.setAttribute('aria-pressed', String(on2)); } updateSoloBtn(); });
  if (open) { renderStrips(); startMeters(); }
}
