'use strict';

/**
 * Superfície pública do MCP do Phanes.
 *
 * O núcleo continua com as ferramentas internas (src/mcp/schemas): escopos, diário de receitas, guarda
 * da produção autônoma e o registro de atividade dependem desses nomes. Para o agente, este módulo
 * expõe um conjunto curto e organizado por área:
 *   - ferramentas de área (studio, project, media, timeline, …) com `action`, traduzidas para a interna;
 *   - as ferramentas de ação que já eram coesas, com descrição curta;
 *   - o manual completo de cada uma sob demanda (studio action=guide).
 * Respostas e erros que citam nomes internos são reescritos para a forma pública.
 */

const { TOOL_DEFINITIONS: INTERNAL_TOOLS } = require('./schemas');
const guide = require('./guide');

const INTERNAL = new Map(INTERNAL_TOOLS.map(t => [t.name, t]));

// ---------------------------------------------------------------------------------------------
// Ferramentas de área: ação pública → ferramenta interna (fixed = argumentos fixos da interna)
// ---------------------------------------------------------------------------------------------

const AREAS = [
  {
    name: 'studio',
    summary: 'O próprio Phanes: o que está instalado, estado, workspaces, armazenamento e o manual sob demanda.',
    actions: {
      guide: { special: 'guide', hint: 'manual: sem topic lista os temas; topic=<tema | ferramenta | ferramenta.ação>' },
      capabilities: { tool: 'studio_get_capabilities', hint: 'resumo do que está instalado (motores, encoders, vozes); section=<seção> detalha' },
      status: { tool: 'studio_get_status', hint: 'projeto ativo, fila de jobs, sessões e aprovações pendentes' },
      workspaces: { tool: 'workspace_list' },
      'workspace-create': { tool: 'workspace_create' },
      storage: { tool: 'storage_get_usage', hint: 'uso de disco por categoria e projeto' },
      cleanup: { tool: 'storage_cleanup', hint: 'dryRun primeiro; originais e modelos ficam protegidos' },
      addons: { tool: 'studio_addons', fixed: { action: 'status' }, hint: 'recursos opcionais: stems, cutout, faces' },
      'addon-install': { tool: 'studio_addons', fixed: { action: 'install' }, hint: 'confirm=true só a pedido do usuário' },
      'addon-remove': { tool: 'studio_addons', fixed: { action: 'remove' } }
    }
  },
  {
    name: 'project',
    summary: 'Projetos: criar, abrir, ajustar, versões (snapshots), pacotes e a seleção atual do usuário no editor.',
    actions: {
      list: { tool: 'project_list' },
      create: { tool: 'project_create' },
      get: { tool: 'project_get' },
      update: { tool: 'project_update' },
      status: { tool: 'production_get_status', hint: 'ponto de retomada: fase, próximo passo, análise, planos, renders' },
      context: { tool: 'project_get_editor_context', hint: 'o que o usuário aponta: now (aberto/selecionado agora) e ref (referências phanes:… coladas no chat)' },
      'set-context': { tool: 'project_set_editor_context' },
      sequences: { tool: 'project_sequences', fixed: { action: 'list' }, hint: 'várias timelines no projeto; as ferramentas agem na que está aberta' },
      'sequence-create': { tool: 'project_sequences', fixed: { action: 'create' }, hint: 'from: empty | active | <id>; aspectRatio opcional' },
      'sequence-open': { tool: 'project_sequences', fixed: { action: 'open' }, hint: 'o editor do usuário acompanha' },
      'sequence-rename': { tool: 'project_sequences', fixed: { action: 'rename' } },
      'sequence-remove': { tool: 'project_sequences', fixed: { action: 'remove' }, hint: 'só a pedido do usuário' },
      brand: { tool: 'brand_kits', fixed: { action: 'list' }, hint: 'kits de marca (logo, cores, fontes, legenda)' },
      'brand-save': { tool: 'brand_kits', fixed: { action: 'save' } },
      'brand-logo': { tool: 'brand_kits', fixed: { action: 'logo' } },
      'brand-apply': { tool: 'brand_kits', fixed: { action: 'apply' }, hint: 'aplica o kit: títulos, legendas e logo; textos novos já saem na marca' },
      presets: { tool: 'clip_presets', fixed: { action: 'list' }, hint: 'visuais de clipe salvos; aplicar: op applyPreset' },
      'preset-save': { tool: 'clip_presets', fixed: { action: 'save' } },
      'preset-remove': { tool: 'clip_presets', fixed: { action: 'remove' } },
      templates: { tool: 'project_templates', fixed: { action: 'list' }, hint: 'modelos de série do usuário' },
      'template-inspect': { tool: 'project_templates', fixed: { action: 'inspect' } },
      'template-save': { tool: 'project_templates', fixed: { action: 'save' }, hint: 'só a pedido do usuário' },
      'template-create': { tool: 'project_templates', fixed: { action: 'create' } },
      'template-fill': { tool: 'project_templates', fixed: { action: 'fill' }, hint: 'gravação no espaço do modelo' },
      duplicate: { tool: 'project_duplicate' },
      formats: { tool: 'project_formats', fixed: { action: 'status' } },
      'formats-create': { tool: 'project_formats', fixed: { action: 'create' }, hint: '9:16, 1:1, 4:5 reenquadrados de uma vez' },
      delete: { tool: 'project_delete', hint: 'confirm=true; faz backup antes' },
      integrity: { tool: 'project_inspect_integrity' },
      snapshot: { tool: 'project_create_snapshot' },
      snapshots: { tool: 'project_list_snapshots' },
      restore: { tool: 'project_restore_snapshot', hint: 'confirm=true; cria snapshot de segurança antes' },
      export: { tool: 'project_export_package', hint: 'pacote .zip portátil' },
      import: { tool: 'project_import_package' },
      'interchange-export': { tool: 'creative_interchange', fixed: { action: 'export' }, hint: 'OpenTimelineIO para outros editores' },
      'interchange-status': { tool: 'creative_interchange', fixed: { action: 'status' } }
    }
  },
  {
    name: 'media',
    summary: 'Entender o material: análise e índice de segmentos, transcrição local, quadros, trechos e eventos de imagem e som.',
    actions: {
      overview: { tool: 'media_get_overview', hint: 'primeira leitura de todas as gravações' },
      analyze: { tool: 'media_analyze_project', hint: 'monta o índice: cenas, pausas, movimento, batidas, transcrição' },
      'analysis-status': { tool: 'media_get_analysis_status' },
      'analysis-cancel': { tool: 'media_cancel_analysis' },
      transcribe: { tool: 'media_transcribe' },
      segments: { tool: 'media_list_segments', hint: 'busca paginada no índice por tipo, texto, tags, qualidade' },
      segment: { tool: 'media_get_segment' },
      tag: { tool: 'media_tag_segments', hint: 'grava sua leitura editorial no índice' },
      storyboard: { tool: 'media_get_storyboard', hint: 'folha de quadros com tempo e fala' },
      frame: { tool: 'media_get_frame', hint: 'quadro da gravação original' },
      clip: { tool: 'media_get_clip', hint: 'trecho curto em MP4 para ouvir ou assistir' },
      transcript: { tool: 'media_get_transcript_range' },
      search: { tool: 'media_search_transcript' },
      'visual-search': { tool: 'media_visual_search', fixed: { action: 'search' }, hint: 'acha trechos pelo que aparece na imagem (modelo local opcional)' },
      'visual-index': { tool: 'media_visual_search', hint: 'action=index|status|cancel' },
      'correct-transcript': { tool: 'media_correct_transcript' },
      'audio-events': { tool: 'media_get_audio_events' },
      'visual-events': { tool: 'media_get_visual_events' },
      import: { tool: 'media_import' },
      list: { tool: 'media_list' },
      info: { tool: 'media_get_info' },
      extract: { tool: 'media_extract_segment' },
      relink: { tool: 'media_relink' }
    }
  },
  {
    name: 'timeline',
    summary: 'A timeline canônica, a mesma do editor. Cada mutação é uma transação com revisão e undo; passe expectedRevision. apply executa um lote de operações numa transação.',
    actions: {
      get: { tool: 'timeline_get' },
      selection: { tool: 'timeline_get_selection' },
      apply: { tool: 'timeline_apply_operations', hint: 'lote (addClip, split, trimEdge, rollEdit, slipClip…)' },
      'add-media': { tool: 'timeline_add_media' },
      'add-text': { tool: 'timeline_add_text' },
      'add-track': { tool: 'timeline_add_track' },
      marker: { tool: 'timeline_add_marker' },
      split: { tool: 'timeline_split_clip' },
      trim: { tool: 'timeline_trim_clip', hint: 'inPoint, start, duration ou speed' },
      'trim-edge': { tool: 'timeline_trim_edge', hint: 'ripple fecha o espaço; sync: todas as faixas' },
      move: { tool: 'timeline_move_clip' },
      delete: { tool: 'timeline_delete_clips', hint: 'ripple fecha o espaço' },
      duplicate: { tool: 'timeline_duplicate_clip' },
      properties: { tool: 'timeline_set_clip_properties', hint: 'texto, duração, transform, áudio (volume, fades, pan), cor' },
      speed: { tool: 'timeline_set_speed' },
      'speed-ramp': { tool: 'timeline_set_speed_ramp' },
      freeze: { tool: 'timeline_freeze_frame' },
      'fit-music': { tool: 'timeline_fit_music' },
      reverse: { tool: 'timeline_reverse_clip' },
      'clean-image': { tool: 'timeline_clean_image' },
      'smooth-slow': { tool: 'timeline_smooth_slow' },
      'detach-audio': { tool: 'timeline_detach_audio' },
      transition: { tool: 'timeline_add_transition', hint: 'com o clipe anterior; none = corte seco' },
      'edge-transition': { tool: 'timeline_set_transition', hint: 'entrada ou saída (side)' },
      keyframe: { tool: 'timeline_set_keyframe' },
      'keyframe-remove': { tool: 'timeline_remove_keyframe' },
      keyframes: { tool: 'timeline_apply_keyframes', hint: 'listas completas { prop: [{t, v, e}] }' },
      motion: { tool: 'timeline_set_motion', hint: 'motion blur e caminho suave' },
      mask: { tool: 'timeline_set_mask' },
      'chroma-key': { tool: 'timeline_set_chroma_key' },
      compositing: { tool: 'timeline_set_compositing', hint: 'blend, opacidade e efeitos' },
      group: { tool: 'timeline_group_clips' },
      compound: { tool: 'timeline_compound' },
      multicam: { tool: 'timeline_multicam' },
      track: { tool: 'tracking_attach', hint: 'segue uma região e grava a posição noutro clipe' },
      undo: { tool: 'timeline_undo' },
      redo: { tool: 'timeline_redo' },
      history: { tool: 'timeline_get_history' },
      compare: { tool: 'timeline_compare_revisions' },
      restore: { tool: 'timeline_restore_revision' }
    }
  },
  {
    name: 'captions',
    summary: 'Legendas visíveis. A transcrição não é legenda: crie só quando o usuário pediu (editorial_preferences).',
    actions: {
      generate: { tool: 'captions_generate', hint: 'da fala inteira, com transcrição local' },
      add: { tool: 'timeline_add_captions', hint: 'legendas prontas' },
      style: { tool: 'timeline_style_captions' },
      'import-srt': { tool: 'captions_import_srt', hint: 'SRT, VTT ou ASS' },
      'export-srt': { tool: 'captions_export_srt', hint: 'format: srt, vtt ou ass' },
      translate: { tool: 'captions_translate', hint: 'você traduz, o Phanes aplica; sem translations, lê. Antes: guide topic=traducao' }
    }
  },
  {
    name: 'audio',
    summary: 'Áudio da timeline: medir, faixas, ganho, ducking, mixagem final (balance) e biblioteca sonora local.',
    actions: {
      balance: { tool: 'audio_balance', hint: 'mixagem com a voz em primeiro lugar e alvo de loudness' },
      analyze: { tool: 'audio_analyze', hint: 'LUFS, pico e clipping de uma mídia' },
      beats: { tool: 'audio_detect_beats' },
      stems: { tool: 'audio_stems', fixed: { action: 'separate' }, hint: 'separar voz e música de uma mídia (recurso opcional)' },
      'stems-status': { tool: 'audio_stems', fixed: { action: 'status' } },
      'stems-apply': { tool: 'audio_stems', fixed: { action: 'apply' }, hint: 'keep=voice|music|both|original' },
      'match-timbre': { tool: 'audio_match_timbre', hint: 'EQ que deixa clipes com o timbre de um clipe de referência' },
      'add-track': { tool: 'audio_add_track' },
      volume: { tool: 'audio_set_volume', hint: 'clipe ou faixa inteira' },
      ducking: { tool: 'audio_configure_ducking' },
      mix: { tool: 'audio_mix_project', hint: 'estado das fontes e do ducking' },
      library: { tool: 'sound_library_list', hint: 'trilhas e efeitos locais' },
      place: { tool: 'sound_library_place', hint: 'coloca sons da biblioteca na timeline' }
    }
  },
  {
    name: 'graphics',
    summary: 'Componentes gráficos nativos (títulos, lower-thirds, cartões, gráficos) e perfis de estilo que aplicam legendas, gráficos e cor de uma vez.',
    actions: {
      components: { tool: 'graphics_list_components' },
      add: { tool: 'graphics_add', hint: 'lote; ancora em tempo ou palavra da fala' },
      styles: { tool: 'style_list_profiles' },
      'style-save': { tool: 'style_save_profile' },
      'style-apply': { tool: 'style_apply_profile' }
    }
  },
  {
    name: 'render',
    summary: 'Renderiza com o mesmo compositor do editor: quadros, preview de um trecho e o export final.',
    actions: {
      frame: { tool: 'render_frame', hint: 'um ou vários quadros da timeline editada' },
      preview: { tool: 'render_preview', hint: 'range curto para ver e ouvir' },
      export: { tool: 'render_export' },
      status: { tool: 'render_get_status' },
      cancel: { tool: 'render_cancel' }
    }
  },
  {
    name: 'qa',
    summary: 'Revisão técnica determinística: a timeline antes do export e o arquivo depois.',
    actions: {
      project: { tool: 'qa_analyze_project', hint: 'inclui prontidão sonora' },
      export: { tool: 'qa_analyze_export' },
      report: { tool: 'qa_get_report' },
      evidence: { tool: 'review_get_evidence', hint: 'cortes, fala e cobertura sem renderizar' }
    }
  },
  {
    name: 'plan',
    summary: 'Plano criativo persistente (estrutura, segmentos, B-roll, títulos, áudio) que vira operações da timeline.',
    actions: {
      create: { tool: 'creative_plan_create' },
      get: { tool: 'creative_plan_get' },
      update: { tool: 'creative_plan_update' },
      validate: { tool: 'creative_plan_validate' },
      apply: { tool: 'creative_plan_apply', hint: 'dryRun mostra as operações; pode ir por passagens' }
    }
  }
];

