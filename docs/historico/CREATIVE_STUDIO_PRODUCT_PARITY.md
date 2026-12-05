# Phanes — Paridade de produto em edição profissional (16/11/2026)

Objetivo desta etapa: aproximar o Phanes da maturidade funcional de editores comerciais (CapCut Desktop, Descript, Premiere/DaVinci) nos fluxos de **YouTube, gravação de tela, talking head e Shorts**. O foco são fundamentos de produto (fidelidade, velocidade, estabilidade, editabilidade e operação por agente), e não efeitos isolados, vídeos de demonstração ou número de tools.

Restrições respeitadas: mesma arquitetura (timeline canônica, compositor compartilhado, MCP), nenhuma biblioteca nova, nenhum template como solução, nada condicionado a projeto/arquivo/tema, projetos reais intocados (todo teste em `CREATIVE_STUDIO_STORAGE` isolado em `.qa/product-parity`), sem branch/commit/push.

---

## 1. Diagnóstico competitivo

Classificação: **Competitiva** (funcional e competitiva) · **Limitada** (funcional mas limitada) · **Parcial** · **Inexistente** · **Não homologada** (implementada, mas sem prova em material real).

### 1.1 Fluxos completos

| Fluxo | Referência comercial | Estado no início | Estado agora | Gargalo principal |
|---|---|---|---|---|
| Importar → analisar → primeiro corte de talking head (pausas, retomadas, legendas) | Descript, CapCut "remove fillers" | **Quebrado**: `creative_plan_validate/apply` falhava sempre (bug de `const`, §3.1) | Limitada (homologado na suíte, §4) | Decisão de retomada é do agente; UI sem "apagar palavra = cortar" |
| Demonstração de software / gravação de tela | Camtasia, Screen Studio, CapCut | Parcial: seek de 230 ms em fontes com GOP longo; índice sem noção de "tela" | Limitada | Sem dados de cursor/clique; zoom automático depende do agente |
| Narração + imagens reais (voice-over) | CapCut, Premiere | **Inexistente via plano**: item só-áudio era recusado (`needVisual`) | Limitada (homologado) | Seleção de B-roll sem reconhecimento semântico de objetos/ações |
| Shorts 9:16 a partir de 16:9 | CapCut auto-reframe, Opus Clip | Parcial | Parcial → **Limitada** (18/11/2026) | Reenquadramento contínuo pelo rosto e cortes no Calendário (`vertical_cuts`, `CREATIVE_STUDIO_FINISHING.md`); um rosto por vez, sem tela dividida |
| Revisão e ajuste manual pós-agente | todos | Competitiva (timeline canônica, IDs estáveis, undo) | Competitiva | — |
| Exportar com confiança (preview = export) | todos | Limitada: voz tratada e limitador só no export; preview escuro em fonte de faixa completa | Competitiva na fidelidade (SSIM 0,95–0,975; voz ≤ 1,1 dB), Limitada na velocidade (§4.2) | 0,94–1,37× tempo real em 1080p |

### 1.2 Capacidades

