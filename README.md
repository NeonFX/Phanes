# Phanes — Plataforma Profissional de Produção Audiovisual MCP-First

> Antes chamado **Creative Studio**. A pasta de dados (`%LOCALAPPDATA%\CreativeStudio`), as variáveis `CREATIVE_STUDIO_*`, o lançador `creative-studio-mcp.exe`, os URIs `studio://` e o formato de pacote continuam com os nomes antigos, para que instalações, projetos e configurações MCP existentes sigam funcionando. A chave sugerida nas configurações MCP passou a ser `phanes`.

Plataforma local de criação, edição multicamadas, motion graphics 2D/3D, mixagem de áudio, QA técnico e gerenciamento audiovisual com um **Servidor MCP Universal nativo (`stdio` e `Streamable HTTP`)**.

O **Phanes** funciona para produções gerais de YouTube, documentários, tutoriais técnicos, trailers cinematográficos, reels/shorts, e traz a organização do criador (quadro kanban com calendário e roteiros com corte pelo roteiro) no mesmo programa.

> **Arquitetura MCP-First (Independente de Provedor de IA):** O Phanes **não** executa `codex`, `claude` ou LLMs internos. Em vez disso, expõe todas as suas capacidades audiovisuais pelo protocolo oficial **Model Context Protocol (`@modelcontextprotocol/sdk`)**, permitindo que qualquer agente ou cliente MCP externo (Claude Desktop, Codex, Cursor, Antigravity/Gemini ou clientes MCP customizados) inspecione mídias, transcreva e detecte cenas/silêncios, edite a timeline multicamadas, gere composições 2D/3D, aplique ducking de áudio, renderize MP4 e execute QA técnico.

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

O **Phanes** empacota a interface em shell nativo **Tauri 2 + Rust** (`Phanes.exe`) com um runtime 100% autocontido (Node.js, FFmpeg/FFprobe, Python 3.12 relocável + Faster-Whisper e `@napi-rs/canvas`), sem exigir instalações globais para o usuário final.

- **Dados do usuário e projetos:** armazenados por padrão em `%LOCALAPPDATA%\CreativeStudio` (`config/`, `workspace/`, `models/whisper/`, `logs/`), preservados mesmo após atualização ou desinstalação.
- **Lançador MCP nativo (`stdio`):** `creative-studio-mcp.exe` (subsystem console headless, sem janela gráfica) pronto para Claude Desktop, Codex e Cursor.
- **Gerenciamento integrado:** verificação de dependências em 5 camadas, diagnóstico/reparo, download/reuso de modelos Whisper (`tiny` a `large-v3-turbo`) e assistente inicial de configuração na própria interface.

### Build e Verificação do Instalador Windows

```powershell
# Prepara runtime autocontido em build-runtime/runtime/
npm run desktop:stage

# Compila binários Rust/Tauri + gera dist/Phanes Setup.exe (NSIS)
npm run desktop:installer

# Executa verificação E2E em diretório limpo com PATH mínimo do Windows
npm run desktop:verify

# Diagnóstico de dependências no ambiente de desenvolvimento
npm run desktop:diagnose
```

Detalhes completos de arquitetura, empacotamento e assinatura de comandos estão em [docs/DESKTOP_INSTALL_AND_BUILD.md](docs/DESKTOP_INSTALL_AND_BUILD.md).

---

## Arquitetura em 4 Camadas Independentes

1. **`Phanes Core` (`src/core/`)**
   - Persistência atômica multi-processo (`workspace/db/studio-state.json` no modo repositório ou `%LOCALAPPDATA%\CreativeStudio` no modo Desktop, usando `atomicWriteFileSync`/`atomicWriteJsonSync` com `.bak`) com sincronização automática entre processos `stdio` e `HTTP` e limpeza automática no startup de jobs órfãos (`running`/`queued` marcados como `'interrupted'`).
   - Múltiplos workspaces e projetos.
   - **Organização (`organizer.js`, `script-takes.js`)**: quadro kanban com prazos e agenda, roteiros em pastas com histórico de versões e o casamento roteiro × gravação (tomadas, falas que faltam, corte bruto).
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

