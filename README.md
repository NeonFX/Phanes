# Creative Studio — Plataforma Profissional de Produção Audiovisual MCP-First

Plataforma local de criação, edição multicamadas, motion graphics 2D/3D, mixagem de áudio, QA técnico e gerenciamento audiovisual com um **Servidor MCP Universal nativo (`stdio` e `Streamable HTTP`)**.

O **Creative Studio** funciona para produções gerais de YouTube, documentários, tutoriais técnicos, trailers cinematográficos, reels/shorts e inclui o **DeepCore** como workspace especializado de produção para jogos/Roblox Studio.

> **Arquitetura MCP-First (Independente de Provedor de IA):** O Creative Studio **não** executa `codex`, `claude` ou LLMs internos. Em vez disso, expõe todas as suas capacidades audiovisuais pelo protocolo oficial **Model Context Protocol (`@modelcontextprotocol/sdk`)**, permitindo que qualquer agente ou cliente MCP externo (Claude Desktop, Codex, Cursor, Antigravity/Gemini ou clientes MCP customizados) inspecione mídias, transcreva e detecte cenas/silêncios, edite a timeline multicamadas, gere composições 2D/3D, aplique ducking de áudio, renderize MP4 e execute QA técnico.

---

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
   - Persistência atômica multi-processo (`workspace/db/studio-state.json`) com sincronização automática entre processos `stdio` e `HTTP` e limpeza automática no startup de jobs órfãos (`running`/`queued` marcados como `'interrupted'`).
   - Múltiplos Workspaces (`DeepCore · Roblox & Game Trailers`, `YouTube & Documentários`, `Shorts, Reels & Clips`).
   - **Motor de Timeline Canônico (`timeline-engine.js`, `timeline-ops-ext.js`)**: 7 trilhas (`ov1`, `cap1`, `v2`, `v1`, `a1`, `a2`, `a3`), controle de concorrência otimista (`expectedRevision` / HTTP `409 REVISION_CONFLICT`), snapshots de revisão, diff estrutural e rollback instantâneo.
   - **Análise Audiovisual (`media-service.js`)**: indexação `ffprobe`, waveform PCM, detecção de silêncios e trechos ativos (`silencedetect`), detecção de mudanças de cena, storyboard, transcrição (`Faster-Whisper` ou fallback acústico/SRT) e extração de subclips.
   - **Áudio & Mixagem (`audio-service.js`, `frame-exporter.js`)**: medição de loudness/pico (`ebur128`), detecção de batidas musicais (`audio_detect_beats`), sidechain ducking (`a2` sob `a1`/`v1`), preservação de áudio em `speedRamp` via time-stretching segmentado (`atempo`), áudio opcional em freeze frames (`playDuringFreeze`), proteção contra clipping (`alimiter`) e normalização EBU R128 (`loudnorm`).
   - **Motion Graphics 2D/3D (`motion-service.js`)**: templates parametrizados (`cinematic-title`, `system-architecture-3d`, `animated-bar-chart`, `before-after-comparison`, `lower-third-minimal`, `chapter-card`, `custom-html-safe`) com geração de HTML HyperFrames + renderização de asset MP4 e inserção automática na trilha `ov1`.
   - **Renderização & Revisão Técnica (`render-service.js`, `qa-service.js`)**: compilação FFmpeg multicamadas (`16:9`, `9:16`, `1:1`, `720p`/`1080p`/`4K`, `h264_nvenc` / `libx264`), espelho HyperFrames (`index.html`) e revisão determinística por problema, intervalo e severidade (lacunas, texto fora do quadro, corte no meio de palavra, quadros pretos, silêncio, clipping, loudness), sem notas fictícias de qualidade.
   - **Inteligência de Mídia (`media-intelligence-service.js`)**: análise assíncrona com cache por arquivo e índice persistente de segmentos (cenas, fala, pausas, eventos de áudio e vídeo), com anotações feitas pelo agente.
   - **Produção por Agente (`creative-plan-service.js`, `production-service.js`)**: plano criativo persistente, validado contra o material real e aplicado à timeline em uma transação; estado de produção consultável/retomável e **limite de ciclos de revisão (`maxReviewCycles`) imposto no servidor** (`REVIEW_CYCLE_LIMIT_REACHED`, HTTP `409`).

