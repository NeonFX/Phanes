'use strict';
// Explicit, local-only update of the three reviewed source units. Never npm/npx.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { stripTypeScriptTypes } = require('node:module');
const root = path.resolve(__dirname, '../..');
const hf = path.join(root, 'reposreferences/hyperframes');
const herk = path.join(root, 'reposreferences/herk-edit-kit-main/herk-edit-kit-main');
const out = path.join(root, 'src/vendor/professional');
const hash = b => crypto.createHash('sha256').update(b).digest('hex');
const files = [];
fs.mkdirSync(out, { recursive: true });
function read(base, file) { const bytes = fs.readFileSync(path.join(base, file)); files.push({ upstreamFile: file, sha256: hash(bytes) }); return bytes.toString('utf8'); }
const adapter = read(hf, 'packages/core/src/runtime/adapters/waapi.ts');
const hold = read(hf, 'packages/core/src/runtime/adapters/_holdAnimationAt.ts');
const clean = s => stripTypeScriptTypes(s.replace(/^import .*;\r?\n/gm, '')).replace(/export function /g, 'function ');
fs.writeFileSync(path.join(out, 'hyperframes-waapi.js'), `/* Derived from HyperFrames, Apache-2.0. Copyright HeyGen.
 * Upstream e426ce4eb44517db3f65105f1e05cb7b762cd950. Types/imports removed.
 * Diagnostic hook adapted; the original animation algorithms are preserved.
 * See LICENSE-HYPERFRAMES.txt and manifest.json. */
(() => {
'use strict';
function swallow(label, error) { (window.__creativeAdapterDiagnostics ||= []).push({ label, error: String(error).slice(0, 200) }); }
${clean(hold)}
${clean(adapter)}
window.__creativeWaapi = createWaapiAdapter();
})();
`);
// SVG position and tangent calculation from offset-path-traveler. Only gsap.set
// is replaced by a transform string, so the licensed GSAP runtime isn't needed.
const traveler = read(hf, 'registry/components/offset-path-traveler/offset-path-traveler.html');
let geometry = traveler.slice(traveler.indexOf('            function renderTraveler() {'), traveler.indexOf('            var IN_BASE ='));
if (!geometry.includes('gsap.set(traveler')) throw new Error('Upstream traveler changed; review before updating');
geometry = geometry.replace(/gsap\.set\(traveler, \{[\s\S]*?\}\);/, "traveler.style.transform = 'translate(' + (point.x * scaleX) + 'px,' + (point.y * scaleY) + 'px) translate(-50%,-50%) rotate(' + rotation + 'deg)';");
fs.writeFileSync(path.join(out, 'hyperframes-path-traveler.js'), `/* Adapted from HyperFrames offset-path-traveler, Apache-2.0, HeyGen.
 * Upstream e426ce4eb44517db3f65105f1e05cb7b762cd950. Geometry retained;
 * GSAP pose setter replaced with DOM transform; explicit arguments added. */
window.__creativePathTraveler = function(guide, route, traveler, progress) {
const totalLength = guide.getTotalLength(), VIEWBOX_WIDTH = 1000, VIEWBOX_HEIGHT = 500;
const travel = { progress };
${geometry}
renderTraveler();
};
`);
const silence = read(herk, '.agents/skills/cut-silences/scripts/cut-silences.mjs');
fs.writeFileSync(path.join(out, 'herk-cut-silences.mjs'), silence);
fs.copyFileSync(path.join(hf, 'LICENSE'), path.join(out, 'LICENSE-HYPERFRAMES.txt'));
fs.copyFileSync(path.join(herk, 'LICENSE'), path.join(out, 'LICENSE-HERK.txt'));
fs.copyFileSync(path.join(herk, 'licenses/PIPELINE-USE-PERMISSION.txt'), path.join(out, 'HERK-PIPELINE-PERMISSION.txt'));
const outputs = ['herk-cut-silences.mjs', 'hyperframes-waapi.js', 'hyperframes-path-traveler.js'].map(file => ({ file, sha256: hash(fs.readFileSync(path.join(out, file))) }));
fs.writeFileSync(path.join(out, 'manifest.json'), JSON.stringify({ version: 1, updated: '2026-11-15', sources: [{ repository: 'https://github.com/nateherkai/herk-edit-kit', version: '2.0.0 local snapshot', license: 'MIT + retained pipeline permission' }, { repository: 'https://github.com/heygen-com/hyperframes', commit: 'e426ce4eb44517db3f65105f1e05cb7b762cd950', license: 'Apache-2.0' }], files, outputs, excluded: ['GSAP', 'brand assets', 'example footage', 'Motion Graphics MAX', 'motion3js'] }, null, 2) + '\n');
console.log(JSON.stringify({ vendored: outputs }));
