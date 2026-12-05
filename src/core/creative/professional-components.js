'use strict';
const DEFAULTS = {
  duration: 20, eyebrow: 'EDIÇÃO ORIENTADA PELA FALA', title: 'O material muda. A intenção fica.',
  sourceLabel: 'MATERIAL ORIGINAL · preservado', phrase: 'Uma frase ganha espaço para respirar.', removeWord: -1,
  cutLabel: 'CORTE ENTRE FRASES', keepLabels: ['Ideia preservada', 'Continuidade'],
  cues: [0, 4.5, 10, 16], steps: ['Escutar', 'Entender', 'Conectar', 'Revisar'],
  details: ['O sinal carrega a intenção.', 'As palavras revelam a estrutura.', 'O corte aproxima as ideias.', 'A fala continua natural.'],
  palette: { background: '#101923', surface: '#24484e', accent: '#9ef3cb' }
};
const strings = n => ({ type: 'array', items: { type: 'string', minLength: 1, maxLength: n }, minItems: 4, maxItems: 4 });
const item = {
  id: 'studio.signal-to-story', name: 'Signal → Story', provider: 'studio-professional', style: 'persistent-world',
  purpose: 'process', description: 'A persistent audio object becomes text, two connected cuts and a reviewed result. HyperFrames WAAPI + SVG traveler; no GSAP or network.',
  tags: ['diagram', 'flow', 'process', 'transformation', 'narrative', 'waveform'], formats: ['16:9'], duration: { min: 15, max: 30 },
  width: 1920, height: 1080, version: '1.0.0', status: 'compatible', sourceFile: '../creative-runtime/signal-to-story.html',
  source: 'Phanes original + https://github.com/heygen-com/hyperframes', commit: 'e426ce4eb44517db3f65105f1e05cb7b762cd950', license: 'Original scene; Apache-2.0 traveler and WAAPI',
  upstreamFile: 'registry/components/offset-path-traveler/offset-path-traveler.html',
  dependencies: ['hyperframes-waapi', 'hyperframes-path-traveler'],
  editable: ['source', 'title', 'eyebrow', 'phrase', 'cues', 'steps', 'details', 'palette'],
  reason: 'Um objeto persistente passa de sinal a palavras, cortes e revisão. Ajuste as palavras e os instantes ao seu conteúdo; revise o vídeo antes de inserir.',
  slots: [{ name: 'title', label: 'Título', type: 'text', maxChars: 58 }, { name: 'eyebrow', label: 'Sobretítulo', type: 'text', maxChars: 44 }, { name: 'phrase', label: 'Frase ilustrada', type: 'text', maxChars: 100 }],
  restrictions: ['16:9 only qualified', 'Minimum 15 seconds', 'Cues must come from narration anchors', 'Rendered timeline clip exposes source/parameters; individual objects require source editing', 'No claim that arbitrary source audio equals the illustrative waveform'],
  defaults: DEFAULTS,
  parameterSchema: { type: 'object', additionalProperties: false, required: Object.keys(DEFAULTS), properties: {
    duration: { type: 'number', minimum: 15, maximum: 30 }, eyebrow: { type: 'string', maxLength: 44 }, title: { type: 'string', minLength: 1, maxLength: 58 }, sourceLabel: { type: 'string', maxLength: 50 }, phrase: { type: 'string', minLength: 1, maxLength: 100 },
    removeWord: { type: 'integer', minimum: -1, maximum: 30 }, cutLabel: { type: 'string', maxLength: 30 }, keepLabels: { type: 'array', items: { type: 'string', maxLength: 30 }, minItems: 2, maxItems: 2 },
    cues: { type: 'array', items: { type: 'number', minimum: 0, maximum: 30 }, minItems: 4, maxItems: 4 }, steps: strings(22), details: strings(56),
    palette: { type: 'object', additionalProperties: false, required: ['background', 'surface', 'accent'], properties: { background: { type: 'string', maxLength: 9 }, surface: { type: 'string', maxLength: 9 }, accent: { type: 'string', maxLength: 9 } } }
  } }
};
function prepare(input) {
  const parameters = { ...DEFAULTS, ...input.parameters, duration: input.duration ?? input.parameters?.duration ?? DEFAULTS.duration, palette: { ...DEFAULTS.palette, ...input.parameters?.palette } };
  if (!input.parameters?.cues) parameters.cues = DEFAULTS.cues.map(t => t * parameters.duration / DEFAULTS.duration);
  const cues = parameters.cues;
  if (!Array.isArray(cues) || cues.length !== 4 || cues[0] !== 0 || cues.some((t, i) => !Number.isFinite(t) || t < 0 || t > parameters.duration - (i === 3 ? 1.2 : 0) || i && t - cues[i - 1] < (i === 3 ? 2.8 : 1.5))) throw Object.assign(new Error('Four ordered narration cues required, starting at zero, with time to transform and read the conclusion'), { code: 'INVALID_CUES' });
  if (Object.values(parameters.palette).some(c => !/^#[0-9a-f]{6}$/i.test(c))) throw Object.assign(new Error('Use six-digit hexadecimal colors'), { code: 'INVALID_PALETTE' });
  return { ...input, duration: parameters.duration, parameters, parameterSchema: item.parameterSchema, adapter: { id: 'hyperframes-waapi' }, componentVersion: item.version,
    professionalReport: { component: item.id, firstMeaningfulAt: 0, minTextPx: 22, heroFrameShare: 0.62, states: 4, persistentObjects: ['tape', 'wave', 'keep-a', 'keep-b'], transformations: cues, sampleTimes: [0, .2, .6, 1.2, ...cues.slice(1).flatMap(t => [t, t + .4, t + 1.1]), parameters.duration - .2], limitations: ['Geometry values are design metadata; visual quality requires inspection of actual encoded frames.'] } };
}
function qualifications(pid) {
  const path = require('node:path'), { projectDir, readJson } = require('./creative-engine');
  return readJson(path.join(projectDir(pid).analysis, 'component-qualifications.json'), { version: 1, variants: [], policy: 'A qualification applies to the exact source/parameters, resolution, aspect ratio and runtime tested. Other variants still need review.' });
}
function qualify(pid, input) {
  const fs = require('node:fs'), path = require('node:path');
  const { creativeEngine: engine, projectDir, fail, sha, fileHashSync } = require('./creative-engine');
  const { atomicWriteJsonSync } = require('../lib/atomic-fs');
  const spec = engine.ready(pid, input.compositionId);
  if (spec.componentId !== item.id || spec.adapter?.id !== 'hyperframes-waapi') fail('QUALIFICATION_UNSUPPORTED', 'Only the audited no-GSAP professional family is eligible for this qualification path');
  const status = input.status || 'validated';
  if (!['validated', 'production-ready', 'experimental', 'compatible', 'draft'].includes(status)) fail('INVALID_QUALIFICATION_STATUS', 'Unknown qualification status');
  if (!input.notes || !input.reviewer) fail('QUALIFICATION_REVIEW_REQUIRED', 'Describe real legibility, transition and parameter review');
  let delivery = null;
  if (status === 'production-ready') {
    const run = require('../production/skill-execution').skillExecution.get(pid, input.runId);
    const artifact = run.results.verify;
    if (run.status !== 'complete' || !run.results.build.scenes.some(s => s.compositionId === spec.id && s.sourceHash === spec.sourceHash) || !artifact?.output || fileHashSync(artifact.output) !== artifact.outputHash || !input.previewExportVerified || !input.sequenceReview || !input.legibilityReview) fail('PRODUCTION_EVIDENCE_REQUIRED', 'A completed workflow, unchanged MP4, preview/export check, sequence and legibility observations are required');
    delivery = { runId: run.id, outputHash: artifact.outputHash, previewExport: input.previewExportVerified, sequence: input.sequenceReview, legibility: input.legibilityReview };
  }
  const data = qualifications(pid), record = {
    componentId: item.id, componentVersion: item.version, status, sourceHash: spec.sourceHash, parametersHash: sha(JSON.stringify(spec.parameters)), compositionId: spec.id,
    dimensions: [spec.width, spec.height], fpsRate: spec.fpsRate, aspectRatio: `${spec.width}:${spec.height}`, adapter: spec.adapter,
    evidenceId: spec.review.evidenceId, exampleMediaName: spec.review.renderedMediaName, outputHash: spec.review.outputHash,
    editable: item.editable, dependenciesResolved: true, license: item.license, provenance: spec.provenance,
    reviewer: input.reviewer, notes: input.notes, delivery, at: new Date().toISOString()
  };
  data.variants = data.variants.filter(v => v.sourceHash !== spec.sourceHash); data.variants.push(record);
  atomicWriteJsonSync(path.join(projectDir(pid).analysis, 'component-qualifications.json'), data);
  void fs;
  return record;
}
module.exports = { item, prepare, qualifications, qualify };
