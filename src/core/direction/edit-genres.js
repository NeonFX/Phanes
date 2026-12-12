'use strict';

/**
 * Gêneros e níveis de edição — a espinha que impede o Studio de tratar todo vídeo como o mesmo vídeo.
 *
 * Até aqui a auditoria de retenção conhecia três formatos (explicação longa, short, anúncio), todos
 * medidos em duas peças de referência. Um podcast, um tutorial de tela, um documentário ou uma montagem
 * musical eram julgados pela régua da explicação com inserts: "corte todas as pausas", "insert a cada
 * 30 s", "um efeito por beat". Régua errada produz edição errada — e sempre a mesma.
 *
 * Aqui cada GÊNERO declara por que o espectador fica (o mecanismo de retenção muda de gênero para
 * gênero), os alvos, as checagens que não se aplicam, a estrutura, a postura de som e os caminhos de
 * edição. Cada NÍVEL declara a profundidade do tratamento: do corte limpo à peça autoral. O brief do
 * projeto (gênero × nível × abordagem) é lido por retention, sound_design e pelo QA.
 *
 * Nada aqui é estilo imposto: são mecanismos e limites por tipo de vídeo. Os números de gêneros sem
 * peça de referência medida são CONVENÇÕES DE OFÍCIO (pisos tolerantes), marcadas com basis='craft';
 * o agente pode substituí-los com `targets` medidos numa referência do usuário (creative_reference).
 */

const path = require('node:path');
const fs = require('node:fs');

// message é para quem edita (aparece no app); agentHint leva o caminho de ferramenta para o agente
const fail = (code, message, status = 400, agentHint) => { throw Object.assign(new Error(message), { code, status }, agentHint ? { agentHint } : {}); };
const str = (v, n) => v === undefined || v === null ? null : String(v).trim().slice(0, n) || null;
const fold = s => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
const r2 = v => Math.round(v * 100) / 100;

/* ------------------------------------------------------------------ níveis */
const LEVELS = {
  clean: {
    label: 'Corte limpo', rank: 0, density: 0, staticScale: null,
    what: 'Só o essencial: tirar erros, pausas mortas e ruído; nivelar a voz; exportar. Nada entra na tela que não estava na gravação.',
    when: 'O usuário pede algo simples/rápido, o material já se sustenta, ou é a primeira passada antes de decidir o resto.',
    sound: { music: 'optional', sfx: 'optional' },
    skip: ['HOOK_FIRST_VISUAL', 'HOOK_DENSITY', 'HOOK_ON_SCREEN', 'CHAPTER_MARKERS', 'CHAPTER_MAP', 'OPEN_LOOP', 'PACE_OPENING', 'PACE_BODY', 'PACE_FRONT_LOAD', 'STATIC_BASE', 'BASE_RUN', 'INSERT_SHARE', 'INSERT_LONG', 'REFRAME_VARIETY', 'SCENE_CADENCE', 'BEAT_DENSITY', 'WORD_SYNC', 'FOCUS_ZOOM', 'SPEAKER_ID'],
    soften: []
  },
  polished: {
    label: 'Acabado', rank: 1, density: 0.5, staticScale: 1.7,
    what: 'Corte limpo + reenquadramento, identificação e títulos, frases-chave pontuais, trilha discreta e transições motivadas. O material continua sendo a gravação.',
    when: 'Vídeo do dia a dia de um canal: precisa parecer cuidado sem virar produção.',
    sound: { music: 'genre', sfx: 'optional' },
    skip: ['PACE_FRONT_LOAD', 'BASE_RUN', 'INSERT_SHARE', 'BEAT_DENSITY', 'OPEN_LOOP'],
    soften: ['CHAPTER_MARKERS', 'HOOK_DENSITY', 'PACE_OPENING', 'PACE_BODY']
  },
  produced: {
    label: 'Produzido', rank: 2, density: 1, staticScale: 1,
    what: 'Acabado + inserts, B-roll e gráficos que MOSTRAM o que é dito, mapa de capítulos quando há lista, sound design por beat.',
    when: 'Padrão quando o usuário não diz a profundidade: peça de canal profissional.',
    sound: { music: 'required', sfx: 'required' },
    skip: [], soften: []
  },
  showcase: {
    label: 'Autoral', rank: 3, density: 1.15, staticScale: 1,
    what: 'Produzido + composições originais 2D/3D, mundo visual persistente, transições que carregam objetos e gramática sonora completa. O teto do Studio.',
    when: 'Peça de vitrine, lançamento, anúncio, abertura de canal — quando o visual é parte do argumento.',
    sound: { music: 'required', sfx: 'required' },
    skip: [], soften: []
  }
};
const LEVEL_IDS = Object.keys(LEVELS);
const LEVEL_ALIASES = { simple: 'clean', simples: 'clean', basico: 'clean', basic: 'clean', limpo: 'clean', rapido: 'clean', acabado: 'polished', medio: 'polished', standard: 'polished', padrao: 'produced', produzido: 'produced', completo: 'produced', full: 'produced', autoral: 'showcase', premium: 'showcase', complexo: 'showcase', complex: 'showcase', maximo: 'showcase' };
const levelKey = l => LEVELS[l] ? l : LEVEL_ALIASES[fold(l)] || null;

/* ------------------------------------------------------------------ caminhos por família de material */
const FAMILY_STEPS = {
  presenter: {
    clean: ['media_analyze_project (transcrição e índice)', 'editorial_director rough-cut ou speech_find_edit_candidates: pausas, retomadas e hesitações, sempre em palavra inteira', 'audio_balance (voz nivelada)', 'retention audit → render_export → qa_analyze_export'],
    polished: ['retention reframe (punch-in alternado nos cortes)', 'identificação e título: graphics_add lower-third ou timeline_add_text', 'presenter_fx effect=keyword nas 2–4 frases de contraste', 'trilha discreta: sound_design apply music=auto, efeitos só nas transições'],
    produced: ['editorial_director analyze → plan → build → apply (inserts por significado; mapa quando há lista)', 'evidência real onde a fala cita algo que existe (B-roll, captura em moldura)', 'sound_design apply no mode do gênero → audio_balance → sound_design audit'],
    showcase: ['creative_direction plan (brief e beats) antes de construir', 'creative_composition mode=code / creative_world nos inserts centrais (kit, palco 3D, técnicas)', 'presenter_fx com profundidade (text-behind, depth-orbit) onde a ideia pedir', 'creative_review nos trechos fracos; action=look a cada edição']
  },
  screen: {
    clean: ['media_analyze_project', 'cortar esperas, erros e carregamentos; timeline_set_speed 4–8× na espera inevitável', 'audio_balance', 'retention audit → render_export → qa_analyze_export'],
    polished: ['aproximar na região citada a cada ação (cameraMove focus ou keyframes de scale): tela inteira não se lê no celular', 'marcador de passo (timeline_add_text / graphics_add) quando a fala numera', 'trilha discreta opcional'],
    produced: ['media_semantics / creative_review regions: região, ação e consequência legível', 'destaque no elemento clicado e atalho de teclado na tela', 'mapa de passos na abertura e a cada etapa (editorial_director plan cria o roadmap)', 'sound_design apply mode=explainer (clique/whoosh nos zooms) → audio_balance'],
    showcase: ['abertura fria com o resultado final pronto', 'composição que reconstrói o conceito por trás do passo (creative_composition)', 'captura real em moldura de dispositivo/3D (deviceFrame, creative/stage)']
  },
  conversation: {
    clean: ['media_analyze_project', 'tirar falsos começos, tosses e trechos mortos SEM cortar a respiração da conversa', 'audio_balance (vozes no mesmo nível)', 'retention audit → render_export → qa_analyze_export'],
    polished: ['abertura fria: o melhor trecho de 10–20 s antes de qualquer vinheta', 'identificação de quem fala (lower-third) na primeira fala de cada pessoa', 'speakers action=detect (quem fala e quando, rosto de cada voz) → action=frame: individual nas falas longas, aberto nas trocas rápidas; reações à mão', 'trilha só na abertura e no fecho'],
    produced: ['capítulos por assunto: timeline_add_marker + cartão curto', 'frase de destaque na tela nas 1–2 melhores falas de cada bloco (presenter_fx keyword)', 'B-roll/evidência quando citam algo que existe', 'cortes verticais derivados (gênero podcast-clip)'],
    showcase: ['pacote gráfico próprio: abertura, cartões de capítulo, citações (creative_composition)', 'inserts que explicam o conceito citado na conversa']
  },
  footage: {
    clean: ['media_get_overview + media_get_storyboard: escolher os melhores trechos', 'montar na ordem da história; cortar no movimento', 'trilha + audio_balance (som direto onde ele importa)', 'retention audit → render_export → qa_analyze_export'],
    polished: ['montage action=build: cortes na batida da música', 'título, local ou data (timeline_add_text)', 'uma correção de cor para todo o material (timeline_set_compositing)', 'J/L cuts: o som do próximo plano entra antes da imagem'],
    produced: ['estrutura em atos (retention blueprint) com respiro entre os blocos', 'speed ramp no movimento (timeline_set_speed_ramp) e freeze no auge', 'ambiente e transições: sound_design apply mode=cinematic', 'narração ou letreiros que amarram a história'],
    showcase: ['títulos e mapas autorais (creative_composition)', 'transições que carregam objeto/movimento de um plano ao outro', 'look completo (grão, vinheta, grade) coerente do começo ao fim']
  },
  motion: {
    clean: [], polished: [],
    produced: ['retention blueprint → roteiro → retention script-check', 'voice_narration (ou trilha) → align', 'creative_direction plan → creative_composition (action=look a cada edição)', 'events → sound_design apply → audio_balance → sound_design audit', 'retention audit + visual → render_export → qa_analyze_export'],
    showcase: ['mundo visual persistente (creative_world): objetos que evoluem em vez de slides', '3D quando a coisa é um objeto (creative/stage, modelos CC0)', 'transições motivadas entre todas as cenas']
  }
};

