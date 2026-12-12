'use strict';

// Tools MCP de inteligência de mídia, planejamento criativo e ciclo de produção autônoma.
// Onde já existia uma tool com a mesma finalidade, ela foi atualizada (mesmo nome) em vez de duplicada.

const P = { type: 'string', description: 'ID do projeto' };
const MEDIA = { type: 'string', description: 'Nome do arquivo de mídia no projeto (campo "name" de media_list; o displayName também é aceito)' };
const def = (name, description, properties = {}, required = []) => ({
  name,
  description,
  inputSchema: { type: 'object', required: ['projectId', ...required], properties: { projectId: P, ...properties } }
});

const PAGE = {
  offset: { type: 'number', description: 'Paginação: índice do primeiro item (use nextOffset da resposta anterior)' },
  limit: { type: 'number', description: 'Máximo de itens por página' }
};
const RANGE = {
  start: { type: 'number', description: 'Início do intervalo em segundos da mídia' },
  end: { type: 'number', description: 'Fim do intervalo em segundos da mídia' }
};

const SEGMENT_REF = 'Referência a material real: { segmentId } (de media_list_segments) OU { mediaName, start, end } em segundos da mídia. sourceIn/sourceOut ajustam o trecho de um segmento.';

const PLAN_PROPS = {
  title: { type: 'string' },
  direction: { type: 'object', description: 'Direção do vídeo (Diretor de IA): { styleProfile (id de style_list_profiles), styleOverrides (ajustes do manifesto), audience, goal, pace, narrative, hook, effectsIntensity, visualIdentity, captionStrategy, music, ambience, broll, explainerMoments, tone, notes, colorGrade (false = não aplicar a cor do perfil), referenceProfile (id de creative_reference action=profiles: ativa a auditoria de direção — ritmo de planos, ausência do apresentador, repetição de modos/metáforas, títulos que repetem a fala — e devolve estimate.direction.shots), presenter (false quando não há apresentador em quadro), callbacks [metáforas do gancho que retornam] }. O perfil define formato, estilo de legenda, tema dos gráficos, mixagem e limites usados nos avisos.' },
  graphics: { type: 'array', description: 'Componentes gráficos nativos (graphics_list_components): [{ id?, component, params, atItem + atWord (palavra/expressão dita no item; lead em s, padrão 0,25) | atItem/atBeat + offset | start, duration, trackId, transform, theme, rationale }]. Também podem ir dentro do item (structure[].items[].graphics).', items: { type: 'object' } },
  objective: { type: 'string', description: 'Objetivo do vídeo' },
  audience: { type: 'string', description: 'Público-alvo' },
  format: { type: 'object', description: '{ aspectRatio: "16:9"|"9:16"|"1:1"|"4:5", resolution: "720p"|"1080p"|"4k", fps: número ou razão (30000/1001), targetDuration: segundos, platform }' },
  structure: {
    type: 'array',
    description: `Estrutura narrativa em ordem: [{ id?, role: hook|intro|context|development|highlight|climax|cta|outro|other, title, purpose, items: [...] }]. Cada item é um trecho na faixa principal, na ordem em que aparece. ${SEGMENT_REF} Campos do item: id?, removeRanges [{start,end,reason}] (segundos da mídia a cortar de dentro do trecho), trimPauses (true = corta as pausas marcadas como "trim" pela análise, preservando as narrativas), speed, volume, muted, transition {type,duration} (entrada do item), framing {fit: contain|cover|fill, scale, x, y, cropTop…}, layout (presenter|punch-in|split-top|split-bottom|full-visual ou { type, focus:{x,y} normalizado no rosto/objeto, zoom, seam }: gera escala/posição/recorte exatos; em split-top o apresentador vai para a metade de baixo), mode (presenter|real-broll|screen-demo|explainer-2d|explainer-3d|diagram|card|combo|background: o que este plano representa, usado na auditoria de direção), broll [{ segmentId|mediaName+start+end, at (segundos após o início do item) ou atWord, duration, volume, framing, layout (split-top = visual na metade de cima), mode, transition }], title {text, preset, offset, duration}, rationale (justificativa editorial). Imagens usam "duration". Montagem inteligente: fromText/toText (cita as palavras ditas: o trecho começa/termina exatamente nelas, sem timecode), snapToPhrases (bordas no silêncio entre frases), removeDisfluencies ("recommended" | "high" | "all" | [IDs de speech_find_edit_candidates]), audioLead (J-cut: o som do item entra N s antes da imagem) / audioLag (L-cut: o som do item anterior continua N s), camera {preset: push-in|pull-out|punch-in|focus|pan-left|pan-right|ken-burns|drift, intensity 0–1, at | atWord, duration, point {x,y}}, graphics [...]; no B-roll: atWord (entra quando a palavra é dita), camera.`,
    items: { type: 'object' }
  },
  audio: { type: 'array', description: 'Trilhas extras: [{ id?, role: music|sfx|voice|ambience, library (id de sound_library_list: trilha/efeito gerado localmente) | mediaName|segmentId, atWord + atItem (efeito no instante da palavra), start (s na timeline) OU atItem/atBeat (+ align: "end", offset em s, pode ser negativo), sourceIn, sourceOut|duration, volume, fadeIn, fadeOut, syncPeak (SFX: alinha o pico do som ao ponto de corte), fitToVideo (música: corta no fim do vídeo; padrão true) }]', items: { type: 'object' } },
  titles: { type: 'array', description: 'Títulos/textos: [{ id?, text, preset: minimal|cinematic|highlight|lower-third|caption, start OU atItem/atBeat (+offset), duration, style, transform, animation }]', items: { type: 'object' } },
  captions: { type: 'object', description: 'Texto da fala na tela é DECISÃO editorial (transcrição ≠ legenda; padrão none). Respeita editorial_preferences: none bloqueia, selective só aceita phrases/custom, free exige reason para transcript. { mode: none|transcript|custom|phrases, reason (por que este vídeo pede legenda), phrases ["citação" | {quote, nth, kinetic, emphasis}] (só essas frases, nos tempos reais da fala editada), stylePreset: caption|highlight|minimal|cap-karaoke|cap-pop|cap-box|cap-reveal|cap-heat|cap-news|cap-outline, maxChars, maxWords, kinetic: none|highlight|reveal|pop|karaoke|heat (palavra a palavra, sincronizado com a fala), emphasis [palavras em destaque], useProfileStyle (padrão true com perfil), style, transform, items [{text,start,duration}] (custom) }. "transcript" gera legendas a partir da transcrição já analisada, reposicionadas conforme os cortes.' },
  compositions: { type: 'array', description: 'Composições de motion já criadas e revisadas: [{ compositionId, start OU atItem/atBeat (+offset) OU atItem+atWord (+lead: entra N s antes da palavra), duration, trackId, mode (explainer-3d|explainer-2d|diagram|card|screen-demo|combo), layout (split-top quando a composição ocupa só a parte de cima e o apresentador continua embaixo), hold (plano-herói deliberado), callback (retorno intencional de uma metáfora), rationale }]', items: { type: 'object' } },
  markers: { type: 'array', description: 'Marcadores extras: [{ label, category, start OU atItem/atBeat (+offset) }]. Cada beat já gera um marcador de capítulo.', items: { type: 'object' } },
  rhythmMarkers: { type: 'object', description: '{ every: N } cria marcadores de ritmo a cada N batidas da música do plano (requer música analisada)' },
  ducking: { type: 'object', description: '{ enabled, reductionDb } — reduz a música sob a fala (padrão: ativado quando há música)' },
  visualResources: { type: 'array', description: 'Recursos visuais previstos (descrição livre, mediaName ou compositionId)', items: { type: ['object', 'string'] } },
  rationale: { type: 'string', description: 'Justificativa editorial geral' },
  notes: { type: 'string' },
  review: { type: 'object', description: '{ maxCycles } — limite de ciclos de revisão desta produção (padrão 2)' }
};

