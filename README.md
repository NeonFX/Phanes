# Creative Studio — Plataforma Profissional de Produção Audiovisual MCP-First

Plataforma local de criação, edição multicamadas, motion graphics 2D/3D, mixagem de áudio, QA técnico e gerenciamento audiovisual com um **Servidor MCP Universal nativo (`stdio` e `Streamable HTTP`)**.

O **Creative Studio** funciona para produções gerais de YouTube, documentários, tutoriais técnicos, trailers cinematográficos, reels/shorts e inclui o **DeepCore** como workspace especializado de produção para jogos/Roblox Studio.

> **Arquitetura MCP-First (Independente de Provedor de IA):** O Creative Studio **não** executa `codex`, `claude` ou LLMs internos. Em vez disso, expõe todas as suas capacidades audiovisuais pelo protocolo oficial **Model Context Protocol (`@modelcontextprotocol/sdk`)**, permitindo que qualquer agente ou cliente MCP externo (Claude Desktop, Codex, Cursor, Antigravity/Gemini ou clientes MCP customizados) inspecione mídias, transcreva e detecte cenas/silêncios, edite a timeline multicamadas, gere composições 2D/3D, aplique ducking de áudio, renderize MP4 e execute QA técnico.

---

## Open Creative Engine

A Biblioteca → Creative agora reúne 406 cards Herk, 457 registros HyperFrames, criação livre HTML/GSAP/Canvas/Three.js e composições por camadas. Cada variante exige render isolado e revisão antes de entrar na timeline. Fontes e parâmetros permanecem editáveis; o export preserva a versão de mídia vinculada e a transparência.

O MCP inclui catálogo, composições, assets/proveniência, referências com timestamps, preferências com histórico, revisão por intervalo e exportação OTIO opcional. Os workflows são documentos locais para o agente; não há IA criativa interna nem serviço pago obrigatório. Windows + Edge/Chrome instalado são necessários para executar código criativo com o supervisor nativo.

Consulte [contrato e uso](docs/OPEN_CREATIVE_ENGINE.md), [inventário de fontes/licenças](docs/CREATIVE_REUSE_INVENTORY.json) e [relatório da demonstração real](docs/OPEN_CREATIVE_ENGINE_DELIVERY.md). O catálogo não equivale a 863 componentes já homologados, e os testes técnicos não certificam qualidade editorial profissional.

`npm run creative:verify` verifica os pontos críticos. `npm run desktop:installer` gera o instalador atualizado.

## Início Rápido (Windows)

### Pré-requisitos
- **Node.js 22+**
- **FFmpeg & FFprobe** (detectados automaticamente no `PATH` ou no pacote WinGet `Gyan.FFmpeg`)

### 1. Instalar dependências e iniciar a plataforma Web + MCP HTTP
```powershell
npm install
npm start
```
- **Interface Web (Estação NLE + Painel MCP):** `http://127.0.0.1:4177`
- **Editor de Vídeo (biblioteca, player, inspetor e timeline multitrilha):** `http://127.0.0.1:4177/editor`
- **Endpoint MCP Streamable HTTP:** `http://127.0.0.1:4177/mcp`

### 2. Iniciar o Servidor MCP via `stdio` (para clientes locais)
```powershell
npm run mcp:stdio
# ou diretamente:
node src/mcp/stdio.js
```

---

## Aplicativo Desktop (Windows x64)

O **Creative Studio Desktop** empacota a interface em shell nativo **Tauri 2 + Rust** (`Creative Studio.exe`) com um runtime 100% autocontido (Node.js, FFmpeg/FFprobe, Python 3.12 relocável + Faster-Whisper e `@napi-rs/canvas`), sem exigir instalações globais para o usuário final.

- **Dados do usuário e projetos:** armazenados por padrão em `%LOCALAPPDATA%\CreativeStudio` (`config/`, `workspace/`, `models/whisper/`, `logs/`), preservados mesmo após atualização ou desinstalação.
- **Lançador MCP nativo (`stdio`):** `creative-studio-mcp.exe` (subsystem console headless, sem janela gráfica) pronto para Claude Desktop, Codex e Cursor.
- **Gerenciamento integrado:** verificação de dependências em 5 camadas, diagnóstico/reparo, download/reuso de modelos Whisper (`tiny` a `large-v3-turbo`) e assistente inicial de configuração na própria interface.

### Build e Verificação do Instalador Windows