/* ------------------------------------------------------------------ gêneros */
// beats: [id, início, fim (frações da duração), rótulo, o que dizer, o que mostrar, som]
const G = (o) => ({ basis: 'craft', minLevel: 'clean', defaultLevel: 'produced', speech: 'required', targets: {}, skip: [], soften: [], extra: {}, captions: 'free', ...o });
const GENRES = {
  explainer: G({
    label: 'Explicação longa com apresentador e inserts', base: 'longform', family: 'presenter', basis: 'measured',
    when: 'Vídeo de YouTube de 4–40 min em que uma pessoa explica um assunto (lista, método, análise).',
    staysFor: 'Promessa concreta no começo, mapa do conteúdo que volta a cada capítulo, e a explicação VISTA em inserts enquanto é dita.',
    words: ['explicacao', 'explicativo', 'explainer', 'youtube', 'video longo', 'estrategias', 'passos', 'aula no youtube'],
    sound: { mode: 'explainer', music: 'bed', sfx: 'inserts' }, direction: 'dynamic', profiles: ['explainer-premium', 'youtube-dynamic'],
    moves: ['abertura fria de 2–3 s com a prova antes do rosto', 'mapa de capítulos como UM objeto que volta com o item atual aceso', 'frase-chave sobre o apresentador escurecido nos contrastes', 'promessa plantada cedo e paga na última frase'],
    avoid: ['saudação e "nesse vídeo eu vou"', 'insert que só repete a fala em texto', 'o mesmo tratamento em todo capítulo'],
    approaches: [['mapa', 'Lista numerada com mapa persistente (o espectador sabe quanto falta)'], ['investigacao', 'Uma pergunta aberta no começo, evidências reais em sequência, resposta no fim'], ['quadro-branco', 'Um único desenho que cresce do começo ao fim, o apresentador volta entre os estados']]
  }),
  'motion-ad': G({
    label: 'Anúncio ou peça motion com locução', base: 'ad', family: 'motion', basis: 'measured', minLevel: 'produced', defaultLevel: 'showcase',
    when: 'Peça de 15–60 s feita de composições, com locução: anúncio, lançamento de recurso, vídeo de produto digital.',
    staysFor: 'A prova na tela em menos de 1 s, uma cena por oração, objetos que se transformam, e um som por beat.',
    words: ['anuncio', 'ad', 'motion', 'comercial', 'propaganda', 'promo'],
    sound: { mode: 'ad', music: 'bed', sfx: 'per-beat' }, direction: 'motion', profiles: ['shorts-vertical', 'youtube-dynamic'],
    moves: ['legenda cinética de uma linha no tempo da locução', 'número que cresce e assenta', 'callback: uma cena anterior volta dentro de uma moldura', 'último quadro compatível com o primeiro (loop)'],
    avoid: ['cena parada por mais de ~2 s', 'afirmar número não medido', 'trocar de paleta no meio'],
    approaches: [['prova-primeiro', 'Abre no resultado e volta para explicar como'], ['problema-solucao', 'Dor em 3 s, objeção derrubada, solução em passos'], ['demonstracao', 'A própria interface/objeto faz a peça: cursor, clique, resultado']]
  }),
  'motion-piece': G({
    label: 'Peça motion sem locução (texto, desenho e movimento)', base: 'ad', family: 'motion', speech: 'none', minLevel: 'produced', defaultLevel: 'produced', captions: 'none',
    when: 'Peça de 5–60 s feita só de composições, sem gravação e sem voz: explicação curta, dado, convite, abertura, título, anúncio mudo.',
    staysFor: 'Uma ideia desenhada que se transforma do começo ao fim: cada trecho muda alguma coisa que importa, e o quadro final contém a ideia inteira.',
    words: ['motion graphics', 'motion design', 'animacao', 'peca animada', 'infografico', 'sem locucao', 'sem narracao', 'sem voz', 'so texto', 'vinheta animada', 'convite animado', 'title card'],
    targets: { hook: { firstVisualMax: 1, minEvents: 2 }, pace: { openingPerMin: 30, bodyPerMin: 20, maxStaticBase: 3 }, scenes: { medianMax: 5, max: 12 } },
    skip: ['HOOK_SPEECH_START', 'HOOK_OPENER', 'HOOK_PROMISE', 'CTA', 'CTA_SHORT', 'DEAD_TAIL', 'SPEECH_PACE', 'DEAD_AIR', 'OPEN_LOOP_UNPAID', 'WORD_SYNC'],
    sound: { mode: 'motion', music: 'bed', sfx: 'per-beat' }, direction: 'motion', profiles: ['shorts-vertical', 'youtube-dynamic'],
    moves: ['studio action=guide topic=peca e topic=desenho antes do código', 'um objeto desenhado atravessa a peça e vira o seguinte', 'o texto fica o tempo de leitura e o herói ocupa o quadro', 'transição com causa visível, que cobre o quadro inteiro', 'som nos movimentos visíveis (sound_design), salvo pedido de peça muda'],
    avoid: ['cartões e pílulas de interface no lugar de desenho', 'trecho de mais de ~1 s sem nada mudar', 'texto de apoio miúdo', 'afirmar número que a fonte não deu'],
    approaches: [['objeto-que-vira', 'Um objeto central se transforma a cada ato e carrega a ideia'], ['tipografia', 'As palavras são o desenho: escala, máscara e ritmo por palavra'], ['dado-em-cena', 'O número vira coisa: barra que é estrada, moeda que empilha, área que enche']]
  }),
  short: G({
    label: 'Short vertical com apresentador', base: 'short', family: 'presenter', defaultLevel: 'produced', captions: 'selective',
    when: 'Vídeo vertical de até ~90 s com uma pessoa falando para a câmera.',
    staysFor: 'A frase mais forte no primeiro segundo e uma mudança de imagem a cada frase até o fecho, que emenda no começo.',
    words: ['short', 'shorts', 'reels', 'tiktok', 'vertical'],
    sound: { mode: 'short', music: 'bed', sfx: 'per-beat' }, direction: 'dynamic', profiles: ['shorts-vertical'],
    moves: ['gancho em texto grande em até 1 s', 'reenquadrar a cada frase', 'marcador numerado por ponto', 'fecho que emenda na primeira frase'],
    avoid: ['transcrição inteira como legenda sem pedido', 'cauda muda', 'três estilos de texto diferentes'],
    approaches: [['lista-rapida', 'Dois a quatro pontos numerados, um plano por ponto'], ['historia', 'Uma situação contada em ordem, virada no terço final'], ['erro-comum', 'Abre no erro, mostra a consequência, entrega o certo']]
  }),
  tutorial: G({
    label: 'Tutorial / demonstração de software (gravação de tela)', base: 'longform', family: 'screen',
    when: 'A tela é o conteúdo: passo a passo de ferramenta, código, configuração, edição.',
    staysFor: 'O resultado final mostrado antes do primeiro passo, progresso visível (passo N de M) e cada ação LEGÍVEL: o espectador consegue repetir.',
    words: ['tutorial', 'passo a passo', 'gravacao de tela', 'screencast', 'como fazer', 'how to', 'demo de software', 'walkthrough', 'configurar'],
    targets: { hook: { firstVisualMax: 6, minEvents: 2, promiseWithin: 25 }, pace: { openingPerMin: 8, bodyPerMin: 4, frontLoad: 1, maxStaticBase: 22, insertStill: 8 }, speech: { wpm: [120, 210], maxPause: 1.6, pausesPerMin: 4 } },
    skip: ['REFRAME_VARIETY', 'INSERT_SHARE', 'BASE_RUN', 'PACE_FRONT_LOAD', 'OPEN_LOOP'], extra: { focusZoom: 1.2 },
    sound: { mode: 'explainer', music: 'light', sfx: 'transitions' }, direction: 'natural', profiles: ['explainer-premium'],
    moves: ['abrir com o resultado pronto ("é isso que você vai ter")', 'zoom na região citada e volta ao contexto', 'acelerar espera (instalação, render) em vez de cortar o processo', 'pausa da fala = tempo de leitura da interface, não corte automático'],
    avoid: ['tela inteira o tempo todo', 'pular um passo que o espectador precisa ver', 'efeito sonoro em cada clique'],
    approaches: [['receita', 'Rápido e numerado: cada passo é um plano com zoom, sem rosto'], ['ao-lado', 'Calmo e narrado: a pessoa explica o porquê, zooms suaves'], ['conserto', 'Começa no erro/resultado ruim e corrige ao vivo']]
  }),
  'course-lesson': G({
    label: 'Aula / lição de curso', base: 'longform', family: 'presenter', defaultLevel: 'polished',
    when: 'Aula gravada com professor (com ou sem slides): quem assiste escolheu aprender e vai até o fim se conseguir acompanhar.',
    staysFor: 'Objetivo da aula em uma frase, uma ideia por bloco com exemplo, e recapitulação — clareza vale mais que ritmo.',
    words: ['aula', 'curso', 'licao', 'lesson', 'course', 'treinamento', 'modulo', 'workshop'],
    targets: { hook: { speechStartMax: 1.5, firstVisualMax: 8, minEvents: 2, promiseWithin: 40, onScreenWithin: 12 }, pace: { openingPerMin: 6, bodyPerMin: 3, frontLoad: 1, maxStaticBase: 45, maxBaseRun: 150 }, speech: { wpm: [115, 200], maxPause: 1.4, pausesPerMin: 4 }, cta: { lastShare: 0.2, maxTail: 6 }, reframeShare: 0.15 },
    skip: ['HOOK_OPENER', 'PACE_FRONT_LOAD', 'OPEN_LOOP', 'CTA_EARLY'], soften: ['HOOK_PROMISE', 'INSERT_SHARE'],
    sound: { mode: 'natural', music: 'light', sfx: 'sparse' }, direction: 'natural', profiles: ['explainer-premium'],
    moves: ['cartão do objetivo da aula nos primeiros 15 s', 'termo novo escrito na tela na hora em que é dito', 'slide/esquema em tela cheia quando o professor aponta para ele', 'recapitulação em lista no fim'],
    avoid: ['cortar a pausa em que o aluno pensa', 'música competindo com a explicação', 'ritmo de short'],
    approaches: [['slides', 'Professor em quadro menor e o slide como plano principal'], ['quadro', 'Esquema que se desenha junto com a fala'], ['pratica', 'Explica 20%, demonstra 80% na tela']]
  }),
  podcast: G({
    label: 'Podcast / entrevista longa (duas ou mais pessoas)', base: 'longform', family: 'conversation', defaultLevel: 'polished',
    when: 'Conversa gravada de 15 min a horas. O conteúdo é a conversa; a edição não pode aparecer mais que ela.',
    staysFor: 'Um trecho forte antes de tudo (abertura fria), capítulos por assunto, e a conversa respirando — reação e silêncio também são conteúdo.',
    words: ['podcast', 'entrevista', 'interview', 'bate papo', 'conversa', 'mesa', 'videocast'],
    targets: { hook: { speechStartMax: 1.2, firstVisualMax: 20, window: 30, minEvents: 2, promiseWithin: 30, onScreenWithin: 20 }, pace: { openingPerMin: 4, bodyPerMin: 1.5, frontLoad: 1, maxStaticBase: 75, maxBaseRun: 600, minFramingHold: 4 }, speech: { wpm: [110, 230], maxPause: 1.8, pausesPerMin: 6 }, cta: { lastShare: 0.1, maxTail: 8 }, reframeShare: 0 },
    skip: ['INSERT_SHARE', 'BASE_RUN', 'PACE_FRONT_LOAD', 'REFRAME_VARIETY', 'CTA_EARLY', 'HOOK_PROMISE'], soften: ['HOOK_OPENER', 'STATIC_BASE'], extra: { speakerId: true },
    sound: { mode: 'natural', music: 'optional', sfx: 'none' }, direction: 'natural', profiles: ['documentary-cinematic'],
    moves: ['abertura fria com a melhor fala do episódio', 'enquadrar quem fala; plano aberto nas risadas e discordâncias', 'cartão de capítulo a cada mudança de assunto', 'nomes na primeira fala de cada pessoa'],
    avoid: ['cortar todas as pausas (vira metralhadora)', 'efeito sonoro em fala', 'zoom nervoso a cada frase'],
    approaches: [['conversa', 'Mínimo: cortes de câmera por quem fala, capítulos e nomes'], ['editorial', 'Capítulos com cartão, citações na tela e B-roll do que é citado'], ['narrado', 'Um narrador amarra trechos da conversa (documental)']]
  }),
  'podcast-clip': G({
    label: 'Corte de podcast / entrevista (vertical)', base: 'short', family: 'conversation', captions: 'full',
    when: 'Trecho de 20–90 s tirado de uma conversa longa para Shorts/Reels/TikTok.',
    staysFor: 'Começa NO meio da frase mais forte, legenda palavra a palavra (a maioria assiste sem som) e termina na conclusão, sem despedida.',
    words: ['corte', 'cortes', 'clip de podcast', 'clipe de podcast', 'highlight de entrevista', 'recorte'],
    targets: { hook: { speechStartMax: 0.3, firstVisualMax: 3, minEvents: 2 }, pace: { openingPerMin: 14, bodyPerMin: 8, maxStaticBase: 9 }, speech: { wpm: [130, 240], maxPause: 0.7, pausesPerMin: 2 }, cta: { lastShare: 0.3, maxTail: 1.5 }, reframeShare: 0.2 },
    skip: ['CTA', 'OPEN_LOOP', 'HOOK_PROMISE'], extra: { speakerId: true },
    sound: { mode: 'natural', music: 'optional', sfx: 'sparse' }, direction: 'dynamic', profiles: ['shorts-vertical'],
    moves: ['título-pergunta fixo no topo durante todo o corte', 'reenquadrar em quem fala (9:16 a partir do plano aberto)', 'legenda palavra a palavra com uma palavra de ênfase por frase', 'cortar a pergunta do entrevistador se a resposta se sustenta'],
    avoid: ['começar pelo contexto', 'legenda pequena embaixo (zona da interface)', 'final com "é isso"'],
    approaches: [['resposta', 'Só a resposta, título dá o contexto'], ['debate', 'Tela dividida: fala e reação ao mesmo tempo'], ['citacao', 'Uma frase vira cartão no auge, depois volta ao rosto']]
  }),
  testimonial: G({
    label: 'Depoimento / case de cliente', base: 'short', family: 'presenter', defaultLevel: 'polished',
    when: 'Pessoa real contando um resultado (30 s a 3 min). Credibilidade é o produto.',
    staysFor: 'O resultado dito primeiro, a pessoa identificada, e imagens reais do que ela descreve — nada que pareça encenado.',
    words: ['depoimento', 'testimonial', 'case', 'estudo de caso', 'prova social', 'cliente contando'],
    targets: { hook: { speechStartMax: 0.6, firstVisualMax: 4, minEvents: 2, promiseWithin: 8 }, pace: { openingPerMin: 10, bodyPerMin: 6, maxStaticBase: 12, maxBaseRun: 40 }, speech: { wpm: [120, 210], maxPause: 1, pausesPerMin: 3 }, cta: { lastShare: 0.25, maxTail: 3 }, reframeShare: 0.2 },
    skip: ['OPEN_LOOP'], extra: { speakerId: true },
    sound: { mode: 'natural', music: 'bed', sfx: 'sparse' }, direction: 'natural', profiles: ['documentary-cinematic'],
    moves: ['abrir na frase do resultado, não no "meu nome é"', 'nome e cargo/empresa em lower-third na primeira fala', 'B-roll real do produto em uso por cima da fala', 'número do resultado em destaque uma única vez'],
    avoid: ['motion chamativo (tira credibilidade)', 'cortar tanto que a fala perca naturalidade', 'número que a pessoa não disse'],
    approaches: [['antes-depois', 'Problema → virada → resultado, na voz da pessoa'], ['pergunta-resposta', 'Cartões com a pergunta, respostas curtas'], ['dia-de-uso', 'A pessoa usando o produto, depoimento em off']]
  }),
  vlog: G({
    label: 'Vlog / dia a dia / viagem', base: 'longform', family: 'footage', defaultLevel: 'polished',
    when: 'História pessoal em sequência: a pessoa fala com a câmera entre trechos de imagem com música.',
    staysFor: 'Uma pergunta ou objetivo no começo ("será que dá tempo?"), alternância entre fala e respiro com música, e o desfecho guardado para o fim.',
    words: ['vlog', 'viagem', 'dia a dia', 'rotina', 'travel', 'bastidores', 'diario'],
    targets: { hook: { speechStartMax: 2.5, firstVisualMax: 4, minEvents: 3, promiseWithin: 25 }, pace: { openingPerMin: 14, bodyPerMin: 7, frontLoad: 1, maxStaticBase: 16, minFramingHold: 1.5 }, speech: { wpm: [100, 230], maxPause: 12, pausesPerMin: 12 }, cta: { lastShare: 0.15, maxTail: 8 }, reframeShare: 0 },
    skip: ['INSERT_SHARE', 'BASE_RUN', 'REFRAME_VARIETY', 'PACE_FRONT_LOAD', 'DEAD_AIR', 'SPEECH_PACE', 'CTA_EARLY'], soften: ['HOOK_OPENER', 'HOOK_PROMISE'], extra: { shotLength: [1, 7], footageCuts: true, beatSync: 0.3 },
    sound: { mode: 'cinematic', music: 'led', sfx: 'sparse' }, direction: 'cinematic', profiles: ['documentary-cinematic', 'youtube-dynamic'],
    moves: ['montagem de 5–10 s do que vem aí antes da primeira fala', 'trechos musicais com cortes na batida entre os blocos de fala', 'som direto (ambiente) subindo nos respiros', 'letreiro de local/hora'],
    avoid: ['fala contínua sem respiro', 'música no mesmo volume sob a fala', 'B-roll aleatório que não é do que se fala'],
    approaches: [['missao', 'Um objetivo com prazo; o vídeo é a tentativa'], ['capitulos-do-dia', 'Manhã/tarde/noite com letreiros'], ['contemplativo', 'Pouca fala, planos longos, narração em off']]
  }),
  documentary: G({
    label: 'Documentário / vídeo-ensaio narrado', base: 'longform', family: 'footage',
    when: 'Narração (ou entrevistas) sobre imagens: arquivo, B-roll, fotos, mapas, documentos.',
    staysFor: 'Uma pergunta que só se resolve no fim, imagem que prova cada afirmação, e respiro — o silêncio depois de uma revelação é edição.',
    words: ['documentario', 'documentary', 'video ensaio', 'video essay', 'historia de', 'narrado', 'reportagem'],
    targets: { hook: { speechStartMax: 4, firstVisualMax: 5, minEvents: 3, promiseWithin: 40, onScreenWithin: 10 }, pace: { openingPerMin: 10, bodyPerMin: 6, frontLoad: 1, maxStaticBase: 14, maxInsert: 9999 }, speech: { wpm: [105, 180], maxPause: 5, pausesPerMin: 10 }, cta: { lastShare: 0.1, maxTail: 12 }, reframeShare: 0 },
    skip: ['INSERT_SHARE', 'BASE_RUN', 'REFRAME_VARIETY', 'PACE_FRONT_LOAD', 'DEAD_AIR', 'CTA', 'CTA_EARLY', 'INSERT_LONG'], soften: ['HOOK_PROMISE', 'SPEECH_PACE'], extra: { shotLength: [2.5, 11], footageCuts: true, speakerId: true },
    sound: { mode: 'cinematic', music: 'led', sfx: 'transitions' }, direction: 'cinematic', profiles: ['documentary-cinematic'], captions: 'free',
    moves: ['abrir na cena mais intrigante, fora de ordem, e voltar ao começo', 'movimento lento em foto/documento (ken-burns) com o trecho citado destacado', 'mapa, linha do tempo e data como cartões sóbrios', 'a trilha sai antes da revelação e volta depois'],
    avoid: ['cortar a respiração da narração', 'gráfico chamativo sobre material de arquivo', 'imagem genérica que não prova a frase'],
    approaches: [['investigacao', 'Pergunta → pistas → resposta'], ['retrato', 'Uma pessoa/lugar, entrevistas e ambiente'], ['ensaio', 'Tese do autor, imagens como argumento, tipografia editorial']]
  }),
  montage: G({
    label: 'Montagem musical / recap / highlights', base: 'ad', family: 'footage', speech: 'none', defaultLevel: 'polished',
    when: 'Sem fala (ou quase): evento, viagem, esporte, making of, retrospectiva — a música conduz.',
    staysFor: 'O melhor plano primeiro, cortes NA batida, energia que sobe com a música, e um plano-assinatura guardado para o auge.',
    words: ['montagem', 'montage', 'recap', 'highlights', 'melhores momentos', 'aftermovie', 'retrospectiva', 'edit musical', 'clipe de evento', 'sem fala'],
    targets: { hook: { firstVisualMax: 4.5, window: 8, minEvents: 3 }, pace: { openingSeconds: 8, openingPerMin: 26, bodyPerMin: 20, frontLoad: 1, maxStaticBase: 5, maxBaseRun: 9999, insertShare: [0, 1] } },
    skip: ['HOOK_SPEECH_START', 'HOOK_OPENER', 'HOOK_PROMISE', 'HOOK_ON_SCREEN', 'CTA', 'CTA_SHORT', 'DEAD_TAIL', 'SPEECH_PACE', 'DEAD_AIR', 'OPEN_LOOP_UNPAID', 'WORD_SYNC', 'SCENE_CADENCE', 'BEAT_DENSITY', 'INSERT_STILL'], extra: { shotLength: [0.3, 3.2], footageCuts: true, beatSync: 0.6 },
    sound: { mode: 'cinematic', music: 'led', sfx: 'transitions' }, direction: 'cinematic', profiles: ['documentary-cinematic', 'youtube-dynamic'], captions: 'none',
    moves: ['montage action=build: planos distribuídos na grade de batidas', 'planos mais curtos conforme a música cresce (4 → 2 → 1 tempos)', 'speed ramp no movimento e freeze no auge', 'som direto pontual (torcida, onda, risada) por cima da trilha'],
    avoid: ['corte fora da batida', 'todos os planos com a mesma duração', 'transição decorada em todo corte'],
    approaches: [['crescendo', 'Começa calmo, acelera até o auge, um plano longo fecha'], ['blocos', 'Três blocos por tema com letreiro entre eles'], ['impacto', 'Planos de 1 tempo do começo ao fim, 20–30 s']]
  }),
  trailer: G({
    label: 'Trailer / teaser / chamada de lançamento', base: 'ad', family: 'footage', speech: 'optional', defaultLevel: 'produced',
    when: 'Peça de 20–90 s que vende outra coisa: episódio, curso, evento, jogo, produto com imagem.',
    staysFor: 'Tensão que cresce: pergunta, escalada em planos cada vez mais curtos, silêncio antes do título e a data/ação no último cartão.',
    words: ['trailer', 'teaser', 'chamada', 'lancamento', 'launch', 'abertura', 'vinheta', 'intro'],
    targets: { hook: { firstVisualMax: 4, window: 8, minEvents: 3, promiseWithin: 8 }, pace: { openingSeconds: 8, openingPerMin: 22, bodyPerMin: 20, frontLoad: 1, maxStaticBase: 6, maxBaseRun: 9999, insertShare: [0, 1] }, speech: { wpm: [60, 200], maxPause: 6, pausesPerMin: 20 }, cta: { lastShare: 0.2, maxTail: 4, minSeconds: 1.5 } },
    skip: ['HOOK_SPEECH_START', 'HOOK_OPENER', 'SPEECH_PACE', 'DEAD_AIR', 'OPEN_LOOP_UNPAID', 'WORD_SYNC', 'SCENE_CADENCE', 'BEAT_DENSITY', 'DEAD_TAIL'], soften: ['CTA', 'HOOK_PROMISE'], extra: { shotLength: [0.4, 4], footageCuts: true, beatSync: 0.5 },
    sound: { mode: 'cinematic', music: 'led', sfx: 'per-beat' }, direction: 'cinematic', profiles: ['documentary-cinematic'], captions: 'selective',
    moves: ['cartões de texto de 2–4 palavras entre os planos', 'riser → silêncio de ~0,3 s → impacto no título', 'frase de uma fala real como âncora (sem narrar tudo)', 'cartão final com data/ação por ≥ 1,5 s'],
    avoid: ['contar o final', 'título no começo', 'trilha sem dinâmica'],
    approaches: [['pergunta', 'Uma pergunta no primeiro cartão, respostas em imagens, título'], ['escalada', 'Três atos de energia crescente'], ['uma-cena', 'Um único plano forte, letreiros por cima, título']]
  }),
  'product-demo': G({
    label: 'Demonstração / lançamento de produto', base: 'ad', family: 'motion', minLevel: 'produced', defaultLevel: 'showcase',
    when: 'O produto é a estrela (30 s a 3 min): objeto, app, recurso novo. Mostrar funcionando vale mais que descrever.',
    staysFor: 'O produto em ação no primeiro segundo, um benefício por cena demonstrado (não listado) e o gesto de usar.',
    words: ['produto', 'product', 'demo de produto', 'lancamento de produto', 'feature', 'recurso novo', 'unboxing', 'showcase'],
    targets: { hook: { firstVisualMax: 1.2, minEvents: 3, promiseWithin: 6 }, pace: { openingPerMin: 30, bodyPerMin: 18, maxStaticBase: 5, insertStill: 3.5 }, scenes: { medianMax: 4.5, max: 10, beatsPerSecond: 0.35 }, speech: { wpm: [100, 185], maxPause: 2.5, pausesPerMin: 8 }, cta: { lastShare: 0.2, maxTail: 3, minSeconds: 1.5 } },
    soften: ['HOOK_PROMISE'],
    sound: { mode: 'motion', music: 'bed', sfx: 'per-beat' }, direction: 'motion', profiles: ['explainer-premium', 'youtube-dynamic'],
    moves: ['objeto 3D ou captura real em moldura, girando até o detalhe citado', 'holofote/zoom no recurso enquanto ele funciona', 'antes × depois lado a lado', 'especificação como número que assenta, um por cena'],
    avoid: ['lista de recursos em texto', 'render genérico que não é o produto', 'CTA sem o destino na tela'],
    approaches: [['um-dia-com', 'O produto resolvendo três situações reais'], ['anatomia', 'O objeto se monta/explode em partes, cada parte um benefício'], ['antes-depois', 'O problema sem o produto, o mesmo gesto com ele']]
  }),
  gameplay: G({
    label: 'Gameplay / highlights com comentário', base: 'longform', family: 'screen', defaultLevel: 'polished',
    when: 'Jogo como imagem principal, com voz (e às vezes câmera) de quem joga.',
    staysFor: 'O melhor momento prometido em 5 s, ação sem tempo morto e ênfase (zoom, replay, freeze) exatamente no lance.',
    words: ['gameplay', 'jogo', 'game', 'gaming', 'stream', 'live cortada', 'roblox', 'minecraft', 'fortnite', 'lance'],
    targets: { hook: { speechStartMax: 2, firstVisualMax: 3, minEvents: 3, promiseWithin: 12 }, pace: { openingPerMin: 14, bodyPerMin: 6, frontLoad: 1, maxStaticBase: 18 }, speech: { wpm: [90, 240], maxPause: 6, pausesPerMin: 10 }, cta: { lastShare: 0.15, maxTail: 5 }, reframeShare: 0 },
    skip: ['INSERT_SHARE', 'BASE_RUN', 'REFRAME_VARIETY', 'PACE_FRONT_LOAD', 'DEAD_AIR', 'SPEECH_PACE', 'OPEN_LOOP'], soften: ['HOOK_OPENER'], extra: { focusZoom: 1.5, footageCuts: true },
    sound: { mode: 'dynamic', music: 'bed', sfx: 'per-beat' }, direction: 'dynamic', profiles: ['youtube-dynamic', 'shorts-vertical'],
    moves: ['prévia do melhor lance antes de tudo', 'zoom + câmera lenta (timeline_set_speed_ramp) no lance, replay se merecer', 'cortar caminhada/menus; acelerar o que precisa aparecer', 'texto de reação curto no momento, não legenda inteira'],
    avoid: ['minutos de preparação antes da ação', 'som de meme a cada 3 s', 'facecam tapando a interface do jogo'],
    approaches: [['melhores-lances', 'Sequência de lances, do bom ao melhor'], ['desafio', 'Uma regra absurda, tentativa, resultado'], ['guia', 'Ensina uma técnica: mostra, explica, repete devagar']]
  }),
  commentary: G({
    label: 'Comentário / análise / notícia com evidências', base: 'longform', family: 'presenter',
    when: 'A pessoa analisa algo que existe (notícia, vídeo, dado, lançamento): o material comentado precisa aparecer.',
    staysFor: 'A afirmação polêmica ou a pergunta no começo e, a cada argumento, a FONTE na tela — print, trecho, gráfico — com o ponto exato destacado.',
    words: ['comentario', 'analise', 'react', 'reacao', 'noticia', 'news', 'opiniao', 'review', 'resenha', 'critica'],
    targets: { pace: { openingPerMin: 14, bodyPerMin: 6, insertShare: [0.25, 0.8], maxStaticBase: 25 } },
    sound: { mode: 'dynamic', music: 'light', sfx: 'inserts' }, direction: 'dynamic', profiles: ['youtube-dynamic', 'explainer-premium'],
    moves: ['captura real com o trecho citado destacado (highlight, spotlight, focusBand radial)', 'tela dividida: material e reação', 'data e fonte em todo print', 'linha do tempo quando a ordem dos fatos importa'],
    avoid: ['citar sem mostrar', 'print ilegível em tela cheia', 'trecho de terceiros sem transformação (comentário por cima)'],
    approaches: [['dossie', 'Evidências numeradas, veredito no fim'], ['reacao', 'O material corre e a pessoa interrompe nos pontos'], ['explica-a-noticia', 'O que aconteceu → por que importa → o que muda']]
  }),
  corporate: G({
    label: 'Institucional / comunicado / apresentação de empresa', base: 'longform', family: 'presenter', defaultLevel: 'polished',
    when: 'Mensagem de marca ou interna: clareza, sobriedade e identidade visual constante.',
    staysFor: 'O que muda para quem assiste dito na primeira frase, pessoas reais identificadas e duração curta — sobriedade não é lentidão.',
    words: ['institucional', 'corporativo', 'corporate', 'comunicado', 'empresa', 'onboarding', 'apresentacao da empresa', 'interno'],
    targets: { hook: { speechStartMax: 1.2, firstVisualMax: 5, minEvents: 2, promiseWithin: 20 }, pace: { openingPerMin: 9, bodyPerMin: 4, frontLoad: 1, maxStaticBase: 22, maxBaseRun: 80 }, speech: { wpm: [115, 190], maxPause: 1.3, pausesPerMin: 3 }, cta: { lastShare: 0.2, maxTail: 5 }, reframeShare: 0.12 },
    skip: ['OPEN_LOOP', 'PACE_FRONT_LOAD'], soften: ['HOOK_OPENER'], extra: { speakerId: true },
    sound: { mode: 'natural', music: 'bed', sfx: 'sparse' }, direction: 'natural', profiles: ['explainer-premium', 'documentary-cinematic'],
    moves: ['lower-third com nome e cargo', 'paleta e tipografia da marca em tudo (style_save_profile do workspace)', 'B-roll do lugar e das pessoas reais', 'número institucional em cartão sóbrio'],
    avoid: ['estética de creator (meme, zoom brusco)', 'cores fora da marca', 'vídeo longo para uma mensagem só'],
    approaches: [['mensagem', 'Uma pessoa, uma mensagem, 60–90 s'], ['mosaico', 'Várias vozes curtas montadas num argumento'], ['numeros', 'Resultados em cartões, pessoas entre eles']]
  }),
  'lyric-video': G({
    label: 'Lyric video / tipografia sobre música', base: 'ad', family: 'motion', speech: 'optional', minLevel: 'produced', defaultLevel: 'showcase', captions: 'none',
    when: 'A letra (ou um texto falado/cantado) é o visual: tipografia cinética sincronizada com a música.',
    staysFor: 'Cada palavra entra no instante em que é cantada, a composição muda a cada verso e o refrão tem um tratamento só dele que volta.',
    words: ['lyric', 'letra da musica', 'tipografia cinetica', 'kinetic typography', 'clipe', 'music video', 'visualizer'],
    targets: { pace: { openingPerMin: 30, bodyPerMin: 24, maxStaticBase: 4 }, scenes: { medianMax: 5, max: 12, beatsPerSecond: 0.6 }, speech: { wpm: [40, 220], maxPause: 12, pausesPerMin: 20 } },
    skip: ['HOOK_SPEECH_START', 'HOOK_OPENER', 'HOOK_PROMISE', 'CTA', 'CTA_SHORT', 'DEAD_TAIL', 'SPEECH_PACE', 'DEAD_AIR', 'OPEN_LOOP_UNPAID'], extra: { beatSync: 0 },
    sound: { mode: 'motion', music: 'led', sfx: 'none' }, direction: 'motion', profiles: ['shorts-vertical'],
    moves: ['voice_narration align / media_transcribe para os tempos por palavra; corrigir a letra com media_correct_transcript', 'um layout por verso, o do refrão se repete (motivo)', 'pulso do fundo na batida (grade de batidas)', 'palavra-chave do verso em escala dominante'],
    avoid: ['palavra atrasada em relação ao canto', 'mesma animação em toda linha', 'efeito sonoro por cima da música'],
    approaches: [['uma-linha', 'Uma linha por vez, centro, cortes secos na batida'], ['colagem', 'Palavras ocupam o quadro como cartaz que se monta'], ['3d', 'Texto no espaço, câmera viaja entre os versos']]
  })
};
const GENRE_IDS = Object.keys(GENRES);
// nome curto para listas e menus (o label completo descreve o gênero)
const GENRE_NAMES = { explainer: 'Explicação', 'motion-ad': 'Anúncio motion', 'motion-piece': 'Peça motion', short: 'Short vertical', tutorial: 'Tutorial de tela', 'course-lesson': 'Aula', podcast: 'Podcast', 'podcast-clip': 'Corte de podcast', testimonial: 'Depoimento', vlog: 'Vlog', documentary: 'Documentário', montage: 'Montagem musical', trailer: 'Trailer', 'product-demo': 'Demo de produto', gameplay: 'Gameplay', commentary: 'Comentário', corporate: 'Institucional', 'lyric-video': 'Lyric video' };
const GENRE_ALIASES = { ad: 'motion-ad', motion: 'motion-ad', longform: 'explainer', youtube: 'explainer', shorts: 'short', reels: 'short', tiktok: 'short', screencast: 'tutorial', 'software-demo': 'tutorial', lesson: 'course-lesson', course: 'course-lesson', interview: 'podcast', clip: 'podcast-clip', case: 'testimonial', travel: 'vlog', 'video-essay': 'documentary', essay: 'documentary', recap: 'montage', highlights: 'montage', teaser: 'trailer', product: 'product-demo', gaming: 'gameplay', react: 'commentary', news: 'commentary', review: 'commentary', institutional: 'corporate', lyric: 'lyric-video', 'motion-graphics': 'motion-piece', animation: 'motion-piece', infographic: 'motion-piece' };
const genreKey = g => GENRES[g] ? g : GENRE_ALIASES[fold(g)] || null;

