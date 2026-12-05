# Phanes — Biblioteca unificada, paridade MCP/editor e distribuição (15/11/2026)

Complementa [CREATIVE_STUDIO_PROFESSIONAL_CAPABILITIES.md](../historico/CREATIVE_STUDIO_PROFESSIONAL_CAPABILITIES.md) (§11). Aqui está o contrato da biblioteca, o caminho de cada recurso até o app instalado e o que a interface manual e o agente compartilham.

## 1. Diagnóstico: por que os recursos não apareciam no app instalado

Caminho mapeado de cada recurso: fonte → catálogo → core → MCP/REST → UI → timeline → preview → export → instalador.

| Ponto | Achado | Efeito |
|---|---|---|
| **Instalador** | A instalação em `%LOCALAPPDATA%\Programs\Creative Studio` foi gerada em 14/11 21:18, **antes** dos pacotes CC0, do Creative Kit, do render em blocos e da sincronia. O runtime instalado não tinha `src/assets/sound-packs/`. | A aba Sons do app instalado mostrava só os 21 sons sintetizados; o MCP do repositório (dev) via 362. Causa principal da divergência. |
| **Falha silenciosa** | `sound-library.js` carregava os pacotes dentro de `try { … } catch {}`. Sem pacotes, a lista simplesmente encolhia. | Impossível distinguir "biblioteca vazia" de "instalação quebrada". |
| **UI da aba Sons** | Lia `/api/sound-library` uma vez por sessão, sem busca, sem prévia, sem duração/licença visíveis; o texto ainda dizia "sons originais gerados neste computador". | Mesmo com os pacotes presentes, 362 linhas sem organização, sem como ouvir antes de inserir. |
| **Componentes** | Gráficos nativos (14) na aba Gráficos; Herk/HyperFrames (864) na aba Creative via `creative_catalog search`. Sem estado de disponibilidade unificado nem filtro por tipo/estado. | Componentes "existiam" mas não davam para escolher por tipo nem entender por que alguns não podiam ser usados. |
| **Composições do agente** | Apareciam na aba Creative → Projeto, mas o clipe na timeline não tinha propriedades de composição; o render bloqueava a UI com "Processando…". | O editor era um visualizador passivo do trabalho do MCP. |
| **Cache do navegador** | Investigado e descartado: o servidor já envia `cache-control: no-store` para todos os arquivos estáticos. | — |
| **Atualização** | O NSIS apaga `$INSTDIR\runtime` antes de copiar; dados ficam em `%LOCALAPPDATA%\CreativeStudio` (projetos, modelos, cache de sons). `stage-runtime --backend-only` **não** limpava o backend antes de copiar. | Arquivos removidos do código podiam sobreviver num runtime atualizado só no backend. Corrigido. |

Diferenças dev × instalado: todos os caminhos de recursos são relativos a `__dirname` (iguais nos dois); o que muda é só **o que foi empacotado** e o diretório de dados (`workspace/` no dev, `%LOCALAPPDATA%\CreativeStudio\workspace` instalado).

## 2. Fonte única: `src/core/creative/resource-catalog.js`

Não é um catálogo novo — projeta os registros canônicos existentes num contrato comum:

| kind | registro canônico | itens (este build) |
|---|---|---|
| `sound` | `core/sound-library` (sintetizados + `assets/sound-packs/catalog.json`) | 362 (341 CC0 Kenney + 21 sintetizados) |
| `graphic` | `engine/graphics` (`COMPONENTS`, compositor nativo) | 14 |
| `creative-component` | `assets/creative-catalog` + `core/professional-components` | 864 |
| `composition` | composições do projeto (agente ou usuário) | por projeto |
| `font` | `core/fonts` | 6 |
| `look` | `core/style-profiles` (`LOOKS`) | 7 |
| `model` | `core/vision-models`, `core/whisper-model-manager` (opcionais) | 9 |

Contrato por item: `id` estável, `kind`, `category`, `name`, `description`, `tags`, `origin`, `sourceUrl`, `license`, `version`, `availability` + `availabilityLabel` + `reason`, `formats`, `duration`, `dependencies`, `parameters`, `preview`, `restrictions`, `installed`, `resolve` (tool/args que insere ou abre o recurso). Resposta: `items`, `total`, paginação, `facets` (por kind, categoria, disponibilidade) e `health` por kind (contagem e erros de carregamento).

