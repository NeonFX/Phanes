# Phanes — Capacidades profissionais de edição (15/11/2026)

**Escopo.** Evoluir o Phanes para que agentes editem gravações reais de 5–15 min com qualidade profissional e pouca intervenção manual. A referência `references/benchmark-editing.mp4` (15:27, 1920×1080, 23,976 fps) foi estudada como **mapa de capacidades**, não como algo a copiar: nenhum asset, cena, texto ou identidade dela entrou no repositório.

**Método.** Estudo da referência (folhas de quadros a cada 15 s, sequências de 2 s a 10 fps em 5 trechos, detecção de cena, loudness) → leitura do código e da exposição via MCP/UI → priorização das lacunas → implementação no Creative Engine, no MCP, na biblioteca sonora e no editor → testes focados. Evidência local em `.qa/capabilities/` (ignorado pelo git). Complementa o mapa editorial em [CREATIVE_STUDIO_BENCHMARK_EDITING.md](../sistemas/CREATIVE_STUDIO_BENCHMARK_EDITING.md).

---

## 1. Capacidades identificadas na referência

Medições objetivas: ~107 cortes duros detectados (`scene_score` > 0,4; 214 linhas de saída do detector), loudness integrado −18,3 LUFS. A edição é **apresentador estável + inserções roteirizadas**; o ritmo vem da informação, não de efeitos constantes.

| Janela | O que acontece | Capacidade técnica | Decisão criativa | Execução profissional |
|---|---|---|---|---|
| 00:00–00:15 | Hook: número grande, apresentador, mapa de tópicos | Texto sobre vídeo, cortes com punch-in | Promessa + mapa do vídeo nos primeiros segundos | Tipografia de alto contraste, segura no quadro |
| ~00:15 | Flash vermelho de transição; palavras entram com **blur + subida** sobre o apresentador | Transição flash; reveal por palavra sincronizado à fala | Palavra-chave aparece quando é dita | Blur curto (~0,3 s), sem cobrir o rosto |
| 02:08 | Grade de cartões em **perspectiva 3D** com deriva de câmera | Câmera 3D, profundidade, deriva contínua | Mostrar volume ("muitos anúncios") | Movimento lento, sem parar entre ideias |
| 02:24–03:02 | Interface de métricas → headline construída → trecho alterado **circulado em vermelho** → esquema de pessoas | Persistência de objetos entre etapas, máscara/círculo desenhado, foco de câmera numa região | Uma explicação em 4–5 etapas visuais | O mesmo objeto evolui em vez de trocar de cartão |
| 06:24–06:35 | Timeline neon: nós e rótulos se acendem ao longo de segundos | Traçado progressivo, eventos alinhados à fala | Revelar na velocidade da explicação | Brilho controlado, hierarquia estável |
| 07:45–09:15 | Diagramas de segmentação com **conectores** que crescem; campanha → público → CPA | Grafo com conectores animados, composição em múltiplas etapas | Causalidade explícita | Conectores e blocos com ritmo consistente |
| 09:45–10:45 | Comparações de textos, três cartões lado a lado | Layout comparativo, destaque de diferença | Argumentação visual | Alinhamento e espaçamento disciplinados |
| 11:46–12:26 | Mini-história de retargeting (~40 s) contínua | Mundo persistente + câmera que percorre etapas | Uma metáfora sustentada | Continuidade entre planos, sem "reset" visual |
| 12:32–12:45 | Cérebro com ramos/perguntas revelados um a um | Layout em grafo, revelação escalonada | Pergunta → ramificação | Ramos com easing e espera legível |
| 13:45–13:58 | Lista financeira cinética em perspectiva | Texto 3D/perspectiva, lista sequencial | Texto como interface de raciocínio | Itens anteriores permanecem como contexto |
| 14:30–14:45 | Ampulheta como metáfora de tempo | Ilustração animada simples | Metáfora econômica | Uma ideia por quadro |
| 14:47–15:27 | Encerramento longo com apresentador quase contínuo | — | Não forçar cortes | Respeitar a fala |

Recorrentes: jump cuts com **punch-in** alternado, **whip com blur** entre seções, efeitos curtos de UI (cliques, pops, impactos) sincronizados com entradas visuais.

**Famílias de capacidade:** (a) câmera e foco (punch-in, whip, foco em região, deriva 3D); (b) objetos persistentes que se transformam; (c) sincronia com palavra/evento; (d) traçados, conectores e diagramas progressivos; (e) tipografia por palavra (blur/subida/contagem); (f) profundidade/perspectiva; (g) som de UI e impacto alinhado ao visual; (h) ritmo editorial (cortes, respiro, fechamento contínuo).

## 2. Limitações encontradas

A edição tradicional já é madura: transições (dissolve, slides, wipes, zoom, whip, blur-dissolve, flash), `applyCameraMove` (push-in, pull-out, punch-in, focus, pan, ken-burns, drift), J/L cuts, máscaras, keyframes (posição, escala, rotação, opacidade, volume, máscara, profundidade, tilt), speed ramps, chroma key, blend, cor, texto cinético (highlight, reveal, pop, karaoke) e 14 componentes gráficos. As lacunas reais ficaram no **Creative Engine** e no seu uso por agentes:

