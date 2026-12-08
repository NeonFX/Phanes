'use strict';
// Acabamento: tratamento do áudio gravado, edição pela transcrição, miniaturas, cortes de vídeo longo e cortes verticais.
// A interface usa as mesmas ferramentas (POST /api/finishing), então o que o agente faz aparece igual na tela.
const S = { type: 'string' }, B = { type: 'boolean' }, N = { type: 'number' };

const CLEANUP = {
  type: ['object', 'string', 'null'],
  description: 'Limpeza: "recommended" (pela medida), "light" | "medium" | "strong", null (desliga) ou campos { denoise 0–1, hum 0|50|60, declick, declip, gate 0–1 (reduz o fundo entre as frases) }.'
};
const VOICE = {
  type: ['object', 'string', 'null'],
  description: 'Voz: "recommended" (deriva a cadeia pela medida; 10–60 s), predefinição "natural" | "podcast" | "narration" | "phone", null (desliga) ou campos { hpf 60–140 Hz, mudGain −8–0 dB, ratio 1–6, thresholdDb, deess 0–0.95, presenceGain −6–6 dB, airGain 0–4 dB, makeupDb }.'
};

const FINISHING_TOOL_DEFINITIONS = [{
  name: 'audio_treatment',
  description:
    'Tratamento do áudio gravado (voz de apresentador, narração, entrevista), não destrutivo. Duas camadas: ' +
    'LIMPEZA tira o que não é voz — ruído de fundo (afftdn com o perfil do ruído medido num trecho sem fala), zumbido de rede 50/60 Hz e harmônicos, estalos, saturação e o fundo entre as frases. Vira um arquivo derivado em cache (como proxy), alinhado amostra a amostra com o original: o preview e a exportação ouvem o mesmo sinal. ' +
    'VOZ ajusta timbre e dinâmica (passa-altas, lama, compressor, de-esser, presença, ar), ao vivo no preview e na exportação. ' +
    'analyze mede a gravação (piso de ruído, fala, diferença entre os dois, zumbido, saturação; ~1 s) e devolve a limpeza recomendada com o motivo de cada parâmetro. voice deriva a cadeia de voz pela medida, sem aplicar. ' +
    'apply grava limpeza e/ou voz em TODOS os clipes da mídia (mediaName) ou nos clipIds, numa transação (um desfazer), e começa a gerar o arquivo limpo. status mostra o estado por mídia (clipes, ajustes, arquivo limpo: ready, rendering, queued, failed). ' +
    'Ordem sugerida: analyze → apply cleanup → (voice recommended) → audio_balance para nivelar a mistura. A redução de ruído tira o fundo, não reverberação de sala.',
  inputSchema: {
    type: 'object', required: ['action', 'projectId'], additionalProperties: false,
    properties: {
      action: { type: 'string', enum: ['analyze', 'voice', 'apply', 'status'] },
      projectId: S,
      mediaName: { ...S, description: 'Gravação (todos os clipes dela)' },
      clipId: { ...S, description: 'analyze/voice: mede a mídia deste clipe' },
      clipIds: { type: 'array', maxItems: 500, items: S, description: 'apply: só estes clipes' },
      cleanup: CLEANUP,
      voice: VOICE,
      overrides: { type: 'object', description: 'voice: parâmetros fixados antes da derivação (ex.: { "deess": 0 })' },
      expectedRevision: S
    }
  }
}, {
  name: 'transcript_edit',
  description:
    'Edição pela transcrição: o texto é o que a timeline toca (palavras de cada clipe de fala, no tempo da timeline). ' +
    'get devolve palavras {i, text, start, end, clipId}, parágrafos, marcas (hesitações, gaguejos, retomadas — mesmas regras de speech_find_edit_candidates, já no tempo da timeline), emendas (onde cortes já pularam trechos) e o estado da transcrição de cada gravação. ' +
    'delete apaga palavras por índices (words, da mesma revisão), por trechos (ranges em bordas de palavra) ou por citação (fromText/toText): o corte vale para TODAS as faixas (vídeo, voz, trilha, legendas) com ripple sincronizado, numa transação, e as bordas se ajustam à fala — fica na emenda a maior das duas pausas (até 0,45 s) e o corte não come o ataque da próxima palavra. dryRun mostra os trechos sem aplicar. ' +
    'fillers tira as hesitações recomendadas (mode=recommended) ou só as de alta confiança (high). Revise retomadas no contexto: elas não entram em fillers.',
  inputSchema: {
    type: 'object', required: ['action', 'projectId'], additionalProperties: false,
    properties: {
      action: { type: 'string', enum: ['get', 'delete', 'fillers'] },
      projectId: S,
      words: { type: 'array', maxItems: 5000, items: { type: 'integer', minimum: 0 }, description: 'delete: índices de get (mesma revisão)' },
      ranges: { type: 'array', maxItems: 500, items: { type: 'object', properties: { start: N, end: N }, required: ['start', 'end'] }, description: 'delete: trechos na timeline (s), em bordas de palavra' },
      fromText: { ...S, description: 'delete: primeira(s) palavra(s) do trecho' },
      toText: { ...S, description: 'delete: última(s) palavra(s) do trecho' },
      mode: { type: 'string', enum: ['recommended', 'high'] },
      types: { type: 'array', items: S, description: 'fillers: só estes tipos (filler, stutter, false_start_word)' },
      includeCandidates: B,
      dryRun: B,
      expectedRevision: S
    }
  }
}, {
  name: 'thumbnail_studio',
  description:
    'Miniaturas feitas no programa, com quadros do vídeo e o kit gráfico do projeto (look da direção, marca do workspace ou o look padrão). ' +
    'frames amostra a gravação da timeline (puxando cada amostra para uma pausa da fala), mede nitidez, exposição, cor, tela × câmera e rostos, e devolve os melhores quadros distantes entre si com uma FOLHA DE CONTATO para você olhar — expressão, olhar e gesto não são medidos. ' +
    'propose compõe 2–3 candidatas 1280×720 (JPG < 2 MB) em layouts distintos: split (sujeito de um lado, texto do outro), full (quadro cheio, texto embaixo), close (plano fechado com painel do kit; com segmentação instalada vira recorte com contorno). ' +
    'Escreva o texto (2–5 palavras, a promessa do vídeo, não o título inteiro) e escolha os tempos olhando a folha: candidates [{ time, text, highlight, layout, focus {x,y,h} no quadro, side }]. Sem candidates, usa os melhores quadros medidos e o texto/título. Devolve as imagens para você conferir. ' +
    'adjust refaz UMA candidata no lugar (candidateId): outro quadro (time, ou step -1/1 para o quadro vizinho), layout, text ou highlight. ' +
    'A PESSOA escolhe no diálogo Publicar (campo Miniatura); para pré-preencher um rascunho, passe o file em publishing thumbnailPath. list mostra as candidatas recentes; remove apaga uma.',
  inputSchema: {
    type: 'object', required: ['action', 'projectId'], additionalProperties: false,
    properties: {
      action: { type: 'string', enum: ['frames', 'propose', 'adjust', 'list', 'keep', 'remove'] },
      time: { ...N, description: 'adjust: tempo na timeline (s) do novo quadro' },
      step: { type: 'integer', minimum: -1, maximum: 1, description: 'adjust: -1 ou 1 troca pelo quadro vizinho' },
      layout: { type: 'string', enum: ['split', 'full', 'close'], description: 'adjust: novo layout' },
      projectId: S,
      text: { ...S, description: 'propose: texto da miniatura (curto; o mesmo para todas, salvo candidates[].text). adjust: novo texto da candidata' },
      highlight: { ...S, description: 'propose: palavra(s) em cor de destaque' },
      count: { type: 'integer', minimum: 1, maximum: 12, description: 'frames: quantos quadros (padrão 8); propose: quantas candidatas (1–3, padrão 3)' },
      samples: { type: 'integer', minimum: 6, maximum: 48, description: 'frames: amostras medidas (padrão 24)' },
      candidates: {
        type: 'array', maxItems: 3, description: 'propose: uma entrada por candidata',
        items: { type: 'object', additionalProperties: false, properties: {
          time: { ...N, description: 'tempo na timeline (s), de frames' },
          text: S, highlight: S,
          layout: { type: 'string', enum: ['split', 'full', 'close'] },
          side: { type: 'string', enum: ['left', 'right'], description: 'lado do texto' },
          focus: { type: 'object', properties: { x: N, y: N, h: N }, description: 'centro do sujeito (0–1 no quadro) e altura do rosto' }
        } }
      },
      publicationId: { ...S, description: 'propose: usa o título desta publicação quando não há text' },
      title: { ...S, description: 'list: título de onde sai o texto sugerido' },
      limit: { type: 'integer', minimum: 1, maximum: 8, description: 'list: quantos conjuntos (padrão 4)' },
      candidateId: { ...S, description: 'adjust/keep/remove' },
      evidence: { ...B, description: 'frames/propose: devolver imagens (padrão true)' }
    }
  }
}, {
  name: 'highlight_clips',
  description:
    'Cortes de um vídeo longo (live baixada, podcast, aula) no mesmo projeto: uma sequência com os cortes um seguido do outro, editável, e cada corte exportado como arquivo próprio. ' +
    'Você decide o que vira corte, lendo o vídeo inteiro: read devolve a transcrição em páginas (frases com tempo, pausas, troca de falante, ▲ fala alta); a cada página lida mande o resumo da anterior (summary) e os momentos que podem virar corte (moments: start, end, idea). build só monta com todas as páginas lidas e resumidas. map mostra os resumos e momentos juntos. ' +
    'Um corte bom fecha sozinho: começa numa frase que prende sem depender do que veio antes, desenvolve uma ideia e termina no desfecho (resposta, punchline, conclusão), não na promessa. segments aceita vários trechos em ordem de exibição (gancho antes do contexto, tirar a digressão do meio). ' +
    'check confere sem montar: ajusta os limites às palavras e acusa erro (começa ou termina no meio da frase, sem fala, curto demais) e aviso (abre com "isso", "aí", "mas"; termina em pergunta; gancho lento; repete outro corte; duração fora da plataforma). Aviso blocking se corrige ou se justifica em accept { código: motivo }. ' +
    'build cria a sequência no formato (9:16 padrão), encurta as pausas (tighten), põe legendas palavra a palavra (decisão editorial: captions=true e captionReason quando editorial_preferences pede), oferece título no topo (headline), reenquadra pelo rosto quando o formato muda e aplica o visual (look: legenda e aproximações nas ênfases da fala). O áudio vem da gravação. Cada corte é nomeado na timeline e acompanha as edições do usuário. Use status para acompanhar a montagem. ' +
    'Gravação com legenda já na imagem: prepare, map, suggest e build avisam (burnedCaptions). board põe um cartão por corte no Quadro (schedule: datas no Calendário). suggest ranqueia trechos por abertura, continuidade e sinais de desfecho, com avisos de revisão. ' +
    'Depois olhe os quadros (render action=frame) e ajuste com as ferramentas de sempre na sequência aberta. export enfileira um arquivo por corte (um de cada vez), com um .txt de título, descrição e hashtags (publish) ao lado; export-status acompanha; export-cancel para. list mostra as sequências com cortes; update muda os dados de um corte. prepare transcreve a gravação se faltar. Nada é publicado.',
  inputSchema: {
    type: 'object', required: ['action', 'projectId'], additionalProperties: false,
    properties: {
      action: { type: 'string', enum: ['prepare', 'read', 'map', 'suggest', 'check', 'build', 'status', 'list', 'review', 'review-captions', 'review-ending', 'review-audio', 'preview', 'update', 'export', 'export-status', 'export-cancel'] },
      projectId: S,
      mediaName: { ...S, description: 'o vídeo longo (padrão: o vídeo mais longo do projeto com fala transcrita)' },
      page: { type: 'integer', minimum: 1, description: 'read: página da transcrição (1, 2, …)' },
      summary: { ...S, maxLength: 1500, description: 'read: resumo da página lida antes (ou de summaryPage): assuntos, viradas, momentos fortes' },
      summaryPage: { type: 'integer', minimum: 1 },
      moments: { type: 'array', maxItems: 12, description: 'read: trechos da página resumida que podem virar corte', items: { type: 'object', required: ['start', 'end', 'idea'], properties: { start: { type: ['number', 'string'] }, end: { type: ['number', 'string'] }, idea: { ...S, maxLength: 300 } } } },
      clips: {
        type: 'array', maxItems: 30, description: 'check/build: os cortes, na ordem em que entram na timeline',
        items: {
          type: 'object', required: ['title', 'reason', 'segments'], additionalProperties: false,
          properties: {
            title: { ...S, maxLength: 120, description: 'nome do corte e do arquivo' },
            hook: { ...S, maxLength: 400, description: 'o que faz parar de rolar nos primeiros segundos' },
            reason: { ...S, maxLength: 1200, description: 'por que funciona sozinho: o que prende e qual o desfecho' },
            payoff: { ...S, maxLength: 400 },
            segments: { type: 'array', minItems: 1, maxItems: 12, description: 'trechos da gravação em ordem de exibição; segundos ou "mm:ss.s"', items: { type: 'object', required: ['start', 'end'], properties: { start: { type: ['number', 'string'] }, end: { type: ['number', 'string'] } } } },
            headline: { ...S, maxLength: 90, description: 'título curto no topo do vídeo durante o corte (opcional)' },
            graphics: { type: 'object', additionalProperties: false, description: 'Conteúdo editável para o acabamento gráfico de um perfil de canal 9:16', properties: {
              lead: { ...S, maxLength: 42 }, support: { ...S, maxLength: 58 },
              moment: { type: 'object', additionalProperties: false, required: ['at','title'], properties: {
                at: { type: 'number', minimum: 0, maximum: 180 }, title: { ...S, maxLength: 47 }, detail: { ...S, maxLength: 61 } } },
              ending: { type: 'object', additionalProperties: false, description: 'Placa final opcional. Omita para fechar com os últimos quadros da gravação.', required: ['title'], properties: {
                title: { ...S, maxLength: 50 }, detail: { ...S, maxLength: 66 }, value: { type: 'number', minimum: 0 }, total: { type: 'number', exclusiveMinimum: 0 } } }
            } },
            captions: { ...B, description: 'false tira as legendas só deste corte' },
            publish: { type: 'object', additionalProperties: false, properties: { title: { ...S, maxLength: 150 }, description: { ...S, maxLength: 2200 }, hashtags: { type: 'array', maxItems: 30, items: S } } },
            accept: { type: 'object', description: 'justificativa por código de aviso: { "dangling-start": "o isso é o jogo que está na tela" }', additionalProperties: { type: 'string', maxLength: 300 } }
          }
        }
      },
      format: { type: 'string', enum: ['9:16', '16:9', '1:1'], description: 'check/build: formato dos cortes (padrão 9:16)' },
      platform: { type: 'string', enum: ['tiktok', 'shorts', 'reels', 'youtube'], description: 'régua de duração (padrão tiktok; youtube para 16:9)' },
      tighten: { type: ['string', 'boolean'], enum: ['off', 'light', 'tight', false], description: 'pausas dentro dos trechos: tight (padrão no vertical), light (padrão em 16:9), off' },
      captions: { ...B, description: 'build: legendas palavra a palavra (padrão sim quando as preferências permitem)' },
      captionReason: S,
      reframe: { ...B, description: 'build: false mantém o quadro centralizado' },
      framing: { type: 'string', enum: ['auto', 'full'], description: 'build: full preserva o quadro inteiro e os elementos nas bordas' },
      burnedCaptions: { type: 'string', enum: ['cover', 'keep'], description: 'build/update: a faixa detectada só é desfocada com cover explícito. No build, omita para manter a imagem original e respeitar captions. Use keep explícito para manter só a legenda da gravação (no build, captions=true também inclui a gerada). No update, keep remove a faixa de desfoque e a legenda gerada do corte.' },
      look: { type: 'string', enum: ['viral', 'boxed', 'clean', 'plain'], description: 'build: visual dos cortes. Viral (padrão em 9:16 e 1:1): legenda em caixa alta com destaque por palavra e aproximações nas ênfases. Destaque (boxed): caixa colorida na palavra falada. Limpo (clean, padrão em 16:9): legenda sóbria e avanço lento. Simples (plain): visual dirigido pelo editor. A legenda da marca prevalece.' },
      resolution: { type: 'string', enum: ['720p', '1080p', '4k'] },
      sequenceName: { ...S, maxLength: 60 },
      profileId: { ...S, description: 'build: kit de marca com perfil de Shorts, card do canal e trilha opcional' },
      length: { type: 'string', enum: ['short', 'mid', 'long'], description: 'Faixa de duração montada (15–32 s, 20–60 s, 45–90 s). suggest usa mid por padrão. check/build respeitam a faixa quando informada.' },
      direction: { ...S, maxLength: 72, description: 'suggest: assunto ou expressão que deve ter prioridade, como GTA 6' },
      count: { type: 'integer', minimum: 1, maximum: 12, description: 'suggest: quantos trechos (padrão 6)' },
      board: { ...B, description: 'build: um cartão no Quadro por corte' },
      schedule: { type: 'object', additionalProperties: false, description: 'build com board: datas no Calendário a partir de start, a cada everyDays', properties: { start: { ...S, description: 'AAAA-MM-DD' }, everyDays: { type: 'integer', minimum: 1, maximum: 30 } } },
      appendTo: { ...S, description: 'build: id de uma sequência de cortes para acrescentar no fim' },
      wait: { type: 'number', minimum: 0, maximum: 110, description: 'build: segundos esperando a montagem terminar (padrão 50)' },
      sequence: { ...S, description: 'list/export/update: a sequência dos cortes (padrão: a última montada)' },
      cutId: S, cutIds: { type: 'array', maxItems: 60, items: S, description: 'export: só estes cortes (padrão todos)' },
      captionEdits: { type: 'array', maxItems: 600, description: 'review-captions: textos da resposta de review, com expectedRevision', items: {
        type: 'object', required: ['id', 'text'], additionalProperties: false, properties: { id: S, text: { ...S, minLength: 1, maxLength: 160 } }
      } },
      sourceEnd: { type: 'number', minimum: 0, description: 'review-ending: tempo absoluto na mídia dentro de ending.min/max, com expectedRevision' },
      musicVolume: { type: 'number', minimum: 0, maximum: 1, description: 'review-audio: volume das trilhas do corte, com expectedRevision' },
      musicMuted: { ...B, description: 'review-audio: silencia as trilhas do corte' },
      audioPreview: { type: 'string', enum: ['mix', 'source'], description: 'preview: áudio mixado ou sem trilhas e efeitos adicionais' },
      previewTail: { ...B, description: 'preview: renderiza somente os últimos 5 s do corte' },
      title: { ...S, maxLength: 120 }, hook: { ...S, maxLength: 400 }, reason: { ...S, maxLength: 1200 }, notes: { ...S, maxLength: 1200 }, color: S,
      publish: { type: 'object', properties: { title: S, description: S, hashtags: { type: 'array', items: S } } },
      expectedRevision: S,
      outputDir: { ...S, description: 'export: pasta (caminho absoluto); padrão: pasta de exportação / "<projeto> - Cortes"' },
      subfolder: { ...B, description: 'export: com outputDir, grava numa subpasta "<projeto> - <sequência>" dentro dela' },
      overwrite: B, quality: { type: 'string', enum: ['draft', 'standard', 'high', 'max'] }, encoder: { type: 'string', enum: ['auto', 'h264_nvenc', 'libx264'] },
      fileFormat: { type: 'string', enum: ['mp4', 'hevc', 'prores', 'gif'], description: 'export: arquivo de cada corte (padrão mp4 H.264)' },
      render: { type: 'object', description: 'export: mais opções de render (fps, includeAudio, audioNormalize, clippingProtection, audioBitrate, audioSampleRate, videoBitrate)', additionalProperties: false,
        properties: { aspectRatio: { type: 'string', enum: ['16:9', '9:16', '1:1', '4:5'] }, fps: { type: 'number', minimum: 1, maximum: 120 }, includeAudio: B, audioNormalize: B, clippingProtection: B, audioBitrate: S, audioSampleRate: { type: 'integer', enum: [44100, 48000] }, videoBitrate: S } },
      batch: { ...S, description: 'export-status/export-cancel: o lote (padrão o último)' },
      language: S, whisperModel: S, force: B
    }
  }
}, {
  name: 'vertical_cuts',
  description:
    'Multi-Shorts: shorts-analyze combina narrativa, contexto, observações visuais e áudio existentes. Use analyzeMedia=true para iniciar análise de mídia ou shorts-propose com trechos justificados. ' +
    'shorts-create exige expectedRevision, planId e candidateIds ou delegate=true, usa Auto-Reframe e cria projetos independentes; titles renomeia por candidato, board=true põe um cartão no Quadro e schedule distribui as datas. Cada Short criado entra em list e aparece como alreadyCut em análises futuras. shorts-decide rejeita ou restaura candidatos. shorts-list acompanha os projetos e shorts-export enfileira ou retoma itens escolhidos; shorts-cancel cancela itens individuais. Legendas exigem captions=true e decisão editorial. ' +
    'Cortes verticais (9:16) derivados do vídeo longo, já distribuídos no Calendário. ' +
    'propose lê a fala da timeline e devolve trechos que fecham sozinhos (começam numa frase depois de pausa, terminam no fim de frase), com o gancho (primeira frase), o texto e uma pontuação declarada (sinais de gancho no texto, densidade, fim fechado, pausas, hesitações). A pontuação NÃO entende o assunto: leia os ganchos e escolha, ou mande os seus trechos. ' +
    'create faz um projeto 9:16 com mídia vinculada quando possível, reenquadramento e cartão no Quadro. Legendas são opcionais. ' +
    'list mostra os cortes já feitos deste projeto. Nada é publicado: cada corte é um projeto para revisar e exportar.',
  inputSchema: {
    type: 'object', required: ['action', 'projectId'], additionalProperties: false,
    properties: {
      action: { type: 'string', enum: ['propose', 'create', 'list', 'shorts-analyze', 'shorts-propose', 'shorts-decide', 'shorts-create', 'shorts-list', 'shorts-export', 'shorts-cancel'] },
      projectId: { ...S, description: 'o projeto do vídeo longo' },
      count: { type: 'integer', minimum: 1, maximum: 12, description: 'propose: quantos trechos (padrão 5)' },
      minSeconds: N, maxSeconds: N, targetSeconds: N,
      segments: {
        type: 'array', maxItems: 10, description: 'create: trechos na timeline do longo',
        items: { type: 'object', required: ['start', 'end'], additionalProperties: false, properties: { start: N, end: N, title: S, due: { ...S, description: 'AAAA-MM-DD' }, hook: S, reason: S, review: S } }
      },
      schedule: { type: ['object', 'boolean'], description: 'create: { start: AAAA-MM-DD (padrão amanhã), everyDays (padrão 1) } ou false para não pôr data' },
      captions: { ...B, description: 'Legendas completas apenas por decisão explícita (padrão false).' },
      captionReason: S,
      board: { ...B, description: 'create: cartão no Quadro (padrão true); shorts-create: só com board=true' },
      planId: S, expectedRevision: S, mediaName: S, direction: S, analyzeMedia: B, delegate: B,
      decision: { type: 'string', enum: ['reject', 'restore'] },
      audioNormalize: { ...B, description: 'Normalização no derivado. Padrão true em shorts-create.' },
      candidateIds: { type: 'array', maxItems: 12, uniqueItems: true, items: S },
      content: { type: 'string', enum: ['auto', 'talking', 'interview', 'screen', 'gameplay', 'documentary'] },
      layout: { type: 'string', enum: ['auto', 'crop', 'contain'] },
      resolution: { type: 'string', enum: ['720p', '1080p', '4k'] },
      fps: { type: 'integer', minimum: 12, maximum: 120 },
      names: { type: 'object', additionalProperties: { type: 'string', maxLength: 150 } },
      titles: { type: 'object', description: 'shorts-create: título por candidateId', additionalProperties: { type: 'string', maxLength: 120 } }
    }
  }
}, {
  name: 'color_grade',
  description:
    'Cor por LUT 3D (.cube) e igualar cor entre planos, igual no preview e na exportação (mesma tabela, interpolação trilinear). ' +
    'luts lista a biblioteca do usuário e as LUTs do projeto (com os clipes que usam cada uma). import traz um .cube (file = caminho local, ou text) para a biblioteca e, com projectId, para o projeto. ' +
    'apply grava color.lut { name, intensity 0–1 } nos clipIds (a LUT entra na mídia ANTES dos ajustes de brilho/contraste/saturação do clipe; use LUT de conversão para gravação log e LUT criativa para o look); remove tira dos clipes. ' +
    'measure devolve a estatística de cor de um clipe (ou mídia num instante): percentis de luminância L*, média e desvio de a*/b*, saturação e a lança de luz nos neutros, com uma leitura curta (pretos levantados, altas baixas, lança quente/fria) — evidência para você decidir a correção. ' +
    'match iguala os clipIds à referência (reference: { clipId, at } ou { mediaName, time }): mede o plano cru e a referência como aparece, grava uma LUT "match-…" no projeto e aplica (apply=false só calcula), com a distância de look antes e depois. Planos da mesma gravação recebem a mesma LUT. ' +
    'delete apaga um .cube do projeto (se nenhum clipe usa) e, com library=true, da biblioteca.',
  inputSchema: {
    type: 'object', required: ['action'], additionalProperties: false,
    properties: {
      action: { type: 'string', enum: ['luts', 'import', 'apply', 'remove', 'measure', 'match', 'delete'] },
      projectId: S,
      file: { ...S, description: 'import: caminho local do .cube' },
      text: { ...S, description: 'import: conteúdo do .cube (alternativa a file)' },
      name: { ...S, description: 'import/delete: nome do arquivo .cube; apply: LUT a aplicar; match: nome da LUT gerada' },
      library: { ...B, description: 'import: guardar na biblioteca (padrão true); delete: apagar também da biblioteca' },
      clipIds: { type: 'array', maxItems: 500, items: S },
      clipId: { ...S, description: 'measure: clipe medido' },
      at: { ...N, description: 'measure: instante da timeline (sem ele, 5 quadros do miolo do clipe)' },
      mediaName: S, time: N,
      intensity: { ...N, description: 'apply/match: 0–1 (padrão 1)' },
      reference: { type: 'object', additionalProperties: false, properties: { clipId: S, at: N, mediaName: S, time: N }, description: 'match: o look a seguir' },
      apply: { ...B, description: 'match: aplicar nos clipes (padrão true)' },
      expectedRevision: S
    }
  }
}, {
  name: 'stabilize',
  description:
    'Estabilização de imagem (câmera na mão), igual no preview e na exportação: o vídeo do clipe vira um arquivo derivado estabilizado (vid.stab em duas passadas) do trecho que o clipe usa. ' +
    'analyze mede a tremida dos clipIds — shakePct (desvio do caminho da câmera em % da largura; <0,12 imperceptível, ≥0,45 forte), peakPct, panPctPerSec (movimento intencional), perSecond — com uma leitura (stabilize, mode, strength, motivos): evidência, a decisão é sua. ' +
    'apply grava video.stabilize { mode smooth|tripod, strength 0–1, zoom static|adaptive|none } e começa a gerar o derivado (wait=true espera); até ficar pronto o preview mostra o original e a exportação espera por ele. ' +
    'smooth mantém panorâmicas e suaviza a tremida; tripod trava o quadro (plano parado). zoom static = um zoom só, sem borda preta (correção forte corta mais); adaptive varia o zoom; none deixa a borda. ' +
    'status mostra o estado do derivado (queued/rendering/ready/failed, progress); remove desliga. Confira com render_frame depois de pronto.',
  inputSchema: {
    type: 'object', required: ['action', 'projectId'], additionalProperties: false,
    properties: {
      action: { type: 'string', enum: ['analyze', 'apply', 'status', 'remove'] },
      projectId: S,
      clipIds: { type: 'array', maxItems: 200, items: S },
      clipId: S,
      mode: { type: 'string', enum: ['smooth', 'tripod'] },
      strength: { ...N, description: 'apply: 0–1 (padrão 0,6): janela de suavização de 0,25 s a 1,75 s' },
      zoom: { type: 'string', enum: ['static', 'adaptive', 'none'] },
      wait: { ...B, description: 'apply: esperar o derivado ficar pronto (padrão false)' },
      expectedRevision: S
    }
  }
}, {
  name: 'recipes',
  description:
    'Receitas: uma sequência de chamadas de ferramenta que deu certo, guardada na biblioteca do usuário para repetir em outro projeto (a estrutura de um formato: ordem, ferramentas, parâmetros; não um visual pronto). ' +
    'journal lista o que mudou o projeto (seq, ferramenta, resumo); capture transforma passos do diário (seqs, ou from/to, ou last) em receita: as referências a clipes viram seletores do projeto de destino. save grava uma receita escrita por você (steps [{ tool, args, note }], params [{ name, description, default }]). ' +
    'Marcadores nos args: {{param:nome}}; {{clips:video|audio|image|text|caption|composition|all}} e {{clips:track:v1}} (ids em ordem de tempo); {{clip:first:video}} {{clip:last:text}}; {{step:2.created}} ou {{step:2.created:0}} (clipes criados pelo passo 2); {{step:2:composition.id}} (campo da resposta do passo 2). projectId entra sozinho. ' +
    'run executa no projectId passo a passo pelas próprias ferramentas e para no primeiro erro (startAt retoma); dryRun mostra os args resolvidos sem mudar nada; passos portable=false (clipes específicos do projeto de origem) ficam de fora sem includeNonPortable. ' +
    'Use valores criativos como params quando mudam de vídeo para vídeo (texto do título, cor, música) e confira o resultado com render_frame: a receita repete a estrutura, a qualidade de cada vídeo continua sendo julgada. ' +
    'list/get consultam (folder, tag, query); update, duplicate, delete; export devolve o documento (com projectId grava em exports/recipes) e import lê um documento ou um arquivo .recipe.json do projeto.',
  inputSchema: {
    type: 'object', required: ['action'], additionalProperties: false,
    properties: {
      action: { type: 'string', enum: ['list', 'get', 'journal', 'save', 'capture', 'update', 'duplicate', 'delete', 'run', 'export', 'import'] },
      recipeId: S,
      projectId: { ...S, description: 'journal/capture: projeto de origem; run: projeto de destino; export: grava o arquivo nele; import: projeto do arquivo' },
      name: { ...S, maxLength: 120 }, description: { ...S, maxLength: 500 }, notes: { ...S, maxLength: 3000, description: 'quando usar, o que cada passo resolve' },
      folder: { ...S, maxLength: 60 }, tags: { type: 'array', maxItems: 12, items: { ...S, maxLength: 40 } }, query: S,
      steps: { type: 'array', maxItems: 60, items: { type: 'object', required: ['tool'], properties: { tool: S, args: { type: 'object' }, note: { ...S, maxLength: 300 } } } },
      params: { description: 'save/capture/update: lista de { name, description, default }; run: objeto { nome: valor }', anyOf: [{ type: 'array', maxItems: 20, items: { type: 'object', required: ['name'], properties: { name: S, description: S, default: {}, required: B } } }, { type: 'object' }] },
      seqs: { type: 'array', maxItems: 60, items: { type: 'integer', minimum: 1 } },
      from: { type: 'integer', minimum: 1 }, to: { type: 'integer', minimum: 1 }, last: { type: 'integer', minimum: 1, maximum: 60 },
      limit: { type: 'integer', minimum: 1, maximum: 500 },
      dryRun: B, startAt: { type: 'integer', minimum: 1 }, includeNonPortable: B,
      document: { type: ['object', 'string'], description: 'import: o documento de export' },
      file: { ...S, description: 'import: arquivo .recipe.json dentro da pasta do projeto' }
    }
  }
}];
const FINISHING_TOOL_NAMES = FINISHING_TOOL_DEFINITIONS.map(t => t.name);
const FINISHING_TOOL_SCOPES = Object.fromEntries(FINISHING_TOOL_NAMES.map(n => [n, 'read']));

module.exports = { FINISHING_TOOL_DEFINITIONS, FINISHING_TOOL_NAMES, FINISHING_TOOL_SCOPES };
