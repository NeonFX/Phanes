'use strict';

const TOOL_DEFINITIONS = [
  // 1. Sistema e projetos
  {
    name: 'studio_get_capabilities',
    description: 'Retorna todas as capacidades disponíveis no Phanes (FFmpeg, filtros, encoders NVENC/CPU, HyperFrames, análise de mídia, áudio, QA e integrações).',
    inputSchema: {
      type: 'object',
      properties: {
        refresh: { type: 'boolean', description: 'Forçar re-inspeção dos binários locais' },
        section: { type: 'string', description: 'Sem ela vem o resumo; nome de uma seção (voiceStudio, creativeEngine, mediaEngine…) ou all traz o detalhe' }
      }
    }
  },
  {
    name: 'studio_get_status',
    description: 'Retorna o estado operacional atual do Phanes, incluindo workspace ativo, projeto ativo, fila de jobs, sessões MCP conectadas e aprovações pendentes.',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'workspace_list',
    description: 'Lista todos os workspaces configurados na plataforma (ex.: Geral, YouTube & Documentários, Shorts & Anúncios).',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'workspace_create',
    description: 'Cria um novo workspace com identidade visual, guia de estilo e formato padrão.',
    inputSchema: {
      type: 'object',
      required: ['name'],
      properties: {
        name: { type: 'string' },
        category: { type: 'string' },
        description: { type: 'string' },
        brand: { type: 'object' },
        styleGuide: { type: 'object' }
      }
    }
  },
  {
    name: 'project_list',
    description: 'Lista os projetos de produção audiovisual, permitindo filtrar por workspaceId, stage, type ou termo de busca.',
    inputSchema: {
      type: 'object',
      properties: {
        workspaceId: { type: 'string' },
        stage: { type: 'string' },
        type: { type: 'string' },
        search: { type: 'string' }
      }
    }
  },
  {
    name: 'project_create',
    description: 'Cria um novo projeto audiovisual com ficha editorial e inicializa sua timeline multicamadas.',
    inputSchema: {
      type: 'object',
      required: ['title'],
      properties: {
        title: { type: 'string' },
        workspaceId: { type: 'string' },
        type: { type: 'string', enum: ['longo', 'trailer', 'short', 'documentario', 'educacional', 'anuncio'] },
        format: { type: 'string', enum: ['16:9', '9:16', '1:1', '4:5'] },
        resolution: { type: 'string', enum: ['720p', '1080p', '4k'] },
        fps: { anyOf: [{ type: 'number', minimum: 1, maximum: 240 }, { type: 'string', pattern: '^[0-9]+/[1-9][0-9]*$' }] },
        pinned: { type: 'boolean' },
        topic: { type: 'string' },
        hook: { type: 'string' },
        targetDurationSeconds: { type: 'number' }
      }
    }
  },
  {
    name: 'project_get',
    description: 'Obtém os metadados completos de um projeto, resumo de mídias, revisão atual da timeline e status de jobs.',
    inputSchema: {
      type: 'object',
      required: ['projectId'],
      properties: {
        projectId: { type: 'string' }
      }
    }
  },
  {
    name: 'project_update',
    description: 'Atualiza os metadados editoriais, cenas, etapa do pipeline, notas ou configurações de um projeto.',
    inputSchema: {
      type: 'object',
      required: ['projectId'],
      properties: {
        projectId: { type: 'string' },
        title: { type: 'string' },
        type: { type: 'string' },
        format: { type: 'string', enum: ['16:9', '9:16', '1:1', '4:5'] },
        resolution: { type: 'string', enum: ['720p', '1080p', '4k'] },
        fps: { type: 'number' },
        pinned: { type: 'boolean' },
        tags: { type: 'array', items: { type: 'string' } },
        topic: { type: 'string' },
        hook: { type: 'string' },
        stage: { type: 'string' },
        targetDurationSeconds: { type: 'number' },
        editingNotes: { type: 'string' },
        scenes: { type: 'array' }
      }
    }
  },
  {
    name: 'project_get_editor_context',
    description: 'O que o usuário aponta no Phanes. now: o que ele tem aberto agora (trecho marcado com I/O, texto selecionado na transcrição, clipes selecionados ou o playhead), com a fala, os clipes, marcadores e trechos protegidos. ref: referências [Phanes · … · phanes:…] que ele colou no chat, resolvidas no estado atual da timeline (seguem a fala se houve cortes antes). Também traz a revisão e as últimas mudanças.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: 'ID do projeto (se omitido: o da referência, senão o aberto no editor)' },
        ref: { type: 'string', description: 'Texto com uma ou mais referências phanes:… coladas pelo usuário' }
      }
    }
  },
  {
    name: 'clip_presets',
    description: 'Presets de clipe do usuário: o visual de um clipe (cor, efeitos, animação, estilo de texto, borda, máscara, chroma, mesclagem, áudio) salvo com nome, para qualquer projeto. list; save grava o visual de um clipe (projectId, clipId, name; sem groups vai tudo menos posição e recorte; mesmo nome substitui); remove apaga (presetId). Para aplicar use timeline_apply_operations com applyPreset {preset: id ou nome, clipIds}.',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['list', 'save', 'remove'] },
        projectId: { type: 'string' },
        clipId: { type: 'string' },
        name: { type: 'string' },
        presetId: { type: 'string' },
        groups: { type: 'array', items: { type: 'string', enum: ['look', 'effects', 'anim', 'text', 'border', 'mask', 'key', 'blend', 'audio', 'frame', 'crop'] }, description: 'look = cor e LUT, anim = animação, text = estilo do texto, border = borda e cantos, key = chroma key, blend = mesclagem, frame = posição e tamanho, crop = recorte' }
      }
    }
  },
  {
    name: 'brand_kits',
    description: 'Kits de marca do usuário (logo, cores, fontes, estilo de legenda e de títulos). list; get; save cria ou atualiza (sem id cria; isDefault=true vira o padrão de projetos novos); logo grava o logo a partir de um arquivo local (logoPath); apply aplica um kit ao projeto (kitId vazio tira a marca): reestiliza títulos e legendas, põe o logo no canto e faz textos novos já saírem na marca, numa transação desfazível.',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['list', 'get', 'save', 'logo', 'apply'] },
        kitId: { type: 'string' },
        projectId: { type: 'string' },
        name: { type: 'string' },
        colors: { type: 'object', description: 'primary, secondary, text, background (#rrggbb)' },
        fonts: { type: 'object', description: 'heading e body (família)' },
        captions: { type: 'object', description: 'preset (caption | highlight), color, activeColor (palavra falada), uppercase, position (bottom | middle | top), fontFamily' },
        titles: { type: 'object', description: 'color, fontFamily' },
        logoPlacement: { type: 'object', description: 'corner (top-right | top-left | bottom-right | bottom-left), size (fração da largura), opacity, margin' },
        logoOnVideos: { type: 'boolean' },
        isDefault: { type: 'boolean' },
        logoPath: { type: 'string', description: 'arquivo local do logo (PNG, JPG, WebP, SVG)' },
        restyle: { type: 'boolean', description: 'apply: reestilizar títulos e legendas existentes (padrão true)' },
        logo: { type: 'boolean', description: 'apply: pôr o logo (padrão true)' },
        expectedRevision: { type: 'string' }
      }
    }
  },
  {
    name: 'project_sequences',
    description: 'Sequências do projeto: várias timelines no mesmo projeto (cortes alternativos, versão vertical, teaser), cada uma com clipes, formato e histórico próprios; a mídia é do projeto. Uma está aberta por vez e TODAS as ferramentas de timeline, legenda, cor e exportação agem nela. list mostra todas e qual está aberta; create cria (from: empty | active | <id> para copiar; aspectRatio e resolution opcionais; activate=false não abre); open abre uma (o editor do usuário acompanha); rename; remove (a primeira não sai; a pasta fica recuperável).',
    inputSchema: {
      type: 'object',
      required: ['action', 'projectId'],
      properties: {
        action: { type: 'string', enum: ['list', 'create', 'open', 'rename', 'remove'] },
        projectId: { type: 'string' },
        sequenceId: { type: 'string', description: 'open, rename, remove: id da sequência (main é a primeira)' },
        name: { type: 'string' },
        from: { type: 'string', description: 'create: empty (padrão), active (copia a aberta) ou o id de uma sequência' },
        aspectRatio: { type: 'string', description: 'create: 16:9, 9:16, 1:1, 4:5… (padrão: o da origem)' },
        resolution: { type: 'string' },
        activate: { type: 'boolean', description: 'create: abrir a sequência nova (padrão true)' }
      }
    }
  },
  {
    name: 'project_templates',
    description: 'Modelos do usuário (a estrutura de uma série: vinheta, encerramento, trilha, lower-thirds, logo e estilo de legenda). list; inspect mostra as mídias da faixa principal e qual é a gravação; save salva o projeto como modelo (contentMedia = a gravação, que sai do modelo e vira o espaço); create cria um projeto do modelo; fill põe a gravação (mediaNames já importadas) no espaço: o encerramento anda, a trilha estica; delete. Salve só a pedido do usuário.',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['list', 'inspect', 'save', 'create', 'fill', 'delete'] },
        templateId: { type: 'string' },
        projectId: { type: 'string' },
        name: { type: 'string' },
        title: { type: 'string', description: 'create: título do projeto novo' },
        contentMedia: { type: 'array', items: { type: 'string' } },
        mediaNames: { type: 'array', items: { type: 'string' } },
        expectedRevision: { type: 'string' }
      }
    }
  },
  {
    name: 'project_set_editor_context',
    description: 'Sincroniza ou atualiza a seleção ativa do editor (intervalo temporal, playhead, clipes selecionados) para um projeto.',
    inputSchema: {
      type: 'object',
      required: ['projectId'],
      properties: {
        projectId: { type: 'string' },
        playheadTime: { type: 'number' },
        selectedRange: {
          type: 'object',
          properties: { start: { type: 'number' }, end: { type: 'number' } }
        },
        selectedClipIds: { type: 'array', items: { type: 'string' } },
        selectedTrackId: { type: 'string' },
        notes: { type: 'string' }
      }
    }
  },
  {
    name: 'project_duplicate',
    description: 'Duplica um projeto completo (metadados, timeline, mídias, composições e índices) gerando um novo projectId isolado.',
    inputSchema: {
      type: 'object',
      required: ['projectId'],
      properties: {
        projectId: { type: 'string' },
        title: { type: 'string', description: 'Nome opcional da cópia' }
      }
    }
  },
  {
    name: 'project_formats',
    description: 'Versões do projeto em outros formatos (16:9, 9:16, 1:1, 4:5) de uma vez: cada formato vira um projeto irmão na mesma pasta (mídias em hard link), com cada clipe de vídeo reenquadrado pelo reenquadramento contínuo e imagens cobrindo o quadro; textos e legendas se reposicionam. status lista as versões e o trabalho em curso; create cria ou refaz (a versão antiga daquele formato vai para o backup) e roda em segundo plano; wait=true espera terminar. Clipes que o reenquadramento recusa ficam como estavam e voltam em skipped.',
    inputSchema: {
      type: 'object',
      required: ['projectId'],
      properties: {
        projectId: { type: 'string', description: 'O projeto original (não uma versão)' },
        action: { type: 'string', enum: ['status', 'create'], default: 'status' },
        formats: { type: 'array', items: { type: 'string', enum: ['16:9', '9:16', '1:1', '4:5'] }, description: 'Formatos a criar; o atual é ignorado' },
        wait: { type: 'boolean', description: 'create: espera as versões ficarem prontas' }
      }
    }
  },
  {
    name: 'project_delete',
    description: 'Exclui um projeto do Phanes criando backup de metadados antes da remoção. Requer confirm: true explicitamente.',
    inputSchema: {
      type: 'object',
      required: ['projectId', 'confirm'],
      properties: {
        projectId: { type: 'string' },
        confirm: { type: 'boolean', description: 'Obrigatório ser true para confirmar a operação destrutiva.' },
        deleteFiles: { type: 'boolean', description: 'Remover a pasta física do projeto no workspace (padrão: true).' },
        createBackup: { type: 'boolean', description: 'Salvar backup dos metadados em backups/ antes de excluir (padrão: true).' }
      }
    }
  },
  {
    name: 'project_inspect_integrity',
    description: 'Verifica integridade de timeline, composições, índices JSON, mídias ausentes e snapshots disponíveis de um projeto.',
    inputSchema: {
      type: 'object',
      required: ['projectId'],
      properties: {
        projectId: { type: 'string' }
      }
    }
  },
  {
    name: 'project_create_snapshot',
    description: 'Cria um snapshot leve e recuperável da timeline, composições e metadados do projeto (sem duplicar mídias pesadas).',
    inputSchema: {
      type: 'object',
      required: ['projectId'],
      properties: {
        projectId: { type: 'string' },
        label: { type: 'string', description: 'Rótulo descritivo do marco/snapshot' },
        kind: { type: 'string', enum: ['manual', 'autosave', 'auto', 'milestone', 'pre-edit', 'pre-restore', 'pre-import', 'pre-relink'] }
      }
    }
  },
  {
    name: 'project_list_snapshots',
    description: 'Lista todos os snapshots recuperáveis salvos para o projeto.',
    inputSchema: {
      type: 'object',
      required: ['projectId'],
      properties: {
        projectId: { type: 'string' }
      }
    }
  },
  {
    name: 'project_restore_snapshot',
    description: 'Restaura a timeline, composições e metadados do projeto a partir de um snapshot (criando antes um snapshot de segurança pre-restore). Requer confirm: true.',
    inputSchema: {
      type: 'object',
      required: ['projectId', 'snapshotId', 'confirm'],
      properties: {
        projectId: { type: 'string' },
        snapshotId: { type: 'string' },
        confirm: { type: 'boolean', description: 'Deve ser true para autorizar a restauração da timeline.' },
        createSafetySnapshot: { type: 'boolean', description: 'Padrão: true' }
      }
    }
  },
  {
    name: 'project_export_package',
    description: 'Exporta um pacote portátil .zip do projeto (modo full com mídias/fontes/composições ou lightweight sem mídias pesadas).',
    inputSchema: {
      type: 'object',
      required: ['projectId'],
      properties: {
        projectId: { type: 'string' },
        mode: { type: 'string', enum: ['full', 'lightweight'], description: 'full inclui mídias originais; lightweight mantém metadados e hashes para reconexão.' },
        outputPath: { type: 'string', description: 'Caminho .zip de destino (opcional; padrão na pasta de exportações).' },
        overwrite: { type: 'boolean' },
        excludeRestricted: { type: 'boolean', description: 'Deixa fora sons de bibliotecas licenciadas sem direito de redistribuição (rightsNotices lista quais).' },
        includePrivateVoiceReferences: { type: 'boolean', description: 'Somente com escolha explícita do usuário: incluir referências privadas de clonagem. Padrão false; não inferir autorização de exportar o projeto.' }
      }
    }
  },
  {
    name: 'project_import_package',
    description: 'Valida manifesto/SHA-256, previne path traversal e importa um pacote portátil .zip de projeto no Phanes.',
    inputSchema: {
      type: 'object',
      required: ['packagePath'],
      properties: {
        packagePath: { type: 'string', description: 'Caminho absoluto do arquivo .zip do pacote.' },
        conflictPolicy: { type: 'string', enum: ['new_project', 'replace_existing', 'abort'], description: 'Padrão seguro: new_project.' },
        confirmReplace: { type: 'boolean', description: 'Obrigatório ser true caso conflictPolicy seja replace_existing.' },
        customTitle: { type: 'string' },
        searchMediaDirectory: { type: 'string', description: 'Pasta opcional para tentar reconexão automática de mídias em pacotes lightweight.' }
      }
    }
  },

  // 2. Mídia e análise
  {
    name: 'media_import',
    description: 'Importa um arquivo de vídeo, áudio ou imagem do computador local para a biblioteca do projeto e indexa seus metadados via FFprobe. Uma animação Lottie (.json ou .lottie, até 60 s) é desenhada e entra como vídeo com transparência (-lottie-<hash>.webm), pronto para sobrepor; para repetir em loop, ligue audio.loop no clipe (timeline properties) e estique a duração.',
    inputSchema: {
      type: 'object',
      required: ['projectId', 'filePath'],
      properties: {
        projectId: { type: 'string' },
        filePath: { type: 'string', description: 'Caminho local do arquivo de mídia' },
        targetName: { type: 'string', description: 'Nome opcional de destino dentro do projeto' }
      }
    }
  },
  {
    name: 'media_list',
    description: 'Lista todos os arquivos de mídia importados em um projeto com duração, resolução, FPS, codecs e status de análise.',
    inputSchema: {
      type: 'object',
      required: ['projectId'],
      properties: {
        projectId: { type: 'string' }
      }
    }
  },
  {
    name: 'media_get_info',
    description: 'Obtém metadados detalhados, intervalos de silêncio/fala, cenas detectadas, transcrição e resumo de waveform de um arquivo de mídia.',
    inputSchema: {
      type: 'object',
      required: ['projectId', 'mediaName'],
      properties: {
        projectId: { type: 'string' },
        mediaName: { type: 'string' }
      }
    }
  },
  {
    name: 'media_analyze',
    description: 'Executa análise automática completa nas mídias do projeto (waveform, detecção de silêncios e trechos ativos de fala, detecção de mudanças de cena e geração de storyboard).',
    inputSchema: {
      type: 'object',
      required: ['projectId'],
      properties: {
        projectId: { type: 'string' },
        mediaName: { type: 'string', description: 'Nome do arquivo específico ou omitir para analisar todas as mídias do projeto' },
        noiseDb: { type: 'number', description: 'Limiar de silêncio em dB (padrão -32)' },
        minDuration: { type: 'number', description: 'Duração mínima de silêncio em segundos (padrão 0.35)' },
        threshold: { type: 'number', description: 'Sensibilidade de mudança de cena (0.08 a 0.85, padrão 0.26)' }
      }
    }
  },
  {
    name: 'media_transcribe',
    description: 'Gera ou atualiza a transcrição com timestamps das mídias do projeto (usando Faster-Whisper local quando instalado ou segmentação acústica VAD/SRT).',
    inputSchema: {
      type: 'object',
      required: ['projectId'],
      properties: {
        projectId: { type: 'string' },
        mediaName: { type: 'string' },
        segments: {
          type: 'array',
          description: 'Opcional: fornecer segmentos transcritos [{start, end, text}] para indexar no projeto'
        }
      }
    }
  },
  {
    name: 'media_detect_silences',
    description: 'Detecta intervalos de silêncio e retorna também os segmentos ativos de fala (activeSegments) prontos para corte na timeline.',
    inputSchema: {
      type: 'object',
      required: ['projectId', 'mediaName'],
      properties: {
        projectId: { type: 'string' },
        mediaName: { type: 'string' },
        noiseDb: { type: 'number' },
        minDuration: { type: 'number' }
      }
    }
  },
  {
    name: 'media_detect_scenes',
    description: 'Detecta cortes e mudanças visuais de cena em um vídeo usando análise de quadros do FFmpeg.',
    inputSchema: {
      type: 'object',
      required: ['projectId', 'mediaName'],
      properties: {
        projectId: { type: 'string' },
        mediaName: { type: 'string' },
        threshold: { type: 'number' }
      }
    }
  },
  {
    name: 'media_get_storyboard',
    description: 'Extrai e retorna os frames representativos de storyboard de um vídeo do projeto.',
    inputSchema: {
      type: 'object',
      required: ['projectId', 'mediaName'],
      properties: {
        projectId: { type: 'string' },
        mediaName: { type: 'string' },
        count: { type: 'number' }
      }
    }
  },
  {
    name: 'media_search_segments',
    description: 'Pesquisa trechos nas transcrições, cenas detectadas e segmentos de fala ativa do projeto.',
    inputSchema: {
      type: 'object',
      required: ['projectId'],
      properties: {
        projectId: { type: 'string' },
        query: { type: 'string' },
        limit: { type: 'number' }
      }
    }
  },
  {
    name: 'media_extract_segment',
    description: 'Extrai um sub-trecho físico de um arquivo de mídia para reutilização como clipe ou B-roll.',
    inputSchema: {
      type: 'object',
      required: ['projectId', 'mediaName', 'start', 'duration'],
      properties: {
        projectId: { type: 'string' },
        mediaName: { type: 'string' },
        start: { type: 'number' },
        duration: { type: 'number' },
        label: { type: 'string' }
      }
    }
  },
  {
    name: 'media_relink',
    description: 'Escaneia correspondências (por hash SHA-256, nome+tamanho ou tamanho) ou reconecta mídias ausentes preservando cortes, keyframes e áudio da timeline.',
    inputSchema: {
      type: 'object',
      required: ['projectId'],
      properties: {
        projectId: { type: 'string' },
        scanOnly: { type: 'boolean', description: 'Quando true, apenas escaneia e lista candidatos com nível de confiança sem modificar o projeto.' },
        searchDirectory: { type: 'string', description: 'Pasta onde buscar mídias correspondentes em lote.' },
        mediaName: { type: 'string' },
        assetId: { type: 'string' },
        newPath: { type: 'string', description: 'Caminho absoluto direto de substituição para a mídia.' },
        mappings: {
          type: 'array',
          description: 'Mapeamento explícito em lote: [{ mediaName, newPath }]',
          items: {
            type: 'object',
            properties: {
              mediaName: { type: 'string' },
              assetId: { type: 'string' },
              newPath: { type: 'string' }
            }
          }
        },
        allowAmbiguous: { type: 'boolean', description: 'Não recomendado; por padrão correspondências apenas por nome ficam bloqueadas para confirmação manual.' }
      }
    }
  },
  {
    name: 'storage_get_usage',
    description: 'Retorna o uso local do Phanes por categoria e projeto, incluindo mídias, caches, modelos, componentes opcionais e runtime.',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'studio_addons',
    description: 'Recursos opcionais locais: stems (separar voz e música, 67 MB), cutout (remover fundo de objetos, 179 MB), faces (achar rostos para desfocar, 0,2 MB), objects (máscara que segue um objeto, 43 MB). status lista estado, tamanho e origem; install e remove só com confirm=true e com pedido explícito do usuário (download grande); cancel interrompe. Um por vez.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['status', 'install', 'cancel', 'remove'] },
        addon: { type: 'string', enum: ['stems', 'cutout', 'faces', 'objects'] },
        confirm: { type: 'boolean', description: 'true só quando o usuário pediu o download ou a remoção.' }
      },
      required: ['action']
    }
  },
  {
    name: 'storage_cleanup',
    description: 'Simula (dryRun) ou executa limpeza segura de armazenamento protegendo mídias originais, modelos Whisper e projetos com jobs ativos. Exportações e backups exigem confirmação dedicada.',
    inputSchema: {
      type: 'object',
      properties: {
        dryRun: { type: 'boolean', description: 'Padrão: true (simula e lista o que será removido sem apagar).' },
        confirm: { type: 'boolean', description: 'Deve ser true para executar remoção real quando dryRun for false.' },
        categories: {
          type: 'array',
          items: { type: 'string', enum: ['proxies', 'thumbnails', 'analysisCache', 'tempRenders', 'exports', 'backups'] }
        },
        projectIds: { type: 'array', items: { type: 'string' } },
        confirmExports: { type: 'boolean' },
        confirmBackups: { type: 'boolean' }
      }
    }
  },

  // 3. Timeline profissional
  {
    name: 'timeline_get',
    description: 'Obtém a representação estruturada completa da timeline multicamadas atual do projeto, incluindo revisão, faixas, clipes, transformações, transições e marcadores.',
    inputSchema: {
      type: 'object',
      required: ['projectId'],
      properties: {
        projectId: { type: 'string' }
      }
    }
  },
  {
    name: 'timeline_get_selection',
    description: 'Obtém os clipes, faixas e marcadores contidos na seleção ativa (ou em um intervalo [start, end] informado).',
    inputSchema: {
      type: 'object',
      required: ['projectId'],
      properties: {
        projectId: { type: 'string' },
        start: { type: 'number' },
        end: { type: 'number' }
      }
    }
  },
  {
    name: 'timeline_apply_operations',
    description: 'Aplica um lote transacional de operações na timeline (addClip {edit?: insert (divide e empurra todas as faixas livres e marcadores)|overwrite (substitui o trecho)}, split, trim, move, delete, rippleDelete, setTransform, setTransition, addTrack, reorderTrack {trackId, direction?: up|down, index?}, addAdjustmentLayer {trackId?, start?, duration?, label?, intensity?, look?, color?, lut?, effects?, blendMode?, mask?, disabled?}, setAdjustment {clipId, intensity?, adjustment?, color?, effects?, mask?, blendMode?, disabled?, label?}, addCaptions, addMarker {time, label, color?, note?, category?: chapter (vira capítulo do YouTube)|editorial}, configureDucking, packTrack, clearTrack, setSettings, addText, setClip, setSpeed, setSpeedRamp, setMask, setChromaKey, setBlend, setEffects, setColor {clipId, look?, color?, lut?, enabled?, reset?}, replaceText {find, replace, matchCase?, wholeWord?, scope?: captions|texts|all, clipIds?} (localizar e substituir em legendas e títulos), applyPreset {preset: id ou nome, clipIds} (visual salvo, ver clip_presets), duplicateClip, deleteClips {clipIds, ripple?, sync? (com ripple: as outras faixas desbloqueadas e os marcadores andam junto)}, trimEdge {clipId, edge: left|right, to, ripple? (fecha/abre o espaço na faixa), sync?}, rollEdit {clipId (clipe à esquerda do corte), to (novo instante do corte; o vizinho colado ajusta)}, slipClip {clipId, delta (s da origem) | inPoint} (troca o trecho mostrado sem mover o clipe), slideClip {clipId, delta | start} (move entre os vizinhos colados, que ajustam fim/início), freezeFrame, detachAudio, addTransition, removeTransition, setKeyframe, removeKeyframe, moveKeyframe, applyKeyframes, clearKeyframes, groupClips, ungroupClips, removeTrack, updateMarker {markerId, time?, label?, color?, note?, category?}, styleAllCaptions {preset?: caption|highlight|minimal|cap-karaoke|cap-pop|cap-box|cap-reveal|cap-heat|cap-news|cap-outline (troca o visual inteiro), style?}, shiftClips, removeTimeRanges {ranges:[{start,end}]}, setCamera {clipId,camera}, addGraphic {component, params, start, duration, trackId?, theme? (vence a marca), brand? (false: sem as cores e a fonte do kit de marca do projeto)}, updateGraphic {clipId, params (mescla), theme, start, duration}, applyCameraMove {clipId, preset: push-in|pull-out|punch-in|focus|pan-left|pan-right|ken-burns|drift|none, intensity, at, duration, point}, applyLayout {clipId ou clipIds, layout: full|pip-bottom-right|pip-bottom-left|pip-top-right|pip-top-left|split-horizontal|split-vertical|presenter-screen|gameplay-webcam|demo-chart, size, margin, focus, zoom, radius, borderWidth, borderColor, shadow, animation}; setSpeedRamp {points:[{t:0..1,speed:0.1..8,e:linear|ease|hold}],keepDuration?,ripple?}; jlCut {clipId (clipe que entra), mode: J|L|NONE, offset, fade}; setSettings {fps: número ou razão 30000/1001, finalDuration: segundos ou null, captionPreset: estilo das legendas geradas sem stylePreset}; operações aceitam startFrame,durationFrames,atFrame e inPointFrame explícitos. settings.fpsRate é racional canônico; durationInfo descreve o fim efetivo. audio.fitToVideo/loop permitem trilha até o fim do conteúdo) com verificação de revisão (expectedRevision). Legendas aceitam words [{w,t,d,e}] e style.kinetic {mode: highlight|reveal|pop|karaoke|heat (a palavra entra em activeColor e esfria)}. addText/setClip aceitam backdrop {dim, blur, desaturate (0–1), glow #hex, fadeIn, fadeOut}: escurece e desfoca TUDO o que está abaixo do clipe enquanto ele está na tela (frase-chave com apresentador ao fundo); null remove. setClip fill {blur, dim} (ou true): onde a mídia não cobre o formato, o próprio quadro desfocado no lugar das tarjas; null remove. setClip regionBlur {regions [{x,y,w,h}] em fração da mídia, amount 0–100, enabled}: desfoca uma faixa da imagem (legenda que já vem gravada); null remove.',
    inputSchema: {
      type: 'object',
      required: ['projectId', 'operations'],
      properties: {
        projectId: { type: 'string' },
        expectedRevision: { type: 'string', description: 'Revisão base esperada (ex.: "revision-1") para evitar conflitos concorrentes' },
        summary: { type: 'string', description: 'Resumo editorial das alterações realizadas' },
        operations: {
          type: 'array',
          items: { type: 'object' }
        }
      }
    }
  },
  {
    name: 'timeline_split_clip',
    description: 'Divide um clipe da timeline em duas partes no instante temporal especificado (at).',
    inputSchema: {
      type: 'object',
      required: ['projectId', 'clipId', 'at'],
      properties: {
        projectId: { type: 'string' },
        clipId: { type: 'string' },
        at: { type: 'number' },
        expectedRevision: { type: 'string' }
      }
    }
  },
  {
    name: 'timeline_trim_clip',
    description: 'Ajusta os pontos de entrada (inPoint), início na timeline (start), duração (duration) ou velocidade (speed) de um clipe.',
    inputSchema: {
      type: 'object',
      required: ['projectId', 'clipId'],
      properties: {
        projectId: { type: 'string' },
        clipId: { type: 'string' },
        start: { type: 'number' },
        inPoint: { type: 'number' },
        duration: { type: 'number' },
        speed: { type: 'number' },
        expectedRevision: { type: 'string' }
      }
    }
  },
  {
    name: 'timeline_move_clip',
    description: 'Move um clipe para um novo instante (start) e/ou outra faixa (trackId).',
    inputSchema: {
      type: 'object',
      required: ['projectId', 'clipId'],
      properties: {
        projectId: { type: 'string' },
        clipId: { type: 'string' },
        start: { type: 'number' },
        trackId: { type: 'string' },
        expectedRevision: { type: 'string' }
      }
    }
  },
  {
    name: 'timeline_add_track',
    description: 'Adiciona uma nova faixa de vídeo, overlay, legenda ou áudio à timeline.',
    inputSchema: {
      type: 'object',
      required: ['projectId', 'name'],
      properties: {
        projectId: { type: 'string' },
        trackId: { type: 'string' },
        name: { type: 'string' },
        trackType: { type: 'string', enum: ['video', 'overlay', 'caption', 'audio'] },
        role: { type: 'string' },
        volume: { type: 'number' },
        expectedRevision: { type: 'string' }
      }
    }
  },
  {
    name: 'timeline_add_media',
    description: 'Insere um arquivo de mídia (vídeo principal em v1, B-roll em v2 ou áudio em a1/a2/a3) na timeline.',
    inputSchema: {
      type: 'object',
      required: ['projectId', 'mediaName'],
      properties: {
        projectId: { type: 'string' },
        mediaName: { type: 'string' },
        trackId: { type: 'string', description: 'Ex.: v1 (principal), v2 (B-roll), a1 (voz), a2 (música), a3 (SFX)' },
        start: { type: 'number', description: 'Posição na timeline em segundos (se omitido, adiciona ao final da faixa)' },
        inPoint: { type: 'number', description: 'Instante inicial no arquivo de origem em segundos' },
        duration: { type: 'number', description: 'Duração do trecho em segundos; sem ela, vídeo e áudio entram até o fim da gravação' },
        label: { type: 'string' },
        volume: { type: 'number' },
        transform: { type: 'object' },
        transition: { type: 'string' },
        expectedRevision: { type: 'string' }
      }
    }
  },
  {
    name: 'timeline_set_transform',
    description: 'Altera propriedades espaciais de um clipe (scale, x, y, rotation, opacity, cropTop, cropBottom, cropLeft, cropRight).',
    inputSchema: {
      type: 'object',
      required: ['projectId', 'clipId'],
      properties: {
        projectId: { type: 'string' },
        clipId: { type: 'string' },
        scale: { type: 'number' },
        x: { type: 'number' },
        y: { type: 'number' },
        rotation: { type: 'number' },
        opacity: { type: 'number' },
        cropTop: { type: 'number' },
        cropBottom: { type: 'number' },
        cropLeft: { type: 'number' },
        cropRight: { type: 'number' },
        expectedRevision: { type: 'string' }
      }
    }
  },
  {
    name: 'timeline_set_transition',
    description: 'Configura a transição de entrada ou saída de um clipe (none, fade, dissolve, wipeleft, wiperight, slideup, zoom).',
    inputSchema: {
      type: 'object',
      required: ['projectId', 'clipId', 'transitionType'],
      properties: {
        projectId: { type: 'string' },
        clipId: { type: 'string' },
        transitionType: { type: 'string', enum: require('../../engine/compositor').TRANSITION_TYPES },
        duration: { type: 'number' },
        side: { type: 'string', enum: ['in', 'out'] },
        expectedRevision: { type: 'string' }
      }
    }
  },
  {
    name: 'timeline_add_captions',
    description: 'Insere legendas/texto da fala na faixa de legendas (cap1). Decisão editorial: a transcrição existir não pede legenda; bloqueado quando o usuário escolheu "sem legendas" (editorial_preferences).',
    inputSchema: {
      type: 'object',
      required: ['projectId', 'captions'],
      properties: {
        projectId: { type: 'string' },
        trackId: { type: 'string' },
        stylePreset: { type: 'string', enum: ['clean-documentary', 'cinematic-gold', 'karaoke-highlight'] },
        replaceExisting: { type: 'boolean' },
        captions: {
          type: 'array',
          items: {
            type: 'object',
            required: ['start', 'text'],
            properties: {
              start: { type: 'number' },
              duration: { type: 'number' },
              end: { type: 'number' },
              text: { type: 'string' }
            }
          }
        },
        expectedRevision: { type: 'string' }
      }
    }
  },
  {
    name: 'timeline_add_marker',
    description: 'Adiciona um marcador temporal (capítulo, batida musical, ponto de tensão ou nota de revisão) na timeline.',
    inputSchema: {
      type: 'object',
      required: ['projectId', 'time', 'label'],
      properties: {
        projectId: { type: 'string' },
        time: { type: 'number' },
        duration: { type: 'number' },
        label: { type: 'string' },
        color: { type: 'string' },
        category: { type: 'string' },
        expectedRevision: { type: 'string' }
      }
    }
  },
  {
    name: 'timeline_get_history',
    description: 'Lista o histórico completo de revisões e snapshots da timeline do projeto.',
    inputSchema: {
      type: 'object',
      required: ['projectId'],
      properties: {
        projectId: { type: 'string' }
      }
    }
  },
  {
    name: 'timeline_restore_revision',
    description: 'Reverte (rollback) a timeline para uma revisão anterior preservando o histórico.',
    inputSchema: {
      type: 'object',
      required: ['projectId', 'targetRevision'],
      properties: {
        projectId: { type: 'string' },
        targetRevision: { type: 'string' },
        expectedRevision: { type: 'string' }
      }
    }
  },
  {
    name: 'timeline_compare_revisions',
    description: 'Compara duas revisões da timeline (Antes vs Depois) retornando os clipes adicionados, removidos, modificados e variação de duração.',
    inputSchema: {
      type: 'object',
      required: ['projectId', 'fromRevision'],
      properties: {
        projectId: { type: 'string' },
        fromRevision: { type: 'string' },
        toRevision: { type: 'string', description: 'Revisão final ou "current"' }
      }
    }
  },

  // 4. Motion graphics
  {
    name: 'motion_list_templates',
    description: 'Lista os templates e motores 2D/3D disponíveis para criação de motion graphics (títulos cinematográficos, diagramas 3D de arquitetura, gráficos animados, comparativos antes/depois, lower-thirds).',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'motion_create_composition',
    description: 'Cria uma composição 2D/3D (HyperFrames / Three.js / GSAP / Canvas) a partir de uma especificação estruturada.',
    inputSchema: {
      type: 'object',
      required: ['projectId'],
      properties: {
        projectId: { type: 'string' },
        template: {
          type: 'string',
          enum: ['cinematic-title', 'system-architecture-3d', 'animated-bar-chart', 'before-after-comparison', 'lower-third-minimal', 'chapter-card', 'custom-html-safe']
        },
        name: { type: 'string' },
        text: { type: 'string' },
        subtitle: { type: 'string' },
        eyebrow: { type: 'string' },
        duration: { type: 'number' },
        animation: { type: 'string' },
        series: { type: 'array', description: 'Dados para animated-bar-chart: [{label, value}]' },
        nodes: { type: 'array', description: 'Nós para system-architecture-3d' },
        beforeLabel: { type: 'string' },
        afterLabel: { type: 'string' },
        metricDelta: { type: 'string' },
        style: {
          type: 'object',
          properties: {
            palette: { type: 'string', enum: ['brand', 'warm-dark', 'cyber-blue', 'emerald-tech', 'crimson-boss'], description: 'brand (padrão quando o projeto tem marca): cores e fonte de títulos do kit de marca do projeto; as outras são paletas fixas.' },
            depth: { type: 'number' }
          }
        },
        rationale: { type: 'string', description: 'Justificativa narrativa/visual para uso da animação' },
        customHtml: { type: 'string', description: 'HTML/CSS/SVG/Canvas isolado opcional' },
          attachToTimeline: { type: 'boolean', description: 'A inserção exige render e aprovação explícita em creative_composition.' },
        trackId: { type: 'string', description: 'Faixa de destino quando attachToTimeline=true (padrão ov1)' },
        start: { type: 'number', description: 'Instante inicial na timeline quando attachToTimeline=true' }
      }
    }
  },
  {
    name: 'motion_update_composition',
    description: 'Atualiza composição aberta com expectedHash atual. Legadas precisam ser recriadas.',
    inputSchema: {
      type: 'object',
      required: ['projectId', 'compositionId', 'expectedHash'],
      properties: {
        projectId: { type: 'string' },
        compositionId: { type: 'string' },
        expectedHash: { type: 'string' },
        text: { type: 'string' },
        subtitle: { type: 'string' },
        eyebrow: { type: 'string' },
        duration: { type: 'number' },
        series: { type: 'array' },
        nodes: { type: 'array' },
        style: { type: 'object' }
      }
    }
  },
  {
    name: 'motion_render_composition',
    description: 'Renderiza composição aberta em WebM com alpha. Inspecione e aprove em creative_composition antes de inserir.',
    inputSchema: {
      type: 'object',
      required: ['projectId', 'compositionId'],
      properties: {
        projectId: { type: 'string' },
        compositionId: { type: 'string' },
        preferHyperframes: { type: 'boolean' }
      }
    }
  },
  {
    name: 'motion_attach_to_timeline',
    description: 'Anexa a versão renderizada e aprovada à timeline; mídias legadas existentes continuam utilizáveis.',
    inputSchema: {
      type: 'object',
      required: ['projectId', 'compositionId'],
      properties: {
        projectId: { type: 'string' },
        compositionId: { type: 'string' },
        trackId: { type: 'string', description: 'Faixa de destino (padrão: ov1)' },
        start: { type: 'number' },
        duration: { type: 'number' },
        transform: { type: 'object' },
        expectedRevision: { type: 'string' }
      }
    }
  },

  // 5. Áudio
  {
    name: 'audio_analyze',
    description: 'Analisa sonoridade EBU R128 (LUFS, True Peak dBFS), clipping e silêncios de um arquivo de mídia.',
    inputSchema: {
      type: 'object',
      required: ['projectId', 'mediaName'],
      properties: {
        projectId: { type: 'string' },
        mediaName: { type: 'string' }
      }
    }
  },
  {
    name: 'audio_detect_beats',
    description: 'Detecta batidas, picos de energia rítmica e BPM estimado de uma faixa de áudio, podendo inserir marcadores na timeline.',
    inputSchema: {
      type: 'object',
      required: ['projectId', 'mediaName'],
      properties: {
        projectId: { type: 'string' },
        mediaName: { type: 'string' },
        minInterval: { type: 'number' },
        sensitivity: { type: 'number' },
        addMarkersToTimeline: { type: 'boolean' }
      }
    }
  },
  {
    name: 'audio_add_track',
    description: 'Adiciona uma nova faixa de áudio (voz, trilha musical ou efeitos sonoros) à timeline.',
    inputSchema: {
      type: 'object',
      required: ['projectId', 'name'],
      properties: {
        projectId: { type: 'string' },
        trackId: { type: 'string' },
        name: { type: 'string' },
        role: { type: 'string', enum: ['voice', 'music', 'sfx'] },
        volume: { type: 'number' },
        expectedRevision: { type: 'string' }
      }
    }
  },
  {
    name: 'audio_set_volume',
    description: 'Ajusta o ganho de volume (0.0 a 3.0) ou mute de um clipe específico ou de uma faixa inteira.',
    inputSchema: {
      type: 'object',
      required: ['projectId'],
      properties: {
        projectId: { type: 'string' },
        clipId: { type: 'string' },
        trackId: { type: 'string' },
        volume: { type: 'number' },
        muted: { type: 'boolean' },
        expectedRevision: { type: 'string' }
      }
    }
  },
  {
    name: 'audio_apply_fades',
    description: 'Configura fade-in e fade-out suaves no áudio de um clipe.',
    inputSchema: {
      type: 'object',
      required: ['projectId', 'clipId'],
      properties: {
        projectId: { type: 'string' },
        clipId: { type: 'string' },
        fadeIn: { type: 'number' },
        fadeOut: { type: 'number' },
        expectedRevision: { type: 'string' }
      }
    }
  },
  {
    name: 'audio_configure_ducking',
    description: 'Configura o ducking automático da trilha musical (a2) quando houver fala ativa na narração/vídeo principal (broadband por padrão, ou dynamic-eq / hybrid).',
    inputSchema: {
      type: 'object',
      required: ['projectId'],
      properties: {
        projectId: { type: 'string' },
        enabled: { type: 'boolean' },
        mode: { type: 'string', enum: ['broadband', 'dynamic-eq', 'hybrid'], description: 'broadband (padrão retrocompatível), dynamic-eq (recorte espectral na faixa vocal preservando graves/agudos) ou hybrid (volume suave + recorte vocal)' },
        thresholdDb: { type: 'number' },
        reductionDb: { type: 'number' },
        minGainDb: { type: 'number' },
        attackMs: { type: 'number' },
        releaseMs: { type: 'number' },
        carveFreqHz: { type: 'number', minimum: 300, maximum: 4000, description: 'Frequência central do recorte vocal em Hz (padrão 1200)' },
        carveQ: { type: 'number', minimum: 0.4, maximum: 6, description: 'Largura Q do filtro peaking (padrão 1.4)' },
        carveDb: { type: 'number', minimum: -24, maximum: 0, description: 'Profundidade do recorte vocal em dB (padrão -9)' },
        expectedRevision: { type: 'string' }
      }
    }
  },
  {
    name: 'audio_mix_project',
    description: 'Consolida os parâmetros de mixagem do projeto e retorna o estado das fontes de áudio e ducking.',
    inputSchema: {
      type: 'object',
      required: ['projectId'],
      properties: {
        projectId: { type: 'string' },
        normalizeMusicVolume: { type: 'number' }
      }
    }
  },

  // 6. Renderização e revisão
  {
    name: 'render_preview',
    description: 'Inicia a renderização de um preview rápido (720p) da timeline atual. Retorna o job (e aguarda conclusão opcional se waitForCompletion=true).',
    inputSchema: {
      type: 'object',
      required: ['projectId'],
      properties: {
        projectId: { type: 'string' },
        aspectRatio: { type: 'string', enum: ['16:9', '9:16', '1:1', '4:5'] },
        fps: { anyOf: [{ type: 'number', minimum: 1, maximum: 240 }, { type: 'string', pattern: '^[0-9]+/[1-9][0-9]*$' }] },
        waitForCompletion: { type: 'boolean', description: 'Se true, aguarda o término de renders curtos antes de responder' }
      }
    }
  },
  {
    name: 'render_export',
    description: 'Inicia a renderização de exportação final em alta qualidade (MP4/H.264 em 720p, 1080p ou 4K; 16:9, 9:16 ou 1:1) com suporte a NVENC/libx264.',
    inputSchema: {
      type: 'object',
      required: ['projectId'],
      properties: {
        projectId: { type: 'string' },
        format: { type: 'string', enum: ['mp4', 'hevc', 'prores', 'alpha', 'gif', 'mp3', 'wav', 'png', 'pngalpha'], description: 'Arquivo de saída (padrão mp4)' },
        time: { type: 'number', description: 'Só com format=png: segundo da timeline do quadro' },
        aspectRatio: { type: 'string', enum: ['16:9', '9:16', '1:1', '4:5'] },
        resolution: { type: 'string', enum: ['720p', '1080p', '4k'] },
        fps: { anyOf: [{ type: 'number', minimum: 1, maximum: 240 }, { type: 'string', pattern: '^[0-9]+/[1-9][0-9]*$' }] },
        quality: { type: 'string', enum: ['draft', 'standard', 'high', 'max'] },
        engine: { type: 'string', enum: ['canvas', 'ffmpeg-legacy'], description: 'canvas (padrão): mesmo compositor do preview do editor' },
        waitForCompletion: { type: 'boolean' }
      }
    }
  },
  {
    name: 'render_get_status',
    description: 'Consulta o estado, progresso percentual (0–100%), logs e arquivo gerado de um job de renderização (ou lista os jobs do projeto).',
    inputSchema: {
      type: 'object',
      properties: {
        jobId: { type: 'string' },
        projectId: { type: 'string' }
      }
    }
  },
  {
    name: 'render_cancel',
    description: 'Cancela com segurança um job de renderização em execução ou na fila.',
    inputSchema: {
      type: 'object',
      required: ['jobId'],
      properties: {
        jobId: { type: 'string' }
      }
    }
  },
  {
    name: 'qa_analyze_project',
    description: 'Executa a verificação técnica e estrutural determinística da timeline (buracos/frames vazios, limites de mídia, sobreposição de textos, CPS de legendas, ritmo e ducking de áudio).',
    inputSchema: {
      type: 'object',
      required: ['projectId'],
      properties: {
        projectId: { type: 'string' }
      }
    }
  },
  {
    name: 'qa_analyze_export',
    description: 'Inspeciona tecnicamente o arquivo MP4 renderizado usando FFmpeg (blackdetect, silencedetect, ebur128 True Peak/LUFS e extração de frames de amostra).',
    inputSchema: {
      type: 'object',
      required: ['projectId'],
      properties: {
        projectId: { type: 'string' },
        exportFileName: { type: 'string' }
      }
    }
  },
  {
    name: 'qa_get_report',
    description: 'Obtém o último relatório consolidado de revisão técnica (QA) do projeto.',
    inputSchema: {
      type: 'object',
      required: ['projectId'],
      properties: {
        projectId: { type: 'string' }
      }
    }
  },

  // 7. Publicação
  {
    name: 'publish_prepare_package',
    description: 'Prepara o pacote editorial de publicação do projeto (título, descrição com capítulos tirados dos marcadores da timeline, tags, conceito de thumbnail, exportações) e cria uma solicitação de aprovação humana explícita. Não envia nada: para propor o envio a uma rede use publishing action=prepare.',
    inputSchema: {
      type: 'object',
      required: ['projectId'],
      properties: {
        projectId: { type: 'string' },
        title: { type: 'string' },
        altTitle: { type: 'string' },
        description: { type: 'string' },
        tags: { type: 'array', items: { type: 'string' } },
        thumbConcept: { type: 'string' },
        thumbStatus: { type: 'string' },
        publishDate: { type: 'string' }
      }
    }
  },
  {
    name: 'publish_get_status',
    description: 'Consulta o estado do pacote de publicação, métricas registradas, aprovações humanas pendentes e as publicações do projeto (publishing).',
    inputSchema: {
      type: 'object',
      required: ['projectId'],
      properties: {
        projectId: { type: 'string' }
      }
    }
  }
];