1. **Render lento e frágil.** "A linha" levou ~16 min para 40 s; um único worker por render, sem retomada. Uma falha no quadro 900 perdia tudo; "write EOF"/"Target closed" não diziam o quadro nem a causa provável.
2. **Sem modo rascunho.** Revisar movimento exigia o render final.
3. **Sem sincronia nativa.** Para animar no tempo da fala, o agente copiava timestamps do Whisper à mão para `parameters`; ao mudar um corte, tudo dessincronizava em silêncio.
4. **Sem relógio de mundo.** Fatiar uma cena longa em planos (padrão que deu continuidade a "A linha") exigia reimplementar o tempo global em cada composição.
5. **Edição só por reescrita.** `update` exigia reenviar o HTML inteiro (dezenas de KB) para trocar uma cor ou um texto; não havia histórico nem reversão.
6. **Uma composição = um clipe.** Intercalar a mesma animação com o apresentador exigia operações manuais de timeline.
7. **Revisão de movimento pobre.** O render devolvia 3 quadros; não havia folha de contato de um intervalo.
8. **Mecanismos de motion reimplementados a cada composição.** Easing, bezier, mola, trilhas de keyframes, câmera 2D/3D, reveal por palavra e traçados parciais não existiam como biblioteca do sandbox (apenas o `stage-kit` 3D).
9. **Biblioteca sonora só sintetizada** (21 sons), sem a variedade de UI/impacto que a referência usa.
10. **Armadilha do SwiftShader** (descoberta em "A linha" e confirmada aqui): `ctx.filter` em canvas acelerado pode repetir a camada filtrada do quadro anterior.

## 3. Funcionalidades implementadas ou melhoradas

### 3.1 Render em blocos, paralelo e retomável (`src/core/creative/creative-engine.js`)
- Renders longos são divididos em **blocos de 4 s**, cada um em **sandbox novo** (memória do Job zerada a cada bloco), com cache e evidência próprios.
- Blocos já renderizados são **reaproveitados**: uma falha ou cancelamento retoma do ponto onde parou, e a mensagem de erro diz o bloco e o intervalo.
- **Faixas paralelas** (`parallel` 1–4). O padrão vem dos núcleos e da RAM (`min(4, núcleos/3, RAM/2,5 GiB)`), porque cada Job tem 50% de CPU e 1,5 GiB.
- Os blocos são concatenados **sem recodificar** (`-c copy`; VP9 sem perdas e alpha preservados). A contagem de quadros é conferida.
- O resultado é determinístico só se todos os blocos forem.
- Divide em blocos só quando compensa: com faixas paralelas, em renders acima de 20 s ou com `chunked: true`. Cada bloco custa ~2–3 s fixos (ver §7).
- `job.progress` informa `{ chunks, done, cached, parallel }`.

### 3.2 Rascunho e diagnóstico (`creative-render-worker.js`)
- `quality: "draft"`: metade da largura (via `deviceScaleFactor`, sem reamostrar) e metade do FPS.
  - Tem chave de cache própria e **não pode ser aprovado** (`review` recusa).
- `timing` por fase em todo resultado e em toda falha: `launchMs`, `loadMs`, `seekMs`, `captureMs`, `resizeMs`, `encodeWaitMs`, `msPerFrame`.
  - No render em blocos também vêm `workerMs` (soma dos blocos) e `wallMs` (tempo real).
- Encoder que morre agora diz **em que quadro** e a causa provável ("likely memory limit"), em vez de "write EOF".

### 3.3 Sincronia e contexto (`sync`, `timeOffset`)
- `sync: { timelineStart }` lê a **timeline canônica depois dos cortes** (`reviewEvidence.editedWords`). `sync: { mediaName, mediaStart }` lê a gravação crua.
- Preenche `window.__creativeContext` em **tempo local**: `words`, `markers` e `envelope`, que é o RMS por quadro com curva perceptual, em base64.
- `timeOffset` cria um **relógio de mundo** comum a várias composições (o padrão de "A linha", agora nativo).
- O contexto entra no `sourceHash`. Mudar o corte e reaplicar `sync` invalida a revisão, que é o comportamento correto. Limite de 160 KiB.
- Duração máxima por composição passou de 60 s (anterior) para 120 s, viável com os blocos.
- **Sincronia desatualizada é detectada, não presumida.** O contexto guarda o pedido de `sync` e uma impressão digital dos trechos audíveis.
  - `syncState` compara a timeline atual com o que foi gravado: `words`, `markers`, `audio` (cortes, trims, velocidade) e `anchor`.
  - A âncora acompanha o clipe anexado: se um corte anterior desloca a composição, o início sincronizado segue o clipe, mantendo o deslocamento registrado no `attach`.
  - Edições alheias (cor, settings, outras faixas) mudam a revisão da timeline mas **não** marcam a composição como desatualizada.
  - Com a sincronia desatualizada, `attach`/`refresh` são recusados (`SYNC_STALE`) até `resync`; `allowStaleSync: true` mantém o tempo antigo de propósito. `review` aprova, mas devolve `syncWarning`.
  - `resync` reaplica o `sync` gravado ao estado atual numa nova versão (revisão exigida de novo). Fluxo: `resync → render → review → refresh`.