// Ações acrescentadas a ferramentas que continuam públicas (o nome interno some da lista).
const EXTENSIONS = {
  speech_edit: {
    words: { tool: 'transcript_edit', fixed: { action: 'get' }, hint: 'palavras no tempo da timeline, com hesitações marcadas' },
    'delete-words': { tool: 'transcript_edit', fixed: { action: 'delete' }, hint: 'por índices, trechos ou citação; todas as faixas em sincronia' },
    fillers: { tool: 'transcript_edit', fixed: { action: 'fillers' } },
    candidates: { tool: 'speech_find_edit_candidates', hint: 'hesitações, gaguejos e retomadas propostos' }
  },
  publishing: {
    package: { tool: 'publish_prepare_package', hint: 'pacote editorial do projeto; não envia nada' },
    'package-status': { tool: 'publish_get_status' }
  }
};

// Ferramentas de ação que continuam públicas, na ordem da lista, com a descrição curta.
const KEPT = {
  edit_brief: 'Primeira decisão de toda edição: gênero (17) e nível (clean | polished | produced | showcase). suggest propõe a partir do pedido; set grava e passa a guiar retention, sound_design e os avisos do export; genres detalha cada gênero; get mostra o brief e avisa quando a peça se repete; calibrate mede uma referência do usuário.',
  editorial_preferences: 'O que o usuário pediu para este projeto: legendas (free | none | selective | full), intensidade, ritmo, estilo, objetivo, público e restrições. Leia (get) antes de planejar: get também traz learned, as lições do workspace (creative_preferences) que valem aqui. set grava com userInstruction, a frase do usuário.',
  creative_preferences: 'Aprendizado editorial por workspace: o feedback vira proposta e só vale depois de activate. get, propose, activate, reject, retire, undo.',
  speech_edit: 'Edição pela fala na timeline editada, em transações reversíveis. document lê blocos, palavras com IDs estáveis, pausas e candidatos; words, delete-words e fillers editam pelo texto em todas as faixas; cut corta por wordIds, citação ou trechos; first-cut faz o primeiro corte (retomadas + pausas numa transação); remove-pauses e remove-candidates limpam a fala; candidates propõe cortes; highlight-keyword cria frase-chave; overdub-plan, -preview e -apply trocam palavras com voz clonada autorizada. Nunca cria legendas.',
  speakers: 'Quem fala e quando (voz e rosto, tudo local). detect separa as vozes; get; set corrige nomes, rostos e turnos (identidade só pelo usuário); frame enquadra quem fala e, em vertical, faz o recorte seguir o falante.',
  montage: 'Montagem na batida, quando a música conduz. grid mede o andamento; scout mede a qualidade de cada fonte; build distribui os melhores trechos na grade (patterns); snap leva cortes feitos à mão para a batida.',
  editorial_director: 'Diretor editorial por significado para gravações faladas. analyze lê o papel de cada frase e os blocos; plan decide por bloco entre o plano base e uma cena narrativa, com o porquê; edit; art e set-art definem a direção de arte; build renderiza as cenas; approve aprova cada cena olhando; apply; review critica com folha de quadros; autofix; rough-cut corta pausas e retomadas.',
  creative_direction: 'Direção editorial em qualquer escala. context resume o material; plan, plan-brief e beat planejam por intenção (o tratamento é escolha sua, com motivo); intents-suggest infere intenções da fala; assess julga o que você viu (keep | adjust | rebuild) e assessments mostra causas sistêmicas; take-save, takes, take-compare e take-restore versionam trechos; loop-start, loop-step e loop-close refinam com orçamento; request-create, requests e request-update atendem pedidos do usuário; protections, language, sync-report, analyze, objects, need-asset, observe.',
  direction_storyboard: 'Storyboard adaptativo por frase da fala. modes, looks, set-look; generate cria sem mexer na timeline; get; edit; apply executa as cenas (profundidade, câmera, títulos) e o som no mesmo modo; review com ciclos limitados.',
  retention: 'O que faz o espectador ficar, medido na edição pela régua do gênero. audit cobre gancho, estrutura, ritmo e fala, cada item com alvo e a ferramenta que corrige; hook; emphasis mostra onde a voz pesa; reframe alterna enquadramentos nos cortes secos; blueprint e script-check trabalham o roteiro; visual mede escala, contraste e cor de um render; targets.',
  creative_production: 'Estado da produção autônoma. start registra pedido, autonomia e orçamento, aplicados no gateway; inventory; plan do vídeo às sequências; decide e link guardam cada decisão com evidência e artefatos; contract e fidelity transformam o pedido em critérios medidos; refine localiza a frase do usuário; resume; deliver com o QA do export; metrics, report, sample. human-review, user-decision e blind-pair são só da interface.',
  media_semantics: 'O que acontece na imagem: objetos, ações, interface, o que deve ficar visível, pontos de insert. pending devolve folhas de quadros para você ler e record grava a leitura; get e search consultam; match liga frases da fala a cenas; track segue uma região no tempo; pin prende um texto, figurinha ou imagem a um objeto do vídeo (posição e tamanho) e unpin solta.',
  creative_reference: 'Referências autorizadas do usuário. inspect, analyze e measure mostram e medem; blueprint-measure, -save, -get, -update e -delete guardam a linguagem medida (observação separada de interpretação); adapt aplica os traços escolhidos à produção; compare mede o resultado; detach remove a influência. Nunca copia cenas, texto ou trilha.',
  creative_composition: 'Cena autoral em código (HTML, Canvas, SVG, GSAP, Three.js; sandbox isolado) ou por camadas e componentes. create e update (expectedHash; sourceEdits e parametersPatch editam em partes) → look (quadros rápidos, a cada edição) → scan (a peça inteira medida em segundos: trecho parado, tela vazia, quadro mal usado, tempo de leitura, contraste) → render → sheet → review (sourceHash + evidenceId) → attach ou refresh na timeline; deliver grava o MP4 final de uma peça muda sem passar pela timeline. events declara os beats para o som; sync liga à fala; resync quando os cortes mudam; history, revert.',
  creative_world: 'Mundo visual autoral persistente: uma fonte com relógio próprio e objetos que evoluem, fatiada em planos que viram composições comuns. save, get, list, shot, shot-remove, sync-shots, status, history, revert, anchors (tempos ancorados na fala). Use quando a continuidade entre cenas importa.',
  motion_scene: 'Motion design editável como clipe da timeline: grafo de camadas (texto, formas, SVG, imagem, vídeo, partículas), keyframes, máscaras, mattes, efeitos e câmera 2.5D. components ou create → look → inspect (legibilidade, área segura, sobreposição) → edit → look. undo e redo pela timeline.',
  creative_catalog: 'Catálogo local para a autoria. techniques lista mecanismos do creative/kit com exemplos; resources lista sons, gráficos, fontes, looks e assets CC0 (modelos 3D, personagens, ícones, HDRIs) com folha de pré-visualização; search, workflows, qualifications, qualify.',
  creative_assets: 'Assets com procedência e licença. search é local (Pexels e Openverse só com allowOnline=true: vídeo/foto/som livres); import baixa um resultado (stockId) com autor e licença; register; select com o motivo; ledger; history. generation-request registra um pedido de geração para outro agente: nada é gerado nem pago aqui.',
  presenter_fx: 'Efeitos com o apresentador: keyword (frase-chave no tempo da fala, sem recorte), text-behind, depth-orbit, hand-carousel, photo-reveal, cutout-freeze, screen-composition, background-replace. apply cria um grupo editável; list, groups, update, toggle, remove.',
  presenter_depth: 'Recorte local do apresentador (MediaPipe) por trecho da timeline, para os efeitos de profundidade. status; install-models (confirm=true); detect; prepare (dryRun estima o custo); segments; review-mask.',
  visual_pipeline: 'Acabamento visual por clipe: looks e color-apply, fx-apply, adjustment-add, câmera (camera-apply, camera-presets, camera-preset-save) e scopes. Direção por audição: direction-context, -audition (original e proposta renderizados lado a lado), -review, -list, -get. Reenquadramento contínuo: reframe-analyze, -preview, -apply. Gravações do Screen Studio: screen-list, screen-events, screen-zoom. cutout tira o fundo de qualquer clipe (recurso opcional; de novo devolve o original); cutout-status. color-match iguala a cor de clipes a uma referência. faces-detect desfoca rostos (recurso opcional faces); faces-set ajusta ou mantém um rosto visível. Máscara de objeto (recurso opcional objects): object-pick testa pontos, object-track segue o objeto no clipe, object-status, object-set (só o objeto, sem ele, efeitos de um lado).',
  color_grade: 'Cor por LUT 3D (.cube), igual no preview e no export. luts, import e delete cuidam da biblioteca; apply e remove aplicam por clipe (intensity 0–1); measure lê a cor de um plano; match iguala planos a uma referência.',
  stabilize: 'Estabiliza câmera na mão (vid.stab), igual no preview e no export. analyze mede a tremida e recomenda; apply (smooth | tripod, zoom) gera o derivado; status; remove.',
  audio_treatment: 'Limpeza e tratamento da voz gravada, não destrutivos (preview = export). analyze mede ruído, zumbido e saturação e recomenda; voice deriva a cadeia de voz; apply grava em todos os clipes da mídia numa transação; status acompanha o arquivo limpo. Use antes de audio action=balance.',
  sound_design: 'Trilha e efeitos pelos beats visuais. events lista os beats; plan simula; apply posiciona SFX pelo impacto, riser, cama (music=auto) e drop-outs conforme o brief, sem tocar no que é manual; audit diz se está pronto para exportar; sync-report mede a sincronia. libraries, register-library, remove-library, sources, source-detect, source-import e index-status cuidam de bibliotecas locais licenciadas.',
  voice_narration: 'Texto → narração local, com cada trecho conferido contra o texto (fidelity exact | close | different). generate e preview criam o job; status, list, resume, regenerate, cancel; insert põe na timeline; align transcreve sem criar legendas; analyze, treat e compare cuidam da voz; assets, cleanup-plan, cleanup, hide, unhide, restore e discard cuidam do armazenamento.',
  voice_library: 'Perfis de voz reutilizáveis: oficial, descrita ou clonada (clonagem exige authorized=true). list, save, delete, catalog, transcribe-reference, evaluate (só quem ouviu), favorite, settings.',
  voice_models: 'Motores de voz locais (Qwen3-TTS e Chatterbox pt-BR). status, list, plan; install e setup-runtime só com confirmação do usuário; verify, unload, remove, remove-runtime, cancel-install.',
  thumbnail_studio: 'Miniaturas com quadros do vídeo. frames devolve os melhores quadros medidos numa folha; propose compõe 2–3 candidatas com o seu texto (2–5 palavras) em layouts distintos; list, keep, remove. O usuário escolhe na publicação.',
  highlight_clips: 'Cortes de um vídeo longo (live, podcast, aula) no mesmo projeto, um seguido do outro numa sequência, cada um exportado como arquivo. read lê a transcrição inteira em páginas (resuma cada uma com summary e moments); map; suggest lista trechos candidatos (busca por frases completas, não entende o assunto: ponto de partida); check confere a coesão de cada corte (frase completa, gancho, desfecho, repetição, duração); build monta (9:16, legendas, pausas encurtadas, Auto-Reframe, look viral|boxed|clean|plain com aproximações nas ênfases, trilha e efeitos; board/schedule: cartões com data no Calendário; legenda já gravada na imagem: burnedCaptions cover|keep); status; list; update; export (um arquivo por corte, com .txt de publicação), export-status, export-cancel; prepare transcreve. Tema cortes.',
  publishing: 'Publicação nas redes do usuário: você propõe, ele aprova na página Publicação (não há ação de aprovar). accounts, sources, prepare, update, schedule, check, cancel, list, status, playlists; variants e test-start, -result, -history fazem A/B de título e miniatura; performance e retention trazem os números reais do canal; package e package-status montam o pacote editorial do projeto sem enviar nada.',
  recipes: 'Receitas: passos que deram certo, para repetir em outro projeto. journal lista o que mudou o projeto; capture transforma passos em receita portátil; save, get, list, update, duplicate, delete; run aplica (dryRun primeiro); export, import. Só a pedido do usuário.',
  kanban_board: 'Quadro do usuário (tela Quadro). get; agenda mostra o que vence no período; add-card, update-card, move-card, archive-card, delete-card; colunas. Leia antes e mexa só a pedido.',
  script_documents: 'Roteiros e notas do usuário em pastas (tela Textos). list, get, create, update (com baseRevision), append, delete, restore; pastas; versões. takes casa a gravação com o texto; rough-cut monta na ordem do roteiro; start-video cria o projeto ligado. Não reescreva sem pedido.',
  creative_review: 'Evidência para julgar o resultado. observe renderiza um trecho (até 60 s) com o compositor do export e mede movimento, cortes, quadros parados e som; packet junta MP4, WAV, tiras e o contexto editorial, com o que isso prova e não prova; framing acusa rosto cortado, texto pequeno e quadro vazio; regions mede a fonte para recortes; compare alinha duas observações; begin, correct, render e close conduzem uma correção de até 30 s.'
};

