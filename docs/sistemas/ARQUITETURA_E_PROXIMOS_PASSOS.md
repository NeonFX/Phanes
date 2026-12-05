# Arquitetura Técnica — Phanes MCP-First

## 1. Visão Geral das 4 Camadas

O **Phanes** é estruturado em quatro camadas desacopladas que compartilham o mesmo estado canônico em disco (`workspace/`):

```
+-----------------------------------------------------------------------+
|                    Clientes Externos de IA (MCP)                      |
|      Claude Desktop · Codex · Cursor · Antigravity · SDK Client       |
+-----------------------------------+-----------------------------------+
                                    | stdio / Streamable HTTP (/mcp)
                                    v
+-----------------------------------------------------------------------+
| 3. Phanes MCP Server (src/mcp/)                              |
|    - server.js (McpServer @modelcontextprotocol/sdk)                  |
|    - stdio.js (StdioServerTransport)                                  |
|    - http.js (StreamableHTTPServerTransport)                          |
|    - tools/index.js (42 Tools) · resources/ · prompts/ · security.js  |
+-----------------------------------+-----------------------------------+
                                    |
+-----------------------------------v-----------------------------------+
| 1. Phanes Core (src/core/)                                   |
|    - storage.js (Persistência atômica multi-processo + Audit Log)     |
|    - timeline-engine.js (Timeline 7 trilhas + Optimistic Concurrency) |
|    - media-service.js (Indexação, Waveform, Cenas, Silêncios, STT)    |
|    - motion-service.js (Templates 2D/3D + HyperFrames/FFmpeg)         |
|    - audio-service.js (Loudness EBU R128, Beats, Ducking)             |
|    - render-service.js (Compilador Multicamadas FFmpeg + HyperFrames) |
|    - qa-service.js (Auditoria Técnica de Timeline e MP4 Exportado)    |
+-----------------------------------+-----------------------------------+
                                    |
        +---------------------------+---------------------------+
        v                                                       v
+---------------------------------------+   +---------------------------+
| 2. Phanes Web                |   | 4. Phanes        |
|    (web/editor + frontend/editor)     |   |    Integrations           |
|    - Projetos, Quadro, Roteiros       |   |    (src/integrations/)    |
|    - Editor multicamadas ao vivo      |   |    - tool-locator.js      |
|    - Agente (conexão e log MCP)       |   |    - otio-adapter.js      |
|    - Modelos, Armazenamento, Sistema  |   |    - publish-adapter.js   |
|                                       |   |                           |
+---------------------------------------+   +---------------------------+
```

---

## 2. Sincronização Multi-Processo e Controle de Concorrência

- **Sincronização entre `stdio` e `HTTP`:** Como um cliente MCP pode iniciar `node src/mcp/stdio.js` em um processo separado enquanto o usuário navega em `http://127.0.0.1:4177` (`node server.js`), `src/core/storage.js` verifica o `mtimeMs` de `workspace/db/studio-state.json` antes de cada leitura e realiza escritas atômicas via arquivo temporário + `fs.renameSync`.
- **Optimistic Concurrency Control (`expectedRevision`):**
  - Toda timeline em `workspace/projects/<projectId>/timeline/timeline.json` possui um contador inteiro `revision` incremental.
  - Operações de escrita (`timeline_apply_operations`, `timeline_add_clip`, `timeline_split_clip`, etc.) aceitam `expectedRevision`.
  - Se `expectedRevision` divergir da revisão atual em disco, o `timeline-engine.js` rejeita a mutação com `RevisionConflictError` (`REVISION_CONFLICT`), evitando sobrescritas silenciosas quando humano e agente editam o mesmo projeto.
  - Cada mutação gera automaticamente um snapshot imutável em `timeline/revisions/rev-XXXX.json`, permitindo `timeline_compare_revisions` e `timeline_restore_revision`.

---

## 3. Catálogo de Capacidades MCP