### 3.4 Creative Kit (`src/assets/creative-runtime/creative-kit.js`, `import … from 'creative/kit'`)
Mecanismos, não templates. São funções puras de `t`, sem estado entre quadros, sem rede:
- **tempo**: `seg`, `win`, `ease.*`, `bezier(x1,y1,x2,y2)` (curvas CSS arbitrárias), `spring` (analítica), `track(keys, t)` (números ou vetores, easing por trecho), `speed`, `rng(seed)`;
- **sincronia**: `cue('texto', {nth, edge, after})` devolve o instante em que a fala diz algo; também `wordIndexAt`, `env(t)`, `marker('rótulo')`, `worldTime(t)` e `wordsFromSpeech`;
- **câmera**: 2D (`focusRect`, `applyCamera`, `cameraCSS`, `mixCamera` com zoom logarítmico, `cameraTrack`, `motionBlur(px/s)`) e 3D pinhole (`camera3d`, `project`);
- **tipografia**: `revealWords` (Canvas: blur + subida + opacidade por palavra) e `splitWords`/`animateWords` (DOM);
- **traçados**: `strokePartial`, `cubicPoints` e `drawSvgPath` (conectores, setas e sublinhados que crescem); `countUp`;
- `canvas2d()`: contexto em CPU com `reset()` por quadro, para evitar a armadilha do SwiftShader (§2.10).

### 3.5 Edição pós-composição, sem reconstruir
- `update` aceita `parametersPatch` (merge profundo; `null` remove; arrays substituem) e `sourceEdits: [{ find, replace, all }]`.
  - O trecho precisa existir; se for ambíguo, a edição é recusada até ter mais contexto ou `all: true`.
  - Máximo de 50 edições.
- Toda atualização guarda a versão anterior (spec + fonte). `history` lista as versões; `revert(toHash)` restaura com controle de concorrência (`expectedHash`) e exige nova revisão.
- `attach` aceita `inPoint`/`duration` ou `segments` (até 40) para **intercalar** a mesma composição revisada com o apresentador, numa única transação da timeline canônica.

### 3.6 Revisão multimodal por trechos
- `sheet` gera uma **folha de contato** de qualquer intervalo de um render final ou rascunho (`sheetFps`, `cols`, `start`/`end`). Fica em cache e volta como imagem para o agente via MCP.

### 3.7 Biblioteca sonora com pacotes CC0
- **341 sons CC0** da Kenney (4,2 MB): 105 impactos, 85 vinhetas curtas, 68 cliques, 30 pops, 18 toques, 12 UI, 9 ticks, 9 glitches, 5 chimes.
  - Vendorizados por `scripts/vendor/vendor-sound-packs.js`, que **exige** `License.txt` com CC0 e registra origem, URL e licença por item.
- `sound-library.js` carrega o catálogo junto aos 21 sons sintetizados (362 no total). Converte OGG → WAV 48 kHz no uso e mede o pico para `syncPeak`.
- `sound_library_list` ganhou filtros `source`, `query` (sem acento), lista de `category`, `maxIntensity` e `limit`.

### 3.8 Editor
No painel Creative → Projeto:
- **Rascunho rápido**: render draft + folha de contato num modal, com tempo e blocos.
- **Versões**: histórico com Restaurar.
- O modal de revisão mostra o tempo do render, os blocos, o cache e os ms/quadro.

## 4. Bibliotecas e sistemas reutilizados

- **Creative Engine existente**: sandbox Chromium opaco + CSP + Job do Windows, verificação de determinismo, cache por `compositionHash`, gate de revisão → attach/refresh pela timeline canônica. Nada foi afrouxado; os blocos rodam **cada um** no mesmo sandbox.
- **Timeline canônica** (`timeline-engine`): `attach` com segmentos usa as operações existentes; não há timeline paralela.
- **`reviewEvidence.editedWords`** e **`mediaIntelligenceService.wordsInRange`**: palavras pós-corte já usadas pela revisão editorial.
- **ffmpeg**: envelope (PCM 8 kHz), concat sem recodificar, tile da folha de contato, conversão dos sons.
- **`@napi-rs/canvas`**: reamostragem existente; `stage-kit` (Three.js) continua para 3D real.
- **Kenney** (CC0 1.0): Interface Sounds, Impact Sounds, UI Audio e Music Jingles, citados em `THIRD_PARTY_NOTICES.md`.
- Herk/HyperFrames/GSAP: nenhum código novo copiado. O kit é original; licenças e isolamento dos vendorizados permanecem como estavam.

## 5. Novos controles MCP e UI

`creative_composition` (MCP e `/api/creative/creative_composition` no editor):

