'use strict';
/**
 * Vendoriza pacotes sonoros CC0 (Kenney) já baixados e extraídos para src/assets/sound-packs.
 *   node scripts/vendor/vendor-sound-packs.js <pasta-com-os-pacotes-extraídos>
 * Cada pacote mantém License.txt original; catalog.json registra id, categoria, duração, uso, licença e origem.
 * O script não baixa nada: o download é manual e explícito (ver docs/historico/CREATIVE_STUDIO_PROFESSIONAL_CAPABILITIES.md).
 */
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const SRC = path.resolve(process.argv[2] || '');
const DEST = path.join(__dirname, '../..', 'src', 'assets', 'sound-packs');
const PACKS = {
  'interface-sounds': { name: 'Kenney Interface Sounds 1.0', url: 'https://kenney.nl/assets/interface-sounds' },
  'impact-sounds': { name: 'Kenney Impact Sounds 1.0', url: 'https://kenney.nl/assets/impact-sounds' },
  'ui-audio': { name: 'Kenney UI Audio 1.0', url: 'https://kenney.nl/assets/ui-audio' },
  'music-jingles': { name: 'Kenney Music Jingles 1.0', url: 'https://kenney.nl/assets/music-jingles' }
};
// prefixo do arquivo → [categoria, intensidade 1–4, uso editorial]
const RULES = [
  [/^click|^mouseclick|^select/, 'click', 1, 'Clique de interface: botão, seleção, cursor que confirma uma ação real na tela.'],
  [/^mouserelease|^tick|^scroll/, 'tick', 1, 'Tique curto: contador que avança, item de lista, rolagem, ponteiro de relógio.'],
  [/^switch|^toggle/, 'click', 1, 'Interruptor/alternância: estado que liga/desliga, comparação A/B, checkbox.'],
  [/^rollover|^glass/, 'tap', 1, 'Toque leve e brilhante: hover, destaque, item que acende.'],
  [/^drop|^pluck/, 'tap', 2, 'Elemento que pousa/assenta na tela (cartão, ícone, número).'],
  [/^open|^maximize/, 'pop', 2, 'Painel/janela que abre, zoom de entrada, elemento que cresce.'],
  [/^close|^minimize|^back/, 'pop', 1, 'Elemento que fecha, encolhe ou sai de cena.'],
  [/^confirmation|^bong/, 'chime', 2, 'Confirmação/acerto: resultado alcançado, check numa lista.'],
  [/^error/, 'ui', 2, 'Erro/negação: X sobre a opção errada, aviso, alerta.'],
  [/^question/, 'ui', 1, 'Dúvida/pergunta que surge na tela.'],
  [/^glitch|^scratch/, 'glitch', 3, 'Glitch/arranhado digital: corte abrupto, interferência, ênfase agressiva (use pouco).'],
  [/^impact(Soft|Generic)/, 'impact', 2, 'Impacto macio: título ou número que assenta.'],
  [/^impactPunch/, 'impact', 4, 'Soco seco: ênfase forte, contraste dramático (no máximo poucos por vídeo).'],
  [/^impact(Bell|Glass|Tin)/, 'impact', 3, 'Impacto com brilho/ressonância: revelação, quebra de expectativa.'],
  [/^impact(Metal|Plate|Mining)/, 'impact', 3, 'Impacto metálico: mecanismo, trava, peça que encaixa.'],
  [/^impact(Wood|Plank)/, 'impact', 2, 'Impacto de madeira: carimbo, objeto físico que cai, bloco que encaixa.'],
  [/^jingles_HIT/, 'jingle', 3, 'Vinheta curta energética: abertura de seção, resultado, virada.'],
  [/^jingles_(PIZZI|STEEL)/, 'jingle', 2, 'Vinheta curta leve/bem-humorada: transição de capítulo, pequena vitória.'],
  [/^jingles_SAX/, 'jingle', 2, 'Vinheta curta com sax: tom descontraído, piada, encerramento leve.'],
  [/^jingles_NES/, 'jingle', 2, 'Vinheta 8-bit: referência a jogos/gameplay, conquista, nível concluído.']
];
const SKIP = /^footstep|^Preview/i;

if (!fs.existsSync(SRC)) { console.error('Informe a pasta com os pacotes extraídos (interface-sounds/, impact-sounds/, ...)'); process.exit(1); }
const probe = f => Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', f]).toString().trim());
const items = [];
for (const [pack, meta] of Object.entries(PACKS)) {
  const root = path.join(SRC, pack);
  if (!fs.existsSync(root)) { console.warn('pacote ausente:', pack); continue; }
  const walk = d => fs.readdirSync(d, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]);
  const files = walk(root);
  const license = files.find(f => /license\.txt$/i.test(f));
  if (!license || !/CC0/.test(fs.readFileSync(license, 'utf8'))) throw new Error(`${pack}: licença CC0 não encontrada`);
  const out = path.join(DEST, `kenney-${pack}`); fs.mkdirSync(out, { recursive: true });
  fs.copyFileSync(license, path.join(out, 'License.txt'));
  for (const f of files.filter(f => /\.ogg$/i.test(f)).sort()) {
    const base = path.basename(f, '.ogg');
    if (SKIP.test(base)) continue;
    const rule = RULES.find(r => r[0].test(base));
    if (!rule) { console.warn('sem regra:', base); continue; }
    fs.copyFileSync(f, path.join(out, `${base}.ogg`));
    const id = `k-${pack.split('-')[0]}-${base.replace(/^jingles_/, 'jingle-').replace(/([a-z])([A-Z])/g, '$1-$2').replace(/_/g, '-').toLowerCase()}`;
    items.push({ id, category: rule[1], intensity: rule[2], duration: Math.round(probe(f) * 1000) / 1000, use: rule[3], pack: `kenney-${pack}`, file: `kenney-${pack}/${base}.ogg`, source: meta.name, sourceUrl: meta.url, license: 'CC0 1.0 (Creative Commons Zero) — Kenney (www.kenney.nl); crédito opcional' });
  }
}
fs.writeFileSync(path.join(DEST, 'catalog.json'), JSON.stringify({ version: 1, generatedBy: 'scripts/vendor/vendor-sound-packs.js', items }, null, 1));
console.log('sons vendorizados:', items.length, Object.entries(items.reduce((a, i) => (a[i.category] = (a[i.category] || 0) + 1, a), {})).map(e => e.join(':')).join(' '));
