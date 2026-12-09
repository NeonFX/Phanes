'use strict';
// Tradução de legendas pelo agente (captions action=translate): o Phanes entrega as legendas e aplica o texto
// que o agente escreveu. Confere a leitura, as três saídas, a recusa de tradução incompleta e que não sobrou
// tradutor embutido nem chamada de rede.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { makeTempDir } = require('./lib/temp-dir');

const OUT = makeTempDir('cs-cap-translate-');
process.env.CREATIVE_STUDIO_STORAGE = path.join(OUT, 'workspace');
process.env.CREATIVE_STUDIO_APPDATA_DIR = path.join(OUT, 'appdata');
process.env.CREATIVE_STUDIO_LEGACY_WORKSPACE = path.join(OUT, 'empty-legacy');
const ROOT = path.resolve(__dirname, '../..');
const { storage, timelineEngine: te } = require(path.join(ROOT, 'src/core'));
const { executeMcpTool } = require(path.join(ROOT, 'src/mcp/tools'));
const surface = require(path.join(ROOT, 'src/mcp/surface'));
const guide = require(path.join(ROOT, 'src/mcp/guide'));

const agent = { clientName: 'agente-teste', transport: 'stdio', scopes: ['read', 'edit'] };
let passed = 0;
const check = async (name, fn) => { await fn(); passed++; console.log(`  ok  ${name}`); };
// pela ferramenta pública, como o agente chama
const captions = (projectId, args) => { const r = surface.resolvePublicCall('captions', { action: 'translate', projectId, ...args }); return executeMcpTool(r.tool, r.args, agent); };
const rejects = async (promise, code) => { await assert.rejects(promise, e => { assert.equal(e.code, code, `${e.code}: ${e.message}`); return true; }); };
const caps = pid => te.getTimeline(pid).clips.filter(c => c.type === 'caption').sort((a, b) => a.start - b.start);