/* ------------------------------------------------------------------ estruturas (roteiro/montagem) por gênero */
const BEATS = {
  tutorial: [
    ['result', 0, 0.05, 'Resultado primeiro', 'O que a pessoa vai ter no fim, em uma frase.', 'O resultado pronto funcionando, 3–6 s.', 'impacto leve'],
    ['need', 0.05, 0.1, 'O que precisa', 'Pré-requisitos e quantos passos são.', 'Mapa dos passos (N de M).', 'pops'],
    ['steps', 0.1, 0.86, 'Passos', 'Cada passo: verbo + onde clicar + o que deve acontecer. Erros comuns no passo em que ocorrem.', 'Zoom na região, destaque no elemento, consequência legível; marcador "passo N" na entrada.', 'clique/whoosh só nos zooms'],
    ['check', 0.86, 0.95, 'Conferência', 'Como saber que deu certo.', 'O resultado do começo, agora feito pelo espectador.', 'chime'],
    ['next', 0.95, 1, 'Próximo passo', 'Uma ação: o que fazer agora.', 'Destino na tela.', 'clique']
  ],
  'course-lesson': [
    ['goal', 0, 0.06, 'Objetivo da aula', 'O que o aluno vai saber fazer ao final.', 'Cartão do objetivo.', '—'],
    ['recall', 0.06, 0.12, 'Onde paramos', 'Liga com a aula anterior ou com o que o aluno já sabe.', 'Professor; termo anterior na tela.', '—'],
    ['blocks', 0.12, 0.84, 'Blocos', 'Uma ideia por bloco: conceito → exemplo → erro comum.', 'Termo novo escrito quando é dito; slide/esquema em tela cheia quando apontado.', 'transição discreta entre blocos'],
    ['recap', 0.84, 0.95, 'Recapitulação', 'Os pontos da aula em lista.', 'Lista que se constrói item a item.', 'pops suaves'],
    ['task', 0.95, 1, 'Tarefa', 'O exercício ou a próxima aula.', 'Cartão da tarefa.', '—']
  ],
  podcast: [
    ['cold-open', 0, 0.02, 'Abertura fria', 'A melhor fala do episódio, 10–20 s, sem contexto.', 'Quem fala em close; frase na tela.', 'trilha entra no fim da fala'],
    ['intro', 0.02, 0.05, 'Apresentação', 'Quem é o convidado e por que ouvir, em duas frases.', 'Nomes em lower-third; título do episódio.', 'vinheta curta (≤ 5 s)'],
    ['topics', 0.05, 0.94, 'Assuntos', 'Um assunto por bloco; corte o que se repete, mantenha as pausas que são pensamento.', 'Câmera em quem fala; aberto nas reações; cartão a cada assunto.', 'sem efeitos'],
    ['closing', 0.94, 1, 'Fecho', 'A ideia que fica e onde encontrar o convidado.', 'Arrobas na tela.', 'trilha de saída']
  ],
  'podcast-clip': [
    ['hook', 0, 0.12, 'Frase mais forte', 'Entra no meio da ideia: a afirmação, não a pergunta.', 'Título-pergunta fixo no topo; rosto em close.', 'impacto leve na primeira ênfase'],
    ['develop', 0.12, 0.82, 'Desenvolvimento', 'O raciocínio sem desvios; corte digressões.', 'Legenda palavra a palavra; reenquadre a cada virada.', '—'],
    ['land', 0.82, 1, 'Conclusão', 'A frase que fecha a ideia. Corte na última palavra.', 'Palavra final em ênfase.', 'corte seco']
  ],
  testimonial: [
    ['result', 0, 0.12, 'Resultado', 'A frase do resultado, com o número que a pessoa disse.', 'A pessoa; nome e cargo em lower-third.', 'trilha baixa'],
    ['before', 0.12, 0.38, 'Antes', 'Como era o problema, com um detalhe concreto.', 'B-roll real do contexto.', '—'],
    ['turn', 0.38, 0.62, 'Virada', 'O que mudou e como foi usar.', 'O produto em uso.', '—'],
    ['after', 0.62, 0.88, 'Depois', 'O que ela faz hoje que não fazia.', 'Resultado visível; número em destaque uma vez.', 'acento no número'],
    ['recommend', 0.88, 1, 'Recomendação', 'Para quem ela indica.', 'Pessoa em quadro; marca/ação no fim.', 'trilha resolve']
  ],
  vlog: [
    ['tease', 0, 0.04, 'O que vem aí', '(música) ou uma frase com o objetivo/pergunta do vídeo.', 'Montagem de 5–10 s dos melhores planos.', 'trilha forte, cortes na batida'],
    ['setup', 0.04, 0.15, 'Situação', 'Onde estou, o que quero, o que pode dar errado.', 'Fala para a câmera + planos do lugar; letreiro de local.', 'trilha baixa sob a fala'],
    ['journey', 0.15, 0.8, 'Percurso', 'Blocos de fala curtos entre trechos de imagem.', 'Alternar fala ↔ respiro musical; som direto nos respiros.', 'trilha sobe nos respiros'],
    ['peak', 0.8, 0.93, 'Auge', 'O desfecho da pergunta do começo.', 'O melhor plano do vídeo, mais longo.', 'trilha no ápice'],
    ['outro', 0.93, 1, 'Fecho', 'O que ficou; próximo vídeo.', 'Pessoa em quadro ou plano final.', 'trilha resolve']
  ],
  documentary: [
    ['cold-open', 0, 0.05, 'Cena intrigante', 'Uma imagem ou fala fora de ordem que abre a pergunta.', 'O material mais forte, sem explicação.', 'ambiente; trilha entra no título'],
    ['question', 0.05, 0.12, 'Pergunta', 'O que o filme vai responder.', 'Título; mapa/data situando.', 'tema musical'],
    ['context', 0.12, 0.3, 'Contexto', 'Quem, onde, quando — só o necessário.', 'Arquivo, fotos com movimento lento, documentos destacados.', 'trilha sob a narração'],
    ['development', 0.3, 0.75, 'Desenvolvimento', 'Pistas e viradas; cada afirmação com sua prova.', 'Imagem que prova a frase; entrevistas identificadas.', 'trilha muda a cada virada'],
    ['reveal', 0.75, 0.9, 'Revelação', 'A resposta. Uma pausa depois dela.', 'Plano longo; nada na tela além da imagem.', 'trilha sai antes, volta depois'],
    ['after', 0.9, 1, 'Depois', 'O que mudou; o que continua em aberto.', 'Imagem de fecho; créditos/fontes.', 'tema resolve']
  ],
  montage: [
    ['opener', 0, 0.08, 'Plano de abertura', '(sem fala)', 'O plano mais forte primeiro, 2–4 tempos.', 'entrada da música no primeiro corte'],
    ['build', 0.08, 0.45, 'Construção', '(sem fala)', 'Planos de 4 tempos, depois 2: lugar, pessoas, detalhes.', 'som direto pontual'],
    ['lift', 0.45, 0.8, 'Aceleração', '(sem fala)', 'Planos de 1–2 tempos; speed ramp no movimento.', 'riser para o auge'],
    ['peak', 0.8, 0.92, 'Auge', '(sem fala)', 'O plano-assinatura; freeze ou câmera lenta.', 'impacto na virada da música'],
    ['close', 0.92, 1, 'Fecho', '(sem fala)', 'Um plano longo e calmo; título/data.', 'música resolve; cauda curta']
  ],
  trailer: [
    ['hook', 0, 0.1, 'Pergunta', 'Um cartão ou fala de até 6 palavras.', 'Plano forte + cartão de texto.', 'tom grave, um impacto'],
    ['world', 0.1, 0.35, 'O que é', 'Uma fala real como âncora (opcional).', 'Planos de 3–4 tempos alternando com cartões de 2–4 palavras.', 'trilha cresce'],
    ['escalation', 0.35, 0.78, 'Escalada', '(pouca ou nenhuma fala)', 'Planos cada vez mais curtos; os melhores momentos sem entregar o final.', 'riser; percussão'],
    ['silence', 0.78, 0.82, 'Silêncio', '—', 'Preto ou um plano parado.', 'tudo sai por ~0,3 s'],
    ['title', 0.82, 0.93, 'Título', 'O nome.', 'Título assenta com peso.', 'impacto + cauda'],
    ['cta', 0.93, 1, 'Data / ação', 'Quando e onde.', 'Cartão final legível por ≥ 1,5 s.', 'nota final']
  ],
  'product-demo': [
    ['in-action', 0, 0.08, 'Em ação', 'O que o produto faz, em uma frase com verbo.', 'O produto funcionando no primeiro segundo.', 'impacto na entrada'],
    ['problem', 0.08, 0.2, 'O incômodo', 'O jeito antigo e o que ele custa.', 'A cena sem o produto, curta.', 'tom tenso leve'],
    ['benefits', 0.2, 0.72, 'Benefícios demonstrados', 'Três benefícios: cada um é uma ação visível, não um adjetivo.', 'Um recurso por cena: holofote, zoom, antes × depois.', 'um som por ação'],
    ['proof', 0.72, 0.88, 'Prova', 'Um número real, um selo ou um depoimento curto.', 'Número que assenta; pessoa real.', 'chime'],
    ['cta', 0.88, 1, 'Ação', 'Uma ação única.', 'Produto + destino na tela; gesto de agir.', 'clique + nota final']
  ],
  gameplay: [
    ['preview', 0, 0.04, 'O lance', 'Uma frase prometendo o melhor momento.', '3–5 s do melhor lance, cortado antes do desfecho.', 'impacto'],
    ['setup', 0.04, 0.12, 'A regra', 'O desafio ou objetivo da partida.', 'Jogo + regra em texto curto.', 'trilha entra'],
    ['run', 0.12, 0.82, 'Partida', 'Comentário no que acontece; corte caminhada e menus.', 'Zoom e câmera lenta nos lances; texto de reação pontual.', 'efeitos só nos lances'],
    ['climax', 0.82, 0.95, 'Desfecho', 'O lance prometido, inteiro.', 'Replay se merecer.', 'trilha no ápice'],
    ['outro', 0.95, 1, 'Fecho', 'Resultado e próximo vídeo.', 'Placar/resultado.', '—']
  ],
  commentary: [
    ['claim', 0, 0.05, 'Afirmação', 'A tese ou a pergunta, sem saudação.', 'A fonte principal já na tela.', 'impacto'],
    ['what', 0.05, 0.2, 'O que aconteceu', 'Os fatos em ordem, com data.', 'Prints com o trecho destacado; linha do tempo.', 'whoosh nas entradas'],
    ['arguments', 0.2, 0.82, 'Argumentos', 'Cada argumento: afirmação → fonte → o que isso significa.', 'Fonte em moldura com data; apresentador entre elas.', 'inserts com som, fala limpa'],
    ['verdict', 0.82, 0.95, 'Veredito', 'A conclusão e a ressalva honesta.', 'Apresentador; frase-chave.', 'acento'],
    ['cta', 0.95, 1, 'Ação', 'Uma pergunta para os comentários ou próximo vídeo.', 'Destino na tela.', '—']
  ],
  corporate: [
    ['message', 0, 0.1, 'A mensagem', 'O que muda para quem assiste, na primeira frase.', 'Pessoa identificada; marca discreta.', 'trilha institucional baixa'],
    ['why', 0.1, 0.35, 'Por quê', 'O motivo, com um dado real.', 'B-roll do lugar/pessoas; número em cartão.', '—'],
    ['how', 0.35, 0.8, 'Como', 'O que será feito, em 2–4 pontos.', 'Um cartão por ponto; pessoas reais.', 'transições discretas'],
    ['close', 0.8, 1, 'Fecho', 'Próximo passo e contato.', 'Assinatura da marca.', 'trilha resolve']
  ],
  'motion-piece': [
    ['tension', 0, 0.2, 'Tensão', '(texto na tela, se houver)', 'A situação de hoje desenhada; o primeiro quadro já tem o objeto central.', 'som do primeiro movimento'],
    ['turn', 0.2, 0.75, 'Virada', '(texto na tela)', 'O objeto se transforma e mostra a ideia; uma mudança por trecho, o maior momento aqui.', 'um som por movimento'],
    ['close', 0.75, 1, 'Fecho', '(a frase ou o dado que fica)', 'A ideia inteira num quadro, 1,5–2 s com um movimento secundário.', 'assentamento']
  ],
  'lyric-video': [
    ['intro', 0, 0.08, 'Introdução', '(instrumental)', 'Título e artista; o fundo já pulsa na batida.', '—'],
    ['verse', 0.08, 0.4, 'Verso', '(letra)', 'Um layout por verso; palavra entra no instante em que é cantada.', '—'],
    ['chorus', 0.4, 0.6, 'Refrão', '(letra)', 'O tratamento-assinatura: escala máxima, cor de ênfase.', '—'],
    ['verse-2', 0.6, 0.82, 'Verso 2 / ponte', '(letra)', 'Variação do layout do verso; a ponte quebra o padrão.', '—'],
    ['final', 0.82, 1, 'Refrão final', '(letra)', 'O mesmo motivo do refrão, mais intenso; último quadro limpo.', '—']
  ]
};

