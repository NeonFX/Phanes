# Instruções de Uso — Creative Studio MCP-First

Este guia explica como iniciar o **Creative Studio**, operar o editor NLE multicamadas no navegador e conectar clientes de IA externos via **Model Context Protocol (MCP)**.

---

## 1. Inicialização (Desktop Windows ou Modo Desenvolvimento)

### Opção 1 — Aplicativo Desktop (`Creative Studio Setup.exe`)
1. Execute o instalador **`Creative Studio Setup.exe`** (instalação por usuário em `%LOCALAPPDATA%\Programs\Creative Studio`, sem necessidade de Node.js, FFmpeg ou Python globais).
2. Abra **Creative Studio** pelo Menu Iniciar ou Área de Trabalho.
3. No primeiro uso, o assistente inicial verifica automaticamente o runtime empacotado, detecta modelos Whisper existentes (incluindo cache HuggingFace) e exibe os diretórios locais em `%LOCALAPPDATA%\CreativeStudio`.
4. Para compilar o instalador localmente a partir do código-fonte, execute `npm run desktop:installer` (veja [docs/DESKTOP_INSTALL_AND_BUILD.md](docs/DESKTOP_INSTALL_AND_BUILD.md)).

### Opção 2 — Modo Desenvolvimento (Node.js local)
1. Certifique-se de ter **Node.js 22+** e **FFmpeg/FFprobe** instalados.
2. Na pasta do projeto (`e:\Vscode\Creative-Studio`), instale as dependências caso ainda não tenha feito:
   ```powershell
   npm install
   ```
3. Inicie o servidor Web + MCP HTTP:
   ```powershell
   npm start
   # ou clique duas vezes em iniciar.bat
   ```
4. Acesse **`http://127.0.0.1:4177`** no navegador.

---

## 2. Conectando Agentes de IA Externos via MCP

O Creative Studio **não** executa modelos de IA internamente nem exige chaves de API. Qualquer cliente compatível com MCP pode se conectar simultaneamente por **stdio** ou **Streamable HTTP**.

### Opção A — Transporte `stdio` (Claude Desktop, Codex CLI, Cursor, etc.)

No **Aplicativo Desktop**, use diretamente o lançador nativo `creative-studio-mcp.exe` (sem depender de Node.js global; os snippets prontos podem ser copiados em **Configurações → Integrações MCP**):

```json
{
  "mcpServers": {
    "creative-studio": {
      "command": "C:\\Users\\<SEU_USUARIO>\\AppData\\Local\\Programs\\Creative Studio\\creative-studio-mcp.exe",
      "args": []
    }
  }
}
```

Em **modo desenvolvimento**, aponte para `node` + `src/mcp/stdio.js`:

```json
{
  "mcpServers": {
    "creative-studio": {
      "command": "node",
      "args": ["e:/Vscode/Creative-Studio/src/mcp/stdio.js"]
    }
  }
}
```

### Opção B — Transporte `Streamable HTTP`

Com o servidor rodando (`Creative Studio.exe` ou `npm start`), aponte seu cliente MCP compatível com Streamable HTTP para:

- **URL:** `http://127.0.0.1:4177/mcp` (no modo Desktop, confira a porta ativa `4177..4190` na aba **Integrações MCP** ou em `%LOCALAPPDATA%\CreativeStudio\config\runtime-endpoint.json`)
- Se você definir a variável de ambiente `CREATIVE_STUDIO_MCP_TOKEN`, envie o header `Authorization: Bearer <SEU_TOKEN>`.

---

## 3. Fluxo Recomendado para Edição por Agente MCP

Quando conectado ao Creative Studio, você pode pedir ao seu agente de IA externo em linguagem natural:

> *"Liste meus projetos no Creative Studio, analise as mídias do projeto ativo, remova os silêncios na trilha V1, adicione legendas em CAP1, crie um card 3D de arquitetura em OV1, configure ducking na música em A2, renderize um preview e execute o QA técnico."*