| Área | Capacidade | Estado | Observação |
|---|---|---|---|
| Mídia | Importação, probe, miniaturas, waveform | Competitiva | Probe único (inclui GOP) ~1 s no Windows |
| Mídia | Proxies | **Limitada → Competitiva** | Agora automáticos para GOP longo (§3.4); antes só por resolução/codec |
| Mídia | Relink de mídia ausente | Limitada | Marca `missing`; fluxo de relink simples |
| Timeline | split/trim/ripple/move/J-L/grupos/marcadores/undo/redo | Competitiva | Lote de 60 operações em 2000 clipes 3,3× mais rápido (§3.2) |
| Timeline | Keyframes, transformações, máscaras, chroma, blend, rampas de velocidade | Limitada | Existem no motor; UI menos profunda que Premiere |
| Timeline | Multicâmera | Inexistente | — |
| Fala | Transcrição local com tempo por palavra (Faster-Whisper) | Competitiva | Português ok; confiança 0,92 no material de teste |
| Fala | Edição baseada em texto (apagar palavra corta o vídeo) | Parcial → **Competitiva** (18/11/2026) | Painel Transcrição: selecionar e `Delete` corta todas as faixas com bordas na fala; MCP `transcript_edit` |
| Fala | Remoção de pausas | Competitiva (homologado) | Pausas classificadas, bordas em silêncio (`snapToPhrases`) |
| Fala | Remoção de vícios/retomadas | Limitada | Candidatos com confiança e `phraseSafe`; decisão explícita do agente |
| Fala | Diarização (quem fala) | Inexistente | — |
| Legendas | Da transcrição, estilos, âncora por palavra | Competitiva | Reancoragem automática após cortes (`syncLinks`) |
| Áudio | Cadeia de voz medida (HPF, EQ, compressor, de-esser, presença, ar) | **Limitada → Competitiva** | Preview agora ouve a mesma cadeia (§3.3) |
| Áudio | Ducking, barramentos, loudnorm, limitador | Limitada | Loudnorm só no export (preview aproxima com limitador) |
| Áudio | Redução de ruído | Inexistente → **Limitada** (18/11/2026) | Limpeza medida (ruído com perfil, zumbido, estalos, saturação, fundo entre frases) em arquivo derivado ouvido igual no preview e no export; não tira reverberação |
| Áudio | Classificação de eventos sonoros (risos, aplausos, cliques) | Inexistente | Só picos/batidas/loudness |
| Imagem | Correção de cor por clipe | Limitada | Sem LUT (`.cube`) |
| Imagem | Estabilização | Inexistente | — |
| Inteligência | Cenas, preto, congelado, movimento | Competitiva | — |
| Inteligência | Pessoas/enquadramento, tela×câmera, texto na tela, nitidez, exposição | **Inexistente → Não homologada → Limitada** | Índice visual novo (§3.5) |
| Inteligência | Objetos/ações semânticos | Inexistente | Exigiria modelo de visão-linguagem local |
| Inteligência | Evidência visual rápida para o modelo | **Parcial → Competitiva** | `media_list_segments evidence=true` (trechos consultados) e `review_get_evidence frames=true` (antes/depois de cada corte, agora também em voice-over) |
| Agente | Plano → validação → aplicação transacional, IDs determinísticos | **Quebrado → Competitiva** | §3.1 |
| Agente | Voice-over no plano | **Inexistente → Limitada** | §3.6 |
| Preview | Seek/scrub | **Limitada → Competitiva** | 230 ms → 10 ms com proxy automático (§3.4) |
| Export | Fidelidade ao preview (mesmo compositor) | Competitiva no vídeo, agora também na voz | §4.3 |
| Export | Velocidade | Limitada | 1,03× → 1,18× tempo real (1080p, NVENC) com prefetch (§3.7); em 18/11/2026, trechos em paralelo: 16:9 1080p 30 s em 14,1 s (2,1×); corte 9:16 31,7 s em 15–17 s (1,9–2,1×) com a janela visível decodificada no tamanho de tela, sem reamostrar no Skia |
| Persistência | Escrita atômica, revisões, recuperação | Competitiva | Snapshots compactos (§3.2) |

### 1.3 Priorização das lacunas

Ordenadas por impacto × frequência ÷ custo, respeitando dependências:

1. **Plano criativo quebrado** (impacto total, todo fluxo de agente; custo mínimo). Corrigido.
2. **Preview ≠ export no áudio de voz** (todo vídeo falado; o usuário mixa ouvindo uma coisa e exporta outra). Corrigido.
3. **Seek lento em fontes com GOP longo** (gravações de tela/OBS/celular são o caso comum; afeta cada clique na timeline). Corrigido com proxy automático.
4. **Custo quadrático de operações em lote** (agente e projetos longos). Corrigido.
5. **Voice-over impossível no plano** (vídeos narrados são uma das três classes-alvo). Corrigido.
6. **Índice sem semântica visual** (B-roll e decisões de enquadramento às cegas). Primeira versão implementada.
7. **Velocidade de exportação** (cada iteração custa ~1× a duração). Ganho parcial; o resto é transporte de quadros (§5). Em 18/11/2026: exportação em trechos paralelos (`CREATIVE_STUDIO_FINISHING.md` §5).
8. Redução de ruído, edição por texto na UI, diarização, LUT, estabilização, multicâmera: próximos bloqueadores (§5). Em 18/11/2026: redução de ruído e edição por texto na UI entregues (`CREATIVE_STUDIO_FINISHING.md`).

---

## 2. Método de medição

- `scripts/bench/bench-product-fundamentals.js`: importação, projeto longo (600/2000 clipes + legendas ancoradas), operação única, lote de 60 operações, undo, leitura da timeline, custo do compositor por quadro e exportação A/B.
- `scripts/bench/bench-seek.js`: seek aleatório e arrasto em navegador real (Edge headless, `requestVideoFrameCallback`) sobre servidor HTTP com Range.
- `scripts/verify/verify-preview-parity.js`: a cadeia de voz do preview (o módulo de produção `web/editor/js/audio-chain.js` em `OfflineAudioContext`) contra a cadeia FFmpeg do export, em LUFS integrado e RMS de cinco bandas.
- `scripts/verify/verify-product-parity.js`: suíte de aceitação com três classes de material e a mesma política (§4).

---

## 3. Melhorias implementadas

### 3.1 Plano criativo voltava erro em toda validação/aplicação