| Ação / campo | Uso |
|---|---|
| `create`/`update` + `sync` | `{ timelineStart }` ou `{ mediaName, mediaStart }`; `words`, `envelope`, `envelopeFps`, `envelopeTrack`, `markers` |
| `timeOffset` | relógio de mundo compartilhado |
| `update` + `parametersPatch` / `sourceEdits` | edição parcial sem reenviar a fonte |
| `history`, `revert` (`toHash`, `expectedHash`) | versões e reversão (escopo `edit`) |
| `list`/`get` → `syncState` | `{ stale, changed: anchor/words/markers/audio, syncedStart, currentStart }` |
| `resync` (`expectedHash`, `force`) | reaplica o sync gravado à timeline atual |
| `attach`/`refresh` + `allowStaleSync` | por padrão recusados com `SYNC_STALE` quando a sincronia está velha |
| `render` + `quality: "draft"`, `parallel`, `chunked` | rascunho; blocos paralelos/retomáveis |
| `sheet` (`evidenceId`, `start`, `end`, `sheetFps`, `cols`) | folha de contato como imagem |
| `attach` + `inPoint`/`duration` ou `segments` | intercalar a composição na timeline |

`sound_library_list`: `source` (`synth`|`pack`), `query`, `category` (lista), `mood`, `maxIntensity`, `limit`.
UI: botões **Rascunho rápido** e **Versões**; tempo e blocos no modal de revisão. Composições sincronizadas mostram **Sincronizada** ou **Sincronia desatualizada**, com o motivo (posição, fala, marcadores, áudio) e o botão **Ressincronizar**.

## 6. Ganhos de qualidade, editabilidade e autonomia

- **Sincronia que sobrevive ao corte.** Uma composição escrita com `cue('palavra')` reancora com um `resync` após recortar. A desatualização é detectada sozinha e bloqueia a inserção do tempo velho: dessincronia silenciosa deixa de ser possível.
- **Animação dirigida pelo áudio** (`env(t)`) sem pipeline manual.
- **Iteração barata.** Trocar um texto ou cor é um `parametersPatch` de poucos bytes, revisado por rascunho + folha de contato, com reversão segura.
- **Cenas longas sem um render monolítico**: mundo compartilhado (`timeOffset`) + blocos + retomada.
- **Intercalação** apresentador ↔ composição numa operação, como na referência (02:24–03:02, 11:46–12:26).
- **Som de UI/impacto profissional** com licença rastreável por item.
- **Erros acionáveis**: bloco/intervalo, quadro do encoder e causa provável; tempos por fase para decidir entre rascunho, paralelo ou simplificar a cena.

## 7. Melhorias de desempenho

Medido nesta máquina (12 núcleos, 32 GB), composição leve 1280×720, 24 fps, 16 s (384 quadros), cada linha com cache frio:

| Modo | Tempo | ms/quadro (por worker) |
|---|---|---|
| 1 worker, sem blocos | 17,6 s | 37 |
| 4 blocos, 1 faixa | 28,4 s | 38 |
| 4 blocos, 2 faixas | 17,2 s | 47 |
| 4 blocos, 4 faixas | **12,9 s** (1,36×) | 72 |
| rascunho, 2 faixas (192 quadros a 640 px) | 11,6 s | 41 |
| repetir render já feito | 0,03 s (cache) | — |
| retomar com 1 de 3 blocos perdido (640×360, 10 s) | 5,3 s vs 9,2 s completo | — |

Leitura honesta:
- Cada bloco custa ~2–3 s fixos (sandbox novo + 6 quadros da verificação de determinismo). Por isso blocos numa faixa só ficam **mais lentos** em renders curtos, e a política agora evita esse caso.
- O ganho do paralelismo é limitado pela contenção de CPU (ms/quadro sobe de 37 para 72 com 4 faixas).
- Em composições **pesadas** a expectativa era um ganho maior. A medição abaixo mostrou o contrário: a CPU satura antes.
- O ganho principal em cenas pesadas é de **robustez**: memória do Job zerada por bloco (as quedas "Target closed" de "A linha") e retomada sem perder trabalho.
- O rascunho reduz pela metade os quadros e ~4× os pixels.
- Determinismo preservado em todos os modos. A invalidação é seletiva: blocos por intervalo e evidência, rascunho separado do final.

**Cena pesada (15/11/2026).** "A linha", plano `line-s2`: canvas 1080p com filtros, 0–8 s, 1920 px, 30 fps (240 quadros). Ryzen 5 5600X (12 threads), 32 GB. Cache frio em todas as linhas, exceto onde indicado. Memória = pico do working set da árvore de processos (Node, sandboxes, Chromium, ffmpeg). Script: `bench-heavy.js` (fora do repositório); resultados em `.qa/bench/run-*/bench.json`.

| Modo | Tempo | ms/quadro (por worker) | Pico de memória |
|---|---|---|---|
| sequencial, 1 worker, sem blocos | 158,5 s | 623 | 1,6 GiB |
| blocos de 4 s, 1 faixa | 165,2 s | 610 | 1,7 GiB |
| blocos de 4 s, 2 faixas | 108,2–111,3 s (**1,45×**) | 796–816 | 3,0 GiB |
| blocos de 4 s, 3 ou 4 faixas pedidas | 109,3 s (só 2 blocos → 2 faixas) | 804 | 3,0 GiB |
| blocos de 2 s, 2 faixas | 118,8 s | 787 | 3,0 GiB |
| blocos de 2 s, 3 faixas | 127,7 s | 982 | 4,3 GiB |
| blocos de 2 s, 4 faixas | 107,4 s | 1458 | 5,6 GiB |
| rascunho (960 px, 15 fps, 120 quadros) | 54,9 s | 751 | 2,0 GiB |
| cache quente (mesmo pedido) | 0,4 s | — | — |
| parcial após edição de parâmetro (só 4–8 s, 120 quadros) | 82,9 s | 618 | 1,6 GiB |
| política padrão depois de medir a cena (2 faixas, blocos de 4 s) | 107,8 s | 794 | 3,0 GiB |
| política anterior desta tarefa (4 faixas, blocos de 2 s) | 107,2 s | 1462 | 5,7 GiB |

