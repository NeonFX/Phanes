# Phanes — Arquitetura, Build e Instalador Windows

Este documento descreve a arquitetura Desktop Windows do **Phanes** (Tauri 2 + Rust + backend Node.js autocontido + FFmpeg/Python/Faster-Whisper empacotados + cliente/servidor MCP nativo), bem como os comandos de build, empacotamento e verificação ponta a ponta.

---

## 1. Arquitetura Desktop (Tauri 2 + Runtime Autocontido)

O aplicativo Desktop empacota toda a pilha audiovisual em um único instalador Windows x64 (`Phanes Setup.exe`), eliminando a necessidade de o usuário final instalar Node.js, FFmpeg, FFprobe, Python ou pacotes Python manualmente.

### Componentes principais

1. **`Phanes.exe`** (`src-tauri/src/main.rs`, `src-tauri/src/lib.rs`, `src-tauri/src/backend.rs`)
   - Shell desktop nativo em Rust + Tauri 2 utilizando **Microsoft Edge WebView2**.
   - Inicializa o diretório de dados em `%LOCALAPPDATA%\CreativeStudio` (ou `CREATIVE_STUDIO_APPDATA_DIR`), escolhe uma porta livre em `127.0.0.1:4177..4190`, inicia o backend Node empacotado com `CREATE_NO_WINDOW` (sem janela de console) sob supervisão de **Windows Job Object** (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`) e navega a WebView assim que `GET /api/status` responde HTTP `200`.
   - Expõe comandos IPC nativos via `rfd` para seleção de pastas/arquivos (`pick_folder_dialog`, `pick_file_dialog`, `save_file_dialog`), abertura padrão no Windows (`open_file_default`, `reveal_in_explorer`) e cópia com proteção contra sobrescrita (`copy_file_to_path`).
   - Suporta `--smoke-test` (inicialização headless, validação de `/api/status`, encerramento limpo do backend e código de saída `0`) e `--version`.
   - Persiste geometria da janela (`windowBounds`), verifica jobs ativos (`/api/desktop/active-jobs`) antes de fechar e encerra toda a árvore do processo filho (`taskkill /T /F` + `TerminateJobObject`) sem deixar processos órfãos.

2. **`creative-studio-mcp.exe`** (`src-tauri/src/bin/creative-studio-mcp.rs`)
   - Binário nativo de linha de comando (console subsystem, **sem janela gráfica**) projetado para clientes MCP externos (`Claude Desktop`, `Codex`, `Cursor`, etc.) via transporte `stdio`.
   - Lê `%LOCALAPPDATA%\CreativeStudio\config\desktop-settings.json` (respeitando `CREATIVE_STUDIO_APPDATA_DIR`), configura `CREATIVE_STUDIO_STORAGE` e `CREATIVE_STUDIO_RUNTIME_DIR`, e executa o `runtime/node/node.exe` com `runtime/backend/src/mcp/stdio.js` preservando `stdin`/`stdout` limpos para o protocolo MCP.

3. **Runtime Empacotado (`<InstallDir>\runtime\`)**
   - `runtime/node/node.exe` — Node.js 24 x64 portátil.
   - `runtime/ffmpeg/ffmpeg.exe`, `ffprobe.exe` e `LICENSE-FFMPEG.txt` — FFmpeg/FFprobe com aviso de atribuição e licença.
   - `runtime/python/` — Python 3.12 x64 relocável e isolado via `python312._pth` (impede vazamento de `PYTHONPATH` ou instalações globais do Windows), contendo `faster_whisper`, `ctranslate2`, `huggingface_hub`, `tokenizers`, `onnxruntime`, `av`, `numpy` e dependências auxiliares. Leva também `venv` e `ensurepip` (as vozes locais criam o ambiente delas a partir dele) e um `Lib/sitecustomize.py` que, só dentro de um venv, tira esses pacotes do caminho.
   - `runtime/backend/` — `server.js`, `transcribe_json.py`, `src/`, `web/` e `node_modules/` (incluindo `@napi-rs/canvas` e `@modelcontextprotocol/sdk`).
   - `runtime/manifest.json` — Manifesto com versão, arquitetura, versões dos componentes e hashes SHA-256.

---

## 2. Layout de Dados do Usuário (`%LOCALAPPDATA%\CreativeStudio`)

Por padrão, o diretório de instalação (`%LOCALAPPDATA%\Programs\Phanes`; atualizações sobre o antigo Creative Studio continuam em `%LOCALAPPDATA%\Programs\Creative Studio`, porque a chave de desinstalação `CreativeStudio` e a pasta de dados foram mantidas) é somente leitura para o usuário em tempo de execução; todos os dados mutáveis ficam em `%LOCALAPPDATA%\CreativeStudio` (ou no caminho definido por `CREATIVE_STUDIO_APPDATA_DIR`):

```text
%LOCALAPPDATA%\CreativeStudio\
  config\
    desktop-settings.json     # Pastas, modelo Whisper padrão, onboarding, windowBounds, ferramentas externas
    runtime-endpoint.json     # Porta, PID, URL HTTP e endpoint MCP ativos da última execução
  workspace\
    db\studio-state.json      # Estado atômico multi-processo (workspaces, projetos, jobs, auditoria)
    projects\                 # Mídias, timelines, revisões, proxies, thumbnails e exportações
    migration-receipt.json    # Recibo da migração não destrutiva de workspace legado (quando aplicável)
  models\
    whisper\                  # Modelos Faster-Whisper locais (reutiliza também cache HuggingFace existente)
  tools\                      # Ferramentas gerenciadas opcionais
  cache\                      # Cache temporário limpável pela interface
  logs\
    desktop.log               # Log do launcher Tauri/Rust
    backend.log               # Log do servidor Node/HTTP
    mcp.log                   # Log diagnóstico do lançador stdio MCP
```

> **Preservação de dados na desinstalação:** O desinstalador (`Uninstall Phanes.exe`) remove os binários instalados e atalhos, preservando `%LOCALAPPDATA%\CreativeStudio` por padrão para nunca apagar projetos do usuário sem confirmação explícita (e nunca em modo silencioso `/S`).

---

## 3. Resolução de Dependências (5 Camadas)

O `DependencyManager` (`src/core/dependency-manager.js`) resolve cada componente na seguinte ordem de prioridade:

1. **`bundled`** — binários e bibliotecas dentro de `<InstallDir>\runtime\` (`CREATIVE_STUDIO_RUNTIME_DIR`).
2. **`managed`** — ferramentas/modelos gerenciados em `%LOCALAPPDATA%\CreativeStudio\tools\` e `models\`.
3. **`external_configured`** — caminhos configurados pelo usuário em `desktop-settings.json` ou variáveis de ambiente (`CREATIVE_STUDIO_FFMPEG_PATH`, `CREATIVE_STUDIO_PYTHON`, etc.).
4. **`system_discovered`** — descoberta automática no `PATH`, WinGet ou diretórios padrão do sistema.
5. **`fallback`** — modo alternativo documentado (ex.: `libx264` em CPU quando `h264_nvenc` não está disponível; inferência `cpu/int8` no Faster-Whisper quando CUDA/cuBLAS não está presente).

---

## 4. Modelos Whisper

O `WhisperModelManager` (`src/core/speech/whisper-model-manager.js`) gerencia os modelos locais:
- Catálogo suportado: `tiny`, `base`, `small` (recomendado por padrão), `medium`, `large-v3-turbo`.
- Detecta automaticamente modelos já existentes tanto em `%LOCALAPPDATA%\CreativeStudio\models\whisper\` quanto no cache local do HuggingFace (`%USERPROFILE%\.cache\huggingface\hub\models--*`), evitando downloads duplicados.
- Permite baixar, acompanhar progresso, cancelar, definir modelo padrão e excluir modelos diretamente pela aba **Modelos Whisper** nas Configurações do Desktop.

---

## 5. Integração MCP (`creative-studio-mcp.exe` e Streamable HTTP)

O Phanes suporta simultaneamente dois transportes MCP sem exigir instalação global de Node.js:

### Transporte `stdio` (Recomendado para clientes locais)

Aponte o cliente MCP (Claude Desktop, Codex, Cursor, etc.) para o executável instalado:

```json
{
  "mcpServers": {
    "phanes": {
      "command": "C:\\Users\\<SEU_USUARIO>\\AppData\\Local\\Programs\\Phanes\\creative-studio-mcp.exe",
      "args": []
    }
  }
}
```

### Transporte `Streamable HTTP`

Com o aplicativo aberto, o endpoint MCP ativo é publicado em `http://127.0.0.1:<porta>/mcp` (porta dinâmica entre `4177` e `4190`, gravada em `%LOCALAPPDATA%\CreativeStudio\config\runtime-endpoint.json` e exibida na aba **Integrações MCP**). Caso `CREATIVE_STUDIO_MCP_TOKEN` esteja configurado, envie `Authorization: Bearer <TOKEN>`.

---

## 6. Pré-requisitos de Desenvolvimento & Comandos de Build

Para compilar o aplicativo Desktop e o instalador Windows a partir do código-fonte:

- **Windows 10/11 x64** com **Visual Studio Build Tools** (MSVC x64 + Windows 11 SDK) — `scripts/build/build-desktop.js` detecta automaticamente instalações padrão do Visual Studio ou `%LOCALAPPDATA%\CreativeStudioBuildTools\msvc` em conjunto com o Windows Kits 10 quando `cl.exe`/`link.exe` não estão ativos no `PATH`
- **Rust / Cargo** (`x86_64-pc-windows-msvc`, ex.: `C:\Users\cauam\.cargo\bin`)
- **NSIS 3.x** (`makensis.exe`, ex.: `C:\Program Files (x86)\NSIS\makensis.exe`)
- **Node.js 22+**, **FFmpeg/FFprobe** e **Python 3.12 + `.venv`** (com `faster-whisper`) para preparação do runtime autocontido

### Comandos NPM

| Comando | Descrição |
| --- | --- |
| `npm run desktop:stage` | Prepara o runtime autocontido em `build-runtime/runtime/` e valida isolamento Python/Node com `PATH` mínimo. |
| `npm run desktop:build` | Executa o staging, compila `src-tauri` (`cargo build --release`) e copia `Phanes.exe` e `creative-studio-mcp.exe` para `build-runtime/`. |
| `npm run desktop:installer` | Executa o build completo e gera `dist/Phanes Setup.exe` via NSIS (`scripts/build/installer.nsi`). |
| `npm run desktop:verify` | Executa a bateria ponta a ponta do instalador em pasta temporária com `PATH` isolado (`C:\Windows\System32;C:\Windows`) e AppData isolado. |
| `npm run desktop:diagnose` | Executa o diagnóstico completo do `DependencyManager` no ambiente atual e imprime o manifesto JSON. |

### Flags úteis de build e verificação

- `node scripts/build/build-desktop.js --skip-stage --installer`: recompila o shell Rust e o instalador NSIS reaproveitando `build-runtime/runtime/` já preparado.
- `node scripts/verify/verify-desktop-installer.js --keep-temp`: preserva os diretórios temporários de verificação após a execução para inspeção manual.
- `node scripts/verify/verify-desktop-installer.js --static-only`: executa as checagens estáticas de UI, validação WinForms sem CLIXML e sanitização de erros diretamente no workspace atual sem reinstalar o NSIS.

---

### Identidade visual do instalador e comandos nativos

- `scripts/build/installer.nsi` (UTF-8 **com BOM**) segue a identidade Phanes: as páginas de boas-vindas e conclusão são a prancha órfica pontilhada em ouro com os títulos em EB Garamond desenhados na arte, e o texto fica na coluna lisa à direita; as páginas internas usam a noite do app (`C_BG` 0E0D0B) com fios dourados no lugar dos sulcos claros. Barra de título (DWM), botões, campo de pasta e barras de rolagem usam o tema escuro nativo do Windows 10/11 (`DarkMode_Explorer`), sem plugins de terceiros.
- A arte vem de `node scripts/build/installer-assets/render.cjs` (Chrome headless + `art.html`, a partir da luminância de `scripts/build/brand/phanes-plate.html`): um `.bmp` por escala do Windows (100–200%) no tamanho exato dos controles (página 579×362 e cabeçalho 175×66 a 100%, medidos com `SetFont "Segoe UI" 9`). O instalador escolhe a escala pelo DPI do sistema. Os `.bmp` não são versionados: o `build-desktop.js --installer` gera com `--bitmaps`; para a pré-visualização, rode o `render.cjs` antes. Sem flags, ele também regrava o ícone do app em `src-tauri/icons` (ovo órfico com a centelha; mudar o ícone exige recompilar o exe).
- Pré-visualização rápida das telas, sem empacotar o runtime: `makensis /DPREVIEW_ONLY scripts\build\installer.nsi` gera `dist/Phanes Setup (preview).exe`. Rode-a com `/QA /D=<pasta de teste>` (pula fechar o app, WebView2, atalhos e registro) e não clique em Concluir com "Abrir o Phanes agora" marcado.
- A interface é servida pelo backend local (`http://127.0.0.1:<porta>`), que o Tauri trata como origem remota. Todo comando novo em `invoke_handler` precisa constar também em `APP_COMMANDS` (`src-tauri/build.rs`) e como `allow-<comando>` em `src-tauri/capabilities/default.json`; sem isso o `invoke` falha com "not allowed by ACL" e a UI cai silenciosamente no fallback REST (foi o que fazia o seletor de pastas abrir a árvore antiga do Windows).

## 7. Fluxo Nativo Desktop, Exportação e UX do Editor

- **Seletores Nativos & Segurança de Diretórios**:
  - Os seletores de pasta/arquivo utilizam diálogos nativos Win32 (`rfd`) via Tauri com fallback para `POST /api/desktop/pick-path` em PowerShell STA (`-NoLogo -NoProfile -NonInteractive -OutputFormat Text`, sem `$dlg.UseDescriptionForTitle`). Cancelamentos retornam `null` / `{ cancelled: true }` silenciosamente sem fallback redundante.
  - Caminhos selecionados passam por `POST /api/desktop/validate-dir` e `PUT /api/system/settings` valida `workspaceDir`/`exportsDir` antes de salvar `desktop-settings.json`, preservando a configuração anterior válida em caso de rejeição. Erros técnicos (`#< CLIXML`, stack traces) são gravados em `logs/backend.log` e sanitizados na UI.
- **Pipeline Profissional de Exportação Desktop**:
  - `POST /api/projects/:id/export` e `POST /api/jobs` aceitam `outputDir`, `outputFileName`, `overwrite` (`409 OUTPUT_FILE_EXISTS`), `presetId`, `aspectRatio`, `resolution`, `fps`, `quality`, `videoBitrate`, `encoder` (`auto`, `h264_nvenc`, `libx264`), controles de áudio (`includeAudio`, `audioNormalize`, `clippingProtection`, `audioBitrate`, `audioSampleRate`) e recorte `range`.
  - A renderização escreve em `.part.mp4`, publica telemetria contínua (`renderedFrames`, `totalFrames`, `renderFps`, `etaSeconds`), move atomicamente para o destino e popula `outputMeta` via `ffprobe`. No desktop, ações usam exclusivamente **Abrir vídeo** (`POST /api/desktop/open-file`), **Mostrar na pasta** (`POST /api/desktop/open-path`), **Checar destino** (`/api/desktop/check-export-target`) e **Salvar cópia como…** (`/api/desktop/copy-file`), removendo links web `?download=1`.
- **Editor Polido e Responsivo (`1920x1080`, `1600x900`, `1366x768`)**:
  - Barra superior unificada na mesma janela (`Projetos`, `Studio`), cabeçalhos redimensionáveis na timeline (`--tl-head-w` com `.tl-head-split`), painel **Inteligência de Mídia** expansível (`.library.expanded`, filtros com contadores, storyboard por vídeo, tags editoriais interativas e transcrição sincronizada) e **Monitor de Produção por Agente** (Visão Geral, Plano, Atividade MCP categorizada, Revisão QA e Exportações nativas).
