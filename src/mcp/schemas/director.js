'use strict';

// Tools do Diretor de IA: compreensão progressiva, estilo, componentes gráficos, biblioteca sonora e evidência de revisão.
// Poucas tools, em lote. Todas trabalham sobre a timeline canônica (nada de pipeline paralelo).

const P = { type: 'string', description: 'ID do projeto' };
const MEDIA = { type: 'string', description: 'Nome do arquivo de mídia no projeto (media_list)' };
const def = (name, description, properties = {}, required = [], needsProject = true) => ({
  name,
  description,
  inputSchema: { type: 'object', required: needsProject ? ['projectId', ...required] : required, properties: needsProject ? { projectId: P, ...properties } : properties }
});

const DIRECTOR_TOOL_DEFINITIONS = [
  def('media_get_overview', 'Primeiro passo da compreensão progressiva: visão compacta de TODAS as gravações em uma chamada — duração, tipo, resumo da fala (início e fim do que foi dito, palavras por minuto), loudness, cenas, segmentos, hesitações/retomadas detectadas e problemas técnicos. Com images=true (padrão) inclui uma folha de contato com quadros de cada mídia. Clientes sem visão: use images=false e trabalhe pela transcrição, eventos de áudio e metadados. Depois aprofunde com media_get_storyboard, media_get_transcript_range, speech_find_edit_candidates e media_get_clip só onde precisar.', {
    images: { type: 'boolean', description: 'Incluir folha de contato (padrão true)' },
    framesPerMedia: { type: 'number', description: '1–4 quadros por mídia na folha (padrão 2)' },
    speechChars: { type: 'number', description: 'Caracteres de fala por mídia no resumo (padrão 280)' }
  }),
  def('speech_find_edit_candidates', 'Propõe cortes na fala a partir da transcrição local (português e inglês): hesitações ("é…", "hum", "tipo" isolado), gaguejos, palavras recomeçadas, marcadores de correção ("quer dizer", "ou melhor", "vou repetir") e retomadas (frase dita de novo — mantém a última tomada). Cada candidato traz o intervalo exato na mídia (já com respiro, no silêncio), contexto, confiança e recomendação (cut | review). São propostas mecânicas: decida no contexto. Para aplicar: removeDisfluencies no item do plano ("recommended", "high", "all" ou lista de IDs) ou removeRanges.', {
    mediaName: { ...MEDIA, description: 'Uma mídia; sem isto, todas as mídias com transcrição' },
    start: { type: 'number' }, end: { type: 'number' },
    minConfidence: { type: 'string', enum: ['low', 'medium', 'high'] },
    phrases: { type: 'boolean', description: 'Incluir as frases (blocos de respiração) com cutIn/cutOut seguros para cortar' }
  }),
  def('speech_edit', 'Edição direta orientada pela fala sobre a TIMELINE EDITADA (mesma operação da interface e do agente MCP; transcrição nunca cria legendas visíveis automaticamente). Ações: document (lê blocos de fala, palavras com IDs estáveis, pausas acústicas, candidatos de disfluência projetados na timeline e overdubs), cut (recorta palavras selecionadas por wordIds, quote ou ranges, com ajuste opcional ao silêncio e ripple em 1 transação reversível por undo), first-cut (primeiro corte de gravação falada: retomadas e hesitações recomendadas + pausas longas, numa transação), remove-pauses (encurta pausas longas preservando respiro), remove-candidates (remove hesitações/gaguejos/retomadas direto na timeline editada), highlight-keyword (cria destaque tipográfico presenter_fx keyword ancorado na frase), overdub-plan (planeja substituição local com contexto e lista perfis de clonagem autorizados), overdub-preview (gera prévia contextual local para escuta e ajuste de duração/prosódia/transições antes de aplicar) e overdub-apply (aplica substituição não destrutiva e reversível por undo; em vídeo com apresentador substitui apenas o áudio sem presumir sincronia labial).', {
    action: { type: 'string', enum: ['document', 'cut', 'first-cut', 'remove-pauses', 'remove-candidates', 'highlight-keyword', 'overdub-plan', 'overdub-preview', 'overdub-apply'] },
    includePauses: { type: 'boolean' },
    includeCandidates: { type: 'boolean' },
    minPauseSeconds: { type: 'number', minimum: 0.2, maximum: 10 },
    minConfidence: { type: 'string', enum: ['low', 'medium', 'high'] },
    wordIds: { type: 'array', items: { type: 'string' }, maxItems: 500 },
    ranges: { type: 'array', maxItems: 200, items: { type: 'object', properties: { clipId: { type: 'string' }, ownerClipId: { type: 'string' }, start: { type: 'number' }, end: { type: 'number' }, snap: { type: 'boolean' } } } },
    quote: { type: 'string', maxLength: 600 },
    after: { type: 'number', minimum: 0 },
    start: { type: 'number', minimum: 0 },
    end: { type: 'number', minimum: 0 },
    ripple: { type: 'boolean' },
    snapToSilence: { type: 'boolean' },
    minDuration: { type: 'number', minimum: 0.25, maximum: 10 },
    keepBreath: { type: 'number', minimum: 0.04, maximum: 2 },
    acousticOnly: { type: 'boolean' },
    pauseIds: { type: 'array', items: { type: 'string' }, maxItems: 200 },
    includeEdges: { type: 'boolean' },
    mode: { type: 'string', enum: ['recommended', 'high', 'all'] },
    types: { type: 'array', items: { type: 'string' } },
    ids: { type: 'array', items: { type: 'string' }, maxItems: 200 },
    text: { type: 'string', maxLength: 400 },
    dim: { type: 'number', minimum: 0, maximum: 1 },
    params: { type: 'object' },
    clipId: { type: 'string' },
    replacementText: { type: 'string', maxLength: 600 },
    contextWords: { type: 'integer', minimum: 0, maximum: 6 },
    voiceId: { type: 'string' },
    modelId: { type: 'string' },
    cloneMode: { type: 'string', enum: ['icl', 'x-vector', 'prompt'] },
    seed: { type: ['integer', 'null'], minimum: 0, maximum: 2147483647 },
    device: { type: 'string', enum: ['cuda', 'cpu'] },
    sampling: { type: 'object' },
    previewId: { type: 'string' },
    crossfadeMs: { type: 'number', minimum: 0, maximum: 500 },
    fitDuration: { type: 'boolean' },
    speed: { type: 'number', minimum: 0.75, maximum: 1.35 },
    trimIn: { type: 'number', minimum: 0 },
    trimOut: { type: 'number', minimum: 0 },
    gainDb: { type: 'number', minimum: -18, maximum: 18 },
    matchVoiceChain: { type: 'boolean' },
    matchLoudness: { type: 'boolean' },
    updateCaptions: { type: 'boolean' },
    dryRun: { type: 'boolean' },
    expectedRevision: { type: 'string' }
  }, ['action']),
  def('media_get_clip', 'Trecho curto (até 20 s) de uma gravação original ou da timeline editada, para clientes que conseguem ouvir/assistir: gera um MP4 local e devolve o caminho; com includeAudio=true também anexa o áudio do trecho (MP3) como conteúdo de áudio MCP; com frames>0 anexa uma tira de quadros do trecho (alternativa para clientes só com imagem).', {
    source: { type: 'string', enum: ['media', 'timeline'], description: 'media (padrão) = gravação original; timeline = vídeo editado (renderiza só o trecho)' },
    mediaName: MEDIA,
    start: { type: 'number' }, end: { type: 'number' },
    includeAudio: { type: 'boolean' },
    frames: { type: 'number', description: '0–8 quadros na tira (padrão 4)' }
  }, ['start', 'end']),

  def('style_list_profiles', 'Perfis de estilo de edição (YouTube Dinâmico, Explicativo Premium, Documentário Cinematográfico, Shorts/Reels/TikTok e perfis próprios do workspace). Sem profileId: lista com resumo. Com profileId: manifesto completo e editável (ritmo, câmera, legendas, tipografia, paleta, gráficos, transições, B-roll, áudio, revisão e regras). Use o id em direction.styleProfile do plano.', {
    profileId: { type: 'string' },
    overrides: { type: 'object', description: 'Opcional: pré-visualizar o perfil com estes ajustes (mesma forma do manifesto)' }
  }),
  def('style_save_profile', 'Cria ou atualiza um perfil de estilo próprio do workspace do projeto (herda de outro perfil com "extends" e muda só o que precisar). delete=true remove um perfil próprio. Perfis embutidos não são alterados: crie um derivado.', {
    profile: { type: 'object', description: '{ id, name, extends: "youtube-dynamic"|…, description, pacing, camera, captions, typography, palette, graphics, transitions, broll, audio, review, rules, formats, color }' },
    delete: { type: 'string', description: 'ID do perfil próprio a remover' }
  }),
  def('style_apply_profile', 'Aplica um perfil de estilo à timeline atual, numa única transação: estilo de todas as legendas (incluindo modo palavra a palavra), tema de todos os componentes gráficos e correção de cor dos clipes de vídeo (quando o perfil define). Não mexe em cortes nem áudio. Útil para trocar o visual de uma edição pronta.', {
    profileId: { type: 'string' },
    overrides: { type: 'object' },
    captions: { type: 'boolean', description: 'Restilizar legendas (padrão true)' },
    graphics: { type: 'boolean', description: 'Aplicar tema aos componentes (padrão true)' },
    color: { type: 'boolean', description: 'Aplicar correção de cor do perfil (padrão true)' },
    expectedRevision: { type: 'string' }
  }, ['profileId']),

  def('graphics_list_components', 'Catálogo de componentes gráficos nativos (renderizados pelo mesmo compositor do preview e da exportação; continuam editáveis na timeline): títulos cinematográficos, lower-thirds, capítulos, callouts com tracking, setas, destaques, gráficos de barras e linhas, contadores, comparação antes/depois, cards, diagramas, mock de interface e texto cinético. Cada um traz parâmetros com tipo, padrão e limites. preview=true devolve uma folha com todos os componentes renderizados (ou só os pedidos em components).', {
    components: { type: 'array', items: { type: 'string' } },
    category: { type: 'string', description: 'titles, annotation, data, explainer' },
    preview: { type: 'boolean' },
    profileId: { type: 'string', description: 'Pré-visualizar com o tema deste perfil' }
  }, [], false),
  def('graphics_add', 'Adiciona ou atualiza componentes gráficos na timeline, em lote e numa única transação. Item novo: { component, params, start | (mediaName + atWord [+ after]) , duration, lead, trackId, transform, theme, clipId? }. Item com clipId de um componente existente: atualiza params (mescla), tema, tempo ou duração. atWord ancora no instante em que a palavra é dita na timeline editada. Sem trackId, escolhe uma faixa de sobreposição livre.', {
    items: { type: 'array', items: { type: 'object' } },
    profileId: { type: 'string', description: 'Tema dos componentes novos (padrão: perfil do plano ativo)' },
    expectedRevision: { type: 'string' }
  }, ['items']),

  def('sound_library_list', 'Biblioteca sonora local: (1) sons sintetizados no próprio computador (originais) — trilhas de fundo com BPM/clima e duração ajustável, whooshes, risers, ambientes; (2) gravações reais CC0 vendorizadas (Kenney: cliques, switches, ticks, pops, confirmações, erros, glitches, ~130 impactos de materiais e 85 vinhetas curtas). (3) bibliotecas profissionais importadas pelo usuário (ex.: Sonniss GDC — sound_design action=sources), listadas primeiro, com papel (role), medição BS.1770 (momentaryMaxLufs, ataque, cauda) e qualidade. Cada som traz categoria, intensidade, duração, uso recomendado, origem e licença. Filtre por category, source (generated|pack|local) ou query (texto). Nunca invente arquivos: use os ids daqui.', {
    category: { type: 'string', description: 'Uma ou mais (vírgula): music, jingle, whoosh, tap, click, tick, pop, impact, riser, chime, paper, ui, glitch, ambience' },
    mood: { type: 'string' },
    source: { type: 'string', enum: ['generated', 'pack', 'local'] },
    query: { type: 'string', description: 'Busca textual no id/uso (ex.: "metal", "erro", "8-bit", "contador")' },
    maxIntensity: { type: 'number', minimum: 1, maximum: 4 },
    limit: { type: 'number', minimum: 1, maximum: 400 },
    offset: { type: 'number', minimum: 0, description: 'Para ver mais: o nextOffset da resposta anterior' }
  }, [], false),
  def('sound_library_place', 'Coloca sons da biblioteca na timeline em lote (uma transação): gera o arquivo localmente, importa como mídia do projeto e cria os clipes. Item: { soundId, start | atClip (+ align: start|end, offset), duration (trilhas/ambientes), syncPeak (alinha o pico do efeito ao instante), level (dB relativo ao alvo do papel; padrão 0), role (impact|boom|drop|whoosh|swipe|riser|glitch|pop|tap|click|ui|chime|paper|typing|...; padrão: detectado), maxDuration, fadeIn, fadeOut, trackId, clipId }. O VOLUME É AUTOMÁTICO: cada efeito é medido (loudness momentânea) e posicionado abaixo da voz pelo papel (impactos −3 dB, whooshes −7, cliques −12…; −3 dB a mais sobre palavras). "volume" manual só em último caso — avisa se passar da voz. Efeitos simultâneos vão para faixas separadas; música entra na faixa de música com ducking.', {
    items: { type: 'array', items: { type: 'object' } },
    expectedRevision: { type: 'string' }
  }, ['items']),

  def('audio_balance', 'Mixagem com a voz em primeiro lugar, numa transação: mede a loudness real (BS.1770) de cada clipe de voz, música e efeito; nivela cada trecho de voz ao alvo do preset; reposiciona trilha (abaixo da voz, com ducking broadband, dynamic-eq ou hybrid), ambiente e cada efeito pelo papel (impacto, whoosh, clique…) relativo à voz; liga normalização do master (LUFS/true peak do preset). Clipes com audio.levelLocked e, para agentes, trechos protegidos não são alterados. Rode depois de inserir narração/sons e antes de exportar; dryRun mostra as mudanças.', {
    preset: { type: 'string', enum: ['shorts', 'youtube', 'podcast', 'cinematic'], description: 'shorts: voz −16, master −14 LUFS; youtube: voz −17, master −14; podcast: voz −18, master −16; cinematic: voz −20, master −16' },
    voiceLufs: { type: 'number', description: 'Alvo da voz (sobrepõe o preset)' },
    treatVoice: { anyOf: [{ type: 'boolean' }, { type: 'string', enum: ['replace'] }], description: 'Tratar a voz gravada antes de nivelar: mede cada mídia de voz (BS.1770 + bandas + ruído conservador) e aplica a cadeia derivada (passa-altas, denoise conservador quando há ruído estacionário, embolamento, compressor, de-esser, presença, ar). Preview e export ouvem a mesma cadeia. Clipes já tratados ficam como estão ("replace" refaz).' },
    denoise: { anyOf: [{ type: 'boolean' }, { type: 'number', minimum: 0, maximum: 1 }], description: 'Sobrepõe a intensidade de denoise no treatVoice (false = desliga, 0..1 = intensidade manual).' },
    duckingMode: { type: 'string', enum: ['broadband', 'dynamic-eq', 'hybrid'], description: 'Modo de ducking da música sob a fala: broadband (padrão retrocompatível), dynamic-eq (recorta só a faixa vocal preservando graves/agudos) ou hybrid (volume suave + recorte vocal).' },
    carveDb: { type: 'number', minimum: -24, maximum: 0, description: 'Profundidade do recorte vocal em dB para dynamic-eq/hybrid (padrão −9 dB).' },
    carveFreqHz: { type: 'number', minimum: 300, maximum: 4000, description: 'Frequência central do recorte vocal em Hz (padrão 1200 Hz).' },
    music: { type: 'boolean', description: 'Ajustar trilha (padrão true)' },
    effects: { type: 'boolean', description: 'Ajustar efeitos (padrão true)' },
    master: { type: 'boolean', description: 'Ligar normalização do master (padrão true)' },
    dryRun: { type: 'boolean' },
    expectedRevision: { type: 'string' }
  }),

  def('review_get_evidence', 'Passagem E (revisão): evidência objetiva da edição atual, sem renderizar o vídeo. Editorial: transcrição como ficou após os cortes, cada corte com as palavras dos dois lados, cortes dentro de palavras, trechos repetidos, silêncios, hesitações que sobraram, ritmo dos planos contra o perfil. Visual: componentes, densidade, câmera, transições, legendas (velocidade de leitura, cobertura). Áudio: voz (LUFS), música abaixo da voz (dB, com ducking), efeitos alinhados ao que aparece, densidade. frames=true anexa uma folha com quadros logo antes/depois dos cortes. A avaliação subjetiva é sua: use isto + render_frame/render_preview.', {
    include: { type: 'array', items: { type: 'string', enum: ['editorial', 'visual', 'audio'] } },
    frames: { type: 'boolean', description: 'Folha de quadros em torno dos cortes (até 6 cortes)' },
    cutTimes: { type: 'array', items: { type: 'number' }, description: 'Cortes específicos para a folha de quadros' },
    planId: { type: 'string' },
    transcriptLimit: { type: 'number', description: 'Máximo de blocos da transcrição editada (padrão 60)' }
  })
];

const DIRECTOR_TOOL_SCOPES = {
  media_get_overview: 'read',
  speech_find_edit_candidates: 'read',
  speech_edit: 'read',
  media_get_clip: 'render',
  style_list_profiles: 'read',
  style_save_profile: 'edit',
  style_apply_profile: 'edit',
  graphics_list_components: 'read',
  graphics_add: 'edit',
  sound_library_list: 'read',
  sound_library_place: 'edit',
  audio_balance: 'edit',
  review_get_evidence: 'read'
};

module.exports = { DIRECTOR_TOOL_DEFINITIONS, DIRECTOR_TOOL_SCOPES };