/* ------------------------------------------------------------------ resolução */
const deep = (base, over) => { const out = JSON.parse(JSON.stringify(base || {})); for (const [k, v] of Object.entries(over || {})) out[k] = v && typeof v === 'object' && !Array.isArray(v) && out[k] && typeof out[k] === 'object' && !Array.isArray(out[k]) ? { ...out[k], ...v } : v; return out; };

/**
 * Perfil efetivo de um gênero num nível: formato-base da auditoria, alvos, checagens fora de escopo e
 * postura de som. `baseTargets` são os alvos do formato-base (retention FORMATS[base]).
 */
function resolve({ genre, level, calibration } = {}, baseTargets = null) {
  const g = genreKey(genre); if (!g) return null;
  const def = GENRES[g];
  let lv = levelKey(level) || def.defaultLevel;
  let raised = null;
  if (LEVELS[lv].rank < LEVELS[def.minLevel].rank) { raised = `O gênero "${g}" começa no nível ${def.minLevel}: a peça é feita de composições, não há gravação para só limpar.`; lv = def.minLevel; }
  const L = LEVELS[lv];
  let targets = baseTargets ? deep(baseTargets, def.targets) : deep({}, def.targets);
  // calibração: alvos medidos numa referência do usuário para ESTE gênero substituem os campos medidos
  const cal = calibration && genreKey(calibration.genre) === g && (calibration.targets || calibration.extra) ? calibration : null;
  if (cal?.targets) targets = deep(targets, cal.targets);
  const calExtra = cal?.extra || {};
  if (baseTargets && targets.pace && L.density !== 1) {
    const P = targets.pace = { ...targets.pace };
    if (L.density > 0) { P.openingPerMin = r2(P.openingPerMin * L.density); P.bodyPerMin = r2(P.bodyPerMin * L.density); if (targets.hook) targets.hook = { ...targets.hook, minEvents: Math.max(1, Math.round(targets.hook.minEvents * Math.min(1, L.density + 0.2))) }; }
    if (L.staticScale && L.staticScale !== 1) P.maxStaticBase = r2(P.maxStaticBase * L.staticScale);
  }
  const skip = {}, soften = {};
  for (const id of def.skip) skip[id] = `não se aplica a ${def.label.toLowerCase()}`;
  for (const id of L.skip) if (!skip[id] && !(id === 'BEAT_SYNC')) skip[id] = `fora do escopo do nível "${L.label}"`;
  for (const id of [...def.soften, ...L.soften]) if (!skip[id]) soften[id] = 'pista, não exigência, neste gênero/nível';
  if (def.speech === 'none') for (const id of ['HOOK_SPEECH_START', 'HOOK_OPENER', 'HOOK_PROMISE', 'SPEECH_PACE', 'DEAD_AIR']) skip[id] ||= 'gênero sem fala';
  // som: o nível decide a exigência; o gênero decide a postura
  const gm = def.sound.music, gs = def.sound.sfx;
  const music = gm === 'led' ? 'required' : L.sound.music === 'optional' ? 'optional' : L.sound.music === 'genre' ? (gm === 'bed' ? 'required' : 'optional') : (gm === 'optional' ? 'optional' : 'required');
  const sfx = L.sound.sfx === 'optional' || gs === 'none' || gs === 'sparse' ? 'optional' : 'required';
  return {
    genre: g, level: lv, label: def.label, levelLabel: L.label, base: def.base, family: def.family, basis: cal ? 'calibrated' : def.basis, speech: def.speech,
    ...(cal ? { calibration: { source: cal.source || null, at: cal.at || null, fields: [...Object.entries(cal.targets || {}).flatMap(([k, v]) => Object.keys(v || {}).map(x => `${k}.${x}`)), ...Object.keys(calExtra)] } } : {}),
    staysFor: def.staysFor, targets, skip, soften, extra: lv === 'clean' ? { ...def.extra, ...calExtra, focusZoom: undefined, speakerId: undefined } : { ...def.extra, ...calExtra },
    sound: { mode: def.sound.mode, music, sfx, posture: def.sound }, raised
  };
}

