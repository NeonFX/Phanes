'use strict';
/**
 * Vendoriza a biblioteca visual CC0 (modelos 3D, personagens animados, ambientes HDRI, ícones) já baixada e
 * extraída para src/assets/visual-library.
 *   node scripts/vendor/vendor-visual-library.js <pasta>
 * <pasta>/x/<slug>/        pacote Kenney extraído (https://kenney.nl/assets/<slug>, licença CC0 no License.txt)
 * <pasta>/hdri/<id>/*.hdr  HDRI 1k do Poly Haven (https://polyhaven.com/a/<id>, todos os assets são CC0)
 * Cada pacote mantém o License.txt original; catalog.json registra id, tipo, tags, animações, licença e origem.
 * Só entram arquivos de dados (.glb, .png, .hdr): nada executável. O script não baixa nada.
 */
const fs = require('node:fs');
const path = require('node:path');
const { createCanvas, loadImage } = require('@napi-rs/canvas');

const SRC = path.resolve(process.argv[2] || '');
const DEST = path.join(__dirname, '../..', 'src', 'assets', 'visual-library');
const CC0 = 'CC0-1.0';
// slug → [nome, categoria, temas (busca em pt/en), filtro de nomes]
const PACKS = {
  'furniture-kit': ['Kenney Furniture Kit 2.0', 'model3d', 'escritório casa móveis office home furniture desk laptop computador tela cadeira sofá planta cozinha'],
  'city-kit-commercial': ['Kenney City Kit (Commercial)', 'model3d', 'cidade prédio loja empresa city building store skyscraper negócio'],
  'car-kit': ['Kenney Car Kit', 'model3d', 'carro veículo entrega caminhão táxi transporte car vehicle truck delivery logística'],
  'food-kit': ['Kenney Food Kit', 'model3d', 'comida alimento restaurante bebida food drink fruit café'],
  'mini-characters-1': ['Kenney Mini Characters', 'character', 'personagem pessoa cliente usuário equipe character person people animado walk idle'],
  'platformer-kit': ['Kenney Platformer Kit', 'model3d', 'moeda baú chave estrela coração bandeira prêmio coin chest key star heart flag reward objetivo', n => !/^(block|platform|character)-|^(spike|trap|saw|ladder|fence|hedge|poles|pipe|conveyor|brick|stones|rocks|grass|mushrooms|flowers|tree|plant)/.test(n)],
  'mini-market': ['Kenney Mini Shop', 'model3d', 'loja mercado caixa carrinho compra venda varejo shop market cart checkout ecommerce'],
  'prototype-kit': ['Kenney Prototype Kit', 'model3d', 'forma básica indicador seta porta botão alvo protótipo shape indicator target door button', n => !/^(floor|wall|stairs|ramp|pipe)/.test(n)]
};
const words = s => String(s).replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[-_]+/g, ' ').replace(/(\D)(\d)/g, '$1 $2').toLowerCase().trim();
const glbInfo = file => { const b = fs.readFileSync(file), n = b.readUInt32LE(12), j = JSON.parse(b.subarray(20, 20 + n).toString('utf8')); return { animations: (j.animations || []).map(a => a.name).filter(Boolean), images: (j.images || []).map(i => i.uri).filter(Boolean), skinned: Boolean((j.skins || []).length) }; };
const find = (dir, name) => { for (const e of fs.readdirSync(dir, { withFileTypes: true })) { const p = path.join(dir, e.name); if (e.isDirectory()) { if (e.name === name) return p; const r = find(p, name); if (r) return r; } } return null; };

async function sheets(packDir, entries, { dark = false, cell = 148, cols = 10, per = 70 } = {}) {
  const out = [];
  for (let s = 0; s * per < entries.length; s++) {
    const part = entries.slice(s * per, (s + 1) * per), rows = Math.ceil(part.length / cols), lh = 30;
    const c = createCanvas(cols * cell, rows * (cell + lh)), x = c.getContext('2d');
    x.fillStyle = dark ? '#20242b' : '#f3f1ec'; x.fillRect(0, 0, c.width, c.height);
    for (let i = 0; i < part.length; i++) {
      const px = (i % cols) * cell, py = Math.floor(i / cols) * (cell + lh);
      if (part[i].preview && fs.existsSync(part[i].preview)) { const img = await loadImage(fs.readFileSync(part[i].preview)), k = Math.min((cell - 12) / img.width, (cell - 12) / img.height); x.drawImage(img, px + (cell - img.width * k) / 2, py + (cell - img.height * k) / 2, img.width * k, img.height * k); }
      x.fillStyle = dark ? '#e8eaee' : '#22252b'; x.font = '600 13px sans-serif'; x.textAlign = 'center'; x.textBaseline = 'middle';
      let label = part[i].name; while (x.measureText(label).width > cell - 8 && label.length > 4) label = label.slice(0, -2); x.fillText(label === part[i].name ? label : `${label}…`, px + cell / 2, py + cell + lh / 2 - 2);
    }
    const name = `sheet-${s + 1}.jpg`; fs.writeFileSync(path.join(packDir, name), c.toBuffer('image/jpeg', 86)); out.push(name);
  }
  return out;
}