Leitura:
- **A CPU satura com 2 faixas nesta cena.** O ms/quadro por worker sobe quase na proporção das faixas (623 → 800 → 1458): os filtros de canvas do Chromium já usam vários núcleos num worker só. Quatro faixas empatam com duas (107 s × 109 s) e gastam quase o dobro de memória.
- **Blocos menores não ajudaram.** Blocos de 2 s pagam mais custo fixo (~1–3 s cada) sem ganho de ocupação.
- **Política ajustada pela medição:**
  - blocos de no mínimo 4 s;
  - sem `parallel` explícito, uma composição cujo último render mediu ≥ 250 ms/quadro usa no máximo 2 faixas;
  - continua o limite de 1 faixa por 1,6 GiB livres.
  - A versão anterior desta mesma tarefa (blocos de 2 s em cena pesada, para ocupar 4 faixas) foi descartada por estes números.
- **Edição de parâmetro invalida o render inteiro** (o hash da fonte muda): não há reaproveitamento de blocos entre versões. O que economiza é renderizar só o trecho que se quer ver (metade dos quadros, metade do tempo) e o rascunho.
- **Cache quente é instantâneo** (0,4 s). A retomada reaproveita os blocos já prontos (medida na §8, verificação 11).

## 8. Testes executados

- `npm run creative:capabilities` (`scripts/verify/verify-creative-capabilities.js`, novo; projeto descartável em `.qa/capabilities/run-*`), **11/11 PASS** (15/11, após a segunda etapa):
  1. `sync` traz palavras pós-corte, marcador e envelope em tempo local; o envelope é zero no silêncio e alto no tom.
  2. O kit roda no sandbox; o rascunho tem meio fps e meia largura e é recusado pela revisão; a folha de contato é gerada. A folha foi inspecionada: barra = envelope (0,5–1,5 s), título entra em "linha" (0,75 s), cor muda no marcador (1,0 s).
  3. Blocos paralelos: 3 blocos, determinístico, 120 quadros confirmados por ffprobe.
  4. Retomada: só o bloco removido é refeito e a evidência final é idêntica.
  5. MCP `update` com `parametersPatch` + `sourceEdits`; edição ambígua recusada; `history` e `revert`.
  6. `attach` com 3 segmentos (posições e inPoints conferidos).
  7. Sincronia desatualizada:
     - Mudar a cor de fundo mantém a composição sincronizada.
     - Cortar 0,5 s do início da fala marca `words` e `audio`; `attach` é recusado com `SYNC_STALE`.
     - `resync` reancora "linha" em 0,75 s.
     - Deslocar fala e trechos +2 s marca `anchor` (e `markers`, porque o marcador não se moveu); `resync` passa o início para 2 s com as palavras no mesmo tempo local.
     - `render → review → refresh` conclui sem aviso.
  8. Pacotes CC0: 341 itens com licença e URL, busca, e `sound_library_place` de um impacto.
  9. Catálogo unificado: `creative_catalog resources` (operação do editor) e `sound_library_list` (MCP) devolvem os mesmos 362 ids. Vinhetas entram no playhead, nunca como trilha.
  10. Mídia substituída com o mesmo nome (tamanho e data preservados):
      - detectada;
      - `changed: media, audio`, com `needsAnalysis`;
      - `refresh` e `resync` recusados (`ANALYSIS_STALE`);
      - composição independente intacta;
      - cópia com outro nome marcada `duplicateOf`.
  11. Render observável: `wait=false` devolve o job; `status` traz fase, blocos, quadros e ETA (47 amostras); cancelar → `cancelled` em ~0,3 s; `lastJob` registra; novo render retoma 1 bloco do cache.
- `npm run creative:verify` (regressão do engine): **10/10 PASS** (repetido em 15/11 após a política de faixas). Cobre isolamento, gate de aprovação, cache, alpha no MP4, adulteração, código infinito e concorrência.
- `npm run check`: sintaxe + parsing ES-module dos 16 módulos do editor, PASS.
- **Editor real** (servidor com armazenamento descartável): Rascunho rápido gerou a folha de 24 quadros com "3 blocos, 2 em paralelo, 33 ms/quadro"; Versões listou e permitiu restaurar. Durante o teste apareceu um defeito, a versão atual listada no histórico, que foi corrigido; a correção não foi revista na UI. Após um trim da fala, o painel mostrou **Sincronia desatualizada** (fala, áudio); **Ressincronizar** passou a composição para "A revisar · Sincronizada".
- **Benchmark de desempenho** (§7). Achou o defeito de determinismo do `ctx.filter` em canvas acelerado: a verificação rejeitou o render, `canvas2d()` corrigiu, e a regra foi documentada.