```powershell
# Prepara runtime autocontido em build-runtime/runtime/
npm run desktop:stage

# Compila binários Rust/Tauri + gera dist/Creative Studio Setup.exe (NSIS)
npm run desktop:installer

# Executa verificação E2E em diretório limpo com PATH mínimo do Windows
npm run desktop:verify

# Diagnóstico de dependências no ambiente de desenvolvimento
npm run desktop:diagnose
```

Detalhes completos de arquitetura, empacotamento e assinatura de comandos estão em [docs/DESKTOP_INSTALL_AND_BUILD.md](docs/DESKTOP_INSTALL_AND_BUILD.md).

---

## Arquitetura em 4 Camadas Independentes

1. **`Creative Studio Core` (`src/core/`)**
   - Persistência atômica multi-processo (`workspace/db/studio-state.json` no modo repositório ou `%LOCALAPPDATA%\CreativeStudio` no modo Desktop, usando `atomicWriteFileSync`/`atomicWriteJsonSync` com `.bak`) com sincronização automática entre processos `stdio` e `HTTP` e limpeza automática no startup de jobs órfãos (`running`/`queued` marcados como `'interrupted'`).
   - Múltiplos Workspaces (`DeepCore · Roblox & Game Trailers`, `YouTube & Documentários`, `Shorts, Reels & Clips`).
   - **Motor de Timeline Canônico (`timeline-engine.js`, `timeline-ops-ext.js`)**: 7 trilhas (`ov1`, `cap1`, `v2`, `v1`, `a1`, `a2`, `a3`), controle de concorrência otimista (`expectedRevision` / HTTP `409 REVISION_CONFLICT`), snapshots de revisão, diff estrutural, rollback instantâneo e auto-recuperação em falha de leitura.
   - **Backups, Snapshots e Recuperação (`backup-recovery-service.js`, `storage.js`)**: snapshots completos (`manual`, `auto`, `pre-restore`, `pre-import`, `pre-relink`), espelho fora da pasta do projeto, backup automático de projetos excluídos e recuperação de `timeline.json` corrompido via `.bak`, revisões ou snapshots.
   - **Portabilidade & Migração (`project-package-service.js`, `migration-service.js`)**: exportação/importação `.zip` nos modos completo e leve com sanitização de caminhos/segredos, proteção contra ZIP malicioso e reconexão inteligente de mídias ausentes por SHA-256 / nome+tamanho.
   - **Armazenamento & Dependências (`dependency-manager.js`)**: inventário em 8 categorias com detalhamento por projeto e limpeza segura com dry-run e trava para projetos ativos.
   - **Análise Audiovisual (`media-service.js`)**: indexação `ffprobe`, waveform PCM, detecção de silêncios e trechos ativos (`silencedetect`), detecção de mudanças de cena, storyboard, transcrição (`Faster-Whisper` ou fallback acústico/SRT) e extração de subclips.
   - **Áudio & Mixagem (`audio-service.js`, `frame-exporter.js`)**: medição de loudness/pico (`ebur128`), detecção de batidas musicais (`audio_detect_beats`), sidechain ducking (`a2` sob `a1`/`v1`), preservação de áudio em `speedRamp` via time-stretching segmentado (`atempo`), áudio opcional em freeze frames (`playDuringFreeze`), proteção contra clipping (`alimiter`) e normalização EBU R128 (`loudnorm`).
   - **Motion Graphics 2D/3D (`motion-service.js`)**: templates parametrizados (`cinematic-title`, `system-architecture-3d`, `animated-bar-chart`, `before-after-comparison`, `lower-third-minimal`, `chapter-card`, `custom-html-safe`) com geração de HTML HyperFrames + renderização de asset MP4 e inserção automática na trilha `ov1`.
   - **Renderização & Revisão Técnica (`render-service.js`, `qa-service.js`)**: compilação FFmpeg multicamadas (`16:9`, `9:16`, `1:1`, `720p`/`1080p`/`4K`, `h264_nvenc` / `libx264`), espelho HyperFrames (`index.html`) e revisão determinística por problema, intervalo e severidade (lacunas, texto fora do quadro, corte no meio de palavra, quadros pretos, silêncio, clipping, loudness), sem notas fictícias de qualidade.
   - **Inteligência de Mídia (`media-intelligence-service.js`)**: análise assíncrona com cache por arquivo e índice persistente de segmentos (cenas, fala, pausas, eventos de áudio e vídeo), com anotações feitas pelo agente.
   - **Produção por Agente (`creative-plan-service.js`, `production-service.js`)**: plano criativo persistente, validado contra o material real e aplicado à timeline em uma transação; estado de produção consultável/retomável e **limite de ciclos de revisão (`maxReviewCycles`) imposto no servidor** (`REVIEW_CYCLE_LIMIT_REACHED`, HTTP `409`).