- **Problema**: em `compile()`, `totalF` era declarado `const` e reatribuído depois para incluir B-roll, títulos e composições. Todo `creative_plan_validate` e `creative_plan_apply` lançava `Assignment to constant variable`. O bug está no código commitado (HEAD) e só apareceu quando um cliente MCP externo executou o fluxo de ponta a ponta.
- **Fluxos**: todos os fluxos do agente (o plano é o caminho principal de montagem).
- **Implementação**: `let totalF` (`src/core/direction/creative-plan-service.js`).
- **Evidência**: a suíte de aceitação falhava em `creative_plan_validate`; depois da correção, valida e aplica nas três classes.
- **Limite**: `npm run check` só faz `node --check` e não executa o compilador do plano. A suíte nova cobre esse caminho.

### 3.2 Operações em lote com custo quadrático

- **Problema**: `applyOperations` fazia clone profundo de todos os clipes a cada operação (para validação/relatório) e `syncLinks` procurava clipes com `find` linear e filtrava a lista por legenda removida. Num projeto com 2000 clipes, 60 trims custavam 688 ms. Snapshots de revisão eram gravados indentados.
- **Fluxos**: agente (lotes grandes), projetos longos, edição de legendas ancoradas.
- **Implementação**: cópia rasa por clipe (`speedRamp` copiado à parte) em `timeline-engine.js`; `Map` por id e remoção em um único `filter` em `timeline-links.js`; snapshot compacto com `atomicWriteFileSync`.
- **Evidência / impacto** (`bench-product-fundamentals.js --clips 2000 --only timeline`): lote de 60 trims 688 ms → 208 ms (3,3×, ~3,5 ms por operação dentro do lote), mesmo com o projeto de teste maior na medição final (3,4 MB contra 2,3 MB, legendas ancoradas por palavra). Operação isolada ~85 ms, undo ~105 ms, leitura 27 ms.
- **Limite**: uma operação isolada ainda custa ~65 ms em 2000 clipes (ler, gravar e versionar o JSON inteiro). Próximo passo: persistência incremental/diferencial.

### 3.3 Preview ouvia a voz crua; export ouvia a voz tratada

- **Problema**: a cadeia de voz (`clip.audio.voice`: passa-altas, corte de embolamento, compressor, de-esser, presença, ar, ganho) e o limitador master existiam só no grafo FFmpeg do export. O usuário ajustava a mixagem ouvindo outro som.
- **Fluxos**: todo vídeo falado (talking head, tutorial, narração).
- **Implementação**:
  - especificação única da cadeia em `compositor.voiceChain()` e `compositor.masterLimiter()`, compartilhada por preview e export;
  - `voice-processing.filters()` passa a ser gerado dessa especificação, com saída byte-idêntica à anterior em 5 casos;
  - novo `web/editor/js/audio-chain.js` traduz a especificação para WebAudio. Usa Butterworth Q, limiar do compressor +3 dB para compensar detector de pico vs RMS, desfaz o makeup automático do `DynamicsCompressor` e aproxima o de-esser por uma prateleira **medida** na análise (`previewShelfDb`, diferença de RMS > 4,5 kHz com e sem de-esser);
  - `player.js` reconstrói a cadeia quando o clipe muda e encaminha o master pelo limitador.
- **Evidência** (`verify-preview-parity.js`, 15 s, LUFS integrado e 5 bandas):

| Voz | Diferença máx. de banda antes | Depois | Δ loudness depois |
|---|---|---|---|
| A (narração bruta, sem de-esser) | 3,53 dB | 0,46 dB | +0,5 LU |
| B (narração com de-esser ativo) | 1,54 dB | 1,06 dB | +0,5 LU |

- **Limite**: a dinâmica do de-esser é estática no preview (prateleira medida); loudnorm só no export, e o preview usa o limitador como aproximação.

### 3.4 Seek de 230 ms em fontes com GOP longo

- **Problema**: gravações de tela, OBS e celular têm keyframes a cada 5–10 s. Cada seek decodifica do keyframe anterior. O proxy só era criado por resolução/codec, e a importação pelo agente nunca criava proxy.
- **Fluxos**: gravação de tela, gameplay, celular. Afeta cada clique, arrasto e corte na timeline.
- **Implementação**: o probe da importação lê os pacotes dos primeiros 30 s na mesma chamada (`-read_intervals %+30`, sem custo de um segundo processo) e calcula `keyframeInterval`; `needsProxy` também exige proxy para GOP > 4 s (`PROXY_GOP_SECONDS`); `importLocalMedia` (caminho do MCP) passa a criar o proxy.
- **Evidência** (`bench-seek.js`, mediana salto/arrasto):

| Fonte | Salto | Arrasto |
|---|---|---|
| Gravação original (GOP 8,3 s) | 230 ms | 257 ms |
| Mesma fonte, GOP 1 s, 1080p | 30 ms | 36 ms |
| **Proxy do produto** (720p, GOP 15 quadros) | **10 ms** | **12 ms** |
| Vídeo de banco (GOP 3 s, sem proxy) | 66 ms | 62 ms |