(async () => {
  const pid = storage.createProject({ title: 'Tradução', resolution: '1080p', fps: 30 }).id;
  const SRC = [['Bom dia, pessoal', 0.5, 2], ['Hoje a gente vai quebrar tudo', 2.6, 2.4], ['no bom sentido, claro', 5.1, 0.6]];

  await check('sem legendas: erro claro', async () => {
    await rejects(captions(pid, {}), 'NO_CAPTIONS');
  });

  te.applyOperations(pid, [{ type: 'addCaptions', stylePreset: 'highlight', captions: SRC.map(([text, start, duration]) => ({ text, start, duration })) }], { client: 'web-ui' });
  const ids = caps(pid).map(c => c.id);
  const EN = ['Morning, everyone', "Today we're going all in", 'in a good way, obviously'];
  const tr = texts => texts.map((text, i) => ({ clipId: ids[i], text }));

  await check('leitura: legendas em ordem com clipId, tempo e quanto cabe', async () => {
    const r = await captions(pid, {});
    assert.equal(r.count, 3);
    assert.deepEqual(r.captions.map(c => c.clipId), ids);
    assert.deepEqual(r.captions.map(c => c.text), SRC.map(s => s[0]));
    assert.equal(r.captions[1].comfortChars, Math.round(caps(pid)[1].duration * 17));
    assert.equal(r.tracks.length, 1);
    assert.match(r.next, /topic=traducao/);
  });

  await check('tradução incompleta, vazia, repetida ou com clipId errado: recusa e não muda nada', async () => {
    const rev = te.getTimeline(pid).revision;
    await rejects(captions(pid, { targetLang: 'en', mode: 'replace', translations: tr(EN).slice(0, 2) }), 'TRANSLATIONS_INCOMPLETE');
    await rejects(captions(pid, { targetLang: 'en', mode: 'replace', translations: [...tr(EN).slice(0, 2), { clipId: ids[2], text: '  ' }] }), 'TRANSLATIONS_INCOMPLETE');
    await rejects(captions(pid, { targetLang: 'en', mode: 'replace', translations: [...tr(EN), { clipId: 'nao-existe', text: 'x' }] }), 'TRANSLATIONS_INCOMPLETE');
    await rejects(captions(pid, { targetLang: 'en', mode: 'replace', translations: [...tr(EN), { clipId: ids[0], text: 'de novo' }] }), 'TRANSLATIONS_INCOMPLETE');
    await rejects(captions(pid, { targetLang: 'en', translations: tr(EN) }), 'INVALID_MODE');
    await rejects(captions(pid, { targetLang: 'inglês!', mode: 'replace', translations: tr(EN) }), 'INVALID_TARGET_LANG');
    assert.equal(te.getTimeline(pid).revision, rev);
    assert.deepEqual(caps(pid).map(c => c.text), SRC.map(s => s[0]));
  });

  await check('srt: devolve o arquivo no tempo original e não toca na timeline', async () => {
    const rev = te.getTimeline(pid).revision;
    const r = await captions(pid, { targetLang: 'en', mode: 'srt', translations: tr(EN) });
    assert.equal(r.fileName, 'legendas-en.srt');
    assert.match(r.srt, /00:00:00,500 --> 00:00:02,500\r?\nMorning, everyone/);
    assert.equal((r.srt.match(/-->/g) || []).length, 3);
    assert.equal(te.getTimeline(pid).revision, rev);
  });

  await check('legenda rápida demais é medida e devolvida', async () => {
    const r = await captions(pid, { targetLang: 'en', mode: 'srt', translations: tr(EN) });
    // 24 caracteres em 0,6 s
    assert.deepEqual(r.fastReading.map(f => f.clipId), [ids[2]]);
    assert.ok(r.fastReading[0].charsPerSecond > 20);
    assert.match(r.note, /caracteres por segundo/);
  });

  let newTrackId;
  await check('newTrack: original intacta, faixa nova com o mesmo tempo e estilo, um pouco acima', async () => {
    const r = await captions(pid, { targetLang: 'en-US', mode: 'newTrack', translations: tr(EN) });
    newTrackId = r.trackId;
    assert.equal(r.created, 3);
    const tl = te.getTimeline(pid);
    assert.equal(tl.tracks.find(t => t.id === newTrackId).name, 'Legendas (en-US)');
    const orig = tl.clips.filter(c => c.type === 'caption' && c.trackId !== newTrackId).sort((a, b) => a.start - b.start);
    const made = tl.clips.filter(c => c.trackId === newTrackId).sort((a, b) => a.start - b.start);
    assert.deepEqual(orig.map(c => c.text), SRC.map(s => s[0]));
    assert.deepEqual(made.map(c => c.text), EN);
    assert.deepEqual(made.map(c => [c.start, c.duration]), orig.map(c => [c.start, c.duration]));
    assert.equal(made[0].style.preset, orig[0].style.preset);
    assert.ok(Math.abs(made[0].transform.y - orig[0].transform.y) > 0.05, 'a faixa nova não fica em cima da original');
  });

  await check('duas faixas de legenda: pede a faixa e lista as que existem', async () => {
    await assert.rejects(captions(pid, {}), e => e.code === 'CAPTION_TRACK_REQUIRED' && e.tracks.length === 2);
    const r = await captions(pid, { trackId: newTrackId });
    assert.deepEqual(r.captions.map(c => c.text), EN);
  });

  await check('replace: troca o texto na faixa pedida e Ctrl+Z desfaz', async () => {
    const origTrack = caps(pid).find(c => c.trackId !== newTrackId).trackId;
    const ES = ['Buenas, gente', 'Hoy vamos con todo', 'en el buen sentido'];
    const r = await captions(pid, { trackId: origTrack, targetLang: 'es', mode: 'replace', translations: tr(ES) });
    assert.equal(r.count, 3);
    const now = () => te.getTimeline(pid).clips.filter(c => c.trackId === origTrack).sort((a, b) => a.start - b.start);
    assert.deepEqual(now().map(c => c.text), ES);
    assert.deepEqual(now().map(c => [c.start, c.duration]), SRC.map(s => [s[1], s[2]]));
    assert.deepEqual(te.getTimeline(pid).clips.filter(c => c.trackId === newTrackId).map(c => c.text).sort(), [...EN].sort(), 'a outra faixa não muda');
    te.undo(pid, { client: 'web-ui' });
    assert.deepEqual(now().map(c => c.text), SRC.map(s => s[0]));
  });

  await check('o Phanes não traduz: sem tradutor embutido, sem rede, rota antiga removida', async () => {
    const src = fs.readFileSync(path.join(ROOT, 'src/core/speech/caption-translate.js'), 'utf8');
    assert.ok(!/https?:\/\/|fetch\(|argos|runExecutable|child_process/i.test(src), 'caption-translate.js só lê e aplica');
    const routes = fs.readFileSync(path.join(ROOT, 'src/server/routes/projects.js'), 'utf8');
    assert.ok(!/caption-translate|sub2 === 'translate'/.test(routes));
    const ui = fs.readFileSync(path.join(ROOT, 'web/editor/js/library.js'), 'utf8');
    assert.ok(!/captions\/translate|allowOnline/.test(ui));
  });

  await check('guia do agente: tema traducao existe, cita a ação e pede sentido em vez de literal', async () => {
    const topic = guide.GUIDE_TOPICS.find(t => t.id === 'traducao');
    assert.ok(topic, 'tema traducao');
    for (const must of ['captions action=translate', 'comfortChars', 'fastReading', 'ao pé da letra', 'glossário', 'replace', 'newTrack', 'srt']) assert.ok(topic.body.includes(must), `guia cita ${must}`);
    assert.match(guide.SERVER_INSTRUCTIONS, /traducao/);
    const tool = surface.PUBLIC_TOOL_DEFINITIONS.find(t => t.name === 'captions');
    assert.ok(tool.inputSchema.properties.action.enum.includes('translate'));
    assert.match(tool.description, /translate.*traducao/);
  });

  console.log(`\nverify-caption-translate: ${passed} verificações ok`);
  process.exitCode = 0;
})().catch(err => { console.error(err); process.exitCode = 1; });