TOOL_DEFINITIONS.push(...require('./editor').EDITOR_TOOL_DEFINITIONS);

// Inteligência de mídia, planos criativos e produção: definições novas substituem as antigas de mesmo nome.
const { PRODUCTION_TOOL_DEFINITIONS, HIDDEN_TOOLS } = require('./production');
const overridden = new Set([...PRODUCTION_TOOL_DEFINITIONS.map(t => t.name), ...HIDDEN_TOOLS]);
for (let i = TOOL_DEFINITIONS.length - 1; i >= 0; i--) if (overridden.has(TOOL_DEFINITIONS[i].name)) TOOL_DEFINITIONS.splice(i, 1);
TOOL_DEFINITIONS.push(...PRODUCTION_TOOL_DEFINITIONS);
for (const t of TOOL_DEFINITIONS) {
  if (t.name === 'media_analyze' || t.name === 'media_detect_silences' || t.name === 'media_detect_scenes') t.description += ' (Baixo nível, por arquivo. Para o índice completo de segmentos use media_analyze_project.)';
}

// Profundidade com apresentador, efeitos, sound design e direção por cena (respostas já compactas).
TOOL_DEFINITIONS.push(...require('./depth').DEPTH_TOOL_DEFINITIONS);
// Motion Studio: cenas de motion editáveis (grafo de camadas, keyframes, câmera 2.5D, componentes).
TOOL_DEFINITIONS.push(...require('./motion').MOTION_TOOL_DEFINITIONS);
TOOL_DEFINITIONS.push(...require('./voice').VOICE_TOOL_DEFINITIONS);
TOOL_DEFINITIONS.push(...require('./workflow').WORKFLOW_TOOL_DEFINITIONS);
TOOL_DEFINITIONS.push(...require('./direction').DIRECTION_TOOL_DEFINITIONS);
TOOL_DEFINITIONS.push(...require('./autonomy').AUTONOMY_TOOL_DEFINITIONS);
// Organização pessoal: quadro kanban e roteiros (as mesmas operações das telas Quadro e Roteiros).
TOOL_DEFINITIONS.push(...require('./organizer').ORGANIZER_TOOL_DEFINITIONS);
// Publicação nas redes do usuário: o agente propõe, o usuário aprova na página Publicação.
TOOL_DEFINITIONS.push(...require('./publishing').PUBLISHING_TOOL_DEFINITIONS);
// Acabamento: tratamento do áudio gravado, edição pela transcrição, miniaturas e cortes verticais.
TOOL_DEFINITIONS.push(...require('./finishing').FINISHING_TOOL_DEFINITIONS);

module.exports = {
  TOOL_DEFINITIONS
};
TOOL_DEFINITIONS.push(...require('./creative').CREATIVE_TOOL_DEFINITIONS);
TOOL_DEFINITIONS.push(...require('./visual').VISUAL_TOOL_DEFINITIONS);

// Ferramentas que alteram a timeline devolvem um resumo (revisão, contagens, clipes criados/removidos);
// includeTimeline=true pede o JSON completo, como antes.
for (const t of TOOL_DEFINITIONS) {
  if (t.name !== 'timeline_get' && /^(timeline|audio|motion|captions|graphics|sound|style|tracking)_/.test(t.name) && t.inputSchema?.properties?.projectId && !t.inputSchema.properties.includeTimeline) {
    t.inputSchema.properties.includeTimeline = { type: 'boolean', description: 'Devolve a timeline completa (padrão: resumo)' };
  }
}