// Ordem da lista pública: do pedido à entrega.
const ORDER = [
  'studio', 'project', 'edit_brief', 'editorial_preferences', 'creative_preferences',
  'media', 'media_semantics', 'speakers',
  'timeline', 'speech_edit', 'captions', 'montage', 'plan',
  'editorial_director', 'creative_direction', 'direction_storyboard', 'creative_production', 'retention',
  'creative_composition', 'creative_world', 'motion_scene', 'graphics', 'creative_catalog', 'creative_assets', 'creative_reference',
  'presenter_fx', 'presenter_depth', 'visual_pipeline', 'color_grade', 'stabilize',
  'audio', 'audio_treatment', 'sound_design', 'voice_narration', 'voice_library', 'voice_models',
  'render', 'qa', 'creative_review',
  'thumbnail_studio', 'highlight_clips', 'publishing', 'recipes', 'kanban_board', 'script_documents'
];

// Internas que não têm ação pública: o equivalente que as respostas passam a citar.
const RETIRED = {
  media_analyze: 'media action=analyze',
  media_detect_silences: 'media action=audio-events',
  media_detect_scenes: 'media action=visual-events',
  timeline_set_transform: 'timeline action=properties',
  timeline_set_volume: 'timeline action=properties',
  audio_apply_fades: 'timeline action=properties',
  motion_list_templates: 'motion_scene action=components',
  motion_create_composition: 'motion_scene action=create',
  motion_update_composition: 'motion_scene action=edit',
  motion_render_composition: 'creative_composition action=render',
  motion_attach_to_timeline: 'creative_composition action=attach',
  creative_workflow: 'creative_production',
  // Shorts como projetos separados: os Shorts viraram cortes no mesmo projeto (highlight_clips)
  vertical_cuts: 'highlight_clips action=suggest'
};