2. **`Creative Studio Web` (`index.html`, `studio-ui.js`, `web/editor/`)**
   - Preserva integralmente o organizador editorial, pipeline Kanban, roteiro por cenas, biblioteca e métricas.
   - **Estação de Edição NLE (`Editor NLE & MCP`)**: ações rápidas de projeto (Novo, Renomear `PATCH /api/projects/:id`, Duplicar, Arquivar e Excluir), cabeçalho de diagnóstico completo (`FFmpeg`, `NVENC`, filtros `drawtext`/`subtitles`, `Faster-Whisper`, `HyperFrames` e transportes MCP `HTTP`/`stdio`), biblioteca de mídia com upload e análise com 1 clique, monitor de vídeo sincronizado, inspetor e **Timeline Multicamadas interativa**.
   - **Editor de Vídeo Dedicado (`/editor`)**: edição direta de vértices de máscara poligonal no canvas, curva de speed ramp interativa arrastável, copiar/colar keyframes (`Ctrl+Alt+C`/`Ctrl+Alt+V`), zoom do canvas, aba Motion 2D/3D na biblioteca, sincronização automática em conflito de revisão (`409`) e restauração de snapshots no inspetor.
   - **Painel de Conexões & Operações MCP**: exibe os snippets prontos para conectar qualquer cliente MCP (`stdio` e `Streamable HTTP`), catálogo das 104 tools, histórico de auditoria em tempo real e aprovações humanas pendentes.

3. **`Creative Studio MCP Server` (`src/mcp/`)**
   - Implementado com `@modelcontextprotocol/sdk`:
     - **104 Tools** (Workspaces/Projetos, Mídia/Inteligência, Plano Criativo/Produção, Timeline/Revisões, Motion 2D/3D, Áudio/Mixagem, Render/Revisão e Captura/Publicação).
     - **Resources (`studio://...`)** para leitura direta de projetos, timelines, revisões, relatórios de QA e capacidades.
     - **Prompts MCP reutilizáveis** (`autonomous-video-production`, `youtube-narrative-edit`, `cinematic-trailer-cut`, `contextual-selection-edit`).

4. **`Creative Studio Integrations` (`src/integrations/`)**
   - Adaptadores desacoplados para `FFmpeg`/`FFprobe`, `HyperFrames`, `OBS Studio` (`obs-websocket`), `Roblox Studio / DeepCore` (`CinematicDirector.luau` + manifesto de shots) e pacotes de publicação com aprovação humana obrigatória.

---

## Produção autônoma por agente MCP

Um cliente MCP externo pode levar gravações brutas até um vídeo exportado: analisar, planejar, montar a timeline, revisar (com teto de ciclos imposto pelo servidor via `REVIEW_CYCLE_LIMIT_REACHED`) e exportar. Na inicialização do servidor, jobs de render órfãos de execuções anteriores são marcados automaticamente como `interrupted` para retomada limpa. O Creative Studio fornece dados, ferramentas e execução; as decisões editoriais ficam no cliente. Não há modelo de IA interno nem execução de CLIs de agentes.

O fluxo, as tools, o prompt de referência, o que está pronto e as limitações estão em [docs/AGENT_VIDEO_PRODUCTION.md](docs/AGENT_VIDEO_PRODUCTION.md).

```powershell
npm run acceptance -- --media <pasta-com-gravações>
```

O comando acima roda o aceite (`scripts/agent-production-acceptance.js`, 41 verificações) com um cliente MCP real (`@modelcontextprotocol/sdk` via `stdio` + sincronização HTTP) em armazenamento isolado, validando todo o pipeline técnico de ponta a ponta (incluindo `REVISION_CONFLICT`, `REVIEW_CYCLE_LIMIT_REACHED` e inspeção do MP4 exportado) com mídias de teste e regras determinísticas; a qualidade criativa com gravações reais e um agente de IA real é avaliada separadamente.

---

## Documentação Complementar

- [Build, Runtime Autocontido e Instalador Desktop](docs/DESKTOP_INSTALL_AND_BUILD.md)
- [Produção de vídeo por agente MCP](docs/AGENT_VIDEO_PRODUCTION.md)
- [Editor de Vídeo — recursos, arquitetura e limitações](EDITOR_DE_VIDEO.md)
- [Instruções de Uso e Conexão de Clientes MCP](file:///e:/Vscode/Creative-Studio/INSTRUCOES.md)
- [Arquitetura Detalhada e Contratos MCP](file:///e:/Vscode/Creative-Studio/ARQUITETURA_E_PROXIMOS_PASSOS.md)