## 9. Pendências

- ~~Não medido em cena pesada~~ — medido (§7); a política de faixas e blocos foi ajustada pelos números.
- ~~Progresso na UI~~ — feito (§11).
- ~~Mídia substituída com o mesmo nome~~ — detectada e invalidada seletivamente (§11).
- **Música de fundo.** Não foram adicionadas camas musicais licenciadas: só as 85 vinhetas CC0 da Kenney. As camas continuam sintetizadas. Faltam trilhas CC0/CC-BY verificadas, com um script que exija a licença como o de sons.
- **Áudio não ouvido.** Os sons foram categorizados por nome e duração; timbre e adequação precisam de escuta humana.
- **Sem ensaio editorial ponta a ponta.** Falta uma edição real de 5–15 min por um agente usando sync + kit + segmentos.
- **Reveal com blur sobre o apresentador fora do Creative Engine.** O texto cinético do compositor ainda não tem um modo "blur-rise".
- **Resync não é automático.** O editor mostra o aviso ao vivo e oferece o botão, mas a decisão de ressincronizar (e renderizar e revisar de novo) continua explícita.
- **Reaproveitamento entre versões.** Uma edição de parâmetro muda o hash da fonte e invalida todos os blocos. Reaproveitar blocos não afetados exigiria saber quais parâmetros afetam qual intervalo; não foi feito.
- **Reanálise após troca de mídia** não é disparada sozinha: a interface avisa e a transcrição/análise precisa ser refeita pelo fluxo existente.
- Limites da validação desktop: ver [CREATIVE_STUDIO_UNIFIED_LIBRARY.md §6](../sistemas/CREATIVE_STUDIO_UNIFIED_LIBRARY.md).

## 10. Próximas prioridades justificadas

1. ~~Aviso de sync desatualizado + resync~~ — **feito** (§3.3, §5, §8).
2. **Modo de texto cinético "blur-rise" no compositor**, usando os timings de palavra que a timeline já tem. É o efeito mais frequente da referência sobre o apresentador; não deveria exigir sandbox nem render.
3. ~~Progresso por bloco e cancelamento na UI~~ — **feito** (§11).
4. **Camas musicais CC0/CC-BY verificadas** com o mesmo rigor de licença dos pacotes de sons, com loudness medido e pontos de loop.
5. ~~Medição em composição pesada e ajuste do bloco~~ — **feito** (§7). Próximo passo de desempenho: reaproveitar blocos entre versões quando o parâmetro alterado não afeta o intervalo.
6. **Ensaio real de 10 min** (talking head + tela) usando sync/kit/segmentos/sheet. É o único jeito de validar qualidade editorial, e não só técnica.

## 11. Biblioteca unificada, editor manual e distribuição (15/11/2026, segunda etapa)

Contrato completo, diagnóstico e tabela de equivalências em [CREATIVE_STUDIO_UNIFIED_LIBRARY.md](../sistemas/CREATIVE_STUDIO_UNIFIED_LIBRARY.md).

**Diagnóstico.** O app instalado era de um build anterior (14/11 21:18) aos pacotes CC0, ao Creative Kit, ao render em blocos e à sincronia: a aba Sons mostrava 21 sons, o MCP do repositório 362. O carregamento dos pacotes falhava em silêncio, a aba Sons não tinha busca nem prévia, e o editor não expunha parâmetros, progresso nem estado das composições do agente. O cache do navegador foi descartado (`no-store`).

**Correções.**
- **Fonte única** `src/core/creative/resource-catalog.js`, exposta como `creative_catalog action=resources` e consumida pelo editor pela mesma tool: sons, gráficos nativos, componentes do Creative Engine, composições do projeto, fontes, looks e modelos opcionais, com licença, origem, parâmetros, disponibilidade com motivo, facetas e saúde de carregamento por tipo.
- **Aba Sons:**
  - Todos os 362 sons, com busca instantânea.
  - Categorias com contagem; os jingles ficam numa categoria própria e entram no playhead, nunca como trilha.
  - Prévia ▶/■ com forma de onda.
  - Duração, origem e licença visíveis.
  - Volume ao inserir.
  - Inserção no playhead ou na faixa de áudio selecionada, e arrastar para uma faixa de áudio.
  - Erro de carregamento distinto de biblioteca vazia.
  - A mesma operação do agente (`sound_library_place`), com desfazer. O Sound Design automático preserva sons inseridos à mão (`sfx.auto` ausente).
- **Gráficos:** busca e arrastar para faixas visuais.
- **Creative:**
  - **Biblioteca:** catálogo unificado com filtros de biblioteca, tipo e estado, mais selo e motivo de disponibilidade.
  - **Projeto:** autoria (criada pelo agente/você), aviso de assets trocados e último render (falho, interrompido ou cancelado) com retomada.
  - **Editor de composição:** formulário de parâmetros gerado pelo `parameterSchema` (texto, número, cor, paleta, opção, sim/não; listas em JSON); o código e o JSON ficam em "Avançado".
- **Propriedades → Composição criativa** (clipe vindo do Creative Engine):
  - Estado: revisão, sincronia e se o clipe usa um render anterior.
  - Edição de parâmetros: cada edição gera uma nova versão.
  - Ações: rascunho, render e revisão, versões, ressincronizar, atualizar clipe, abrir o código.