// ---------------------------------------------------------------------------------------------
// Montagem dos esquemas públicos
// ---------------------------------------------------------------------------------------------

const MAX_PROP_DESC = 110;

/** Descrição de propriedade curta: mantém até MAX_PROP_DESC; acima disso, a primeira frase (se couber). */
function shortDesc(text) {
  if (typeof text !== 'string') return undefined;
  const t = text.trim();
  if (t.length <= MAX_PROP_DESC) return t;
  const first = t.match(/^(.+?[.;:])(\s|$)/);
  if (first && first[1].length <= MAX_PROP_DESC) return first[1].replace(/[;:]$/, '.');
  return undefined;
}

/**
 * Cópia do esquema com as descrições longas encurtadas (o texto completo fica no manual).
 * depth = profundidade de objeto: abaixo do primeiro nível a estrutura fica, as descrições saem.
 */
function trimSchema(schema, depth = 0) {
  if (Array.isArray(schema)) return schema.map(s => trimSchema(s, depth));
  if (!schema || typeof schema !== 'object') return schema;
  const out = {};
  for (const [k, v] of Object.entries(schema)) {
    if (k === 'description') {
      const d = depth <= 1 ? shortDesc(v) : undefined;
      if (d) out.description = d;
    } else if (k === 'properties' && v && typeof v === 'object') {
      out.properties = Object.fromEntries(Object.entries(v).map(([pk, pv]) => [pk, depth === 0 ? collapseLarge(trimSchema(pv, depth + 1)) : trimSchema(pv, depth + 1)]));
    } else if (v && typeof v === 'object') {
      out[k] = trimSchema(v, depth);
    } else {
      out[k] = v;
    }
  }
  return out;
}