function steps(genre, level) {
  const g = genreKey(genre), lv = levelKey(level); if (!g || !lv) return [];
  const fam = FAMILY_STEPS[GENRES[g].family], out = [];
  for (const id of LEVEL_IDS) { if (LEVELS[id].rank > LEVELS[lv].rank) break; for (const s of fam[id] || []) out.push({ level: id, do: s }); }
  return out;
}

function describe(genre, level, calibration = null) {
  const g = genreKey(genre) || fail('UNKNOWN_GENRE', 'Tipo de vídeo desconhecido.', 400, `genre: use ${GENRE_IDS.join(', ')}`);
  const def = GENRES[g], p = resolve({ genre: g, level, calibration });
  return {
    id: g, label: def.label, when: def.when, staysFor: def.staysFor,
    basis: p.calibration ? `alvos calibrados pela referência do projeto${p.calibration.source?.name ? ` ("${p.calibration.source.name}")` : ''}: ${p.calibration.fields.join(', ')}; o resto vem do gênero`
      : def.basis === 'measured' ? 'alvos medidos em peça de referência' : 'alvos por convenção de ofício (pisos tolerantes); meça uma referência do usuário com edit_brief action=calibrate',
    ...(p.calibration ? { calibration: p.calibration } : {}),
    level: p.level, levelLabel: p.levelLabel, levelWhat: LEVELS[p.level].what, raised: p.raised || undefined,
    auditBase: def.base, speech: def.speech, sound: { ...p.sound, posture: undefined, music: `${p.sound.music} (${def.sound.music})`, sfx: `${p.sound.sfx} (${def.sound.sfx})` },
    captions: def.captions, directionMode: def.direction, styleProfiles: def.profiles,
    path: steps(g, p.level), moves: def.moves, avoid: def.avoid,
    approaches: def.approaches.map(([id, idea]) => ({ id, idea })),
    notApplicable: Object.keys(p.skip), extraChecks: Object.entries(p.extra).filter(([, v]) => v !== undefined && v !== false).map(([k, v]) => ({ beatSync: `BEAT_SYNC: ≥ ${Math.round(v * 100)}% dos cortes na batida`, shotLength: `SHOT_LENGTH: mediana dos planos entre ${v[0]} e ${v[1]} s`, focusZoom: `FOCUS_ZOOM: ≥ ${v} aproximação(ões) por minuto`, speakerId: 'SPEAKER_ID: quem fala é identificado', footageCuts: null }[k])).filter(Boolean),
    structure: (BEATS[g] || null) && BEATS[g].map(b => ({ id: b[0], label: b[3], share: [b[1], b[2]] })),
    variety: 'Escolha UMA abordagem (approach) e um look pelo assunto (editorial_director action=art; direction_storyboard looks). Não repita a peça anterior do workspace: edit_brief action=get mostra as últimas.'
  };
}

