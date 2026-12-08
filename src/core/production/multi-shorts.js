'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { storage, uid, atomicWriteJsonSync } = require('../storage');
const { timelineEngine } = require('../timeline/timeline-engine');
const { mediaService } = require('../media/media-service');
const { mediaIntelligenceService: intelligence } = require('../vision/media-intelligence-service');
const { renderService } = require('../export/render-service');
const { sceneSemantics } = require('../vision/scene-semantics');
const { editorialPreferences } = require('../direction/editorial-preferences');
const { sentencesOf, createOne, clipsIn, register: registerCut, list: listCuts } = require('./vertical-cuts');
const compositor = require('../../engine/compositor');

const BEGIN_DEPENDENT = /^(?:e|mas|porém|pois|então|isso|esse|essa|porque|portanto|também|aí|ou seja|por isso|sendo que|ao mesmo tempo|de maneira parecida|além disso|nesse caso|dessa forma|com (?:essas|esses|outras|outros|várias|vários)|como eu (?:disse|falei)|and|but|so|this|that|because|also|in other words|in that case|for that reason|as i said)\b/iu;
const END_OPEN = /\?[”"']?$|(?:no próximo|a seguir|next time|after the break|vou explicar|(?:fazer|faço) (?:uma|a) pergunta|vamos ao trecho)\W*$/iu;
const CONTEXTUAL_OPEN = /^(?:(?:ele|ela|eles|elas|he|she|they|ah|hã|hum|né)\b|é,|bom,|pois é|na verdade|no momento\b|eu acho que sim|como assim|tipo assim|não, mas|sim, mas|para quem não sabe disso|fala galera|olá galera|boa noite|bem[\s-]+vindos|com poucas (?:news|notícias|novidades))/iu;
const CONTEXTUAL_END = /(?:\b(?:e aí|aí que|porque|então|enfim|né|isso aí|é isso|ele falou|eu falei|vamos ver|daqui a pouco))\W*$/iu;
const TOPIC_CHANGE = /\b(?:mudando de assunto|passando (?:ao|para o) próximo|(?:já )?vou adiantando (?:aqui|o que)|vamos (?:agora )?para (?:o|a) próxim[oa]|(?:a gente vai|vamos|vou) (?:comentar|falar|mostrar) (?:a seguir|em seguida|daqui a pouco|o que vai acontecer))\b/iu;
const CHANNEL_PROMOTION = /\b(?:inscrev(?:a-se|am-se|er) (?:no|neste|nesse|em nosso) canal|(?:d[êa]|dar(?:em)?|deix(?:a|e|ar|em|arem)) (?:(?:um|o|uma|a) )?(?:like|curtida)|ativ(?:e|ar) (?:o )?sininho|subscribe to (?:the|my|our|this) channel|(?:give|leave|drop) (?:this video |us )?a like)\b/iu;
const SHOW_INTRO = /^(?:fala galera|olá galera|boa noite(?: a todos|,|!)|bem[\s-]+vindos|welcome to the (?:show|podcast))\b/iu;
const LEADING_REACTION = /^(?:(?:cara|mano|meu|pô|porra|caralho|caramba|nossa|olha|wow|man)[,!]\s*)+/iu;
const CONTEXT_REPLY = /^(?:(?:eu )?(?:ainda )?não (?:fui|vi|fiz|joguei|cheguei|sei|lembro)(?: ainda)?|(?:eu )?(?:também|tampouco) não|(?:i )?(?:haven't|didn't)(?: yet)?)(?=$|[.!?,…](?:\s|$))/iu;
const RELATIVE_FRAGMENT = /^que (?!horas?\b|dias?\b|tipos?\b|jeito\b|forma\b|lugares?\b)/iu;
const POINTING_REPLY = /^(?:é|era|foi) (?:isso|aquilo|(?:o|a|os|as) (?:mesm[oa]s?|outr[oa]s?|[uú]ltim[oa]s?))\b/iu;
const PRIOR_REFERENCE = /^inclusive[, ]|\b(?:é|era|foi) (?:o|a|os|as) (?:dele|dela|deles|delas)\b/iu;
const TAG_QUESTION = /(?:,\s*|\b)(?:né|não é|não viu|tá ligado|entendeu|sabe|certo|beleza|right|you know)\s*\?[”"']?$/iu;
const NEW_SUBJECT = /^(?:(?:e|mas|agora|então)[, ]+)?(?:falando (?:em|de)|quanto a|a respeito d[aeo]|(?:tem|teve|houve) (?:mais )?outr[oa]|outro (?:assunto|ponto|caso|exemplo)|(?:essa|esse|aquela|aquele) (?:coisa|história|caso) d[aeo]|eu (?:estava|tava) (?:falando|comentando|dizendo) (?:pra|para|com)|speaking of|as for|another (?:story|case|topic))\b/iu;
const STORY_SETUP = /(?:^|[,;:]\s*)(?:(?:a história|o caso|tudo|aí|agora) )?(?:come[çc](?:a|ou) (?:um|uma|com)|tem (?:mais )?um (?:outro|novo)|here(?:'s| is) (?:another|a new)|it (?:starts|begins) with)\b/iu;
const LIST_SETUP_END = /\b(?:(?:tem|existem|há|são|tenho|vou (?:dar|explicar))\s+(?:mais\s+)?|por\s+)(?:[2-9]|dois|duas|três|quatro|cinco|seis|sete|oito|nove)\s+(?:pontos|passos|modos|dicas|motivos|razões|coisas)(?:\s+important(?:e|es))?\W*$/iu;
const RESULT_SIGNAL = /\b(?:no fim|no final|por isso|com isso|resultado|conclusão|acabou (?:que|assim)|resolveu|funcionou|deu certo|in the end|as a result|that's why)\b/iu;
const REACTION_ONLY = /^(?:(?:é|foi|isso é|isso foi) (?:muito |bem |realmente )?(?:legal|bom|foda|incrível|insano|absurdo)|(?:eu )?(?:gostei|adorei|amei)(?: muito| demais)?|(?:eu )?não consigo parar de pensar(?: nisso| (?:nesse|no) jogo)?|(?:that's|that is|it was) (?:so |really )?(?:good|great|awesome|insane|amazing))\s*(?:[, ]+(?:cara|mano|né|mesmo))?[.!…]*$/iu;
const EVIDENCE = /\b(?:\d+|por exemplo|o motivo|a razão|isso acontece porque|em vez de|só precis[ao]|basta|o suficiente|o equivalente|ou seja|for example|instead of|the reason|you only need|in other words)\b/iu;
const PROMISE_ONLY = /^(?:(?:eles|ele|ela|elas|a gente) (?:fez|fizeram|vai fazer) (?:uma |aquela )coisa (?:aqui|assim)|(?:agora )?(?:vou|vamos) (?:dar uma dica|explicar|mostrar)(?: aí| aqui)?)(?:[,!.…]|$)/iu;
const ATTRIBUTION_END = /\b(?:fez (?:uma )?análise|publicou (?:a |uma )pesquisa|divulgou (?:o|um) levantamento|ran the numbers)[.!…]*$/iu;
const PAYOFF_NEXT = /^(?:só que|mas (?:não precisa|só precis[ao])|o (?:detalhe|motivo|problema) é|a diferença é|por exemplo|pra justamente|para justamente|ativ[ae] tod[oa]s|the (?:difference|catch|reason) is|but you only need|for example)\b/iu;
const GENERIC = new Set('esse essa isso eles elas deles nelas como para pela pelo muito mostra agora vamos quando sobre onde todo tudo então assim podem pode você that this what with there where will would have then they them because about from really which more'.split(' '));
const activeCreates = new Set();
const fail = (code, msg, status = 400) => { throw Object.assign(new Error(msg), { code, statusCode: status }); };
const seconds = x => Math.round(x * 1000) / 1000;
const terms = text => new Set((text.toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) || []).filter(w => !GENERIC.has(w)));
const focusText = text => String(text || '').normalize('NFD').toLowerCase().replace(/\p{M}/gu, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const SPOKEN_FILLER = new Set('ainda agora assim acha achei falou falar entendeu ligado coisa cara mano mesmo gente temos onde disse parece muito tudo toda todos voce caralho porra enfim tipo porque nada starts started just really said talking'.split(' '));
const storyTerms = text => new Set(focusText(text).split(' ')
  .filter(word => word.length >= 4 && !SPOKEN_FILLER.has(word) && !GENERIC.has(word))
  .map(word => word.length >= 5 ? word.replace(/s$/, '') : word));
const combinedTerms = rows => new Set(rows.flatMap(row => [...row.storyTerms]));
const common = (a, b) => [...a].filter(w => b.has(w)).length;
const sameTopic = (a, b) => {
  const shared = common(a, b);
  return shared >= 3 && shared > Math.min(a.size, b.size) * .60;
};
const overlaps = (a, b) => a.start < b.end && a.end > b.start;
const addDays = (ymd, n) => { const d = new Date(`${ymd}T12:00:00`); d.setDate(d.getDate() + n); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

function directory(pid) {
  if (!storage.getProject(pid)) fail('SHORTS_PROJECT', 'Projeto de origem não encontrado.', 404);
  return path.join(storage.projectPaths(pid).analysis, 'multi-shorts');
}

function file(pid, id) {
  if (!/^shorts-[a-f0-9]{12}$/.test(id || '')) fail('SHORTS_PLAN', 'Plano de Shorts inválido.');
  return path.join(directory(pid), `${id}.json`);
}

function save(pid, plan) {
  const destination = file(pid, plan.id);
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  atomicWriteJsonSync(destination, plan);
}

function load(pid, id) {
  try { return JSON.parse(fs.readFileSync(file(pid, id), 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') fail('SHORTS_PLAN', 'Plano de Shorts ausente.', 404); throw error; }
}

async function sourceTimeline(pid, base, mediaName) {
  if (!mediaName) return base;
  const media = (await mediaService.listMedia(pid)).find(item => item.name === mediaName && item.video && !item.isImage);
  if (!media?.duration) fail('SHORTS_MEDIA', 'Escolha um arquivo de vídeo do projeto.');
  const trackId = base.tracks.find(t => t.type === 'video' && t.role === 'main')?.id || 'v1';
  return { ...base, duration: media.duration, markers: [],
    clips: [{ id: 'short-source', type: 'media', mediaKind: 'video', mediaName, trackId, start: 0, inPoint: 0, duration: media.duration, speed: 1 }] };
}

function signalContext(pid, timeline) {
  const visual = new Map();
  const clips = clipsIn(timeline, 0, timeline.duration);
  const annotations = sceneSemantics.decorateMap(pid);
  for (const name of new Set(clips.map(c => c.mediaName))) {
    const raw = sceneSemantics.scenes(pid, { mediaNames: [name] });
    const scenes = raw.map(({ seg, record }) => {
      const item = annotations.get(seg.id);
      const observation = sceneSemantics.fresh(item, record) ? item.observed : null;
      return { start: seg.start, end: seg.end, id: seg.id, text: observation?.summary || seg.description || '',
        quality: seg.quality?.technicalScore,
        events: (seg.audio?.events || []).slice(0, 5) };
    });
    const turns = require('../speech/speaker-turns').speakerTurns.get(pid, name)?.turns || [];
    visual.set(name, { scenes, turns, audio: intelligence.loadRecord(pid, name)?.audio });
  }
  const project = storage.getProject(pid);
  const script = [
    ...(Array.isArray(project.scenes) ? project.scenes.flatMap(s => [s.title, s.name, s.label]) : []),
    ...require('../project/organizer').listScripts({ projectId: pid }).slice(0, 4).flatMap(s => [s.title, s.excerpt])
  ].filter(s => typeof s === 'string').slice(0, 40);
  const retention = require('../direction/retention').retention.projectProfile(pid);
  const prefs = editorialPreferences.digest(pid);
  return { visual, clips, prefs, markers: timeline.markers || [], script, retention };
}

function evaluateWindow(sentences, startIndex, endIndex, target, timeline, context, directionTerms, focus) {
  const rows = sentences.slice(startIndex, endIndex + 1), first = rows[0], last = rows.at(-1);
  const openingLine = first.text.replace(LEADING_REACTION, '');
  const closingLine = last.text.replace(LEADING_REACTION, '');
  if ((!last.closed && !last.acousticClose) || END_OPEN.test(last.text) || /(?:…|\.{3}|[,;:])\s*$/u.test(last.text) ||
    REACTION_ONLY.test(closingLine) || PROMISE_ONLY.test(closingLine) || LIST_SETUP_END.test(closingLine) ||
    (STORY_SETUP.test(closingLine) && !RESULT_SIGNAL.test(closingLine)) ||
    BEGIN_DEPENDENT.test(openingLine) || CONTEXT_REPLY.test(openingLine) || TOPIC_CHANGE.test(openingLine) ||
    (RELATIVE_FRAGMENT.test(openingLine) && !/\?[”"']?$/.test(openingLine)) ||
    SHOW_INTRO.test(openingLine) || openingLine.split(/\s+/).length < 4) return null;
  if (rows.slice(1).some(row => row.topicBreak)) return null;
  const before = sentences[startIndex - 1], after = sentences[endIndex + 1];
  if (after && after.gapBefore <= 1 && (PAYOFF_NEXT.test(after.text) || (ATTRIBUTION_END.test(last.text) && /\d/.test(after.text)))) return null;
  const question = /\?[”"']?$/.test(first.text) && !TAG_QUESTION.test(first.text);
  const leadTerms = combinedTerms(rows.slice(0, 2));
  const closingTerms = combinedTerms(rows.slice(-Math.min(3, rows.length - 1)));
  const anchoredEnding = common(leadTerms, closingTerms) > 0;
  const closingLink = common(last.storyTerms, combinedTerms(rows.slice(0, -1)));
  const resultSignal = RESULT_SIGNAL.test(closingLine);
  const endingAddsDetail = last.storyTerms.size >= 2 && last.storyTerms.size > common(last.storyTerms, first.storyTerms);
  // Uma pausa pode sinalizar fim de frase em transcrições sem pontuação. Exija ligação ou consequência na fala.
  if (!last.closed && (!endingAddsDetail || (!closingLink && !resultSignal))) return null;
  const weakEnd = CONTEXTUAL_END.test(last.text) || !endingAddsDetail || ((!closingLink || !anchoredEnding) && !resultSignal);
  const openingDependence = CONTEXTUAL_OPEN.test(openingLine) || POINTING_REPLY.test(openingLine) || PRIOR_REFERENCE.test(openingLine) || first.storyTerms.size < 2;
  const questionResolved = question && !openingDependence && !weakEnd && common(first.storyTerms, last.storyTerms) > 0;
  const start = Math.max(0, first.start - Math.min(.15, Math.max(0, (first.start - (before?.end || 0)) / 2)));
  const end = Math.min(timeline.duration, last.end + Math.min(.25, Math.max(0, ((after?.start || timeline.duration) - last.end) / 2)));
  const span = { start, end };
  const videos = context.clips.filter(c => c.mediaKind === 'video' && overlaps(span, { start: c.start, end: c.start + c.duration }));
  if (!videos.length) return null;
  let covered = 0, lastVideo = start;
  for (const clip of videos.sort((a, b) => a.start - b.start)) {
    const edge = Math.min(end, clip.start + clip.duration);
    covered += Math.max(0, edge - Math.max(clip.start, lastVideo));
    lastVideo = Math.max(edge, lastVideo);
  }
  if (covered < .75 * (end - start)) return null;
  const opening = terms(first.text), ending = terms(rows.slice(-2).map(row => row.text).join(' '));
  const text = rows.map(s => s.text).join(' ');
  const topic = terms(text);
  const n = last.to - first.from + 1;
  if (topic.size < 5 || n < 14) return null;
  const pause = rows.slice(1).reduce((s, row) => s + Math.max(0, row.gapBefore - 1.05), 0);
  if (pause > (end - start) * .23) return null;
  const markers = context.markers.filter(m => m.time >= start && m.time <= end).map(m => m.label).filter(Boolean).slice(0, 8);
  const scenes = [], speakers = new Set();
  let acousticEvents = 0, quality = [];
  for (const clip of videos) {
    const source = context.visual.get(clip.mediaName);
    const range = { start: compositor.sourceTime(clip, Math.max(0, start - clip.start)), end: compositor.sourceTime(clip, Math.min(clip.duration, end - clip.start)) };
    for (const scene of source.scenes.filter(s => overlaps(s, range))) {
      if (scene.text) scenes.push(scene.text);
      if (Number.isFinite(scene.quality)) quality.push(scene.quality);
      acousticEvents += scene.events.length;
    }
    acousticEvents += (source.audio?.transients || []).filter(e => (e.t ?? e.time) >= range.start && (e.t ?? e.time) <= range.end).length;
    for (const turn of source.turns.filter(t => overlaps(t, range))) speakers.add(`${clip.mediaName}:${turn.speaker}`);
  }
  const connection = common(opening, ending) + rows.slice(1).reduce((sum, row, i) => sum + Number(common(terms(rows[i].text), terms(row.text)) > 0), 0);
  const evidence = rows.slice(1).filter(row => EVIDENCE.test(row.text) && terms(row.text).size >= 3).length;
  const development = endingAddsDetail && (evidence > 0 || closingLink > 0 || resultSignal || (connection >= 2 && rows.length >= 3));
  const uncertainOpening = first.lowConfidence > 0.23;
  const needsEditorialReview = openingDependence || weakEnd || uncertainOpening || !development || !last.closed || (question && !questionResolved);
  const intent = common(terms(`${text} ${markers.join(' ')} ${scenes.join(' ')}`), directionTerms);
  const focusBonus = !focus ? 0 : ` ${first.focusOpening} `.includes(` ${focus} `) ? .86 :
    ` ${focusText(text)} `.includes(` ${focus} `) ? .14 : 0;
  const score = Math.min(.18, (rows.length - 1) * .06) + (development ? .46 : 0) + Math.min(.28, evidence * .14) +
    (questionResolved ? .38 : 0) + Math.min(.42, connection * .14) + Math.min(.28, common(leadTerms, last.storyTerms) * .14) + Math.min(.4, intent * .09) +
    focusBonus + (scenes.length ? .12 : 0) + (markers.length ? .12 : 0) + Math.min(.12, acousticEvents * .025) +
    Math.max(0, .32 - Math.abs(last.end - first.start - target) / target * .5) - pause * .07 -
    (openingDependence ? .40 : 0) - (weakEnd ? .32 : 0) - (question && !questionResolved ? .18 : 0) -
    first.lowConfidence * 1.25 - last.lowConfidence * .6;
  return { ...span, speech: { start: first.start, end: last.end }, title: first.text.slice(0, 88), hook: first.text.slice(0, 200), payoff: last.text.slice(0, 240),
    text: text.slice(0, 1000), topic, score, channelPromotion: CHANNEL_PROMOTION.test(text), words: n, scenes: [...new Set(scenes)].slice(0, 6), speakers: speakers.size,
    quality: quality.length ? Math.min(...quality) : null, markers, acousticEvents, connection, question, questionResolved, openingDependence, weakEnd, uncertainOpening,
    development, needsEditorialReview, acousticClose: !last.closed,
    contextBefore: before?.text.slice(0, 240) || '', contextAfter: after?.text.slice(0, 240) || '' };
}

function candidates(words, timeline, context, args) {
  const rows = sentencesOf(words);
  for (const row of rows) row.storyTerms = storyTerms(row.text);
  const focus = focusText(args.direction).slice(0, 72);
  const occurrence = new Map();
  for (const [index, row] of rows.entries()) {
    for (const word of terms(row.text)) occurrence.set(word, (occurrence.get(word) || 0) + 1);
    const next = rows[index + 1];
    row.acousticClose = next?.gapBefore >= .85;
    row.topicBreak = TOPIC_CHANGE.test(row.text);
    const opening = row.text.replace(LEADING_REACTION, '');
    const topicQuestion = /\?[”"']?$/.test(opening) && !TAG_QUESTION.test(opening) && row.storyTerms.size >= 4;
    if (!row.topicBreak && index > 0 && (NEW_SUBJECT.test(opening) || topicQuestion)) {
      const previousTopic = combinedTerms(rows.slice(Math.max(0, index - 3), index));
      const newTopic = combinedTerms(rows.slice(index, index + 2));
      const links = common(previousTopic, newTopic);
      row.topicBreak = previousTopic.size >= 3 && newTopic.size >= 3 && (topicQuestion ? links === 0 : links < 2);
    }
    const measured = words.slice(row.from, row.to + 1).filter(w => Number.isFinite(w.probability));
    row.lowConfidence = measured.length >= 3 ? measured.filter(w => w.probability < .58).length / measured.length : 0;
    if (focus) {
      const heard = [];
      for (let i = row.from; i < words.length && words[i].start < row.start + 4; i++) heard.push(words[i].text);
      row.focusOpening = focusText(heard.join(' '));
    }
  }
  const min = args.minSeconds ?? 18, max = args.maxSeconds ?? 58;
  if (!(min >= 8 && max <= 180 && max > min)) fail('SHORTS_DURATION', 'Duração mínima de 8 s e máxima de 180 s.');
  const target = Math.min(max, Math.max(min, args.targetSeconds ?? 35));
  const direction = terms([args.direction, context.prefs.goal, context.prefs.style, context.prefs.pace, ...context.script].filter(Boolean).join(' '));
  const scored = [];
  for (let a = 0; a < rows.length; a++) {
    if (a > 0 && (rows[a - 1].end > rows[a].start + .03 || !rows[a - 1].closed && rows[a].gapBefore < .45)) continue;
    for (let b = a + 1; b < rows.length; b++) {
      const d = rows[b].end - rows[a].start;
      if (d > max) break;
      if (d < min) continue;
      const result = evaluateWindow(rows, a, b, target, timeline, context, direction, focus);
      if (result && result.score >= (result.channelPromotion ? .12 : .24) && result.end - result.start <= max) scored.push(result);
    }
  }
  const selected = [], distinct = Math.max(3, Math.ceil(rows.length * .12));
  for (const option of scored.sort((a, b) => Number(a.channelPromotion) - Number(b.channelPromotion) ||
    Number(a.needsEditorialReview) - Number(b.needsEditorialReview) || b.score - a.score || a.start - b.start)) {
    if (selected.length >= (args.count ?? 6)) break;
    option.signature = new Set([...option.topic].filter(word => occurrence.get(word) <= distinct));
    if (selected.some(p => overlaps(p, option) || sameTopic(p.signature, option.signature))) continue;
    selected.push(option);
  }
  selected.forEach((option, i) => { option.rank = i + 1; });
  return selected.sort((a, b) => a.start - b.start).map(({ score, topic, signature, connection, question, questionResolved, quality, openingDependence, weakEnd, uncertainOpening, development, acousticClose, ...r }) => ({
    ...r, id: uid('candidate'), start: seconds(r.start), end: seconds(r.end), duration: seconds(r.end - r.start),
    topics: [...topic].slice(0, 12), reasons: [
      acousticClose ? 'O ponto de saída coincide com uma pausa depois da fala.' : 'Início e desfecho em frases completas.',
      ...(questionResolved ? ['Abre uma pergunta e termina com uma resposta candidata.'] : []),
      ...(connection ? ['Há vocabulário relacionado ao longo do trecho.'] : []),
      ...(r.scenes.length ? ['Há observações visuais disponíveis para revisão.'] : []),
      ...(r.speakers > 1 ? ['Há turnos de diferentes falantes.'] : []),
      ...(r.markers.length ? ['O trecho coincide com marcadores da timeline.'] : [])
    ],
    review: [r.channelPromotion ? 'Inclui pedido de like ou inscrição no canal.' : null,
      openingDependence ? 'A abertura pode depender da conversa anterior.' : null,
      weakEnd ? 'Confira se a última frase conclui a ideia.' : null,
      acousticClose ? 'A pausa sugere um fim, mas a transcrição não marcou o fim da frase.' : null,
      question && !questionResolved ? 'Confira se a pergunta de abertura foi respondida no trecho.' : null,
      uncertainOpening ? 'Confira a transcrição das primeiras palavras no áudio.' : null,
      !development ? 'Confira se o desfecho acrescenta uma explicação, um exemplo ou uma consequência à abertura.' : null,
      !r.scenes.length ? 'Confira o assunto visual e a necessidade de material complementar.' : null,
      quality !== null ? 'Consulte a avaliação técnica das cenas na inteligência de mídia.' : null,
      context.retention?.id ? `Revise o ritmo conforme o perfil editorial ${context.retention.id}.` : null].filter(Boolean)
  }));
}

async function analyze(pid, args) {
  const sequence = storage.projectPaths(pid).sequence;
  const base = timelineEngine.getTimeline(pid);
  const timeline = await sourceTimeline(pid, base, args.mediaName);
  if (args.analyzeMedia) {
    const names = [...new Set(clipsIn(timeline, 0, timeline.duration).map(c => c.mediaName))].slice(0, 8);
    if (!names.length) fail('SHORTS_MEDIA', 'Importe ou selecione um vídeo longo.');
    const analysis = await intelligence.startAnalysis(pid, { mediaNames: names, transcribe: true, localFilesOnly: true,
      whisperModel: require('../lib/desktop-settings').getDesktopSettings().whisperDefaultModel });
    return { analysis, note: 'Acompanhe com media_intelligence status. Após concluir, analise os Shorts.' };
  }
  const words = args.mediaName
    ? intelligence.wordsInRange(pid, args.mediaName, 0, timeline.duration, { confidence: true, boundaries: true }).map(w => ({ ...w, text: w.word }))
    : require('../speech/transcript-editing').words(pid, timeline);
  if (words.length < 20) fail('SHORTS_TRANSCRIPT', 'Há pouca fala transcrita. Use analyzeMedia ou informe trechos com justificativa.');
  const context = signalContext(pid, timeline);
  const found = candidates(words, timeline, context, args);
  return storePlan(pid, timeline, sequence, args, found);
}

/**
 * Só os trechos candidatos de um vídeo do projeto, sem gravar plano: a lista de sugestões de highlight_clips
 * (botão Shorts, card "Shorts de um vídeo"). Mesma régua de analyze: começo e fim em frase, ideia desenvolvida.
 */
async function suggest(pid, args = {}) {
  if (!args.mediaName) fail('SHORTS_MEDIA', 'Escolha um arquivo de vídeo do projeto.');
  const timeline = await sourceTimeline(pid, timelineEngine.getTimeline(pid), args.mediaName);
  const words = intelligence.wordsInRange(pid, args.mediaName, 0, timeline.duration, { confidence: true, boundaries: true }).map(w => ({ ...w, text: w.word }));
  if (words.length < 20) fail('SHORTS_TRANSCRIPT', 'Há pouca fala transcrita.');
  return candidates(words, timeline, signalContext(pid, timeline), args);
}

function storePlan(pid, timeline, sequence, args, found) {
  const media = [...new Set(clipsIn(timeline, 0, timeline.duration).map(c => c.mediaName))];
  const plan = { id: uid('shorts'), sequence, revision: timeline.revision, mediaName: args.mediaName || null, sourceDuration: timeline.duration,
    fingerprints: Object.fromEntries(media.map(name => [name, mediaService.fingerprintOf(pid, name)])), direction: String(args.direction || '').slice(0, 600),
    candidates: found, results: {}, decisions: {}, createdAt: new Date().toISOString() };
  save(pid, plan);
  return present(pid, plan);
}

async function propose(pid, args) {
  const sequence = storage.projectPaths(pid).sequence;
  const base = timelineEngine.getTimeline(pid), timeline = await sourceTimeline(pid, base, args.mediaName);
  if (!args.segments?.length) fail('SHORTS_SEGMENTS', 'Informe trechos e justificativas editoriais.');
  const found = [];
  for (const seg of args.segments) {
    if (!(seg.start >= 0 && seg.end <= timeline.duration && seg.end - seg.start >= 8 && seg.end - seg.start <= 180) || !seg.reason?.trim()) {
      fail('SHORTS_SEGMENTS', 'Cada trecho precisa de limites válidos (8–180 s) e uma justificativa.');
    }
    if (found.some(p => overlaps(p, seg))) fail('SHORTS_OVERLAP', 'Escolha trechos sem sobreposição.');
    if (!clipsIn(timeline, seg.start, seg.end).some(c => c.mediaKind === 'video')) fail('SHORTS_MEDIA', 'Um trecho não contém vídeo.');
    found.push({ id: uid('candidate'), title: String(seg.title || 'Corte vertical').slice(0, 88), start: seg.start, end: seg.end,
      duration: seconds(seg.end - seg.start), hook: String(seg.hook || '').slice(0, 200),
      reasons: [seg.reason.slice(0, 700)], review: seg.review ? [seg.review.slice(0, 500)] : [], author: 'directed' });
  }
  return storePlan(pid, timeline, sequence, args, found);
}

function present(pid, plan) {
  // trecho que já virou Short (por este plano ou por outro) aparece como feito, com o projeto para abrir
  const made = listCuts(pid).cuts.filter(cut => cut.exists && Array.isArray(cut.range));
  return { ...plan, candidates: plan.candidates.map(c => {
    const result = plan.results[c.id];
    const done = !result?.projectId && made.find(cut => Math.abs(cut.range[0] - c.start) < 1 && Math.abs(cut.range[1] - c.end) < 1);
    if (done) c = { ...c, alreadyCut: done.projectId };
    const job = result?.jobId ? renderService.getJob(result.jobId) : null;
    return { ...c, ...result, decision: plan.decisions?.[c.id]?.decision, ...(job ? { export: { id: job.id, status: job.status, progress: job.progress, step: job.step,
      outputName: job.outputName, outputPath: job.outputPath, verified: job.status === 'completed' && Boolean(job.outputPath && fs.existsSync(job.outputPath)),
      error: job.error, outputMeta: job.outputMeta } } : {}) };
  }) };
}

function list(pid, args) {
  if (args.planId) return present(pid, load(pid, args.planId));
  const dir = directory(pid);
  return { plans: fs.existsSync(dir) ? fs.readdirSync(dir).filter(name => /^shorts-[a-f0-9]{12}\.json$/.test(name)).map(name => {
    const p = load(pid, name.slice(0, -5));
    return { id: p.id, createdAt: p.createdAt, mediaName: p.mediaName, count: p.candidates.length };
  }).sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 25) : [] };
}

function selected(plan, args, delegate = false) {
  const available = delegate ? plan.candidates.filter(c => plan.decisions?.[c.id]?.decision !== 'reject') : plan.candidates;
  const ids = args.candidateIds || (delegate && args.delegate === true ? available.map(c => c.id) : []);
  if (!ids.length || ids.some(id => !available.some(c => c.id === id))) fail('SHORTS_SELECTION', 'Selecione os trechos disponíveis ou autorize a seleção delegada.');
  return available.filter(c => ids.includes(c.id));
}

function verifySource(pid, plan, expected) {
  const sequence = storage.projectPaths(pid).sequence;
  const timeline = timelineEngine.getTimeline(pid);
  if (sequence !== (plan.sequence || 'main') || !expected || expected !== plan.revision || timeline.revision !== expected ||
    Object.entries(plan.fingerprints).some(([name, fp]) => mediaService.fingerprintOf(pid, name) !== fp)) {
    fail('SHORTS_STALE', 'A sequência, a revisão ou as fontes mudaram. Abra a sequência original ou gere candidatos novamente.', 409);
  }
  return timeline;
}

function decide(pid, args, who) {
  const plan = load(pid, args.planId);
  const candidates = selected(plan, args);
  verifySource(pid, plan, args.expectedRevision);
  if (!['reject', 'restore'].includes(args.decision)) fail('SHORTS_DECISION', 'Use reject ou restore para os candidatos selecionados.');
  plan.decisions ||= {};
  for (const c of candidates) {
    if (plan.results[c.id]?.projectId || activeCreates.has(`${pid}:${plan.id}`)) fail('SHORTS_DECISION', 'O candidato já está em processamento ou foi gerado.', 409);
    if (args.decision === 'restore') delete plan.decisions[c.id];
    else plan.decisions[c.id] = { decision: 'reject', by: who.client, at: new Date().toISOString() };
  }
  save(pid, plan);
  return present(pid, plan);
}

async function derive(pid, args, who) {
  const plan = load(pid, args.planId);
  const items = selected(plan, args, true);
  const lock = `${pid}:${plan.id}`;
  if (activeCreates.has(lock)) fail('SHORTS_BUSY', 'Este plano já está em processamento.', 409);
  const base = verifySource(pid, plan, args.expectedRevision);
  if (args.captions === true) {
    const blocked = editorialPreferences.captionBlock(pid, 'full', { reason: args.captionReason, userAction: who.transport === 'web' });
    if (blocked) fail(blocked.code, blocked.message, 409);
  }
  activeCreates.add(lock);
  try {
    const timeline = await sourceTimeline(pid, base, plan.mediaName);
    // cartão no Quadro só quando pedido; datas a partir de schedule.start, a cada schedule.everyDays
    const board = args.board === true;
    const sch = args.schedule && typeof args.schedule === 'object' ? args.schedule : null;
    const every = Math.max(1, Math.min(30, Math.round(+sch?.everyDays || 1)));
    let k = 0;
    for (const item of items) {
      if (item.id in plan.results) continue;
      const title = String(args.titles?.[item.id] || '').trim().slice(0, 90) || item.title;
      const due = board && sch && /^\d{4}-\d{2}-\d{2}$/.test(sch.start || '') ? addDays(sch.start, k++ * every) : null;
      verifySource(pid, plan, args.expectedRevision);
      const projectId = 'proj-' + createHash('sha256').update(`${pid}:${plan.id}:${item.id}`).digest('hex').slice(0, 20);
      const origin = { projectId: pid, sequence: plan.sequence || 'main', revision: plan.revision, planId: plan.id, candidateId: item.id, from: item.start, to: item.end,
        mediaName: plan.mediaName, rationale: item.reasons };
      const receipt = path.join(directory(pid), `derive-${projectId}.lock`);
      let fd;
      try { fd = fs.openSync(receipt, 'wx'); }
      catch (error) { if (error.code === 'EEXIST') fail('SHORTS_BUSY', 'Já existe uma geração em andamento para este trecho.', 409); throw error; }
      try {
        if (storage.getProject(projectId)) fail('SHORTS_INTERRUPTED', 'A geração anterior foi interrompida. Abra o projeto parcial para revisar.', 409);
        const output = await createOne(pid, { ...item, title, due }, { projectId, sourceTimeline: timeline, origin, continuous: true, board, audioNormalize: args.audioNormalize,
          captions: args.captions === true, reframe: { content: args.content || 'auto', layout: args.layout || 'auto' } }, who);
        const settings = editorialPreferences.digest(pid);
        editorialPreferences.set(projectId, { captions: settings.captions, goal: settings.goal, pace: settings.pace, style: settings.style,
          intensity: settings.intensity, textPolicy: settings.textPolicy, restrictions: settings.restrictions }, { source: 'user', by: who.client });
        const current = load(pid, plan.id);
        current.results[item.id] = { ...output, status: 'ready' };
        save(pid, current); Object.assign(plan.results, current.results);
        registerCut(pid, output, who);
        require('../project/change-feed').publish(pid, 'creative', { kind: 'short-derived', planId: plan.id, projectId });
      } catch (error) {
        const current = load(pid, plan.id);
        current.results[item.id] = { status: 'failed', error: error.message, projectId: storage.getProject(projectId) ? projectId : undefined };
        save(pid, current); Object.assign(plan.results, current.results);
      } finally {
        fs.closeSync(fd);
        fs.unlinkSync(receipt);
      }
    }
    return present(pid, load(pid, plan.id));
  } finally { activeCreates.delete(lock); }
}

function batch(pid, args, who) {
  const plan = load(pid, args.planId), chosen = selected(plan, args);
  for (const item of chosen) {
    const result = plan.results[item.id];
    if (!result || result.status !== 'ready') continue;
    const job = result.jobId ? renderService.getJob(result.jobId) : null;
    if (args.action === 'shorts-cancel') {
      if (job && ['queued', 'running'].includes(job.status)) renderService.cancelJob(job.id);
    } else if (!job || !['queued', 'running', 'completed'].includes(job.status) || job.status === 'completed' && !fs.existsSync(job.outputPath || '')) {
      try {
        const options = { mode: 'export', resolution: args.resolution || result.exportOptions?.resolution || '1080p',
          fps: args.fps || result.exportOptions?.fps, outputFileName: args.names?.[item.id] || result.exportOptions?.outputFileName,
          client: who.client, transport: who.transport };
        const enqueued = renderService.enqueueRenderJob(result.projectId, options);
        enqueued.completionPromise.catch(() => {});
        Object.assign(result, { jobId: enqueued.job.id, exportOptions: options, exportError: null });
      } catch (error) { result.exportError = error.message; }
    }
  }
  save(pid, plan);
  return present(pid, plan);
}

module.exports = { analyze, propose, decide, derive, batch, list, suggest };