O agente executará o seguinte ciclo determinístico pelas tools MCP:
1. **Descoberta:** `studio_get_capabilities`, `project_list`, `project_get`, `timeline_get`.
2. **Análise de Mídia:** `media_analyze` (waveform, cenas, silêncios e segmentos de fala ativa), `media_transcribe`, `audio_analyze_loudness`, `audio_detect_beats`.
3. **Edição com Controle de Revisão (`expectedRevision`):** `timeline_apply_operations` para inserir/cortar clips em `v1`/`v2`, legendas em `cap1`, ou operações individuais (`timeline_add_clip`, `timeline_split_clip`, `timeline_trim_clip`, `timeline_set_transition`).
4. **Motion Graphics 2D/3D:** `motion_list_templates` e `motion_create_composition` (com `attachToTimeline: true`).
5. **Mixagem de Áudio:** `audio_configure_ducking`, `audio_set_clip_volume`.
6. **Renderização e QA Técnico:** `render_preview` -> `qa_analyze_project` + `qa_analyze_export` -> ajustes finos -> `render_export`.

---

## 4. Usando o Editor NLE Multicamadas no Navegador

1. No menu lateral esquerdo, clique em **Editor NLE & MCP** (ou clique em **Abrir no Editor NLE & MCP** dentro de qualquer ficha de produção).
2. **Coluna Esquerda (Biblioteca de Mídia):**
   - Faça upload de vídeos (`.mp4`, `.mov`, `.mkv`, `.webm`), áudios (`.mp3`, `.wav`, `.m4a`) ou imagens.
   - Clique em **Analisar** para extrair automaticamente cenas, silêncios e waveform.
   - Clique em **+ V1** ou **+ V2** para enviar o arquivo diretamente para a timeline.
   - Use **Auto-Montagem** para montar automaticamente apenas os segmentos ativos (sem silêncios) na trilha `V1`.
3. **Coluna Central (Monitor & Controles):**
   - Reproduza o vídeo sincronizado com a agulha da timeline ou assista ao último export renderizado.
   - Alterne a proporção do projeto (`16:9`, `9:16`, `1:1`), divida o clip selecionado na agulha (`Split`), adicione legendas ou gere composições 2D/3D.
4. **Coluna Direita (Inspetor, QA & MCP):**
   - **Inspetor:** edite início na timeline, trim (`sourceIn`/`sourceOut`), duração, volume, fade-in/out, velocidade, transição, escala, posição X/Y ou texto de legenda.
   - **QA:** rode a auditoria técnica da timeline e do último MP4 exportado.
   - **MCP:** copie os snippets de conexão, veja as 42 tools, acompanhe o log de auditoria das chamadas feitas por agentes externos e aprove/rejeite solicitações sensíveis.
5. **Parte Inferior (Timeline Multicamadas e Revisões):**
   - Clique na régua de tempo para posicionar a agulha (`playhead`).
   - Clique em qualquer clip nas 7 trilhas (`OV1`, `CAP1`, `V2`, `V1`, `A1`, `A2`, `A3`) para selecioná-lo e sincronizar com clientes MCP.
   - Crie snapshots manuais ou restaure qualquer revisão anterior com 1 clique.

---

## 5. Captura OBS, Roblox Studio (DeepCore) e Publicação

- **OBS Studio (`obs-websocket`):** configure `OBS_WS_URL` (padrão `ws://127.0.0.1:4455`) e `OBS_PASSWORD` para controlar gravações via `capture_obs_status`, `capture_obs_start` e `capture_obs_stop`.
- **Roblox Studio (`DeepCore`):** use `capture_roblox_plan_shots` para gerar o módulo `CinematicDirector.luau` e o manifesto de câmera/cues dentro do projeto.
- **Pacote de Publicação e Aprovação Humana:** `publish_prepare_package` gera metadados, capítulos a partir dos marcadores da timeline e thumbnail frame; `publish_request_approval` cria uma pendência que **exige aprovação humana explícita** na interface antes de qualquer publicação externa.