2. **`Phanes Web` (`web/editor/`, `frontend/editor/`)**
   - Uma interface só, servida em `/editor` (a raiz `/` redireciona para ela): **Projetos**, **Quadro**, **Roteiros**, **Publicação**, **Agente**, **Modelos**, **Armazenamento** e **Sistema**, mais o editor de cada projeto. Módulos ES em `web/editor/js/` e ilhas React compiladas de `frontend/editor/` para `web/editor/app/` (`npm run ui:build`).
   - **Organização (`organizer.js`)**: quadro kanban com visão de **Calendário**, e roteiros de texto em pastas com briefing, histórico de versões e teleprompter. Tudo gravado pelo programa em `organizer/` no armazenamento local — sem dados de exemplo no código — e exposto aos agentes pelo MCP (`kanban_board`, `script_documents`). Veja [Organização: Quadro, Calendário e Roteiros](#organização-quadro-calendário-e-roteiros).
   - **Estação de Edição NLE (`Editor NLE & MCP`)**: ações rápidas de projeto (Novo, Fixar/Desafixar, Renomear `PATCH /api/projects/:id`, Duplicar, Arquivar e Excluir com backup), cabeçalho de diagnóstico completo (`FFmpeg`, `NVENC`, filtros `drawtext`/`subtitles`, `Faster-Whisper`, `HyperFrames` e transportes MCP `HTTP`/`stdio`), biblioteca de mídia com upload e análise com 1 clique, monitor de vídeo sincronizado, inspetor e **Timeline Multicamadas interativa**.
   - **Editor de Vídeo Dedicado (`/editor`)**: Gerenciador de Projetos com fixados, busca, ordenação, miniaturas e badges de integridade, modais de histórico/snapshots, reconexão de mídias ausentes, importação/exportação `.zip` e gerenciamento de armazenamento; no canvas/timeline, edição direta de vértices de máscara poligonal, curva de speed ramp interativa arrastável, copiar/colar keyframes (`Ctrl+Alt+C`/`Ctrl+Alt+V`), zoom do canvas, aba Motion 2D/3D na biblioteca, autosave com flush automático, sincronização em conflito de revisão (`409`) e restauração de snapshots no inspetor.
   - **Painel de Conexões & Operações MCP**: exibe os snippets prontos para conectar qualquer cliente MCP (`stdio` e `Streamable HTTP`), catálogo das 153 tools, histórico de auditoria em tempo real e aprovações humanas pendentes.

3. **`Phanes MCP Server` (`src/mcp/`)**
   - Implementado com `@modelcontextprotocol/sdk`:
     - **153 Tools** (Workspaces/Projetos, Organização do usuário (quadro e roteiros), Portabilidade/Snapshots/Integridade, Mídia/Inteligência/Relink, Armazenamento, Plano Criativo/Produção, Timeline/Revisões, Motion 2D/3D, Áudio/Mixagem, Render/Revisão, Publicação e Acabamento).
     - **Resources (`studio://...`)** para leitura direta de projetos, timelines, revisões, relatórios de QA e capacidades.
     - **Prompts MCP reutilizáveis** (`autonomous-video-production`, `youtube-narrative-edit`, `cinematic-trailer-cut`, `contextual-selection-edit`).

4. **`Phanes Integrations` (`src/integrations/`)**
   - Adaptadores desacoplados para `FFmpeg`/`FFprobe`, `HyperFrames`, OpenTimelineIO (`otio-adapter.js`) e pacotes de publicação (`publish-adapter.js`).

---

## Organização: Quadro, Calendário e Roteiros

A parte de organização pessoal usa as **mesmas operações** na tela e no MCP (`POST /api/organizer` chama `kanban_board` e `script_documents`), então o que o agente muda aparece na interface em poucos segundos, com um aviso de quem mudou.

### Quadro (`#/board`)
- Colunas e cartões livres (título, anotações, etiquetas, prazo, lista de tarefas, roteiro e vídeo ligados). Arrastar com o ponteiro funciona igual no navegador e na janela do app; `Alt + setas` move pelo teclado.
- **Etapa final:** uma coluna pode ser marcada como etapa final (menu da coluna). Cartões nela contam como concluídos: prazo passado deixa de ser "atrasado".
- **Calendário:** a mesma lista de cartões no dia do prazo. Arrastar para outro dia remarca; parar sobre as setas troca o mês sem soltar; soltar em "Sem data" tira o prazo; `+` ou duplo clique no dia cria um cartão já com a data; `Alt + setas` muda o dia (±1) ou a semana (±7). Busca e filtros por etiqueta valem nas duas visões.
- **MCP `kanban_board`:** `get`, `agenda` (cartões por período, atrasados e sem data — "o que tenho para esta semana?"), `add-card`, `update-card`, `move-card`, `archive-card`, `delete-card`, `add-column`, `rename-column`, `update-column` (`done`), `move-column`, `delete-column`.

### Roteiros (`#/scripts`)
- Texto simples com salvamento automático: `# Título` abre uma seção e `[marcação]` indica cena/corte que não é falada. O tempo de fala (≈150 palavras/min) aparece por roteiro e por seção, contra a meta de duração.
- **Pastas** (uma série, um canal, um cliente) com **briefing** e meta padrão que o agente recebe ao ler um roteiro da pasta; fixar, mover, importar `.md`/`.txt` (arquivo ou arrastando), lixeira com restauração.
- **Histórico:** toda troca de texto guarda a versão anterior (inclusive quando um agente edita); dá para comparar e restaurar. Edições simultâneas viram conflito visível, nunca sobrescrita silenciosa.
- **Teleprompter** com velocidade e espelhamento, e **Criar vídeo**: abre um projeto ligado ao roteiro, com um marcador de capítulo por seção no tempo estimado de fala.
- **MCP `script_documents`:** `list`, `get`, `create`, `update`, `append`, `delete`, `restore`, pastas (`folders`, `create-folder`, `update-folder`, `delete-folder`), histórico (`versions`, `version`, `restore-version`), `start-video`, `takes` e `rough-cut`.

### Corte pelo roteiro
Para quem grava a si mesmo lendo o roteiro (errando, repetindo, improvisando). `src/core/script-takes.js` casa a transcrição local das gravações com o texto, fala por fala:
- todas as **tomadas** de cada fala com nota 0–1, a escolhida (`prefer: "last"` = a última boa; `"best"` = a de maior nota), o que **falta gravar**, o que ficou **incompleto** e o que foi dito **fora do roteiro**;
- tolerante ao que o reconhecimento de fala faz de verdade: palavras coladas ou partidas, números por extenso × dígitos (pt/en, 0–9999), pequenas trocas de letra;
- `rough-cut` monta a timeline na ordem do texto (um clipe por trecho, corte no silêncio, marcador de capítulo por seção; áudio puro vai para `a1`), com `dryRun` para só ver o plano.

No editor, a aba **Roteiro** da biblioteca mostra o roteiro ligado ao vídeo, quantas falas já foram gravadas, as tomadas de cada uma (clique insere a tomada na agulha) e o botão **Montar corte** (um `Ctrl+Z` desfaz). Tudo roda no computador: sem créditos, sem minutos contados e sem nuvem.

Verificação: `npm run organizer:verify` (15 verificações) e `npm run script-takes:verify` (13 verificações), em armazenamento temporário.

Limites conhecidos: o corte pelo roteiro foi provado com fala sintetizada e Whisper `small`, não com uma gravação humana longa; números por extenso só em português e inglês.

---

## Publicação: contas, agendamento, Calendário e Desempenho

A página **Publicação** (`#/publish`) liga a conta do usuário às redes, envia o vídeo exportado, na hora ou com data marcada, e mostra como os vídeos foram (aba **Desempenho**). Não há provedor pago nem serviço intermediário: o programa fala direto com a API da rede, com as credenciais do próprio usuário, e tudo fica neste computador.

### Como funciona
- **Contas.** No YouTube o programa envia pela API (YouTube Data API v3) e lê os números pela YouTube Analytics API. O usuário cria o próprio cliente OAuth no Google Cloud (tipo "App para computador") e cola o **Client ID** e a **chave do cliente** no diálogo **Conectar**; a autorização acontece no navegador do sistema (retorno em `127.0.0.1` + PKCE). Duas permissões são opcionais e vêm marcadas: gerenciar (`youtube.force-ssl`: legendas, playlists, mudar ou cancelar a data) e métricas (`yt-analytics.readonly`, só leitura). O "?" do diálogo traz os passos. Nenhuma credencial vem no repositório.
- **Padrões do canal.** Rodapé da descrição, tags fixas, categoria, visibilidade, horário habitual, playlists e legendas por conta; entram em toda publicação nova, inclusive nas propostas do agente.
- **Cofre local.** Tokens, chave do cliente e a sessão de envio em andamento ficam em arquivos cifrados (AES-256-GCM) com a chave mestra protegida pelo Windows (DPAPI, usuário atual), em `secrets/publishing` na pasta de dados do programa — fora dos projetos, dos pacotes `.zip`, dos logs e das respostas do MCP. **Desconectar** revoga o acesso na rede e apaga os tokens; **Esquecer** (no diálogo Conectar, sem conta ligada) apaga também o Client ID e a chave.
- **Publicar.** O diálogo **Publicar** abre pela página, pelo menu do projeto, pela janela de exportação ou pelo cartão do quadro. Ele já traz a exportação mais recente, o título do projeto e a data do cartão como sugestão; valida os limites da rede (título, descrição, tags, tamanho) antes de enviar. O botão principal diz exatamente o que vai acontecer ("Agendar para 23 de nov, 18:00", "Enviar como não listado").
- **O que vai junto.** **Legendas**: as da timeline (ou, sem elas, a transcrição) viram uma faixa SRT enviada depois do vídeo, no idioma escolhido, ou um arquivo SRT do usuário. **Playlists**: o vídeo entra nas escolhidas. **Checagem**: a mesma inspeção técnica do `qa_analyze_export` (tela preta, áudio ausente, silêncio, volume, pico) roda sobre o arquivo e o resultado fica guardado na publicação; avisa, não bloqueia.
- **Agendar.** Com data, o vídeo sobe **privado** com `publishAt` e a própria rede publica na hora marcada (o computador não precisa estar ligado). Dá para mudar a data ou cancelar o agendamento daqui (o vídeo fica privado, nada é apagado) quando a conta foi conectada com a permissão de gerenciar.
- **Envio retomável.** O upload vai em blocos; queda de rede, programa fechado ou cota esgotada não perdem o que já subiu — "Retomar" continua do ponto em que parou. Os erros dizem o motivo e o que fazer (cota diária e hora em que zera, limite do canal, conexão expirada, título recusado pela rede).
- **Estados:** rascunho, aguardando aprovação, pronta (assistida), enviando, agendada, publicada, falhou, cancelada.
- **Calendário.** Cada publicação com data aparece no Calendário do Quadro, junto do cartão ligado a ela; o cartão ganha a seção **Publicação** e, quando o vídeo vai ao ar, passa sozinho para a etapa final (preferência **Cartão acompanha a publicação**).
- **Avisos.** Quando o agente propõe ou algo muda numa publicação, a barra lateral acende um ponto e aparece um aviso na tela; no aplicativo, com a janela em segundo plano, um aviso do Windows (área de notificação, `Shell_NotifyIconW`, sem dependência nova) traz a janela de volta ao clicar. Desliga em **Avisos do Windows**.
- **Desempenho.** Visualizações, tempo assistido, inscritos e média assistida em 7, 28, 90 ou 365 dias, cada um contra o período anterior; gráfico diário com cursor, teclado e vista em tabela; vídeos mais vistos e fontes de tráfego. Cada vídeo abre com os números dele e a curva de **retenção** (quedas e trechos revistos marcados, comparação com vídeos de duração parecida). Os números são guardados em cache local e atualizados sob pedido.
- **Retenção na timeline.** No editor do projeto publicado, a faixa **Retenção** acima das trilhas desenha a curva no tempo do vídeo; o cursor mostra a porcentagem, se o trecho está acima ou abaixo do típico e o que se fala ali (palavras da transcrição ou legendas); clicar leva o cursor até o ponto. Se a timeline mudou depois do envio, um aviso diz que a curva é da versão publicada.
- **Modo assistido (Instagram, TikTok, ou YouTube sem conta).** O programa prepara a legenda e as hashtags para copiar, abre a página de envio da rede e o usuário posta; depois marca como publicada (com o link, se quiser).

### Aprovação humana
Um agente **prepara e propõe**; quem envia é o usuário. A ferramenta MCP `publishing` não tem ação de aprovar, conectar, desconectar ou marcar como publicada, e tudo que um agente cria ou altera fica "aguardando aprovação" — a barra lateral acende um ponto e a página mostra **Revisar**. A aprovação vale para o conteúdo que estava na tela (impressão digital da publicação): se algo mudar por fora, ela é recusada e a tela recarrega.

Limite honesto: essa trava vale para o MCP. A API HTTP local (`/api/publishing`) é a da própria interface e só valida origem e host; um programa local que a chame diretamente passa como o usuário.

### MCP `publishing`
`accounts` (redes e contas, sem credenciais, com os padrões de cada canal), `sources` (exportações prontas), `playlists`, `prepare`, `update` (inclui `playlistIds`, `captions`, `captionLanguage`), `schedule`, `check` (checagem técnica do arquivo), `list`, `status` (`refresh=true` consulta a rede), `cancel` (`confirm=true` para envio em andamento ou vídeo já agendado), `performance` (números do canal ou de um vídeo no período) e `retention` (curva real em segundos do vídeo, maiores quedas, trechos revistos e o que se fala em cada ponto — para o agente aprender com o vídeo anterior antes de editar o próximo). `publish_prepare_package` continua gerando o pacote de metadados do projeto e `kanban_board` `agenda` inclui as publicações do período.

### Outras redes
`src/core/publishing.js` cuida de estado, aprovação, cofre e Calendário; cada rede é um provedor com a mesma interface (`publishing-youtube.js` pela API, `publishing-assisted.js` para as assistidas). Uma rede nova entra como mais um provedor, sem mexer na interface.

### Verificação e limites
`npm run publishing:verify` roda 34 verificações contra um servidor falso do Google em armazenamento temporário (OAuth com PKCE, envio em blocos com queda e retomada, agendamento, cota, aprovação, modo assistido, cancelamento, desconexão, legendas, playlists, padrões do canal, checagem, métricas do canal e do vídeo, retenção ligada à timeline, API de métricas desligada e ausência de segredos em respostas, estado e logs). A interface foi conferida no executável em perfil isolado, contra o mesmo servidor falso.

**Não foi testado com conta real.** Dependem do usuário e do Google: o projeto no Google Cloud com a YouTube Data API v3 e a YouTube Analytics API ativadas, a tela de consentimento e o cliente OAuth; em modo "Teste" a autorização expira em 7 dias; a cota diária de envios e a auditoria da API para vídeos públicos de projetos não verificados precisam ser conferidas na conta de verdade. Instagram e TikTok ficam no modo assistido (as APIs de publicação deles exigem aprovação do aplicativo pela rede).

---

## Acabamento: áudio, edição pelo texto, miniaturas, cortes verticais e exportação

Quatro ferramentas MCP (`audio_treatment`, `transcript_edit`, `thumbnail_studio`, `vertical_cuts`) e as telas que as usam. A interface chama as mesmas ferramentas por `POST /api/finishing`, então o que um agente faz aparece na tela. Tudo é local, e nada é publicado sem aprovação. Os detalhes, as medidas e os limites estão em [docs/CREATIVE_STUDIO_FINISHING.md](docs/CREATIVE_STUDIO_FINISHING.md).

- **Tratamento de áudio** (Inspetor › **Tratamento**). Primeiro, a medida da gravação: fundo, fala, margem, zumbido e saturação. Depois vem a **Limpeza**: redução de ruído pelo perfil medido, fundo entre frases, zumbido 50/60 Hz, estalos e saturação. Por fim, a **Voz**: Auto, Natural, Podcast, Locução, Celular e ajuste fino. O ajuste vale para a gravação inteira ou só para o clipe, e **A/B** compara com o original. A limpeza vira um arquivo derivado em cache, alinhado amostra a amostra, que o preview e a exportação tocam igual. Ela não remove reverberação.
- **Edição pelo texto** (Biblioteca › **Transcrição**). O texto é o que a timeline toca. Selecione palavras e aperte `Delete`: o corte vale para todas as faixas, com ripple e as bordas ajustadas à fala, e um `Ctrl+Z` desfaz. Hesitações ficam marcadas e saem num clique, e a busca anda pelo texto.
- **Miniaturas** (**Publicar** › Miniatura › **Criar**). O agente, ou o próprio diálogo, compõe 2–3 candidatas 1280×720 com quadros do vídeo e o kit gráfico do projeto, em layouts distintos: lado a lado, quadro cheio e recorte. A pessoa escolhe no diálogo. `frames` devolve uma folha de contato para o agente olhar antes de escolher os tempos.
- **Cortes verticais** (Editor › **Cortes**, ou menu do projeto › **Cortes verticais…**). O diálogo propõe trechos que fecham sozinhos, com gancho e pontuação declarada; os curtos, médios e longos ficam em abas. Cada corte vira um projeto 9:16 com a mídia por hardlink e a câmera que segue o rosto em keyframes suaves, com detector a 4 amostras/s. O corte ganha legendas verticais e um cartão com data no **Calendário**, e a série continua depois do último corte agendado.
- **Exportação mais rápida.** Exportações com trabalho suficiente se dividem em até 3 trechos paralelos, em processos próprios. O áudio sai à parte e tudo é juntado sem recodificar. Se o caminho paralelo falhar, a exportação refaz em sequência. Num corte vertical, o FFmpeg recorta só a janela da mídia que aparece na tela e já a entrega no tamanho final, e o compositor a copia sem reamostrar. Num Ryzen 5 5600X com NVENC, um corte 9:16 de 31,7 s caiu de 39,9 s para 18,1 s em sequência e de 22,7 s para 15–17 s em trechos; um 16:9 1080p de 30 s caiu de 17,0 s para 14,1 s. Exportações curtas continuam em sequência. `CREATIVE_STUDIO_EXPORT_WORKERS=1` desliga a divisão e `CREATIVE_STUDIO_EXPORT_REGION=0`, a janela.

Verificação: `npm run finishing:verify` (48 verificações, em armazenamento temporário). A interface foi conferida no executável em perfil isolado.

## Onda 1: keyframes, cor, estabilização, fala, gancho, A/B e receitas

- **Keyframes profissionais** (Inspetor › Keyframes e Movimento; MCP `timeline_set_motion`): editor de curva com famílias, spring, steps e Bézier com antecipação; motion blur por obturador; caminho suave por x/y com orientação.
- **Cor** (Inspetor › **Look**; MCP `color_grade`): LUT `.cube` com intensidade, looks iniciais originais, importar o seu e igualar a cor a outro clipe — igual no preview (WebGL) e na exportação.
- **Estabilização** (Inspetor › **Estabilização**; MCP `stabilize`): mede a tremida, gera o derivado vid.stab (tripé ou suave) e o preview passa a tocá-lo.
- **Ênfase e gancho** (MCP `retention` `emphasis`/`hook`): onde a fala pesa, para decidir punch-ins, e quais frases abrem o vídeo frio, com o histórico das aberturas publicadas.
- **Teste A/B** (**Publicar** › Teste A/B; MCP `publishing` `variants`/`test-*`): até 3 versões de título + miniatura para o "Testar e comparar" do YouTube; a vencedora vira preferência editorial proposta.
- **Receitas** (barra superior › **Receitas**; MCP `recipes`): os passos de um projeto viram receita reaproveitável em outro.

Detalhes e o que ainda não foi verificado: [docs/PHANES_WAVE1.md](docs/PHANES_WAVE1.md).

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

Um cliente MCP externo pode levar gravações brutas até um vídeo exportado: analisar, planejar, montar a timeline, revisar (com teto de ciclos imposto pelo servidor via `REVIEW_CYCLE_LIMIT_REACHED`) e exportar. Na inicialização do servidor, jobs de render órfãos de execuções anteriores são marcados automaticamente como `interrupted` para retomada limpa. O Phanes fornece dados, ferramentas e execução; as decisões editoriais ficam no cliente. Não há modelo de IA interno nem execução de CLIs de agentes.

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
- [Acabamento: áudio, edição pelo texto, miniaturas, cortes verticais e exportação](docs/CREATIVE_STUDIO_FINISHING.md)
- [Onda 1: keyframes, cor, estabilização, fala, gancho, A/B e receitas](docs/PHANES_WAVE1.md)
- [Editor de Vídeo — recursos, arquitetura e limitações](EDITOR_DE_VIDEO.md)
- [Instruções de Uso e Conexão de Clientes MCP](file:///e:/Vscode/Creative-Studio/INSTRUCOES.md)
- [Arquitetura Detalhada e Contratos MCP](file:///e:/Vscode/Creative-Studio/ARQUITETURA_E_PROXIMOS_PASSOS.md)