2. **`Creative Studio Web` (`index.html`, `studio-ui.js`, `web/editor/`)**
   - Preserva integralmente o organizador editorial, pipeline Kanban, roteiro por cenas, biblioteca e métricas.
   - **Estação de Edição NLE (`Editor NLE & MCP`)**: ações rápidas de projeto (Novo, Fixar/Desafixar, Renomear `PATCH /api/projects/:id`, Duplicar, Arquivar e Excluir com backup), cabeçalho de diagnóstico completo (`FFmpeg`, `NVENC`, filtros `drawtext`/`subtitles`, `Faster-Whisper`, `HyperFrames` e transportes MCP `HTTP`/`stdio`), biblioteca de mídia com upload e análise com 1 clique, monitor de vídeo sincronizado, inspetor e **Timeline Multicamadas interativa**.
   - **Editor de Vídeo Dedicado (`/editor`)**: Gerenciador de Projetos com fixados, busca, ordenação, miniaturas e badges de integridade, modais de histórico/snapshots, reconexão de mídias ausentes, importação/exportação `.zip` e gerenciamento de armazenamento; no canvas/timeline, edição direta de vértices de máscara poligonal, curva de speed ramp interativa arrastável, copiar/colar keyframes (`Ctrl+Alt+C`/`Ctrl+Alt+V`), zoom do canvas, aba Motion 2D/3D na biblioteca, autosave com flush automático, sincronização em conflito de revisão (`409`) e restauração de snapshots no inspetor.
   - **Painel de Conexões & Operações MCP**: exibe os snippets prontos para conectar qualquer cliente MCP (`stdio` e `Streamable HTTP`), catálogo das 126 tools, histórico de auditoria em tempo real e aprovações humanas pendentes.

3. **`Creative Studio MCP Server` (`src/mcp/`)**
   - Implementado com `@modelcontextprotocol/sdk`:
     - **126 Tools** (Workspaces/Projetos, Portabilidade/Snapshots/Integridade, Mídia/Inteligência/Relink, Armazenamento, Plano Criativo/Produção, Timeline/Revisões, Motion 2D/3D, Áudio/Mixagem, Render/Revisão e Captura/Publicação).
     - **Resources (`studio://...`)** para leitura direta de projetos, timelines, revisões, relatórios de QA e capacidades.
     - **Prompts MCP reutilizáveis** (`autonomous-video-production`, `youtube-narrative-edit`, `cinematic-trailer-cut`, `contextual-selection-edit`).

4. **`Creative Studio Integrations` (`src/integrations/`)**
   - Adaptadores desacoplados para `FFmpeg`/`FFprobe`, `HyperFrames`, `OBS Studio` (`obs-websocket`), `Roblox Studio / DeepCore` (`CinematicDirector.luau` + manifesto de shots) e pacotes de publicação com aprovação humana obrigatória.

---

## Gerenciador de Projetos, Portabilidade e Recuperação

### Gerenciador de Projetos
- **Organização e visualização**: suporte a projetos **fixados** (`pinned` via `togglePinProject` / `POST /api/projects/:id/pin`), busca por nome/formato/ID, ordenação e resumos em `GET /api/editor/projects`.
- **Miniaturas e badges de integridade**: carregamento de miniatura do projeto (`GET /api/projects/:id/thumbnail`) e detecção contínua de inconsistências (`missingMediaCount`, `corruptedFilesCount` e `hasIssues`).
- **Ciclo de vida seguro**: renomear (`updateProject` / `PATCH /api/projects/:id`), **duplicar** (`duplicateProject` — clona projeto, `timeline.json`, composições e `analysis/media-index.json` + mídias para um `projectId` novo e independente, iniciando desafixado) e **excluir com backup** (`deleteProject` salva `deleted-project-*.json` em `backups/`, recuperável via `restoreDeletedProjectBackup`).