Estados de disponibilidade: `ready` (pronto), `compatible` (compatível, não homologado — exige render + revisão), `experimental`, `missing-dependency` (com o que falta e tamanho, nunca baixado sozinho), `blocked-license`, `unavailable` (com o motivo, ex.: Chromium ausente).

**Paridade por construção.** O MCP chama `creative_catalog action=resources`; o editor chama **a mesma tool** pelo endpoint existente `/api/creative/creative_catalog` (que executa `executeMcpTool` com o cliente `desktop-user`). Não há lista duplicada no frontend.

## 3. Equivalências MCP ↔ editor

| Fluxo | MCP | Editor | Estado compartilhado |
|---|---|---|---|
| Descobrir som | `creative_catalog resources kind=sound` / `sound_library_list` | aba **Sons** (mesma operação) | mesmos 362 ids (verificado) |
| Inserir som | `sound_library_place` | botão **+ Playhead/+ Fundo**, arrastar para faixa de áudio | mesmo objeto de timeline (`addMedia` em faixa SFX/música, `pass: audio`) |
| Inserir gráfico nativo | `graphics_add` | aba **Gráficos** (botão ou arrastar) | clipe `graphic` editável |
| Criar composição | `creative_composition create` | aba **Creative → Biblioteca/Código** | mesmo `spec.json`, `createdBy/updatedBy` |
| Editar parâmetros | `update parametersPatch` | **Propriedades → Composição criativa** (formulário pelo `parameterSchema`) | nova versão com `sourceHash`; o agente lê o novo estado com `get` |
| Render | `render wait=false` + `status` | barra de progresso no painel e no inspetor | o mesmo job (`creative-jobs.json`); o editor adota renders iniciados pelo agente |
| Sincronia | `get/list → syncState`, `resync` | selo + botão **Ressincronizar**; atualiza ao editar a timeline | mesmo `syncState` |
| Versões | `history`/`revert` | **Versões → Restaurar** | mesmo histórico |
| Mídia substituída | `syncState.changed: media`, `mediaChanged`, `needsAnalysis` | selo "conteúdo novo" na mídia, aviso na composição | `media-changes.json` |

## 4. O que continua só no MCP (e por quê)

- Argumentos técnicos sem uso manual direto: `sourceEdits` (troca exata no código — no editor, edita-se o código inteiro em Avançado), `timeOffset`, `segments` de attach (o editor insere um trecho por vez), `sheet` com fps/colunas arbitrários (o editor usa a folha do rascunho), `allowStaleSync` (o editor nunca insere sincronia vencida).
- Planos editoriais (`creative_plan`, `director_*`) e workflows: são do agente; o editor mostra o resultado na timeline.
- Objetos internos de uma composição renderizada **não** são editáveis individualmente: o motor expõe parâmetros e fonte. A interface diz isso; vídeo pré-renderizado não vira componente "editável" de mentira.
- Instalação de modelos opcionais segue pelas telas existentes (Configurações → Transcrição; Profundidade); o catálogo só informa estado, licença e tamanho.

As interfaces são diferentes; o estado de produto é o mesmo.

## 5. Distribuição: o que vai no instalador

| Recurso | No instalador | Tamanho | Observação |
|---|---|---|---|
| 341 sons CC0 (Kenney: Impact, Interface, UI Audio, Music Jingles) + `catalog.json` | sim, padrão | 3,3 MB | aviso de licença de cada pacote preservado; `THIRD_PARTY_NOTICES.md` |
| 21 sons sintetizados | sim (gerados localmente no primeiro uso; cache em `%LOCALAPPDATA%\CreativeStudio`) | — | originais |
| Catálogo do Creative Engine (863 entradas Herk/HyperFrames + componentes próprios = 864 itens) | sim, padrão | — | licença por item; os bloqueados por licença aparecem como `blocked-license` |
| Fontes (6) | sim | — | OFL |
| Modelos de visão (MediaPipe, Apache-2.0) e Whisper (MIT) | **não** | 0,2–16 MB (visão); 75 MB–1,6 GB (Whisper) | `missing-dependency` no catálogo, com tamanho e licença; instalação pelas telas existentes e só com ação do usuário |

