'use strict';

const tokenKey = word => word.normalize('NFC').toLowerCase().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
const r3 = value => Math.round(value * 1000) / 1000;

/** Preserve the timings of unchanged words and redistribute only the edited spans. */
function editedWords(caption, text) {
  if (!caption.words?.length) return undefined;
  const next = text.split(/\s+/u);
  const before = caption.words;
  const a = before.map(word => tokenKey(word.w));
  const b = next.map(tokenKey);
  const count = Array.from({ length: a.length + 1 }, () => new Uint8Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) {
    count[i][j] = a[i] && a[i] === b[j] ? 1 + count[i + 1][j + 1] : Math.max(count[i + 1][j], count[i][j + 1]);
  }
  const anchors = [{ i: -1, j: -1 }];
  for (let i = 0, j = 0; i < a.length && j < b.length;) {
    if (a[i] && a[i] === b[j]) anchors.push({ i: i++, j: j++ });
    else if (count[i + 1][j] >= count[i][j + 1]) i++;
    else j++;
  }
  anchors.push({ i: a.length, j: b.length });
  const out = [];
  for (let k = 1; k < anchors.length; k++) {
    const prev = anchors[k - 1], cur = anchors[k];
    const changed = next.slice(prev.j + 1, cur.j);
    const replaced = before.slice(prev.i + 1, cur.i);
    const pausedAt = before[cur.i]?.t ?? caption.duration;
    const start = replaced[0]?.t ?? Math.min(pausedAt, (before[prev.i]?.t || 0) + (before[prev.i]?.d || 0));
    const last = replaced.at(-1);
    const end = Math.max(start, Math.min(pausedAt, last ? last.t + last.d : pausedAt));
    const step = changed.length ? (end - start) / changed.length : 0;
    changed.forEach((w, i) => out.push({ w, t: r3(start + i * step), d: r3(step) }));
    if (cur.j < next.length) out.push({ ...before[cur.i], w: next[cur.j] });
  }
  return out;
}

module.exports = { editedWords };