- **Impacto**: ~20× mais rápido no caso comum de gravação de tela; importação continua ~1 s.
- **Limite**: o proxy é gerado em segundo plano. Até ficar pronto, o seek é o da fonte.

### 3.5 Índice visual consultável (camada multimodal)

- **Problema**: o índice tinha cenas, movimento, preto e transcrição, mas não sabia se um trecho é tela ou câmera, se há pessoa, em que enquadramento, se há texto na tela, nem se a imagem está nítida ou exposta. O agente escolhia B-roll e cortes sem ver.
- **Implementação** (`src/core/vision/visual-index.js`, passo `look` da análise):
  - descritores por quadro sobre os quadros já extraídos (480 px): luminância e percentis, recorte de altas/baixas, nitidez (Laplaciano), colorido, regiões de texto, ocupação e escore de "tela";
  - rostos pelo MediaPipe já instalado (vision-worker);
  - agregação por segmento: conteúdo `screen/camera/mixed`, nitidez relativa à mediana da mídia, pessoas e enquadramento (`close-up/medium/wide`, lado), linhas de texto, mudanças visuais alinhadas à palavra falada naquele instante;
  - dicas (`screen-content`, `person-on-screen`, `on-screen-text`, `ui-changes`…), problemas (`soft_focus`, `underexposed`, `overexposed`) e `technicalScore`;
  - amostragem hierárquica: reaproveita os quadros planejados por cena/fala (até 80 por mídia) e só descreve os novos; o resultado fica em cache por mídia (`record.looks`).
- **Consulta** (`media_list_segments`): filtros `content`, `framing`, `people`, `hints/anyHints`, `excludeIssues`, `minTechnicalScore`; busca textual ponderada (anotações > transcrição > dicas visuais) com `match any/all` e `rank`; `evidence=true` devolve uma folha de contato dos trechos encontrados, rotulada por número, tempo e mídia, para o modelo julgar com os próprios olhos.
- **Custo medido**: descritores ~0,3 s por mídia; detecção de rostos ~14,6 s para 11 quadros (dominada pela inicialização do navegador headless do worker de visão).
- **Limite**: sem reconhecimento de objetos/ações por modelo de visão-linguagem; o rosto custa caro na primeira chamada.

### 3.6 Voice-over no plano

- **Problema**: um item de estrutura exigia mídia com imagem. Uma narração só de áudio não podia ser o fio condutor do vídeo.
- **Implementação** (`creative-plan-service.js`): itens só de áudio entram na faixa `a1`, sem transição/câmera/cor. Layout e enquadramento são ignorados com aviso `VOICEOVER_VISUAL_IGNORED`. Há verificação de cobertura: trechos ≥ 0,5 s da narração sem B-roll geram `VOICEOVER_UNCOVERED` com os intervalos.
- **Evidência**: classe "narrado" da suíte (§4).

### 3.7 Exportação: prefetch de decodificadores

- **Problema**: cada corte abria o decodificador FFmpeg só no quadro em que o clipe começava, travando o pipeline (~0,3–0,5 s por corte).
- **Implementação** (`frame-exporter.js`): `FrameSource.prefetch()` abre os decodificadores de clipes que começam no próximo 1 s; read-ahead configurável (`CREATIVE_STUDIO_EXPORT_READAHEAD`, padrão 3 quadros); tempos por fase (`decode/compose/readback/encodeWait`) passam a constar no resultado do job.
- **Evidência** (20 s, 6 cortes, 1080p, NVENC): 19,5 s → 16,9 s (1,03× → 1,18× tempo real); fase de decodificação 9,6 → 8,7 s.
- **Limite**: o transporte de quadros (pipe rawvideo + cópias em JS) ainda domina. Ver §5.

### 3.8 Preview mais escuro que o export em vídeo de faixa completa (achado pela suíte)

- **Problema**: gravações de tela e de celular costumam vir em faixa completa (`yuvj420p`, `color_range=pc`, BT.601). O proxy herdava essas tags, e o Edge/Chromium decodifica H.264 de faixa completa como faixa limitada: preto esmagado e luminância média 36 contra 44 da fonte. O export (FFmpeg) estava correto.
- **Fluxos**: gravação de tela, celular, gameplay. É exatamente o material em que o usuário julga cor e legibilidade no preview.
- **Evidência** (quadro da demonstração, SSIM em 640×360):

| Comparação | SSIM |
|---|---|
| fonte × export | 0,98 |
| fonte × proxy (decodificado pelo FFmpeg) | 0,99 |
| fonte × preview real do editor (antes) | **0,58** |