const PRODUCTION_TOOL_DEFINITIONS = [
  /* ------------------------------------------------------------ inteligência de mídia */
  def('media_analyze_project', 'Analisa as gravações do projeto e monta o índice de segmentos consultável: cenas, trechos pretos/estáticos, movimento, silêncios, pausas (classificadas para preservar as narrativas), picos, batidas e transcrição local com tempos por palavra (Faster-Whisper, opcional). Roda em segundo plano como job; o resultado fica em cache por arquivo e só é refeito se o arquivo mudar. Chamar de novo é seguro: reaproveita o que já existe e retoma análises interrompidas.', {
    mediaNames: { type: 'array', items: { type: 'string' }, description: 'Limitar a estes arquivos (padrão: todas as mídias)' },
    transcribe: { type: 'boolean', description: 'Transcrever a fala (padrão true quando o Faster-Whisper está instalado)' },
    language: { type: 'string', description: 'auto, pt, en, es…' },
    whisperModel: { type: 'string', enum: ['base', 'small', 'medium', 'large-v3'] },
    force: { type: 'boolean', description: 'Ignorar o cache e reanalisar' },
    sceneThreshold: { type: 'number', description: 'Sensibilidade de corte de cena, 0.08–0.85 (padrão 0.3)' },
    noiseDb: { type: 'number', description: 'Limiar de silêncio em dB (padrão -35)' },
    minSilence: { type: 'number', description: 'Duração mínima de silêncio em segundos (padrão 0.3)' },
    waitSeconds: { type: 'number', description: 'Aguardar até N segundos pela conclusão antes de responder (0–120, padrão 20). Se não terminar, acompanhe com media_get_analysis_status.' }
  }),
  def('media_get_analysis_status', 'Estado da análise do projeto: job atual (progresso por arquivo) e resumo por mídia (segmentos, cenas, transcrição, loudness, problemas técnicos, o que está em cache ou desatualizado).', {
    jobId: { type: 'string', description: 'Opcional: consultar um job específico' },
    waitSeconds: { type: 'number', description: 'Aguardar até N segundos se houver job em execução (0–120)' }
  }),
  def('media_cancel_analysis', 'Cancela a análise em execução. O que já foi analisado permanece em cache.', { jobId: { type: 'string' } }),
  def('media_list_segments', 'Lista segmentos reutilizáveis do índice (paginado e compacto): cada um com ID estável, mídia, início/fim reais, tipo (speech|visual|audio|image|custom), trecho da fala, movimento, problemas técnicos, dicas (a-roll, b-roll-candidate…) e tags editoriais. Filtros combináveis. Use detail="full" só quando precisar de todas as características.', {
    mediaName: MEDIA,
    kind: { type: 'string', description: 'speech, visual, audio, image, custom, pause (aceita lista separada por vírgula)' },
    query: { type: 'string', description: 'Texto a procurar na fala, tags, descrição e nome da mídia' },
    tags: { type: 'array', items: { type: 'string' }, description: 'Todas estas tags' },
    anyTags: { type: 'array', items: { type: 'string' }, description: 'Qualquer uma destas tags' },
    role: { type: 'string', description: 'Papel editorial atribuído por media_tag_segments' },
    tagged: { type: 'boolean', description: 'true = só anotados; false = só sem anotação' },
    usableOnly: { type: 'boolean', description: 'Excluir segmentos tecnicamente inutilizáveis (pretos)' },
    includePauses: { type: 'boolean' },
    minDuration: { type: 'number' }, maxDuration: { type: 'number' },
    ...RANGE, ...PAGE,
    detail: { type: 'string', enum: ['compact', 'full'] },
    textLimit: { type: 'number', description: 'Máximo de caracteres de fala por segmento (padrão 160)' },
    match: { type: 'string', enum: ['all', 'any'], description: 'query: "all" (padrão) exige todos os termos; "any" aceita qualquer um e ordena por relevância (anotações > fala > dicas medidas)' },
    rank: { type: 'boolean', description: 'Ordenar por relevância também com match="all"' },
    hints: { type: 'array', items: { type: 'string' }, description: 'Todas estas dicas medidas (ex.: screen-content, camera-footage, person-on-screen, close-up-shot, medium-shot, wide-shot, no-people, on-screen-text, ui-changes, a-roll, b-roll-candidate)' },
    anyHints: { type: 'array', items: { type: 'string' }, description: 'Qualquer uma destas dicas' },
    excludeIssues: { type: 'array', items: { type: 'string' }, description: 'Excluir segmentos com estes problemas (soft_focus, underexposed, overexposed, audio_clipping, black_frames…)' },
    content: { type: 'string', description: 'Tipo de imagem medido: screen | camera | mixed (lista por vírgula)' },
    framing: { type: 'string', description: 'Plano pelo maior rosto: close-up | medium | wide' },
    people: { type: 'boolean', description: 'true = pessoa em quadro (rosto em ≥60% das amostras); false = sem rostos' },
    minTechnicalScore: { type: 'number', description: '0–1: qualidade técnica mínima (foco, exposição, clipping, confiança da transcrição)' },
    evidence: { type: 'boolean', description: 'Anexa uma folha de contato com o quadro representativo de cada segmento devolvido (#n = ordem da lista), para conferir visualmente' }
  }),
  def('media_get_segment', 'Detalhes completos de um segmento: fala, características visuais e de áudio, qualidade técnica, pausas internas (com sugestão de corte), cortes de cena, picos, batidas e quadros representativos. words=true inclui os tempos por palavra; includeFrames=true devolve os quadros como imagem.', {
    segmentId: { type: 'string' }, words: { type: 'boolean' }, includeFrames: { type: 'boolean' }
  }, ['segmentId']),
  def('media_get_storyboard', 'Storyboard de uma mídia por tempo: quadros representativos com timecode real, cena, segmento e fala associada. Devolve uma folha de contato (uma única imagem com todos os quadros numerados) para inspeção visual. Use start/end para um trecho e interval para amostragem regular.', {
    mediaName: MEDIA, ...RANGE,
    maxFrames: { type: 'number', description: '1–30 (padrão 12)' },
    interval: { type: 'number', description: 'Um quadro a cada N segundos (em vez dos quadros representativos por segmento)' },
    sheet: { type: 'boolean', description: 'false = só metadados, sem imagem' }
  }, ['mediaName']),
  def('media_get_frame', 'Devolve um quadro específico da gravação original como imagem (não precisa renderizar nada). Para ver o resultado editado use render_frame.', {
    mediaName: MEDIA,
    time: { type: 'number', description: 'Instante em segundos da mídia' },
    width: { type: 'number', description: 'Largura em px, 160–1920 (padrão 640)' }
  }, ['mediaName', 'time']),
  def('media_get_transcript_range', 'Fala de um intervalo de uma mídia, sem carregar a transcrição inteira: frases com início/fim e confiança. words=true inclui tempos e probabilidade por palavra. O texto é o original do reconhecimento; baixa confiança indica incerteza.', {
    mediaName: MEDIA, ...RANGE, words: { type: 'boolean' }, maxChars: { type: 'number', description: 'Limite de texto por resposta (padrão 6000); continue com nextStart' }
  }, ['mediaName']),
  def('media_search_transcript', 'Procura termos ou frases na fala de todas as mídias analisadas (ignora acentos e maiúsculas). Devolve o instante exato, a frase e o segmento de cada ocorrência.', {
    query: { type: 'string' }, mediaName: MEDIA, anyTerm: { type: 'boolean', description: 'true = qualquer termo; padrão = frase em sequência' }, limit: { type: 'number' }
  }, ['query']),
  def('media_get_audio_events', 'Eventos de áudio de uma mídia em um intervalo: silêncios, pausas da fala (com tipo, se é narrativa e o corte sugerido), clipping, picos de intensidade e batidas aproximadas; mais resumo de loudness (LUFS, pico), andamento e quanto tempo de pausa pode ser removido.', {
    mediaName: MEDIA, ...RANGE,
    types: { type: 'array', items: { type: 'string', enum: ['silence', 'pause', 'clipping', 'peak', 'beat'] }, description: 'Padrão: silence, pause, clipping, peak' },
    ...PAGE
  }, ['mediaName']),
  def('media_get_visual_events', 'Eventos visuais de uma mídia em um intervalo: cenas (cortes), trechos pretos, trechos estáticos/congelados e mudanças de movimento; mais resolução, FPS, orientação e duração.', {
    mediaName: MEDIA, ...RANGE,
    types: { type: 'array', items: { type: 'string', enum: ['scene', 'black', 'frozen', 'motion_change'] } },
    ...PAGE
  }, ['mediaName']),
  def('media_tag_segments', 'Grava a interpretação editorial do agente no índice: tags, descrição do que acontece, papel narrativo, nota e relevância. Cada item referencia um segmento existente (segmentId) ou define um trecho próprio (mediaName + start + end), que passa a ser um segmento reutilizável. As anotações sobrevivem a reanálises.', {
    segments: {
      type: 'array',
      description: '[{ segmentId | mediaName+start+end, tags, addTags, removeTags, description, role, rating (1–5), relevant, notes }]',
      items: { type: 'object' }
    }
  }, ['segments']),
  def('media_correct_transcript', 'Corrige palavras mal reconhecidas na transcrição salva (ex.: "acessa" → "acesa", nome próprio, termo técnico) sem retranscrever: os tempos das palavras são preservados, o texto original fica registrado e índice, busca, candidatos de corte e legendas geradas depois passam a usar o texto corrigido. Por padrão também atualiza as legendas já colocadas na timeline que exibem aquela palavra (nova revisão; edições manuais diferentes não são tocadas). Não remove fala: para cortar, use removeRanges no plano.', {
    mediaName: MEDIA,
    corrections: {
      type: 'array', minItems: 1, maxItems: 200,
      description: '[{ find: "texto reconhecido", replace: "texto correto", near?: segundos da mídia (escolhe a ocorrência mais próxima), all?: true (todas) } | { start, end, replace } (palavras cujo meio cai no intervalo, em segundos da mídia)]',
      items: {
        type: 'object', required: ['replace'],
        properties: { find: { type: 'string' }, replace: { type: 'string', minLength: 1 }, near: { type: 'number' }, all: { type: 'boolean' }, start: { type: 'number' }, end: { type: 'number' } }
      }
    },
    updateCaptions: { type: 'boolean', description: 'Atualizar legendas existentes na timeline (padrão true)' },
    dryRun: { type: 'boolean', description: 'Só mostrar o que seria trocado' },
    expectedRevision: { type: 'string', description: 'Revisão esperada da timeline (controle de conflito ao atualizar legendas)' }
  }, ['mediaName', 'corrections']),
  def('media_transcribe','Transcreve mídias do projeto com Faster-Whisper local (tempos por palavra) e atualiza o índice. Equivale a media_analyze_project com transcribe=true; nunca inventa texto: sem Faster-Whisper instalado, informa a indisponibilidade.', {
    mediaName: MEDIA, language: { type: 'string' }, whisperModel: { type: 'string', enum: ['base', 'small', 'medium', 'large-v3'] }, waitSeconds: { type: 'number' }
  }),

  /* ------------------------------------------------------------ planejamento criativo */
  def('creative_plan_create', 'Cria um plano criativo persistente para o vídeo. O plano descreve objetivo, formato, público, estrutura narrativa, segmentos escolhidos, cortes, B-roll, títulos, legendas, música e justificativas — sempre referenciando mídias e timecodes reais. Um plano não é o vídeo: valide (creative_plan_validate), aplique (creative_plan_apply), revise e exporte.', {
    planId: { type: 'string', description: 'Opcional: ID próprio (torna a criação idempotente)' },
    ...PLAN_PROPS
  }),
  def('creative_plan_get', 'Lê um plano criativo. Sem planId, lista os planos do projeto com estado e revisão.', {
    planId: { type: 'string' }
  }),
  def('creative_plan_update', 'Atualiza um plano (gera nova revisão). "patch" substitui campos de primeiro nível (ex.: structure inteira, audio, titles, captions). "operations" faz alterações pontuais sem reenviar tudo: { op: upsertBeat, beat, position? } | { op: removeBeat, beatId } | { op: moveBeat, beatId, position } | { op: upsertItem, beatId?, item, position? } | { op: removeItem, itemId }.', {
    planId: { type: 'string' },
    expectedPlanRevision: { type: 'number', description: 'Revisão do plano que você leu (evita sobrescrever alterações de outro cliente)' },
    patch: { type: 'object', description: 'Mesmos campos de creative_plan_create', properties: PLAN_PROPS },
    operations: { type: 'array', items: { type: 'object' } },
    summary: { type: 'string', description: 'Resumo da alteração para o histórico' }
  }, ['planId']),
  def('creative_plan_validate', 'Valida o plano contra o projeto real: mídias e segmentos existentes, timecodes dentro da duração, faixas compatíveis, transições e âncoras válidas, cortes no meio de palavras, trechos com problemas técnicos e duração estimada versus a meta. Devolve erros (bloqueiam a aplicação), avisos e a estimativa por beat.', {
    planId: { type: 'string' }
  }, ['planId']),
  def('creative_plan_apply', 'Converte um plano válido em operações reais da timeline, em uma única transação por chamada (pode ser feito por passagens: montagem, visual, áudio): trechos na ordem narrativa, cortes internos, B-roll, áudio, títulos, legendas, composições, transições, enquadramento e marcadores de capítulo/ritmo. Os clipes ficam editáveis e têm IDs determinísticos (prefixo do plano): reaplicar substitui apenas os clipes do próprio plano. A revisão anterior fica como snapshot (timeline_restore_revision). Reaplicar a mesma revisão do plano não faz nada.', {
    planId: { type: 'string' },
    expectedRevision: { type: 'string', description: 'Revisão da timeline esperada (controle de concorrência)' },
    expectedPlanRevision: { type: 'number' },
    clearTimeline: { type: 'boolean', description: 'Esvaziar a timeline antes (montagem do zero). Padrão: mantém clipes que não são do plano.' },
    startAt: { type: 'number', description: 'Instante da timeline onde o plano começa (padrão 0)' },
    dryRun: { type: 'boolean', description: 'Devolve as operações que seriam aplicadas, sem alterar a timeline' },
    force: { type: 'boolean', description: 'Reaplicar mesmo que esta revisão do plano já tenha sido aplicada' },
    discardManualEdits: { type: 'boolean', description: 'Ao reaplicar, descartar ajustes manuais feitos nos clipes do plano depois da última aplicação (padrão: preservar e listar em preservedEdits)' },
    passes: { type: 'array', items: { type: 'string', enum: ['assembly', 'visual', 'audio'] }, description: 'Passagens a aplicar (padrão: todas). assembly = B montagem (cortes, B-roll, J/L, títulos, marcadores); visual = C (componentes, câmera, legendas, cor); audio = D (música, SFX, ambiente, ducking). Reaplicar uma passagem troca só os clipes dela.' }
  }, ['planId']),

  /* ------------------------------------------------------------ produção */
  def('production_get_status', 'Ponto de retomada da produção: fase atual, próximo passo sugerido, estado da análise, planos, revisão da timeline, renders (incluindo interrompidos), ciclos de revisão usados, arquivos exportados e as últimas operações MCP recebidas. Use ao iniciar ou recuperar uma sessão — tudo vem de dados persistidos.', {
    activityLimit: { type: 'number', description: 'Quantas operações recentes incluir (padrão 25)' },
    maxReviewCycles: { type: 'number', description: 'Opcional: redefine o limite de ciclos de revisão do projeto' }
  }),

  /* ------------------------------------------------------------ render e revisão (tools existentes, ampliadas) */
  def('render_frame', 'Renderiza um ou mais quadros da timeline editada (mesmo compositor do preview e da exportação) e devolve a imagem. Com "times", devolve uma folha de contato com vários instantes — avalia enquadramento, texto e legendas sem exportar o vídeo.', {
    time: { type: 'number', description: 'Instante em segundos da timeline' },
    times: { type: 'array', items: { type: 'number' }, description: 'Vários instantes (até 12) em uma única imagem' },
    width: { type: 'number', description: 'Largura em px (padrão 960; em folha de contato cada quadro é reduzido)' },
    format: { type: 'string', enum: ['jpeg', 'png'] }
  }),
  def('render_preview', 'Renderiza um preview rápido (720p) da timeline atual como job. Use range para avaliar só um trecho curto sem exportar o vídeo inteiro. Acompanhe com render_get_status; inspecione com qa_analyze_export (jobId).', {
    range: { type: 'object', description: '{ start, end } em segundos da timeline', properties: { start: { type: 'number' }, end: { type: 'number' } } },
    start: { type: 'number', description: 'Atalho: start e end juntos valem como range' },
    end: { type: 'number' },
    aspectRatio: { type: 'string', enum: ['16:9', '9:16', '1:1', '4:5'] },
    fps: { anyOf: [{ type: 'number', minimum: 1, maximum: 240 }, { type: 'string', pattern: '^[0-9]+/[1-9][0-9]*$' }] },
    waitSeconds: { type: 'number', description: 'Aguardar até N segundos pela conclusão (0–600)' },
    waitForCompletion: { type: 'boolean', description: 'Aguardar até terminar (pode exceder o tempo limite do cliente em vídeos longos; prefira waitSeconds)' }
  }),
  def('render_export', 'Exporta o vídeo final (MP4/H.264, NVENC quando disponível) como job. A produção só está concluída quando este job termina e o arquivo é válido (confira com qa_analyze_export).', {
    format: { type: 'string', enum: ['mp4', 'hevc', 'prores', 'alpha', 'gif', 'mp3', 'wav', 'png', 'pngalpha'], description: 'Arquivo de saída (padrão mp4). hevc/prores: vídeo; alpha: ProRes 4444 com fundo transparente; pngalpha: quadro PNG transparente; gif: até 720 px, 15 fps, sem som; mp3/wav: só a mixagem; png: o quadro em `time`' },
    time: { type: 'number', description: 'Só com format=png: segundo da timeline do quadro' },
    aspectRatio: { type: 'string', enum: ['16:9', '9:16', '1:1', '4:5'] },
    resolution: { type: 'string', enum: ['720p', '1080p', '4k'] },
    fps: { anyOf: [{ type: 'number', minimum: 1, maximum: 240 }, { type: 'string', pattern: '^[0-9]+/[1-9][0-9]*$' }] },
    quality: { type: 'string', enum: ['low', 'medium', 'high'] },
    range: { type: 'object', description: '{ start, end } para exportar só um trecho', properties: { start: { type: 'number' }, end: { type: 'number' } } },
    start: { type: 'number', description: 'Atalho: start e end juntos valem como range' },
    end: { type: 'number' },
    engine: { type: 'string', enum: ['canvas', 'ffmpeg-legacy'], description: 'canvas (padrão): mesmo compositor do preview do editor' },
    waitSeconds: { type: 'number', description: 'Aguardar até N segundos pela conclusão (0–600)' },
    waitForCompletion: { type: 'boolean' }
  }),
  def('qa_analyze_project', 'Revisão técnica determinística da timeline. Cada problema traz código, severidade (error|warning|info), categoria, intervalo de tempo, clipe e, quando possível, a operação sugerida: buracos sem imagem, sobreposição na mesma faixa, mídia/composição ausente, cortes no meio de palavra, silêncio não planejado, volume excessivo, clipping, texto ilegível/pequeno/fora do quadro, legendas sobrepostas ou rápidas demais, quadros pretos na origem. Não gera nota de qualidade. reviewCycle=true conta como um ciclo de revisão.', {
    reviewCycle: { type: 'boolean', description: 'Registrar como ciclo de revisão (padrão false)' },
    maxReviewCycles: { type: 'number', description: 'Redefine o limite de ciclos (padrão 2)' },
    severity: { type: 'string', enum: ['error', 'warning', 'info'], description: 'Devolver apenas problemas desta severidade ou mais graves' }
  }),
  def('qa_analyze_export', 'Inspeciona um arquivo renderizado (preview ou exportação): validade do vídeo, duração esperada, quadros pretos inesperados, faixa de áudio ausente, silêncios, loudness (LUFS) e pico; devolve uma folha de contato com quadros do arquivo para revisão visual e inclui a revisão da timeline. Conta como um ciclo de revisão (padrão: até 2 por rodada de produção).', {
    jobId: { type: 'string', description: 'Job de render a inspecionar (recomendado)' },
    exportFileName: { type: 'string', description: 'Ou o nome do arquivo; sem nada, usa o MP4 mais recente' },
    frames: { type: 'number', description: 'Quantidade de quadros na folha de contato, 3–12 (padrão 6)' },
    reviewCycle: { type: 'boolean', description: 'false = não contar como ciclo de revisão' },
    maxReviewCycles: { type: 'number' },
    severity: { type: 'string', enum: ['error', 'warning', 'info'] }
  })
];