function catalog() {
  return {
    genres: GENRE_IDS.map(id => { const d = GENRES[id]; return { id, name: GENRE_NAMES[id] || d.label, label: d.label, when: d.when, staysFor: d.staysFor, family: d.family, auditBase: d.base, speech: d.speech, defaultLevel: d.defaultLevel, minLevel: d.minLevel, approaches: d.approaches.map(a => a[0]) }; }),
    levels: LEVEL_IDS.map(id => ({ id, label: LEVELS[id].label, what: LEVELS[id].what, when: LEVELS[id].when })),
    note: 'Gênero = POR QUE o espectador fica neste tipo de vídeo (muda a régua). Nível = QUANTO se constrói por cima do material. O brief (edit_brief action=set) ajusta retention, sound_design e o QA. Vídeo fora da lista: use o gênero mais próximo e passe targets próprios em retention action=audit.'
  };
}

/* ------------------------------------------------------------------ sugestão a partir do material e do pedido */
/**
 * features: { request, duration, vertical, speechCoverage, videoFiles, imageFiles, audioFiles, hasBaseVideo,
 *             insertShare, screenLike, speakers, synthetic }
 * Devolve candidatos ordenados com o motivo. É pista: o agente decide (e o pedido do usuário manda).
 */
function suggest(f = {}) {
  const score = Object.fromEntries(GENRE_IDS.map(id => [id, 0])), why = Object.fromEntries(GENRE_IDS.map(id => [id, []]));
  const add = (id, n, reason) => { score[id] += n; why[id].push(reason); };
  const req = ` ${fold(f.request).replace(/[^a-z0-9 ]+/g, ' ')} `;
  if (req.trim()) for (const id of GENRE_IDS) { const hit = GENRES[id].words.find(w => req.includes(` ${w} `) || (w.includes(' ') && req.includes(w))); if (hit) add(id, 6, `o pedido menciona "${hit}"`); }
  const dur = Number(f.duration) || 0, cov = Number.isFinite(+f.speechCoverage) ? +f.speechCoverage : null;
  const noFootage = f.hasBaseVideo === false && !(f.videoFiles > 0);
  if (noFootage) { const silent = !(f.audioFiles > 0) && !f.synthetic && (cov === null || cov < 0.05); add('motion-ad', dur && dur > 90 ? 1 : silent ? 2 : 3, 'não há gravação: peça feita de composições'); if (silent) add('motion-piece', 3, 'não há gravação nem voz: peça só de composições'); add('product-demo', 1.5, 'sem gravação'); if (f.audioFiles > 0 && (cov === null || cov < 0.3)) add('lyric-video', 2, 'só áudio/música, sem imagem'); }
  if (f.screenLike) { add('tutorial', 4, 'o material é gravação de tela'); add('gameplay', 1.5, 'gravação de tela'); }
  if (f.speakers >= 2) { add(f.vertical || (dur && dur <= 100) ? 'podcast-clip' : 'podcast', 4, `${f.speakers} pessoas falando`); }
  if (cov !== null && !noFootage) {
    if (cov < 0.12) { add('montage', 4, `quase sem fala (${Math.round(cov * 100)}% do tempo)`); add('trailer', dur && dur <= 90 ? 2 : 0.5, 'sem fala e curto'); }
    else if (cov < 0.45) { add('vlog', 3, `fala em ${Math.round(cov * 100)}% do tempo: alterna com imagem`); add('documentary', 2, 'fala esparsa sobre imagens'); add('gameplay', 0.5, 'fala esparsa'); }
    else { if (f.vertical || (dur && dur <= 95)) add('short', 3, 'fala contínua e curta/vertical'); else add('explainer', 2.5, 'fala contínua em vídeo longo'); if (dur > 1500) add('podcast', 1.5, 'mais de 25 min de fala'); if (dur > 900) add('course-lesson', 1, 'fala longa e contínua'); }
  }
  if (f.videoFiles >= 6 && (cov === null || cov < 0.45)) { add('montage', 1.5, `${f.videoFiles} arquivos de vídeo`); add('vlog', 1, 'muitos planos'); }
  if (f.imageFiles >= 5 && cov !== null && cov >= 0.3) add('documentary', 1.5, `${f.imageFiles} imagens com narração`);
  if (f.synthetic) add('motion-ad', 1.5, 'locução sintética');
  const ranked = GENRE_IDS.filter(id => score[id] > 0).sort((a, b) => score[b] - score[a]).slice(0, 4).map(id => ({ genre: id, label: GENRES[id].label, score: r2(score[id]), why: why[id], defaultLevel: GENRES[id].defaultLevel }));
  const lv = / (simples|rapido|rapida|basico|basica|so cortar|so corta|corte limpo|limpar|enxuto|sem efeito|sem efeitos|simple|quick|just cut|clean) /.test(req) ? 'clean' : / (premium|autoral|cinematograf|nivel maximo|impressionante|showcase|vitrine|3d|complexo|complexa|elaborad) /.test(req) ? 'showcase' : null;
  return { candidates: ranked, level: lv || undefined, levelWhy: lv ? 'o pedido indica a profundidade' : undefined, note: ranked.length ? 'Pista a partir do pedido e do material. Confirme olhando o material (media_get_overview) e grave a decisão com edit_brief action=set.' : 'Sem sinais suficientes: analise o material (media_analyze_project) ou descreva o pedido em request.' };
}