- **Render observável:**
  - `render wait=false` devolve o job na hora; antes ele dependia de uma corrida com etapas assíncronas.
  - O worker grava a fase e o quadro atual em `progress.json`.
  - `status` devolve `live`: fase, blocos prontos/do cache/em execução/pendentes/falhos, quadros, decorrido e ETA pela taxa observada (só depois de quadros reais).
  - O editor mostra uma barra (indeterminada quando a duração é desconhecida), cancela (encerra a árvore de processos daquele job) e retoma do cache.
  - Renders iniciados pelo agente aparecem no editor. `list`/`get` trazem `lastJob`, com estado `interrupted` quando o processo dono morreu.
- **Mídia substituída:** `mediaService.fingerprintOf` (índice em cache; `strong` relê o arquivo).
  - Conteúdo novo sob o mesmo nome dispara a invalidação seletiva só daquela mídia:
    - apaga proxy, miniaturas/filmstrip, forma de onda, silêncios e cenas;
    - marca a análise e a transcrição (sem apagar correções manuais);
    - registra em `media-changes.json`.
  - A sincronia guarda a impressão digital das mídias ouvidas. Troca de conteúdo dá `changed: media`, com `needsAnalysis`, e `resync` fica bloqueado (`ANALYSIS_STALE`) até a reanálise.
  - A aprovação de uma composição guarda a impressão digital dos assets; `attach/refresh` recusam com `ASSET_CHANGED`.
  - Mesmo conteúdo com outro nome aparece como `duplicateOf`. Composições independentes não são tocadas.
- **Sincronia ao vivo:**
  - O painel Creative e o inspetor recalculam o `syncState` 700 ms depois de cada nova revisão da timeline (trim, split, ripple, mover, FPS), não a cada movimento do mouse.
  - Correções de transcrição, que não mudam a revisão, entram pelo carimbo dos arquivos de transcrição.
  - `attach/refresh/resync` usam a verificação forte.
- **Distribuição:**
  - `stage-runtime` falha se faltar qualquer arquivo dos catálogos (sons, fontes de componentes).
  - O próprio Node empacotado carrega o catálogo unificado e grava contagens e hashes em `manifest.json → resources`.
  - `--backend-only` limpa o backend antes de copiar.
- **Desempenho:** faixas paralelas limitadas pela memória livre (1,6 GiB por sandbox) e, em cena pesada já medida, a 2 faixas; blocos de no mínimo 4 s. Números na §7.

**Validação desktop.** Os passos 1–16 e os cenários B (mídia substituída) e C (cancelar/retomar) foram executados na janela real do executável empacotado, com dados isolados. A validação achou 7 defeitos de interface, todos corrigidos antes do instalador final. Entre eles: o aviso de mídia substituída agora pede reanálise em vez de oferecer um resync que seria recusado, e o inspetor reflete revisões feitas no painel. Detalhes, hashes e limites em [CREATIVE_STUDIO_UNIFIED_LIBRARY.md §5–7](../sistemas/CREATIVE_STUDIO_UNIFIED_LIBRARY.md). O instalador foi gerado mas não executado (instalação real do usuário nesta máquina), então não há homologação de instalação.

**Paridade.** O estado de produto é o mesmo nos dois lados. Continuam só no MCP: argumentos técnicos (`sourceEdits`, `timeOffset`, `segments`, `allowStaleSync`) e os planos editoriais do agente (§4 do documento da biblioteca). Não é paridade total de interface.


## 12. Direção criativa autoral (15/11/2026, terceira etapa)

Detalhes, evidências e custos estão em [CREATIVE_DIRECTION.md](../sistemas/CREATIVE_DIRECTION.md). Resumo:

- **Autoria.** `creative_world` cria um mundo único com objetos e estado persistentes, fatiado em planos que são composições normais.
  - A invalidação é seletiva por plano.
  - Tem histórico e revert por `worldHash`.
  - O kit ganhou `world`, `shot`, `stateAt` e `roleOf`.
- **Direção.** `creative_direction` mantém brief e beats de vocabulário livre, objetos, necessidades de assets, pedidos do usuário e takes.
  - Os workflows aceitam até 60 cenas, incluindo composições autorais que nunca são reescritas.
  - Com `useDirector:false`, nada é gerado automaticamente.
- **Revisão.** `observe` mede, ao longo do tempo:
  - cortes, flashes, trechos parados e quadros pretos;
  - palavras cortadas e cortes no meio de palavras;
  - pausas de fala.
  - Cada flag é marcada como técnica ou heurística, e o relatório lista o que não julga.
  - Takes podem ser salvos, comparados e restaurados.
- **Controle do usuário.** Faixas protegidas que o agente não altera (`PROTECTED_RANGE`). O ripple uniforme move a faixa junto.
  - A aba **Direção** no editor oferece: pedido em linguagem natural, "manter como está", salvar versão e comparar/usar take.
- **Exemplo real.** Short 9:16 "Roblox + IA" com voz clonada, produzido só por ferramentas MCP de agente, em `.qa/short-roblox/entrega/`:
  - 35,8 s, −15,3 LUFS, QA de exportação aprovada;
  - pacote importável.