- **Implementação** (`media-service.js`): o probe lê `pix_fmt`/`color_range` na mesma chamada e marca `fullRange`; `needsProxy` exige proxy para faixa completa; o proxy é sempre gravado em faixa limitada BT.709 com tags explícitas (`scale … out_range=tv:out_color_matrix=bt709`, `-color_range tv -colorspace bt709 …`).
- **Impacto medido**: ver §4.3.
- **Limite**: proxies já existentes em projetos antigos não são regerados sozinhos (o índice de mídia antigo não tem `fullRange`). Reimportar ou forçar o proxy corrige. Enquanto o proxy de uma mídia nova está sendo gerado, o preview mostra a fonte com o mesmo desvio.

### 3.9 "Flash" de poucos quadros entre dois cortes (achado pela suíte)

- **Problema**: aparar uma pausa logo antes de uma retomada removida deixava uma sobra de 0,15 s só de respiração entre os dois cortes (talking head: 8,40 s → 8,57 s). O QA acusava `FLASH_CUT_TOO_SHORT`, mas o compilador do plano é que o produzia.
- **Implementação** (`creative-plan-service.js`): depois de unir os cortes, uma sobra < 0,4 s entre dois cortes que **não contém palavra** (`wordsInRange`) entra no corte. Sobra com palavra é conteúdo e fica (o QA continua avisando).
- **Evidência**: no talking head, duração 25,07 → 24,90 s; o aviso some (§4).

### 3.10 Tratamento da voz gravada acessível ao agente (achado pela suíte)

- **Problema**: a cadeia de voz medida (§3.3) só podia ser aplicada a narração sintética (`voice_narration action=treat`). Voz gravada (apresentador, demonstração narrada, narração importada) não tinha caminho para análise + aplicação. Além disso, um plano sem perfil de estilo exportava sem normalização (−20,9 LUFS no talking head; −24,3 LUFS na demonstração, com `VOICE_LOW`).
- **Implementação**: `audio_balance` ganhou `treatVoice` (`true` | `"replace"`). Mede cada mídia de voz uma vez (`voice-processing.analyze`), aplica a cadeia derivada em cada clipe de voz na mesma transação do nivelamento e respeita `levelLocked`, trechos protegidos e clipes já tratados. A compensação de ganho mantém a loudness do arquivo, então o nivelamento continua correto.
- **Evidência**: §4 (loudness final e voz por caso).

### 3.11 Índice visual: tela × filmagem e noite × subexposição (achado pela suíte)

- **Problema**: na classe "narrado", o índice chamou de `screen` uma cidade à noite (escore 1,0) e um prédio com janelas (0,75): fundo uniforme, "linhas de texto" (janelas) e pouca cor somavam como interface. Com isso, a busca por filmagem (`content=camera`) achou um único trecho, e o B-roll repetiu a mesma imagem 10 vezes. As duas cenas noturnas também saíram como `underexposed`.
- **Implementação** (`visual-index.js`, `DESCRIPTOR_VERSION` 2):
  - novo descritor `flatColors`: fração dos pixels nas 8 cores exatas mais frequentes (6 bits/canal, preto puro excluído). Interface pinta áreas grandes com o mesmo valor; foto e vídeo espalham, inclusive céu em degradê. O escore de tela vira `layout × (0,25 + 0,75·f(flatColors))`;
  - `p99` (percentil 99,5): uma cena noturna mantém pontos de luz, e só é subexposta se também não tiver altas;
  - troca de versão recalcula só os descritores (baratos). Rostos ficam em cache.
- **Evidência** (mesmos quadros, escore de tela):

| Material | flatColors | Escore antes | Escore depois |
|---|---|---|---|
| Interface pura (capturas do próprio editor) | 0,58–0,75 | 0,8–1,0 | 0,8–1,0 |
| Gravação de tela com vídeo embutido | 0,44 | 0,78–0,88 | 0,74–0,84 |
| Filmagem real (6 clipes: aérea, cidade à noite, prédios, rua) | 0,13–0,29 | 0,27–1,0 | 0,07–0,25 |
| Apresentador | 0,06 | 0,34–0,38 | 0,09 |

  O p99,5 nas cenas noturnas medido foi 150–192, contra < 140 exigido para `underexposed`.
- **Limite**: o limiar foi medido em 4 fontes de tela e 7 de câmera. É um descritor, não um classificador treinado.

### 3.12 Análise de voz: menos trabalho por passada (achado pela suíte; parcial)

- **Problema**: com `treatVoice`, `audio_balance` levou 65 s num talking head de 39 s. A análise (`voice-processing.analyze`) faz 34 processos FFmpeg de medição (bandas, F0, busca do de-esser, compensação), e cada um relia o MP4 inteiro com demux de vídeo. Além disso, cada passada abria mais um processo só para localizar o FFmpeg.
- **Implementação**: o áudio é extraído uma vez para WAV temporário (float, taxa e canais originais) e todas as passadas rodam sobre ele; o caminho do FFmpeg é memorizado.
- **Evidência**: na mesma fonte e com cadeia idêntica (HPF 100 Hz, razão 2:1, presença +3 dB, compensação +2,7 dB): 69 s → 39–41 s em medições repetidas. Uma medição isolada com cache quente deu 8 s; não a uso como número típico.
- **Limite**: agora o custo é quase só a **abertura de processo** (~1,1 s por FFmpeg nesta máquina Windows × 34). Próximo passo: medir todas as bandas, a loudness e as janelas de sibilância numa única execução (`asplit` + `ametadata` para arquivo), reduzindo para ~5 processos.