const MAX_NESTED_BYTES = 400;

/**
 * Parâmetro com estrutura interna grande (o patch de um plano, a lista de cortes): na lista de ferramentas fica o
 * tipo e a nota; a forma completa vem no manual (studio action=guide topic=<ferramenta>.<ação>).
 */
function collapseLarge(prop) {
  if (!prop || typeof prop !== 'object' || !(prop.properties || prop.items) || Buffer.byteLength(JSON.stringify(prop)) <= MAX_NESTED_BYTES) return prop;
  const note = 'forma completa no manual (guide)';
  const out = {};
  if (prop.type !== undefined) out.type = prop.type;
  if (prop.enum) out.enum = prop.enum;
  out.description = prop.description ? `${prop.description.replace(/[.;:]$/, '')}; ${note}` : note[0].toUpperCase() + note.slice(1);
  return out;
}

const sameType = (a, b) => JSON.stringify(a.type ?? a.anyOf ?? a.oneOf ?? null) === JSON.stringify(b.type ?? b.anyOf ?? b.oneOf ?? null);

function internalOrThrow(name) {
  const def = INTERNAL.get(name);
  if (!def) throw new Error(`surface: ferramenta interna ausente: ${name}`);
  return def;
}

/**
 * Une as propriedades de várias internas. Mesmo nome com o mesmo tipo: vale a primeira definição;
 * tipos diferentes entre ações viram anyOf (a validação fina continua na interna).
 */
