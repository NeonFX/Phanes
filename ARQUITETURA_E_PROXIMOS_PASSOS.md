# Arquitetura Técnica — Creative Studio MCP-First

## 1. Visão Geral das 4 Camadas

O **Creative Studio** é estruturado em quatro camadas desacopladas que compartilham o mesmo estado canônico em disco (`workspace/`):

```
+-----------------------------------------------------------------------+
|                    Clientes Externos de IA (MCP)                      |
|      Claude Desktop · Codex · Cursor · Antigravity · SDK Client       |
+-----------------------------------+-----------------------------------+
                                    | stdio / Streamable HTTP (/mcp)
                                    v
+-----------------------------------------------------------------------+
| 3. Creative Studio MCP Server (src/mcp/)                              |
|    - server.js (McpServer @modelcontextprotocol/sdk)                  |
|    - stdio.js (StdioServerTransport)                                  |
|    - http.js (StreamableHTTPServerTransport)                          |
|    - tools/index.js (42 Tools) · resources/ · prompts/ · security.js  |
+-----------------------------------+-----------------------------------+
                                    |
+-----------------------------------v-----------------------------------+
| 1. Creative Studio Core (src/core/)                                   |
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
| 2. Creative Studio Web                |   | 4. Creative Studio        |
|    (index.html + studio-ui.js)        |   |    Integrations           |
|    - Dashboard & Pipeline Editorial   |   |    (src/integrations/)    |
|    - Editor NLE Multicamadas          |   |    - tool-locator.js      |
|    - Monitor Sincronizado + Inspetor  |   |    - obs-adapter.js       |
|    - Painel de Conexões & Log MCP     |   |    - roblox-adapter.js    |
|                                       |   |    - publish-adapter.js   |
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

### Tools (104 ferramentas; a lista abaixo resume os grupos, o catálogo completo vem de `tools/list`)
- **Sistema, Workspaces & Projetos (9):** `studio_get_capabilities`, `workspace_list`, `workspace_create`, `project_list`, `project_create`, `project_get`, `project_update_brief`, `editor_get_context`, `editor_set_selection`.
- **Mídia & Análise Audiovisual:** `media_import`, `media_list`, `media_inspect`, `media_analyze`, `media_transcribe`, `media_detect_scenes`, `media_extract_segment`.
- **Inteligência de Mídia:** `media_analyze_project`, `media_get_analysis_status`, `media_cancel_analysis`, `media_list_segments`, `media_get_segment`, `media_get_storyboard`, `media_get_frame`, `media_get_transcript_range`, `media_search_transcript`, `media_get_audio_events`, `media_get_visual_events`, `media_tag_segments`.
- **Plano Criativo & Produção:** `creative_plan_create`, `creative_plan_get`, `creative_plan_update`, `creative_plan_validate`, `creative_plan_apply`, `production_get_status`.
- **Timeline Multicamadas & Revisões (11):** `timeline_get`, `timeline_apply_operations`, `timeline_add_clip`, `timeline_trim_clip`, `timeline_split_clip`, `timeline_move_clip`, `timeline_delete_clip`, `timeline_set_transition`, `timeline_add_caption_track`, `timeline_create_snapshot`, `timeline_restore_revision`, `timeline_compare_revisions`.
- **Motion Graphics 2D/3D (3):** `motion_list_templates`, `motion_create_composition`, `motion_update_parameters`.
- **Áudio & Mixagem (4):** `audio_analyze_loudness`, `audio_detect_beats`, `audio_configure_ducking`, `audio_set_clip_volume`.
- **Renderização & Revisão Técnica:** `render_frame`, `render_preview`, `render_export`, `render_get_status`, `qa_analyze_project`, `qa_analyze_export`.
- **Captura & Publicação (4):** `capture_obs_status`, `capture_obs_start`, `capture_obs_stop`, `capture_roblox_plan_shots`, `publish_prepare_package`, `publish_request_approval`.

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

Nada disso substitui o editor: o plano vira a mesma timeline que a interface edita, pelo mesmo `applyOperations`, com o mesmo controle de `expectedRevision`.

Guia de uso, limitações e resultado do aceite: [docs/AGENT_VIDEO_PRODUCTION.md](docs/AGENT_VIDEO_PRODUCTION.md).