### 3.13 Revisão cega em voice-over (achado pela suíte)

- **Problema**: `review_get_evidence` só procurava cortes em `v1`. Num voice-over (narração em `a1`, imagem por cima), o agente recebia zero cortes, nenhuma folha de quadros e nenhuma checagem de hesitação restante na narração.
- **Implementação** (`review-evidence.js`): com `v1` vazio, o fio principal passa a ser a narração em `a1`. Cortes, quadros antes/depois (mostrando o B-roll daquele instante) e hesitações restantes voltam a ser avaliados. A folha de evidência do índice (`media_list_segments evidence=true`) também deixou de gastar células com trechos só de áudio.

---

## 4. Validação por fluxo (suíte de aceitação)

`node scripts/verify/verify-product-parity.js` (saída em `.qa/product-parity/acceptance/<caso>/result.json`, folhas de evidência ao lado). `--refidelity` remede só preview × export nos projetos já produzidos.

### 4.1 Material e método

| Classe | Material (origem em `.qa/product-parity/inputs/PROVENANCE.md`) | Duração bruta |
|---|---|---|
| Apresentador (talking head) | Câmera fixa + fala com retomada ("não, espera"), hesitação e pausas | 39,5 s |
| Demonstração de software | Gravação de tela 1080p, faixa completa, GOP 8,3 s, narração | 81,4 s |
| Narrado com imagens reais | Narração WAV + 6 clipes 1080p de alta taxa + trilha | 40 s de narração, 302 s de material |

Os três casos passam pela **mesma política**, executada por um cliente MCP externo (SDK oficial, stdio), sem nenhum código ligado a arquivo ou tema:

1. importar e analisar;
2. fio narrativo = mídia com mais fala no índice;
3. pausas aparadas, candidatos de retomada/hesitação aceitos se a confiança for alta/média e o corte não encostar em palavras (`phraseSafe`), bordas em silêncio, legendas da transcrição;
4. se o fio não tem imagem: B-roll por consulta ao índice (`content=camera`, sem problemas técnicos, ordenado por `technicalScore`), em janelas sem repetição alternando mídias;
5. áudio sem fala vira trilha com ducking;
6. `audio_balance` (youtube, `treatVoice`);
7. QA, evidência de revisão, export, QA do export;
8. fidelidade preview × export no editor real (canvas do player no Edge headless × quadro exibido no MP4, SSIM em 640×360);
9. editabilidade (troca de texto de legenda + trim manual + undo + releitura).

A política é um substituto fixo do agente: mede o que os **mecanismos** entregam. O julgamento criativo continua do modelo, que recebe as folhas de evidência.

### 4.2 Resultado (rodada final, mesma máquina, NVENC)

| | Apresentador | Demonstração | Narrado |
|---|---|---|---|
| Importação | 2,1 s | 2,2 s | 20,8 s (8 arquivos, proxies) |
| Análise (transcrição, cenas, índice visual, rostos) | 35,3 s | 56,3 s | 40,1 s |
| Montagem (plano → timeline) | 0,18 s | 0,14 s | 0,27 s |
| Tratamento + balanço de voz | 41,9 s | 43,2 s | 49,7 s |
| Exportação 1080p | 20,4 s (1,22× tempo real) | 58,4 s (1,37×) | 39,8 s (0,94×) |
| **Total, do arquivo bruto ao MP4 verificado** | **2 min 16 s** | **3 min 9 s** | **3 min 23 s** |
| Duração final | 24,9 s (−37%) | 80,0 s (−1,7%) | 37,4 s |
| O que foi cortado | retomada inteira + som de hesitação + pausas | pausas (narração já enxuta; sem candidatos) | hesitação "É," |
| Imagem | apresentador | tela | 10 planos de B-roll, 6 fontes, nenhuma repetição |
| QA da timeline | 0 erros, 0 avisos | 0 erros, 0 avisos | 0 erros, 0 avisos |
| Revisão editorial (avisos para decisão) | nenhum | nenhum | gaguejo mantido (`phraseSafe=false`), densidade de transições |
| Loudness final | −14,3 LUFS | −14,0 LUFS | −14,1 LUFS (trilha sob a voz, com ducking) |
| Preview × export (SSIM, 3 pontos) | 0,975 · 0,975 · 0,975 | 0,970 · 0,969 · 0,971 | 0,953 · 0,899 · 0,901 |
| Ajuste manual + undo + releitura | ok | ok | ok |
| Chamadas MCP | 23 | 23 | 33 |
| Intervenção manual | nenhuma | nenhuma | nenhuma (2 pontos sinalizados para decisão) |