function unionProperties(targets, base = {}) {
  const props = {};
  for (const target of targets) {
    if (!target.tool) continue;
    const src = internalOrThrow(target.tool).inputSchema?.properties || {};
    for (const [k, v] of Object.entries(src)) {
      if (k === 'action' || k === 'projectId') continue;
      const cur = props[k] || base[k];
      if (!cur) { props[k] = collapseLarge(trimSchema(v)); continue; }
      if (sameType(cur, v) || cur.anyOf) continue;
      const { description, ...a } = cur;
      const { description: _d, ...b } = trimSchema(v);
      props[k] = { anyOf: [a, b], ...(description ? { description } : {}) };
    }
  }
  return props;
}

function requiredOf(target) {
  if (!target.tool) return [];
  const req = internalOrThrow(target.tool).inputSchema?.required || [];
  return req.filter(r => r !== 'action' && !(target.fixed && r in target.fixed));
}

function actionLine(name, target) {
  const req = requiredOf(target).filter(r => r !== 'projectId');
  return `${name}${req.length ? `(${req.join(', ')})` : ''}${target.hint ? `: ${target.hint}` : ''}`;
}

function buildAreaDefinition(area) {
  const entries = Object.entries(area.actions);
  const needsProject = entries.some(([, t]) => t.tool && (internalOrThrow(t.tool).inputSchema?.properties?.projectId));
  const properties = {
    action: { type: 'string', enum: entries.map(([n]) => n) },
    ...(needsProject ? { projectId: { type: 'string' } } : {}),
    ...(area.name === 'studio' ? { topic: { type: 'string', description: 'guide: tema, ferramenta ou ferramenta.ação' } } : {}),
    ...unionProperties(entries.map(([, t]) => t))
  };
  const description = `${area.summary}\nAções: ${entries.map(([n, t]) => actionLine(n, t)).join('; ')}.`;
  return { name: area.name, description, inputSchema: { type: 'object', required: ['action'], properties } };
}