async function main() {
  if (!fs.existsSync(path.join(SRC, 'x'))) { console.error('uso: node scripts/vendor/vendor-visual-library.js <pasta com x/ e hdri/>'); process.exit(1); }
  fs.rmSync(DEST, { recursive: true, force: true }); fs.mkdirSync(DEST, { recursive: true });
  const catalog = { version: 1, generatedAt: new Date().toISOString().slice(0, 10), packs: [], items: [] };
  for (const [slug, [name, category, themes, filter]] of Object.entries(PACKS)) {
    const src = path.join(SRC, 'x', slug); if (!fs.existsSync(src)) { console.warn('ausente:', slug); continue; }
    const license = ['License.txt', 'license.txt'].map(f => path.join(src, f)).find(f => fs.existsSync(f));
    if (!license || !/Creative Commons Zero|CC0/i.test(fs.readFileSync(license, 'utf8'))) throw new Error(`${slug}: License.txt sem CC0`);
    const glbDir = find(src, 'GLB format') || find(src, 'GLTF format'), id = `kenney-${slug.replace(/-1$/, '')}`, dest = path.join(DEST, id);
    fs.mkdirSync(dest, { recursive: true }); fs.copyFileSync(license, path.join(dest, 'License.txt'));
    const previews = find(src, 'Previews'), iso = find(src, 'Isometric');
    const entries = [];
    for (const f of fs.readdirSync(glbDir).filter(f => /\.glb$/i.test(f)).sort()) {
      const base = f.replace(/\.glb$/i, ''); if (filter && !filter(base)) continue;
      const info = glbInfo(path.join(glbDir, f));
      for (const uri of info.images) { const from = path.join(glbDir, uri), to = path.join(dest, uri); if (!fs.existsSync(from)) throw new Error(`${slug}/${f}: textura ${uri} ausente`); fs.mkdirSync(path.dirname(to), { recursive: true }); if (!fs.existsSync(to)) fs.copyFileSync(from, to); }
      fs.copyFileSync(path.join(glbDir, f), path.join(dest, f));
      const isChar = category === 'character' && /^character-/.test(base);
      entries.push({ name: base, preview: previews ? path.join(previews, `${base}.png`) : iso ? path.join(iso, `${base}_SE.png`) : null });
      catalog.items.push({ id: `${id}/${base}`, kind: isChar ? 'character' : 'model3d', pack: id, name: words(base), file: `${id}/${f}`, bytes: fs.statSync(path.join(glbDir, f)).size, tags: [...new Set([...words(base).split(' '), ...(isChar ? ['personagem', 'character', 'animado'] : [])])], ...(info.animations.length ? { animations: info.animations } : {}), license: CC0 });
    }
    const sh = await sheets(dest, entries);
    catalog.packs.push({ id, name, kind: category, count: entries.length, themes, license: CC0, licenseFile: `${id}/License.txt`, source: `https://kenney.nl/assets/${slug}`, author: 'Kenney (kenney.nl)', sheets: sh.map(s => `${id}/${s}`) });
    console.log(id, entries.length, 'modelos');
  }
  // ícones (PNG branco 2x: pinte com globalCompositeOperation ou filtros)
  const icons = path.join(SRC, 'x', 'game-icons');
  if (fs.existsSync(icons)) {
    const lic = path.join(icons, 'license.txt'); if (!/CC0/i.test(fs.readFileSync(lic, 'utf8'))) throw new Error('game-icons: licença sem CC0');
    const id = 'kenney-game-icons', dest = path.join(DEST, id), from = path.join(icons, 'PNG', 'White', '2x'); fs.mkdirSync(dest, { recursive: true }); fs.copyFileSync(lic, path.join(dest, 'License.txt'));
    const entries = [];
    for (const f of fs.readdirSync(from).filter(f => /\.png$/i.test(f)).sort()) {
      const base = f.replace(/\.png$/i, ''); if (/^(button|gamepad|joystick|mouse|tablet|massive|multiplayer|singleplayer|dpad|key)/i.test(base)) continue;
      fs.copyFileSync(path.join(from, f), path.join(dest, f)); entries.push({ name: base, preview: path.join(from, f) });
      catalog.items.push({ id: `${id}/${base}`, kind: 'icon', pack: id, name: words(base), file: `${id}/${f}`, bytes: fs.statSync(path.join(from, f)).size, tags: [...new Set([...words(base).split(' '), 'ícone', 'icon'])], license: CC0 });
    }
    const sh = await sheets(dest, entries, { dark: true, cell: 110, cols: 12, per: 120 });
    catalog.packs.push({ id, name: 'Kenney Game Icons', kind: 'icon', count: entries.length, themes: 'ícone seta check erro engrenagem casa estrela troféu play pause icon arrow gear home star trophy', license: CC0, licenseFile: `${id}/License.txt`, source: 'https://kenney.nl/assets/game-icons', author: 'Kenney (kenney.nl)', sheets: sh.map(s => `${id}/${s}`), note: 'PNG branco com alfa (100 px): pinte com a cor da peça.' });
    console.log(id, entries.length, 'ícones');
  }
  // ambientes HDRI (iluminação e reflexos realistas)
  const hdri = path.join(SRC, 'hdri');
  if (fs.existsSync(hdri)) {
    const id = 'polyhaven-hdri', dest = path.join(DEST, id); fs.mkdirSync(dest, { recursive: true });
    fs.writeFileSync(path.join(dest, 'License.txt'), 'HDRIs by Poly Haven (https://polyhaven.com), author Sergej Majboroda.\nLicense: CC0 1.0 Universal (https://creativecommons.org/publicdomain/zero/1.0/) — https://polyhaven.com/license\nFree for personal and commercial use; attribution not required.\n');
    const NAMES = { studio_small_08: ['estúdio suave neutro', 'softbox neutro: produto, aparelho, metal e vidro com reflexo limpo'], brown_photostudio_02: ['estúdio quente', 'estúdio fotográfico de tom quente: reflexos mais contrastados'] };
    let n = 0;
    for (const d of fs.readdirSync(hdri)) for (const f of fs.readdirSync(path.join(hdri, d)).filter(f => /\.hdr$/i.test(f))) {
      const buf = fs.readFileSync(path.join(hdri, d, f)); if (!buf.subarray(0, 10).toString('latin1').startsWith('#?RADIANCE')) throw new Error(`${f}: não é Radiance HDR`);
      fs.writeFileSync(path.join(dest, f), buf); n++;
      catalog.items.push({ id: `${id}/${d}`, kind: 'hdri', pack: id, name: NAMES[d]?.[0] || d, description: NAMES[d]?.[1] || '', file: `${id}/${f}`, bytes: buf.length, tags: ['hdri', 'ambiente', 'iluminação', 'reflexo', 'estúdio', 'environment', 'lighting'], license: CC0, source: `https://polyhaven.com/a/${d}` });
    }
    catalog.packs.push({ id, name: 'Poly Haven HDRIs (1k)', kind: 'hdri', count: n, themes: 'iluminação ambiente reflexo estúdio hdri environment lighting', license: CC0, licenseFile: `${id}/License.txt`, source: 'https://polyhaven.com/hdris', author: 'Poly Haven / Sergej Majboroda', sheets: [] });
    console.log(id, n, 'ambientes');
  }
  fs.writeFileSync(path.join(DEST, 'catalog.json'), JSON.stringify(catalog, null, 1) + '\n');
  const size = d => fs.readdirSync(d, { withFileTypes: true }).reduce((a, e) => a + (e.isDirectory() ? size(path.join(d, e.name)) : fs.statSync(path.join(d, e.name)).size), 0);
  console.log(`catalog.json: ${catalog.items.length} itens em ${catalog.packs.length} pacotes, ${(size(DEST) / 1048576).toFixed(1)} MiB`);
}
main().catch(e => { console.error('FALHOU:', e.message); process.exit(1); });