A transcrição editada do talking head, como a revisão devolve, lê sem a retomada: "…Depois procure a aba atalhos e clique em adicionar. Agora digite o comando que você quer…".

No narrado, o SSIM de 0,90 é perda de detalhe fino (proxy 720p desenhado num canvas de 782 px, fachadas com textura), não diferença de conteúdo. Ver `narrated/preview-vs-export.jpg`.

### 4.3 O que a suíte encontrou (e foi corrigido nesta etapa)

| Achado | Onde | Antes | Depois |
|---|---|---|---|
| Plano não validava/aplicava | todos | exceção em 100% das chamadas | §3.1 |
| Preview escuro em fonte de faixa completa | demonstração | SSIM 0,58 | 0,97 (§3.8) |
| Flash de 5 quadros entre cortes | apresentador | `FLASH_CUT_TOO_SHORT` | sem aviso (§3.9) |
| Export baixo, voz sem tratamento | todos | −20,9 / −24,3 / −19,8 LUFS, `VOICE_LOW`, `MUSIC_TOO_LOUD` | −14,0…−14,3 LUFS, sem avisos (§3.10) |
| Filmagem classificada como tela; B-roll repetido 10× | narrado | 1 fonte, 9× `BROLL_REUSED` | 6 fontes, 0 repetições (§3.11) |
| Revisão sem cortes nem quadros em voice-over | narrado | folha vazia | cortes, quadros e hesitações (§3.13) |
| `audio_balance` com tratamento lento | todos | 65 s | ~40 s (§3.12, parcial) |

Dois erros de medição da própria suíte também foram corrigidos e documentados no script:
- o `-ss` preciso do FFmpeg devolve o quadro **seguinte** ao exibido. Isso derrubava o SSIM do talking head para 0,90–0,94; no quadro exibido, o valor é 0,975;
- os elementos de mídia do player ficam fora do DOM, e a captura saía antes da decodificação. O player agora expõe `mediaPending()`.

---

## 5. Próximos bloqueadores de produto

Em ordem de impacto no uso competitivo:

1. **Velocidade de exportação com várias fontes** (tratado em 18/11/2026: exportação em trechos paralelos com áudio à parte e junção sem recodificar; ver `CREATIVE_STUDIO_FINISHING.md` §5). Talking head e demonstração exportam a 1,2–1,6× tempo real em 1080p, mas o narrado com B-roll 1080p de alta taxa cai abaixo do tempo real. A decodificação por processo FFmpeg com pipe `rawvideo` e cópias em JS domina (`phaseMs.decode` ≈ metade do tempo). Caminhos sem mexer na arquitetura:
   - exportação por segmentos em paralelo com concatenação sem recodificar o áudio;
   - decodificação em `worker_threads` com buffers transferidos;
   - decodificação por hardware (`-hwaccel`) com download só do quadro usado.
2. **Redução de ruído na voz** (tratado em 18/11/2026: `audio_treatment` e o painel Tratamento; a limpeza virou arquivo derivado em vez de estágio do `voiceChain`, porque o WebAudio não tem esses filtros; ver `CREATIVE_STUDIO_FINISHING.md` §1). É a lacuna mais sentida em gravação caseira (CapCut/Descript têm "enhance voice"). FFmpeg já oferece `afftdn`/`arnndn` sem dependência nova. Falta medir o ruído de fundo na análise e incluir o estágio na mesma especificação compartilhada (`voiceChain`), para o preview ouvir igual.
3. **Edição por texto na interface** (tratado em 18/11/2026: painel Transcrição e `transcript_edit`; ver `CREATIVE_STUDIO_FINISHING.md` §2). O agente já corta por palavra (`removeRanges`, candidatos de retomada); na UI, a transcrição só corrige texto. Selecionar palavras e apagar deveria gerar a mesma operação de corte com bordas em silêncio. A peça que falta é só de UI; o motor existe.
4. **Persistência incremental**. Uma operação isolada custa ~65 ms em 2000 clipes porque o JSON inteiro é lido, versionado e gravado. Em projetos longos isso aparece como atraso em cada arrasto. Próximo passo: diário de operações + snapshot periódico.
5. **Semântica visual por modelo** (tratado em 16/11/2026: leitura de cenas por provedor de visão independente, busca, casamento narração → imagem e rastreio; ver `CREATIVE_STUDIO_VISUAL_INTELLIGENCE.md`). O índice agora sabe tela/câmera, pessoas, enquadramento, texto e qualidade técnica, mas não "o que" aparece (objetos, ações, lugares). Para B-roll por significado falta um modelo local de visão-linguagem/embeddings rodando no mesmo worker de visão, com a mesma amostragem e cache.
6. **Reenquadramento contínuo para Shorts** (tratado em 18/11/2026: `vertical_cuts` segue o rosto a 4 amostras/s com zona morta e movimentos suaves; ver `CREATIVE_STUDIO_FINISHING.md` §4). Hoje é por layout/rosto estático por trecho; falta rastrear o rosto ao longo do tempo e suavizar a câmera virtual.
7. **Paridade restante de áudio no preview**. Loudnorm e dinâmica do de-esser só no export (o preview aproxima com limitador e prateleira medida). Diferença medida ≤ 0,5 LU.
8. Diarização, LUT, estabilização, multicâmera: ausentes. Relevantes para entrevistas e vlogs, menos para os quatro fluxos-alvo.