function buildKeptDefinition(name) {
  const def = internalOrThrow(name);
  const schema = trimSchema(def.inputSchema);
  const ext = EXTENSIONS[name];
  if (ext) {
    schema.properties.action = { ...schema.properties.action, enum: [...schema.properties.action.enum, ...Object.keys(ext)] };
    Object.assign(schema.properties, unionProperties(Object.values(ext), schema.properties));
  }
  return { name, description: KEPT[name], inputSchema: schema };
}

const AREA_BY_NAME = new Map(AREAS.map(a => [a.name, a]));

// montada no fim do módulo, depois da tradução de nomes (as descrições internas citam nomes internos)
let PUBLIC_TOOL_DEFINITIONS = [];
let PUBLIC_NAMES = new Set();

// ---------------------------------------------------------------------------------------------
// Tradução de chamadas
// ---------------------------------------------------------------------------------------------

function badRequest(message, code = 'INVALID_ARGUMENTS') {
  return Object.assign(new Error(message), { code, statusCode: 400 });
}

/**
 * Resolve uma chamada pública para a interna. Devolve { tool, args } ou { special, args }.
 * Nomes internos continuam aceitos (clientes antigos, receitas gravadas).
 */
function resolvePublicCall(name, args = {}) {
  const area = AREA_BY_NAME.get(name);
  const ext = EXTENSIONS[name];
  if (!area && !(ext && args && ext[args.action])) return { tool: name, args };
  const table = area ? area.actions : ext;
  const action = args?.action;
  if (!action || !table[action]) {
    throw badRequest(`${name}: action inválida "${action ?? ''}". Ações: ${Object.keys(table).join(', ')}`);
  }
  const target = table[action];
  if (target.special) return { special: target.special, args };
  const { action: _omit, ...rest } = args;
  const internalArgs = { ...rest, ...(target.fixed || {}) };
  const missing = requiredOf(target).filter(r => internalArgs[r] === undefined || internalArgs[r] === null || internalArgs[r] === '');
  if (missing.length) throw badRequest(`${name} action=${action} precisa de: ${missing.join(', ')}`);
  return { tool: target.tool, args: internalArgs };
}

// ---------------------------------------------------------------------------------------------
// Tradução de respostas: nomes internos → forma pública
// ---------------------------------------------------------------------------------------------

const PUBLIC_FORM = new Map();
for (const area of AREAS) {
  for (const [action, target] of Object.entries(area.actions)) {
    if (target.tool && !target.fixed && !PUBLIC_FORM.has(target.tool)) PUBLIC_FORM.set(target.tool, `${area.name} action=${action}`);
  }
}
for (const [tool, ext] of Object.entries(EXTENSIONS)) {
  for (const [action, target] of Object.entries(ext)) {
    if (!target.fixed && !PUBLIC_FORM.has(target.tool)) PUBLIC_FORM.set(target.tool, `${tool} action=${action}`);
  }
}
for (const [tool, form] of Object.entries(RETIRED)) PUBLIC_FORM.set(tool, form);

// internas de ação que viraram ações de outra ferramenta: "transcript_edit get" → "speech_edit action=words"
const ACTION_ALIASES = [
  { tool: 'transcript_edit', map: { get: 'speech_edit action=words', delete: 'speech_edit action=delete-words', fillers: 'speech_edit action=fillers' }, bare: 'speech_edit action=words' },
  { tool: 'creative_interchange', map: { export: 'project action=interchange-export', status: 'project action=interchange-status' }, bare: 'project action=interchange-export' }
];

const escapeRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const NAME_RE = new RegExp(`\\b(${[...PUBLIC_FORM.keys()].sort((a, b) => b.length - a.length).map(escapeRe).join('|')})\\b`, 'g');
const ALIAS_RES = ACTION_ALIASES.map(a => ({
  withAction: new RegExp(`\\b${a.tool}(?:\\s+action=|\\s+)(${Object.keys(a.map).join('|')})\\b`, 'g'),
  bare: new RegExp(`\\b${a.tool}\\b`, 'g'),
  alias: a
}));

/** Reescreve nomes internos num texto (respostas, erros, prompts, guia). */
function toPublicText(text) {
  if (typeof text !== 'string' || !text) return text;
  let out = text;
  for (const { withAction, bare, alias } of ALIAS_RES) {
    out = out.replace(withAction, (_m, act) => alias.map[act]).replace(bare, alias.bare);
  }
  return out.replace(NAME_RE, m => PUBLIC_FORM.get(m));
}

// ---------------------------------------------------------------------------------------------
// Manual sob demanda (studio action=guide)
// ---------------------------------------------------------------------------------------------

/** Forma de um parâmetro composto, em uma linha: { start: number, end: number } · [{ id: string, text: string }] */
function shapeOf(v, depth = 0) {
  if (!v || typeof v !== 'object') return '';
  if (v.enum) return v.enum.join(' | ');
  if (v.type === 'array') return `[${shapeOf(v.items, depth + 1) || '…'}]`;
  if (v.properties && depth < 3) {
    const req = new Set(v.required || []);
    return `{ ${Object.entries(v.properties).map(([k, p]) => `${k}${req.has(k) ? '*' : ''}: ${shapeOf(p, depth + 1) || 'any'}`).join(', ')} }`;
  }
  if (v.anyOf || v.oneOf) return (v.anyOf || v.oneOf).map(a => shapeOf(a, depth + 1) || 'any').join(' | ');
  return Array.isArray(v.type) ? v.type.join(' | ') : (v.type || '');
}

function propertyDocs(schema, prefix = '') {
  const lines = [];
  const props = schema?.properties || {};
  for (const [k, v] of Object.entries(props)) {
    if (k === 'action' || k === 'projectId' || k === 'includeTimeline') continue;
    const type = v.enum ? v.enum.join(' | ') : (v.type || (v.anyOf ? 'vários' : ''));
    const nested = (v.properties || v.items?.properties || v.items?.items) ? shapeOf(v) : '';
    lines.push(`- ${prefix}${k}${type ? ` (${type})` : ''}${v.description ? `: ${v.description}` : ''}${nested ? ` Forma (* = obrigatório): ${nested}` : ''}`);
  }
  return lines;
}

function internalManual(toolName, heading) {
  const def = internalOrThrow(toolName);
  const req = (def.inputSchema?.required || []).filter(r => r !== 'action');
  return [
    `## ${heading}`,
    def.description,
    req.length ? `Obrigatórios: ${req.join(', ')}` : '',
    ...propertyDocs(def.inputSchema)
  ].filter(Boolean).join('\n');
}

function manualFor(topic) {
  const [toolName, actionName] = String(topic).split('.');
  const area = AREA_BY_NAME.get(toolName);
  if (area) {
    const entries = Object.entries(area.actions).filter(([n, t]) => t.tool && (!actionName || n === actionName));
    if (!entries.length) return null;
    return [`# ${area.name}`, area.summary, ...entries.map(([n, t]) => internalManual(t.tool, `${area.name} action=${n}`))].join('\n\n');
  }
  if (KEPT[toolName]) {
    const ext = EXTENSIONS[toolName] || {};
    if (actionName && ext[actionName]) return internalManual(ext[actionName].tool, `${toolName} action=${actionName}`);
    const parts = [internalManual(toolName, toolName)];
    if (!actionName) for (const [n, t] of Object.entries(ext)) parts.push(internalManual(t.tool, `${toolName} action=${n}`));
    return parts.join('\n\n');
  }
  return null;
}

function runGuide(args = {}) {
  const topic = typeof args.topic === 'string' ? args.topic.trim() : '';
  if (!topic) {
    return {
      topics: guide.GUIDE_TOPICS.map(t => ({ id: t.id, title: t.title })),
      tools: [...PUBLIC_NAMES],
      usage: 'studio action=guide topic=<tema> para um tema; topic=<ferramenta> ou <ferramenta>.<ação> para o manual completo.'
    };
  }
  const section = guide.GUIDE_TOPICS.find(t => t.id === topic);
  if (section) return { topic, title: section.title, text: toPublicText(section.body) };
  const manual = manualFor(topic);
  if (manual) return { topic, text: toPublicText(manual) };
  throw badRequest(`guide: tema desconhecido "${topic}". Temas: ${guide.GUIDE_TOPICS.map(t => t.id).join(', ')}; ou o nome de uma ferramenta.`, 'UNKNOWN_TOPIC');
}

PUBLIC_TOOL_DEFINITIONS = ORDER
  .map(name => (AREA_BY_NAME.has(name) ? buildAreaDefinition(AREA_BY_NAME.get(name)) : buildKeptDefinition(name)))
  .map(def => JSON.parse(toPublicText(JSON.stringify(def))));
PUBLIC_NAMES = new Set(PUBLIC_TOOL_DEFINITIONS.map(t => t.name));

module.exports = {
  PUBLIC_TOOL_DEFINITIONS,
  PUBLIC_NAMES,
  AREAS,
  EXTENSIONS,
  resolvePublicCall,
  toPublicText,
  runGuide,
  manualFor
};