**Garantias de build** (`scripts/build/stage-runtime.js`):
- falha se faltar qualquer arquivo listado nos catálogos de sons ou componentes;
- o próprio `node.exe` empacotado carrega `resource-catalog` e falha com erro de carregamento ou menos sons que o esperado;
- contagens e hashes vão para `runtime/manifest.json → resources`.

**Atualização:** o NSIS apaga `$INSTDIR\runtime` e copia o novo. Projetos, modelos e caches ficam em `%LOCALAPPDATA%\CreativeStudio` e são preservados.

**Build deste relatório** (15/11/2026, `stagedAt 2026-11-15T16:30:49Z`):

| Arquivo | SHA-256 |
|---|---|
| `dist/Phanes Setup.exe` (342,2 MB) | `86c42cd8888ed53373719b7f9a5e4c0206e0557b44095cfda378e2d9a493abe0` |
| `build-runtime/Phanes.exe` | `229bc648bf53ef6628089f23eceb94ed8373988b576e34b57b40f7d0b3623031` |
| `build-runtime/creative-studio-mcp.exe` | `d6fe8833008c718796f1dd3086eda5d8c7c5b292708fd811ae5dc9f9e9a92178` |
| `build-runtime/creative-studio-sandbox.exe` | `d59a915b18b5138dfafb7bc296b89f4c6603bc4d14e8a5ec6648d5f6db088d43` |
| `sound-packs/catalog.json` | `239cf92b220cf7273e1fb3067aada2bc64e4b280b0a29e9ef162ff0383f5ea64` |

`manifest.resources.runtimeCatalog` desta build: sound 362, graphic 14, creative-component 864, font 6, look 7, sem erros de carregamento.

## 6. Validação

**Automática:**
- `npm run creative:capabilities` **11/11**:
  - inclui paridade do catálogo (mesmos 362 ids no editor e no MCP);
  - mídia substituída com o mesmo nome;
  - render observável com cancelamento e retomada.
- `npm run creative:verify` **10/10**.
- `npm run check`.
- `node scripts/verify/verify-packaged-creative.js`:
  - o `creative-studio-mcp.exe` empacotado, com armazenamento isolado, vê 362 sons (341 CC0) e 864 componentes, sem erro de carregamento;
  - render, revisão, inserção e exportação/importação de pacote.
- `npm run desktop:verify -- --static-only` **6/6**.

**Na janela real do app** (`build-runtime/Phanes.exe`, os mesmos binários e runtime embutidos no instalador):
- Isolamento:
  - dados em `.qa/desktop-iso/run-*/appdata`, perfil WebView2 próprio;
  - nenhuma instalação, projeto ou atalho do usuário tocado.
- Controle via DevTools Protocol do WebView2: cliques nos botões da interface e leitura do DOM. Capturas em `.qa/desktop-iso/run-1794759471/shots/`.