### Projetos Portáteis (`.zip`)
O `ProjectPackageService` (`src/core/project-package-service.js`) permite estimar, exportar, inspecionar e importar projetos portáteis:
- **Modo Completo (`full`)**: inclui `manifest.json`, `project.json`, `timeline/timeline.json`, `analysis/` (incluindo `media-index.json`), `compositions/`, `fonts/` e todas as mídias físicas de `raw/`, com checksum **SHA-256** para cada arquivo declarado.
- **Modo Leve (`lightweight`)**: empacota apenas projeto, timeline, análises, composições e manifesto com referências e hashes **SHA-256** das mídias (sem copiar os arquivos brutos de vídeo/áudio), permitindo transporte rápido e reconexão no destino.
- **Sanitização e importação segura**:
  - Na exportação, remove caminhos absolutos locais de host (`resolvedPath`, `relinkedFrom`, `filePath`, `externalPath`, `sourcePath`, caminhos em composições e prefixos em `originalPath`) e não inclui tokens, segredos ou arquivos globais de estado.
  - Na inspeção e importação (`inspectProjectPackage` / `importProjectPackage`), o índice ZIP é validado antes de qualquer extração: bloqueia **Path Traversal** (`../`, caminhos absolutos ou inválidos), links simbólicos, arquivos fora da estrutura permitida, **executáveis/scripts proibidos** (`.exe`, `.dll`, `.bat`, `.cmd`, `.ps1`, `.vbs`, `.msi`, `.sh`, etc.) e proteção contra ZIP bomb / excesso de tamanho.

### Autosave, Escritas Atômicas, Snapshots e Recuperação
- **Autosave e escritas atômicas**: alterações no editor são persistidas via fila com debounce e descarregadas automaticamente em `hashchange` e `beforeunload` (`flushDebounced()`). No disco, `atomicWriteFileSync` / `atomicWriteJsonSync` gravam primeiro em arquivo temporário e aplicam rename atômico, preservando cópia `.bak` para `studio-state.json` e `timeline.json`.
- **Snapshots (`BackupRecoveryService`)**: snapshots versionados nos tipos `manual`, `auto`, `pre-restore`, `pre-import` e `pre-relink`, salvos localmente no projeto e espelhados em `backups/snapshots/` com retenção automática (`pruneSnapshots`). Restaurar um snapshot (`restoreSnapshot`) cria automaticamente um snapshot de segurança `pre-restore` antes de aplicar a timeline/mídia/composições.
- **Recuperação de falhas e corrupção**: `session-lock.json` (`initSessionRecovery`) detecta encerramento abrupto de sessão; se `timeline.json` for corrompido, `_recoverCorruptedTimeline` arquiva o arquivo danificado como `timeline.corrupted-*` e restaura automaticamente a partir de `timeline.json.bak` (ou revisões/snapshots mais recentes), expondo o status em `GET /api/system/recovery`.

### Recuperação de Mídias Ausentes (Relink)
- **Diagnóstico de integridade (`getProjectIntegrityReport`)**: compara `analysis/media-index.json`, referências da timeline e arquivos existentes em `raw/`, apontando mídias ausentes (`missingCount`, `missingInTimelineCount`).
- **Varredura e priorização (`scanRelinkCandidates`)**: analisa uma pasta de busca classificando candidatos em `exact_hash` (SHA-256 idêntico), `name_and_size`, `size_match` e `name_only_ambiguous`.
- **Proteção contra ambiguidades (`relinkProjectMedia`)**: correspondências apenas por nome com tamanho/conteúdo diferente recebem `autoSelect: false` e **não** são reconectadas automaticamente em lote (salvo seleção explícita/manual), evitando trocar uma mídia por outra errada. Antes de reconectar, um snapshot `pre-relink` é criado e todos os clipes, cortes (`inPoint`/`outPoint`), keyframes e composições da timeline permanecem intactos.

### Gerenciamento de Armazenamento em 8 Categorias e Limpeza Segura
O `DependencyManager` (`getStorageUsage()` / `GET /api/system/storage`) consolida o uso por projeto (`projectsBreakdown`) e em **8 categorias**:
1. `projectMedia` (*Mídias dos projetos*) — **Protegida** (`protected: true`, nunca removida).
2. `proxies` (*Proxies e Waveforms*) — regeneráveis.
3. `thumbnails` (*Thumbnails e Storyboards*) — regeneráveis.
4. `analysisCache` (*Cache de análise*) — caches de cenas/silêncios/global (**preserva `media-index.json`**).
5. `tempRenders` (*Renders temporários*) — `.tmp`, `.part` e buffers de render.
6. `exports` (*Exportações*) — somente removida se `confirmExports: true`.
7. `backups` (*Backups e revisões*) — somente removida se `confirmBackups: true`.
8. `modelsAndDeps` (*Modelos e dependências locais*) — modelos Faster-Whisper e binários locais (**Protegida**).

Toda limpeza passa por prévia obrigatória (`previewStorageCleanup` / `dryRun: true`) antes de `executeStorageCleanup` e **sempre protege** arquivos em `raw/`, `media-index.json`, modelos Whisper, exportações/backups não confirmados e qualquer diretório de projetos em `activeProjectIds` (renders, legendas ou análises em andamento).

### Novas Ferramentas MCP Correspondentes

