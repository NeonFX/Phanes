'use strict';

// Build-time only. Reads pinned checkouts, never executes upstream scripts or copies media.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const ROOT = path.resolve(__dirname, '../..');
const DEST = path.join(ROOT, 'src/assets/creative-catalog');
const hash = s => crypto.createHash('sha256').update(s).digest('hex');
const read = f => fs.readFileSync(f, 'utf8');
const json = f => JSON.parse(read(f));
const walk = dir => fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]);
const commit = dir => execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8', windowsHide: true }).trim();

async function importCatalog(base = path.join(ROOT, '.qa/open-engine/sources')) {
  const { parse } = await import('parse5');
  fs.mkdirSync(path.join(DEST, 'sources'), { recursive: true });
  fs.mkdirSync(path.join(DEST, 'licenses'), { recursive: true });
  const items = [];
  const inspect = (html, metadata = '') => {
    const deps = new Set(), assets = new Set(), slots = [], textSlots = [];
    let timeline = /__timelines|__creativeRender/.test(html), brand = /\b(claude|openai|chatgpt|anthropic|gemini|figma|linear|webflow|stripe|apple|nike|google|youtube|tiktok|spotify|netflix|notion|vercel|supabase|instagram|facebook|microsoft|adobe|airbnb|paypal|perplexity)\b/i.test(metadata);
    function visit(n) {
      const attrs = Object.fromEntries((n.attrs || []).map(a => [a.name, a.value]));
      if (attrs['data-slot']) slots.push(attrs['data-slot']);
      if (n.tagName && !['script', 'style', 'title', 'option'].includes(n.tagName) && n.childNodes?.some(c => c.nodeName === '#text' && c.value.trim()) && !n.childNodes.some(c => c.tagName)) {
        if (attrs.id || attrs['data-slot']) textSlots.push({ name: attrs['data-slot'] || attrs.id, selector: attrs['data-slot'] ? `[data-slot="${attrs['data-slot']}"]` : `[id="${attrs.id}"]`, type: 'text' });
      }
      for (const key of ['src', 'href', 'poster']) if (attrs[key] && !attrs[key].startsWith('data:') && !attrs[key].startsWith('#')) {
        const value = attrs[key];
        if (n.tagName === 'script') { if (!/gsap(?:\.min)?\.js(?:\?|$)|three(?:\.module)?(?:\.min)?\.js(?:\?|$)/i.test(value)) deps.add(value); }
        else if (n.tagName !== 'link' || !/tokens\.css$/.test(value)) assets.add(value);
        if (/\bais[-_/]|ais-logo|automation.society/i.test(value)) brand = true;
      }
      (n.childNodes || []).forEach(visit); if (n.content) visit(n.content);
    }
    visit(parse(html));
    if (/AI Automation Society|@aisociety|ais-logo/i.test(html)) brand = true;
    if (/import\s.*from\s*["'](?!three["'])/.test(html)) deps.add('unresolved-module-import');
    const reason = brand ? 'Excluded brand material' : deps.size ? 'Additional dependencies must be localized and licensed' : assets.size ? 'Assets must be declared, localized and licensed' : !timeline ? 'Snippet requires a host timeline' : 'Adapted source; visual review required';
    return { dependencies: [...deps], requiredAssets: [...assets], textSlots, detectedSlots: [...new Set(slots)], status: brand ? 'blocked-license' : deps.size || assets.size ? 'pending-dependencies' : 'compatible-after-adaptation', reason, hasTimeline: timeline };
  };
  const herk = path.join(base, 'herk');
  const hCommit = commit(herk);
  const registry = json(path.join(herk, 'style-library/registry.json'));
  for (const style of registry.styles) {
    const styleMeta = json(path.join(herk, 'style-library', style.folder, 'style.json'));
    for (const card of style.cards) {
      const html = read(path.join(herk, 'style-library', card.file));
      const checks = inspect(html);
      const sourceFile = `sources/${hash(card.id).slice(0, 24)}.html`;
      // Brand tokens are deliberately NOT copied. Runtime uses our own token stylesheet.
      if (checks.status !== 'blocked-license') fs.writeFileSync(path.join(DEST, sourceFile), html);
      else fs.rmSync(path.join(DEST, sourceFile), { force: true });
      const full = styleMeta.cards.find(c => c.id === card.id) || card;
      items.push({ id: card.id, name: card.id, provider: 'herk', source: 'https://github.com/nateherkai/herk-edit-kit', commit: hCommit, upstreamFile: `style-library/${card.file}`, sourceFile: checks.status === 'blocked-license' ? null : sourceFile, sourceHash: hash(html), license: 'MIT + Pipeline Use Permission', style: style.id, tier: card.tier, purpose: card.purpose, tags: [card.tier, card.purpose, style.id], formats: ['16:9'], width: 1920, height: 1080, duration: card.duration, slots: full.slots || card.slots, draft: true, ...checks });
    }
  }
  const hyper = path.join(base, 'hyperframes');
  const fCommit = commit(hyper);
  for (const file of walk(path.join(hyper, 'registry')).filter(f => path.basename(f) === 'registry-item.json')) {
    const meta = json(file);
    const source = meta.files?.find(f => /\.html$/.test(f.path) && !/demo\.html$/.test(f.path));
    if (!source) continue;
    const sourcePath = path.resolve(path.dirname(file), source.path);
    if (!sourcePath.startsWith(path.dirname(file) + path.sep) || !fs.existsSync(sourcePath)) continue;
    const html = read(sourcePath), checks = inspect(html, `${meta.name} ${meta.title} ${meta.description}`);
    const sourceFile = `sources/${hash(`hyperframes:${meta.name}`).slice(0, 24)}.html`;
    if (checks.status !== 'blocked-license') fs.writeFileSync(path.join(DEST, sourceFile), html);
    else fs.rmSync(path.join(DEST, sourceFile), { force: true });
    items.push({ id: `hyperframes:${meta.name}`, upstreamId: meta.name, name: meta.title || meta.name, description: meta.description || '', provider: 'hyperframes', source: 'https://github.com/heygen-com/hyperframes', commit: fCommit, upstreamFile: path.relative(hyper, sourcePath).replace(/\\/g, '/'), sourceFile: checks.status === 'blocked-license' ? null : sourceFile, sourceHash: hash(html), license: 'Apache-2.0 (code only; media excluded)', style: 'hyperframes', purpose: meta.tags?.[0] || meta.type, tags: meta.tags || [], formats: ['16:9'], width: meta.dimensions?.width || 1920, height: meta.dimensions?.height || 1080, duration: { min: meta.duration || 4, max: meta.duration || 4 }, params: meta.params || [], slots: checks.textSlots, type: meta.type, draft: true, ...checks });
  }
  for (const [src, name] of [[path.join(herk, 'LICENSE'), 'HERK-LICENSE.txt'], [path.join(herk, 'licenses/PIPELINE-USE-PERMISSION.txt'), 'HERK-PIPELINE-PERMISSION.txt'], [path.join(herk, 'THIRD_PARTY_NOTICES.md'), 'HERK-THIRD-PARTY.md'], [path.join(hyper, 'LICENSE'), 'HYPERFRAMES-APACHE-2.0.txt']]) fs.copyFileSync(src, path.join(DEST, 'licenses', name));
  const workflows = fs.readdirSync(path.join(herk, '.agents/skills')).filter(n => fs.existsSync(path.join(herk, '.agents/skills', n, 'SKILL.md'))).map(id => ({ id, source: `https://github.com/nateherkai/herk-edit-kit/blob/${hCommit}/.agents/skills/${id}/SKILL.md`, content: read(path.join(herk, '.agents/skills', id, 'SKILL.md')) }));
  // Documentation is data for external agents, never installed or executed as skills.
  fs.writeFileSync(path.join(DEST, 'workflows.json'), JSON.stringify({ commit: hCommit, workflows }, null, 2));
  const manifest = { version: 1, sources: { herk: hCommit, hyperframes: fCommit }, items };
  fs.writeFileSync(path.join(DEST, 'catalog.json'), JSON.stringify(manifest, null, 2));
  console.log(JSON.stringify({ total: items.length, byProvider: Object.fromEntries(['herk', 'hyperframes'].map(p => [p, items.filter(i => i.provider === p).length])), statuses: items.reduce((o, i) => ({ ...o, [i.status]: (o[i.status] || 0) + 1 }), {}), workflows: workflows.length }, null, 2));
}
if (require.main === module) importCatalog(process.argv[2]).catch(e => { console.error(e); process.exitCode = 1; });
module.exports = { importCatalog };