---

## 6. Avaliação

**O que o produto já faz profissionalmente** (verificado nesta etapa, em material das três classes):

- Importa material real comum (gravação de tela em faixa completa e GOP longo, câmera, WAV, MP3, clipes de banco de alta taxa) e prepara proxies sozinho. O preview fica responsivo (seek ~10 ms) e com cor fiel.
- Entrega um primeiro corte de talking head e de narração em 2–3,5 minutos, sem intervenção: retomada removida, pausas aparadas, bordas em silêncio, legendas da transcrição (desde 16/11/2026 só por decisão explícita: transcrição ≠ legenda), voz tratada e entregue a −14 LUFS. O resultado é uma timeline comum, com IDs estáveis, editável à mão e com undo.
- Monta voice-over com B-roll escolhido por consulta ao índice visual (filmagem × tela, qualidade técnica, pessoas e enquadramento), sem repetir imagem e com trilha sob a voz.
- Preview e export concordam: SSIM 0,95–0,975 no quadro exibido e ≤ 1,1 dB por banda / +0,5 LU na voz tratada.
- O agente opera tudo por MCP (23–33 chamadas por vídeo) e recebe evidência visual compacta para julgar: folha de trechos do índice e folha antes/depois de cada corte, inclusive em voice-over.

**O que ainda bloqueia o uso competitivo**:

1. **Velocidade**: exportar com várias fontes 1080p fica abaixo do tempo real, e tratar a voz ainda custa ~40 s por mídia. Num ciclo editar → exportar → revisar, isso pesa mais que qualquer efeito.
2. **Áudio de gravação caseira** (atualizado em 18/11/2026: há limpeza de ruído, zumbido, estalos e saturação; continua sem tirar reverberação): sem redução de ruído, o tratamento melhora tonalidade e dinâmica, mas não limpa o ambiente. É a primeira coisa que um usuário de CapCut/Descript nota.
3. **Edição por texto na UI** (atualizado em 18/11/2026: apagar palavras no painel Transcrição corta o vídeo): o motor corta por palavra, mas o usuário não consegue apagar uma palavra na transcrição para cortar. O fluxo Descript só existe para o agente.
4. **Julgamento editorial ainda depende do agente**: o motor propõe retomadas e marca pontos de decisão (gaguejo mantido, densidade de transições), mas não decide. Isso é intencional (sem regras rígidas), e a qualidade final depende de o modelo olhar a evidência.
5. **Semântica visual** (atualizado em 16/11/2026: `media_semantics` lê o que aparece e casa frases com cenas; ver `CREATIVE_STUDIO_VISUAL_INTELLIGENCE.md`): o B-roll era escolhido por tipo e qualidade de imagem, não por significado. Para "mostre o que a narração diz", falta um modelo de visão-linguagem local.

**Resumo**: importar, cortar, ajustar e exportar com confiança já funciona de ponta a ponta para os quatro fluxos-alvo. A maior parte das correções desta etapa saiu de rodar o produto em material real como um usuário faria. A distância para os editores comerciais agora está em velocidade, limpeza de voz e edição por texto na interface, não na fidelidade ou na estabilidade do núcleo.

### Arquivos alterados nesta etapa

`src/core/direction/creative-plan-service.js`, `timeline-engine.js`, `timeline-links.js`, `compositor.js`, `voice-processing.js`, `audio-balance.js`, `media-service.js`, `media-intelligence-service.js`, `visual-index.js` (novo), `visual-framing.js`, `review-evidence.js`, `frame-exporter.js`, `render-service.js`; `src/mcp/tools/production.js`, `src/mcp/tools/director.js`, `src/mcp/schemas/production.js`, `src/mcp/schemas/director.js`; `web/editor/js/audio-chain.js` (novo), `web/editor/js/player.js`; `scripts/bench/bench-product-fundamentals.js`, `bench-seek.js`, `verify-preview-parity.js`, `verify-product-parity.js` (novos); `package.json` (`check` inclui `visual-index.js`).