/** Tools antigas absorvidas pelas novas: continuam funcionando para clientes existentes, mas não são mais anunciadas. */
const HIDDEN_TOOLS = ['media_search_segments'];

const PRODUCTION_TOOL_SCOPES = {
  media_analyze_project: 'edit',
  media_get_analysis_status: 'read',
  media_cancel_analysis: 'edit',
  media_list_segments: 'read',
  media_get_segment: 'read',
  media_get_storyboard: 'read',
  media_get_frame: 'read',
  media_get_transcript_range: 'read',
  media_search_transcript: 'read',
  media_get_audio_events: 'read',
  media_get_visual_events: 'read',
  media_tag_segments: 'edit',
  media_correct_transcript: 'edit',
  media_transcribe: 'edit',
  creative_plan_create: 'edit',
  creative_plan_get: 'read',
  creative_plan_update: 'edit',
  creative_plan_validate: 'read',
  creative_plan_apply: 'edit',
  production_get_status: 'read',
  render_frame: 'render',
  render_preview: 'render',
  render_export: 'render',
  qa_analyze_project: 'read',
  qa_analyze_export: 'read'
};

const { DIRECTOR_TOOL_DEFINITIONS, DIRECTOR_TOOL_SCOPES } = require('./director');
PRODUCTION_TOOL_DEFINITIONS.push(...DIRECTOR_TOOL_DEFINITIONS);
Object.assign(PRODUCTION_TOOL_SCOPES, DIRECTOR_TOOL_SCOPES);

module.exports = { PRODUCTION_TOOL_DEFINITIONS, PRODUCTION_TOOL_SCOPES, HIDDEN_TOOLS };