| Ferramenta MCP | Finalidade principal | Regras de segurança / confirmação |
| :--- | :--- | :--- |
| `project_duplicate` | Duplica projeto, timeline, composições e `media-index.json` | Gera `projectId` novo e independente |
| `project_delete` | Exclui projeto com criação opcional de backup | Exige `confirm: true`; cria backup recuperável por padrão |
| `project_inspect_integrity` | Inspeciona integridade das mídias e recuperação do sistema | Leitura segura (sem mutação) |
| `project_create_snapshot` | Cria snapshot completo do estado do projeto | Salva no projeto + espelho em `backups/snapshots/` |
| `project_list_snapshots` | Lista snapshots e revisões disponíveis do projeto | Leitura segura |
| `project_restore_snapshot` | Restaura snapshot selecionado para a timeline/projeto | Exige `confirm: true`; gera snapshot `pre-restore` antes |
| `project_export_package` | Exporta pacote portátil `.zip` (`full` ou `lightweight`) | Sanitiza caminhos absolutos e registra SHA-256 |
| `project_import_package` | Importa pacote portátil `.zip` (`new_project` / `replace_existing` / `abort`) | Valida ZIP contra Traversal/executáveis; substituição exige `confirmReplace: true` |
| `media_relink` | Escaneia candidatos (`scanOnly: true`) ou reconecta mídias ausentes | Bloqueia auto-match ambíguo por nome; preserva timeline |
| `storage_get_usage` | Consulta uso de disco nas 8 categorias e por projeto | Leitura segura |
| `storage_cleanup` | Simula (`dryRun: true`) ou executa limpeza de caches/temps | Execução real exige `dryRun: false` + `confirm: true`; protege `raw/`, modelos, `activeProjectIds` e `exports`/`backups` sem flag |

---

## Produção autônoma por agente MCP

Um cliente MCP externo pode levar gravações brutas até um vídeo exportado: analisar, planejar, montar a timeline, revisar (com teto de ciclos imposto pelo servidor via `REVIEW_CYCLE_LIMIT_REACHED`) e exportar. Na inicialização do servidor, jobs de render órfãos de execuções anteriores são marcados automaticamente como `interrupted` para retomada limpa. O Creative Studio fornece dados, ferramentas e execução; as decisões editoriais ficam no cliente. Não há modelo de IA interno nem execução de CLIs de agentes.

O fluxo, as tools, o prompt de referência, o que está pronto e as limitações estão em [docs/AGENT_VIDEO_PRODUCTION.md](docs/AGENT_VIDEO_PRODUCTION.md).

```powershell
# Verificação de sintaxe dos módulos principais, UI, servidor, MCP e portabilidade
npm run check

# Verificação isolada do Gerenciador de Projetos, Portabilidade (.zip), Snapshots, Relink, Armazenamento e MCP/REST
node scripts/verify-project-manager-portability.js

# Aceite técnico ponta a ponta do pipeline autônomo de produção
npm run acceptance -- --media <pasta-com-gravações>
```

O comando `npm run acceptance` roda o aceite (`scripts/agent-production-acceptance.js`, 41 verificações) com um cliente MCP real (`@modelcontextprotocol/sdk` via `stdio` + sincronização HTTP) em armazenamento isolado, validando todo o pipeline técnico de ponta a ponta (incluindo `REVISION_CONFLICT`, `REVIEW_CYCLE_LIMIT_REACHED` e inspeção do MP4 exportado) com mídias de teste e regras determinísticas; o script `scripts/verify-project-manager-portability.js` executa 9 baterias isoladas em `os.tmpdir()` cobrindo ciclo de vida de projetos, pacotes `.zip`, snapshots/corrupção, relink SHA-256 vs ambiguidades, armazenamento em 8 categorias, testes negativos de segurança ZIP, as 11 ferramentas MCP e rotas REST; a qualidade criativa com gravações reais e um agente de IA real é avaliada separadamente.

---

## Documentação Complementar

- [Build, Runtime Autocontido e Instalador Desktop](docs/DESKTOP_INSTALL_AND_BUILD.md)
- [Produção de vídeo por agente MCP](docs/AGENT_VIDEO_PRODUCTION.md)
- [Editor de Vídeo — recursos, arquitetura e limitações](EDITOR_DE_VIDEO.md)
- [Instruções de Uso e Conexão de Clientes MCP](file:///e:/Vscode/Creative-Studio/INSTRUCOES.md)
- [Arquitetura Detalhada e Contratos MCP](file:///e:/Vscode/Creative-Studio/ARQUITETURA_E_PROXIMOS_PASSOS.md)