## 13. Mixagem voz primeiro, bibliotecas profissionais e tempo de leitura (15/11/2026, quarta etapa)

Detalhes em [AUDIO_MIX_AND_READABILITY.md](../sistemas/AUDIO_MIX_AND_READABILITY.md).

- **`audio_balance`** (MCP e editor): mede voz, trilha e efeitos (BS.1770) e leva a voz ao alvo do preset (shorts, youtube, podcast, cinematic). Trilha e efeitos são reposicionados pelo papel, relativos à voz.
- **Nível automático em todo som**: narração gerada, sons da biblioteca e sound design automático entram já nivelados.
- **Kit moderno de 16 efeitos sintetizados**: sub-drop, boom, soco, sugada reversa, swipe, whoosh com chegada, glitch, digitação, obturador, notificação.
- **Sonniss GDC**:
  - página oficial e licença no painel Sons; o usuário baixa os zips;
  - importação local com medição de cada som;
  - fora de Git, instalador e pacotes;
  - sem redistribuição nem treino de IA.
- **QA de mixagem**: efeito acima da voz, trilha alta, voz baixa e picos no MP4 acima da fala.
- **Tempo de leitura**: medido quadro a quadro no render das composições; `TEXT_TOO_FAST` e helpers `readTime`/`hold` no kit.

## 14. Direção autônoma e edição profissional (16/11/2026, quinta etapa)

Relatório completo: [CREATIVE_STUDIO_AUTONOMOUS_CREATIVE_DIRECTOR.md](CREATIVE_STUDIO_AUTONOMOUS_CREATIVE_DIRECTOR.md). Ele traz:

- o estudo denso de 4 trechos do benchmark, com as 10 perguntas;
- a matriz de capacidades;
- a prova real de 72,6 s.

O que mudou:

- **Intenções ≠ tratamentos:** intenções com obrigações verificáveis, sugestão sem tratamento e detecção de mapeamento fixo.
- **Mundos:** âncoras de fala em `creative_world` e invalidação seletiva por tempo de estado.
- **Medidas:** `language` (monotonia × repetição declarada) e `sync-report` (imagem/fala/som).
- **Iteração:** loops de refinamento com orçamento, critério de parada, descarte e restauração.
- **Pedidos na aba Direção:** linha de base automática; Aceitar / Revisar / Rejeitar (rejeitar restaura).
- **Workflows:** papéis lógicos e orientação por material.

Testes:

- `scripts/verify/verify-autonomous-director.js`: 8 verificações;
- regressão de `verify-creative-direction.js`;
- `npm run check`.

Limites que permanecem:

- não há escuta do mix nem OCR;
- regiões de UI são escolhidas à mão;
- `EXPORT_BLACK_FRAMES` acusa design escuro como preto;
- a leitura em planos de mundo não sabe o que é fala.

## 15. Integração das referências visuais (16/11/2026, sexta etapa)

Detalhe, antes/depois e limitações em [CREATIVE_STUDIO_REFERENCE_INTEGRATION.md](CREATIVE_STUDIO_REFERENCE_INTEGRATION.md).

| Capacidade | Estado | Evidência |
|---|---|---|
| `creative-kit/2` (mola com redirecionamento, sequência com sobreposição, árvore de nós, parallax, máscaras, morph, kinetic type, look, `frameRegions`, `brightestColumn`) | Operacional | prova `.qa/reference-integration`; `scripts/verify/verify-reference-integration.js` |
| Catálogo de técnicas (`creative_catalog action=techniques`, 23 técnicas, rejeitados com motivo) | Operacional | idem |
| `creative_review action=framing/regions` (rostos medidos e projetados, texto, ocupação; cobertura por composição opaca medida) | Operacional | antes: 15 FACE_CUT + 2 EMPTY_FRAME; depois: 0 + 0 |
| `observe` com movimentos (início/fim/pico) e folha de movimentos | Operacional | idem |
| `sync.regions`, `<video data-segments>`, seek antes do render, CORS de mídia declarada | Operacional | idem |
| Motion Canvas / motion3js / Motion Graphics MAX | Estudados (conceitos); nenhum código ou asset copiado | seções 2, 5 e 6 do documento |

## 16. Produção cinematográfica e tratamento de voz (16/11/2026, sétima etapa)

Detalhes e medidas em [CREATIVE_STUDIO_CINEMATIC_PRODUCTION.md](CREATIVE_STUDIO_CINEMATIC_PRODUCTION.md).

- `voice_narration action=treat`: cadeia de voz não destrutiva por clipe (`audio.voice`) derivada da
  medida — passa-altas abaixo da F0, corte de lama, compressor pela LRA, de-esser calibrado pelo pico
  de sibilância, compensação que preserva a loudness; WAVs cru/tratado para comparação.
- Cenas narrativas: `emphasisTone: 'muted'` (ênfase pelo sentido) e conclusão `tone: 'credit'`.
- Seek por quadros decodificados: experimental e desligado (sem ganho expressivo; instável no Job).
- Peça real de 65,5 s (Mixkit licenciado, clone "Minha voz" verificado): −15,6 LUFS, −1,3 dBTP.