| # | Passo | Resultado |
|---|---|---|
| 1 | Projeto descartável com fala (tom 1–2 s, transcrição de 3 palavras) e marcador | criado pela API do app |
| 2–3 | Aba Sons | "Todos 362", 341 CC0 + 21 sintetizados, categorias com contagem, vinhetas separadas |
| 4 | Busca "metal heavy" | 10 resultados |
| 5 | Prévia ▶ | `/api/sound-library/<id>/audio` 200 `audio/wav`, forma de onda desenhada, licença "Kenney Impact Sounds 1.0 · CC0" |
| 6 | Inserir com volume 60 % no playhead (2 s) | clipe em `a3` (SFX), `audio.volume 0.6`, selecionado; desfazer/refazer ok |
| 7 | Biblioteca visual | 864 componentes; filtros biblioteca/tipo/estado com contagem; selo e motivo de disponibilidade |
| 8 | Sincronia ao vivo | o som em 2 s caiu dentro da janela da composição → "Sincronia desatualizada (áudio)" sem reabrir; **Ressincronizar** resolveu |
| 9 | Rascunho | progresso real: abrindo sandbox → carregando → determinismo → 44 % quadros 8/18, ETA pela taxa → folha de contato |
| 10 | Render final + revisão | quadros conferidos: título na palavra "linha", cor muda no marcador; aprovado com nota |
| 11 | + Timeline | clipe em `ov1` em 0,5 s, 3 s |
| 12 | Propriedades → Composição criativa | formulário (texto + 3 cores); "Salvar parâmetros" criou a versão 2 e zerou a revisão |
| 13 | Trim de 0,5 s na fala (`commit` da store, o mesmo caminho do trim manual) | inspetor mudou para "Sincronia desatualizada (fala, áudio)" em ~0,1 s, sem reabrir |
| 14 | Ressincronizar → Renderizar e revisar → aprovar → **Atualizar clipe** | progresso por fase e quadros (36/36); clipe trocou para o novo render mantendo início e duração |
| 15 | Fechar e reabrir o projeto | fala aparada (9,5 s), composição atualizada, som CC0 com volume 0,6 preservados |
| 16 | Exportar MP4 (mesma rota `/api/jobs` do botão Exportar; saída na pasta de QA, 0–4 s) | H.264 1280×720 12 fps + AAC, 4,000 s, sha256 `b87985e8…`; quadros: preto antes de 0,5 s, "A linha nasce" com barra pelo tom, cor após o marcador; áudio presente em 2 s (impacto CC0), silêncio em 3 s |
| B | Trocar os bytes de `voice.wav` mantendo nome e tamanho | Áudio: selo "conteúdo novo"; inspetor: "O conteúdo de voice.wav foi substituído… refaça a transcrição/análise"; **Ressincronizar** escondido (o backend recusaria com `ANALYSIS_STALE`) |
| C | Composição de 14 s, render final (4 blocos, 4 em paralelo) → **Cancelar** a 96 % → **Retomar** | cancelado em 0,8 s; retomada em 2,0 s com 4/4 blocos do cache (os três restantes tinham acabado de gravar quando o cancelamento chegou; retomada parcial de 1 bloco medida no teste automático) |

**Defeitos encontrados na validação e corrigidos:**
- texto "nullnullnull" na seção Composição criativa do inspetor;
- modal de revisão não fechava após aprovar;
- inspetor não refletia aprovação/resync feitos no painel (agora escuta `creative-changed`);
- aviso de mídia substituída mandava ressincronizar quando o backend exige reanálise;
- selo "conteúdo novo" ausente na aba Áudio;
- cancelamento descrito como "bloco falhou";
- descrições longas na aba Sons (limitadas a 2 linhas);
- `verify-packaged-creative.js` colidia com o pacote de uma execução anterior (agora usa um armazenamento por execução).

O instalador foi regenerado depois dessas correções. Os arquivos do runtime embutido foram conferidos byte a byte contra o repositório, e uma última abertura isolada do executável final confirmou a aba Sons com 362 itens.

## 7. Limitações desta validação

- **O instalador não foi executado.** A instalação silenciosa sobrescreveria o registro HKCU e os atalhos da instalação real do usuário em `%LOCALAPPDATA%\Programs\Creative Studio`.
  - Foi testado o mesmo runtime e os mesmos binários que o instalador embute: hashes acima; o NSIS só copia `build-runtime/`.
  - O fluxo de atualização sobre a instalação existente não foi exercitado nesta tarefa.
  - **Não há homologação de instalação.**
- **Sem cliques nativos de mouse/arrasto.** Os botões foram acionados por `click()` no DOM via DevTools Protocol. Exceções:
  - o arrastar-e-soltar da aba Sons para a timeline não foi exercitado na janela (verificado só no servidor de desenvolvimento, pela mesma função `place`);
  - o trim foi feito pela `commit` da store, não pelo arrasto da borda do clipe.
- **Fixtures, não análise real.** A transcrição e o registro de análise da fala foram escritos como fixture; o Whisper não rodou.
- **Fora de escopo, notado:** num projeto de 12 fps, o seletor "Quadros/s" do inspetor de projeto mostra 23.976 (não há opção 12). Não foi alterado.