### Tools (153 ferramentas; a lista abaixo resume os grupos, o catálogo completo vem de `tools/list`)
- **Sistema, Workspaces & Projetos (9):** `studio_get_capabilities`, `workspace_list`, `workspace_create`, `project_list`, `project_create`, `project_get`, `project_update_brief`, `editor_get_context`, `editor_set_selection`.
- **Mídia & Análise Audiovisual:** `media_import`, `media_list`, `media_inspect`, `media_analyze`, `media_transcribe`, `media_detect_scenes`, `media_extract_segment`.
- **Inteligência de Mídia:** `media_analyze_project`, `media_get_analysis_status`, `media_cancel_analysis`, `media_list_segments`, `media_get_segment`, `media_get_storyboard`, `media_get_frame`, `media_get_transcript_range`, `media_search_transcript`, `media_get_audio_events`, `media_get_visual_events`, `media_tag_segments`.
- **Plano Criativo & Produção:** `creative_plan_create`, `creative_plan_get`, `creative_plan_update`, `creative_plan_validate`, `creative_plan_apply`, `production_get_status`.
- **Timeline Multicamadas & Revisões (11):** `timeline_get`, `timeline_apply_operations`, `timeline_add_clip`, `timeline_trim_clip`, `timeline_split_clip`, `timeline_move_clip`, `timeline_delete_clip`, `timeline_set_transition`, `timeline_add_caption_track`, `timeline_create_snapshot`, `timeline_restore_revision`, `timeline_compare_revisions`.
- **Diretor de IA (11):** `media_get_overview`, `speech_find_edit_candidates`, `media_get_clip`, `style_list_profiles`, `style_save_profile`, `style_apply_profile`, `graphics_list_components`, `graphics_add`, `sound_library_list`, `sound_library_place`, `review_get_evidence`.
- **Motion Graphics 2D/3D (3):** `motion_list_templates`, `motion_create_composition`, `motion_update_parameters`.
- **Áudio & Mixagem (4):** `audio_analyze_loudness`, `audio_detect_beats`, `audio_configure_ducking`, `audio_set_clip_volume`.
- **Renderização & Revisão Técnica:** `render_frame`, `render_preview`, `render_export`, `render_get_status`, `qa_analyze_project`, `qa_analyze_export`.
- **Organização do usuário (2):** `kanban_board` (quadro, prazos, agenda por período, etapa final) e `script_documents` (roteiros em pastas, histórico, `start-video`, `takes`/`rough-cut` para o corte pelo roteiro). Núcleo em `src/core/project/organizer.js` e `src/core/speech/script-takes.js`; a interface usa as mesmas operações por `POST /api/organizer`.
- **Publicação (3):** `publishing` (contas sem credenciais e com os padrões do canal, exportações prontas, playlists, preparar/alterar/agendar/checar/consultar/cancelar, desempenho do canal e retenção real do vídeo; aprovar e enviar são do usuário, na página Publicação), `publish_prepare_package`, `publish_get_status`. Núcleo em `src/core/publishing/publishing.js`, com um provedor por rede (`publishing-youtube.js`, `publishing-assisted.js`), métricas e retenção ligadas à timeline em `publishing-analytics.js` (YouTube Analytics API, cache local) e cofre local em `publishing-vault.js`. Na interface, `publishing-insights.js` desenha a aba Desempenho e a faixa de retenção da timeline; o aviso do Windows sai do comando nativo `notify_user` (`src-tauri/src/notify.rs`).
- **Acabamento (4):** `audio_treatment` (medir a gravação, limpeza por arquivo derivado alinhado amostra a amostra — ruído com perfil medido, zumbido, estalos, saturação, fundo entre frases — e cadeia de voz ao vivo; `audio-cleanup.js`, `audio-treatment.js`, medições pesadas em `audio-worker.js`), `transcript_edit` (o texto que a timeline toca; apagar palavras vira `removeTimeRanges` em todas as faixas com bordas na fala; `transcript-editing.js`), `thumbnail_studio` (quadros medidos com folha de contato e 2–3 candidatas 1280×720 com o kit do projeto, escolhidas pela pessoa no Publicar; `thumbnail-studio.js`) e `vertical_cuts` (trechos que fecham sozinhos → projetos 9:16 por hardlink com câmera que segue o rosto em keyframes, legendas verticais e cartões datados no Calendário; `vertical-cuts.js` + modo de faixas contínuas do `vision-worker.js`). A interface usa as mesmas ferramentas por `POST /api/finishing`. A exportação (`frame-exporter.js`) divide trabalho suficiente em trechos de quadros renderizados em processos `frame-export-worker.js`, com o áudio à parte e junção sem recodificar. Quando a mídia aparece recortada ou escalada, como num corte vertical, ela decodifica só a janela visível, já no tamanho de tela (`FrameSource.regionSpec`), e o compositor a copia 1:1 (`frame.region`). Detalhes em `docs/historico/CREATIVE_STUDIO_FINISHING.md`.