/* ------------------------------------------------------------------ brief do projeto */
function briefFile(pid) {
  const { projectDir } = require('../creative/creative-engine');
  const d = path.join(projectDir(pid).analysis, 'direction'); fs.mkdirSync(d, { recursive: true });
  return path.join(d, 'brief.json');
}
const editBrief = {
  get(pid) { let b = null; try { b = JSON.parse(fs.readFileSync(briefFile(pid), 'utf8')); } catch {} return b && genreKey(b.genre) ? { ...b, explicit: true } : { genre: null, level: null, explicit: false, revision: 0 }; },
  /** Perfil efetivo do projeto (ou null se o brief não foi declarado). Nunca lança. */
  profile(pid, baseTargetsOf) { try { const b = this.get(pid); if (!b.explicit) return null; const p = resolve(b); return baseTargetsOf ? resolve(b, baseTargetsOf(p.base)) : p; } catch { return null; } },
  set(pid, patch = {}, { by = 'agent' } = {}) {
    const cur = this.get(pid);
    const genre = patch.genre !== undefined ? (genreKey(patch.genre) || fail('UNKNOWN_GENRE', 'Tipo de vídeo desconhecido.', 400, `genre: use ${GENRE_IDS.join(', ')}`)) : cur.genre;
    if (!genre) fail('GENRE_REQUIRED', 'Escolha o tipo de vídeo.', 400, `Informe genre (${GENRE_IDS.join(', ')}). edit_brief action=suggest ajuda a decidir.`);
    const def = GENRES[genre];
    let level = patch.level !== undefined ? (levelKey(patch.level) || fail('UNKNOWN_LEVEL', 'Profundidade desconhecida.', 400, `level: use ${LEVEL_IDS.join(', ')}`)) : (patch.genre !== undefined && cur.genre !== genre ? def.defaultLevel : cur.level || def.defaultLevel);
    const p = resolve({ genre, level }); level = p.level;
    let approach = patch.approach !== undefined ? str(patch.approach, 240) : (cur.genre === genre ? cur.approach : null);
    const next = { version: 1, genre, level, approach: approach || null, goal: patch.goal !== undefined ? str(patch.goal, 400) : cur.goal || null, audience: patch.audience !== undefined ? str(patch.audience, 300) : cur.audience || null, platform: patch.platform !== undefined ? str(patch.platform, 80) : cur.platform || null, look: patch.look !== undefined ? str(patch.look, 120) : cur.look || null, notes: patch.notes !== undefined ? str(patch.notes, 600) : cur.notes || null, revision: (cur.revision || 0) + 1, updatedAt: new Date().toISOString(), updatedBy: by };
    const keepCal = patch.calibration !== undefined ? patch.calibration : cur.calibration;
    if (keepCal && genreKey(keepCal.genre) === genre) next.calibration = keepCal; // trocar de gênero descarta a calibração do anterior
    next.history = [...(cur.history || []), { revision: next.revision, at: next.updatedAt, by, genre, level, approach: next.approach }].slice(-40);
    require('../lib/atomic-fs').atomicWriteJsonSync(briefFile(pid), next);
    return { ok: true, brief: { ...next, history: undefined, explicit: true }, raised: p.raised || undefined, profile: describe(genre, level), ...(cur.calibration && !next.calibration ? { calibrationDropped: `A calibração era do gênero ${cur.calibration.genre}; o brief agora é ${genre}.` } : {}) };
  },
  /** Volta ao automático: sem gênero declarado, a auditoria usa o formato inferido. A calibração vai junto. */
  clear(pid) { const had = this.get(pid).explicit; try { fs.rmSync(briefFile(pid), { force: true }); } catch {} return { ok: true, cleared: had }; },
  /**
   * Calibra o gênero do brief por uma referência medida: mediaName (vídeo de referência importado NESTE
   * projeto), fromProject (copia a calibração de outro projeto do workspace) ou clear.
   */
  async calibrate(pid, { mediaName, start, end, fromProject, clear = false, genre } = {}, { by = 'agent' } = {}) {
    const cur = this.get(pid);
    const g = genreKey(genre) || cur.genre || fail('GENRE_REQUIRED', 'Escolha o tipo de vídeo antes de calibrar.', 400, 'edit_brief action=set grava o gênero; ou informe genre.');
    const write = calibration => { const base = cur.explicit && cur.genre === g ? {} : { genre: g }; return this.set(pid, { ...base, calibration }, { by }); };
    if (clear) { const r = write(null); delete r.brief.calibration; const raw = JSON.parse(fs.readFileSync(briefFile(pid), 'utf8')); delete raw.calibration; require('../lib/atomic-fs').atomicWriteJsonSync(briefFile(pid), raw); return { ok: true, cleared: true, profile: describe(g, r.brief.level) }; }
    if (fromProject) {
      let other = null; try { other = JSON.parse(fs.readFileSync(briefFile(String(fromProject)), 'utf8')); } catch {}
      const c = other?.calibration || fail('CALIBRATION_NOT_FOUND', `O projeto "${fromProject}" não tem calibração.`);
      if (genreKey(c.genre) !== g) fail('GENRE_MISMATCH', `A calibração de "${fromProject}" é do gênero ${c.genre}; este brief é ${g}.`);
      const r = write({ ...c, copiedFrom: String(fromProject) });
      return { ok: true, copied: true, calibration: r.brief.calibration, profile: describe(g, r.brief.level, r.brief.calibration) };
    }
    const { mediaService, computeFileSha256 } = require('../media/media-service');
    const m = (await mediaService.listMedia(pid)).find(x => x.name === mediaName) || fail('REFERENCE_NOT_FOUND', 'Importe o vídeo de referência neste projeto e escolha-o. Ele serve só de medida: não entra na edição.', 400, 'Informe mediaName: um vídeo importado neste projeto (media_import).');
    if (!m.video || m.isImage) fail('REFERENCE_NOT_VIDEO', 'A referência precisa ser um vídeo.');
    const file = mediaService.resolveMediaFile(pid, m.name);
    let words = null; try { const mi = require('../vision/media-intelligence-service').mediaIntelligenceService, rec = mi.loadRecord(pid, m.name), t = rec ? mi.loadTranscript(pid, rec) : null; words = (t?.segments || []).flatMap(x => (x.words || []).map(w => ({ start: +w.start, end: +w.end }))).filter(w => Number.isFinite(w.start)); } catch {}
    const cal = require('./genre-calibration');
    const measured = await cal.measureFile(file, { duration: m.duration, start, end, words, openingSeconds: GENRES[g].base === 'longform' ? 60 : GENRES[g].base === 'short' ? 10 : 8 });
    const t = cal.targetsFrom(measured, { genre: g });
    if (!Object.keys(t.targets).length && !Object.keys(t.extra).length) fail('NOTHING_MEASURED', `A referência não deu medida utilizável (${(t.notes || []).join(' ')}). Use um trecho com cortes, ou transcreva a referência.`);
    let hash = null; try { hash = await computeFileSha256(file); } catch {}
    if (measured.shots) delete measured.shots.cutTimes;
    const calibration = { version: 1, genre: g, source: { name: m.name, hash, range: measured.range, seconds: measured.seconds }, measured, targets: t.targets, extra: t.extra, derived: t.derived, notes: t.notes, at: new Date().toISOString(), by, rights: 'Só medidas de forma (ritmo, duração de plano, batida, fala). Nenhuma cena, texto, marca ou áudio da referência é copiado.' };
    const r = write(calibration);
    return { ok: true, calibration, profile: describe(g, r.brief.level, calibration), next: 'A partir de agora retention action=audit usa estes alvos (targetBasis: referência do projeto). A referência é só medida: não a coloque na timeline. Outros projetos do workspace reaproveitam com edit_brief action=calibrate fromProject=<id>.' };
  },
  /** Últimas peças do mesmo workspace (para não repetir gênero+abordagem+look sem motivo). */
  recent(pid, limit = 6) {
    try {
      const { storage } = require('../storage');
      const me = storage.getProject(pid), all = storage.listProjects({ workspaceId: me?.workspaceId }) || [];
      const out = [];
      for (const p of all) { if (p.id === pid) continue; let b = null; try { b = JSON.parse(fs.readFileSync(briefFile(p.id), 'utf8')); } catch { continue; } if (genreKey(b.genre)) out.push({ project: p.name || p.id, projectId: p.id, genre: b.genre, level: b.level, approach: b.approach || null, look: b.look || null, at: b.updatedAt, ...(b.calibration ? { calibrated: { genre: b.calibration.genre, source: b.calibration.source?.name || null, at: b.calibration.at } } : {}) }); }
      return out.sort((a, b) => String(b.at).localeCompare(String(a.at))).slice(0, limit);
    } catch { return []; }
  }
};

/** Aviso de repetição: mesma combinação gênero+abordagem(+look) das últimas peças do workspace. */
function sameness(brief, recent) {
  if (!brief?.genre || !recent?.length) return null;
  const same = recent.filter(r => r.genre === brief.genre && (r.approach || null) === (brief.approach || null) && (r.look || null) === (brief.look || null));
  if (same.length < 2) return null;
  return { code: 'SAME_AS_RECENT', count: same.length, message: `As ${same.length} últimas peças deste gênero no workspace usam a mesma abordagem${brief.look ? ' e o mesmo look' : ''} (${brief.approach || 'sem abordagem declarada'}). Se não for identidade de série pedida pelo usuário, escolha outra abordagem (approaches) ou outro look.`, projects: same.map(s => s.project) };
}

module.exports = { GENRES, GENRE_IDS, LEVELS, LEVEL_IDS, BEATS, FAMILY_STEPS, genreKey, levelKey, resolve, steps, describe, catalog, suggest, editBrief, sameness };