### Resources (`studio://`)
- `studio://capabilities`
- `studio://workspaces`
- `studio://projects`
- `studio://projects/{projectId}`
- `studio://projects/{projectId}/timeline`
- `studio://projects/{projectId}/media`
- `studio://projects/{projectId}/revisions`
- `studio://projects/{projectId}/qa`
- `studio://projects/{projectId}/production`
- `studio://projects/{projectId}/segments`
- `studio://projects/{projectId}/plans`

### Prompts Editoriais Reutilizáveis
- `autonomous-video-production`
- `youtube-narrative-edit`
- `cinematic-trailer-cut`
- `contextual-selection-edit`

---

## 4. Inteligência de Mídia e Produção por Agente

Três serviços do Core sustentam a produção por agente externo. Nenhum deles toma decisão editorial.

- **`media-intelligence-service.js`**: jobs assíncronos de análise por projeto, com cache por arquivo (tamanho e data de modificação), cancelamento e marcação de jobs interrompidos. Grava em `analysis/intelligence/` o registro de cada mídia e o índice de segmentos com IDs estáveis. As anotações do agente ficam separadas das medições e sobrevivem a reanálises.
- **`creative-plan-service.js`**: planos em `plans/`, com revisão própria. `validate` confere cada mídia, segmento e timecode; `apply` compila o plano em operações e chama o motor de timeline existente em uma única transação, com IDs de clipe determinísticos.
- **`production-service.js`**: estado em `production/state.json` e registro de operações em `production/activity.jsonl`. Calcula a fase, o próximo passo, os ciclos de revisão e se o export corresponde à timeline atual.

Camada do Diretor de IA (também sem decisão editorial; só medição, catálogo e regras determinísticas):

- **`speech-editing.js`**: candidatos de corte na fala (hesitações, gaguejos, correções, retomadas) e frases com pontos de corte seguros, a partir da transcrição local.
- **`style-profiles.js`**: quatro perfis embutidos e perfis próprios por workspace (`extends`), com ritmo, câmera, legendas, tipografia, paleta, áudio e limites de revisão.
- **`graphics.js`**: catálogo de componentes gráficos com parâmetros tipados, desenhados pelo `compositor.js` compartilhado (preview no navegador e exportação no Node). Fontes OFL embutidas em `src/assets/fonts` (`fonts.js`).
- **`sound-library.js`**: sons sintetizados localmente, medidos (LUFS, pico) e materializados sob demanda em `STORAGE/library/sounds`.
- **`review-evidence.js`**: medições objetivas da timeline (editorial, visual e áudio) para a passagem E.
- **`creative-plan-service.js`** compila também a direção: citação por texto, âncora por palavra, J/L, câmera, gráficos, legendas palavra a palavra e sons da biblioteca, e aplica em passagens (`assembly`, `visual`, `audio`) registradas no plano e em `production-service.js`.

Nada disso substitui o editor: o plano vira a mesma timeline que a interface edita, pelo mesmo `applyOperations`, com o mesmo controle de `expectedRevision`.

Guia de uso, limitações e resultado do aceite: [docs/guias/AGENT_VIDEO_PRODUCTION.md](../guias/AGENT_VIDEO_PRODUCTION.md).
