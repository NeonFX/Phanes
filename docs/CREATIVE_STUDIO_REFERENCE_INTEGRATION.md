# Creative Studio — integração das referências visuais (`reposreferences/`)

Data: 2026-11-16. Escopo: estudar os cinco repositórios de `reposreferences/`, extrair **conhecimento visual** (não só código), evoluir o Creative Engine/Creative Kit com primitivas combináveis, melhorar a percepção de mídia real e a revisão temporal, e provar com um antes/depois real de ~28 s do vídeo da prova anterior (`.qa/autodirector/proof/final.mp4`).

Regra deste documento: **"integrado"** só para o que roda no produto e foi exercitado na prova ou em verificação. O que foi apenas estudado aparece como estudado.

---

## 1. Repositórios

| Repositório | O que é | Stack | Técnicas relevantes | Sobreposição com o Creative Studio |
|---|---|---|---|---|
| `hyperframes/` | Renderizador HTML→vídeo com contrato de seek, registro de ~450 blocos/componentes, CLI e skills | TypeScript, Puppeteer, GSAP/WAAPI | contrato determinístico de seek, adapters de animação (WAAPI), blocos de transição/tipografia/câmera | Alta: o contrato `creative-composition/1` já é compatível; 457 itens já importados como catálogo `draft` (trabalho anterior) |
| `herk-edit-kit-main/` | Kit editorial para agentes: filosofia de movimento, biblioteca de estilos, 15 skills | Markdown + HTML/CSS/JS de exemplo | `MOTION_PHILOSOPHY.md` (motivo antes de efeito, sobreposição, hierarquia), cards e estilos | Alta: 406 itens já no catálogo; skills comparadas em `CREATIVE_STUDIO_CAPABILITY_AUDIT.md` |
| `motion-canvas-main/` | Biblioteca de animação procedural por código (geradores, árvore de nós, sinais) | TypeScript, Canvas 2D, Vite | árvore de nós com transformações compostas, tweens encadeados com sobreposição, `spring`, morph de formas, câmera como nó | Média: o Creative Studio não tinha árvore de nós nem sequências como dados |
| `motion3js-main/` | Playbook de motion com Three.js (cena 3D, câmera, luz) | Three.js, Markdown | dolly/órbita, profundidade/parallax, luz como direção de olhar | Baixa–média: Three.js já disponível no sandbox; faltavam parallax 2D e desfoque por profundidade |
| `Motion-Graphics-MAX/` | Pacote comercial de motion (guia PDF, kit, looks, SFX, exemplos) | HTML/CSS/JS, áudio | linguagem de looks (luz, grão, vinheta), ritmo de revelação, kinetic type | Média como **estudo**; licença proíbe redistribuição |

## 2. Licenças

| Repositório | Licença | Classificação | Uso permitido aqui |
|---|---|---|---|
| HyperFrames | Apache-2.0 | reutilizável com atribuição | código e catálogo (já importado antes; nada novo copiado nesta etapa) |
| Herk Edit Kit | MIT (+ `THIRD_PARTY_NOTICES.md`) | reutilizável com aviso | catálogo (já importado antes); conceitos |
| Motion Canvas | MIT | reutilizável com aviso | **somente conceitos** nesta etapa — reimplementados do zero (seção 5) |
| motion3js | sem arquivo de licença | **todos os direitos reservados** | somente estudo; nenhum código |
| Motion Graphics MAX | proprietária (comprador) | **estudo apenas** | nada redistribuído: kit, guia, looks e SFX ficam fora do repositório; a licença também veda usar os sons para treinar IA |

As seis categorias usadas na auditoria: (1) reuso direto permitido, (2) reuso com atribuição, (3) só conceitos, (4) só estudo, (5) proibido redistribuir, (6) sem licença = tratar como (4). Nenhum script de terceiros foi executado; os repositórios foram lidos como texto.

## 3. Técnicas analisadas

Extraídas como **mecanismos**, não como cenas (catálogo em `src/assets/creative-runtime/techniques.json`, 23 técnicas em 12 categorias, cada uma com `what/when/limits/cost/requires/params/example/combines/provenance`):

- **câmera**: seguir um objeto com atraso (Motion Canvas: câmera como nó; MAX: "câmera que respira"); enquadrar uma região medida; dolly/órbita 3D (motion3js);
- **espaço**: camadas de parallax por profundidade, desfoque por profundidade;
- **transformação**: árvore de nós com matrizes compostas (Motion Canvas); morph entre formas por reamostragem;
- **tipografia**: layout palavra a palavra com tempos da fala, texto em caminho;
- **revelação**: máscara wipe/íris, traço progressivo;
- **continuidade**: objeto persistente que muda de papel entre planos (a gravação vira cartão, depois volta à tela);
- **transição**: movimento espacial, *match* de forma;
- **composição**: hierarquia por escala, caminho de atenção;
- **mídia real**: UI dentro da composição com vários recortes de um único `<video>`, enquadramento que não corta rosto;
- **sincronia AV**: estados ancorados na fala;
- **movimento**: mola com redirecionamento contínuo, antecipação/overshoot, sobreposição/follow-through, desfoque de velocidade;
- **look**: luz e sombra, WAAPI sobre DOM.

## 4. Diretamente reutilizado

Nada de código novo foi copiado nesta etapa. Continuam em uso (de etapas anteriores, licenças compatíveis): os 863 itens de catálogo HyperFrames/Herk, o adapter WAAPI do HyperFrames e o *path traveler*. A escolha foi deliberada: as técnicas úteis da Motion Canvas dependem do runtime dela (geradores, sinais, Vite), que é redundante com o Creative Engine.

## 5. Reimplementado originalmente

`creative-kit/2` (`src/assets/creative-runtime/creative-kit.js`), escrito do zero, com a proveniência do **conceito** citada no próprio arquivo:

| Grupo | Funções |
|---|---|
| movimento | `anticipate`, `overshoot`, `springTrack` (mola por superposição: redirecionar sem salto), `follow`, `followCamera` |
| sequência | `sequence` (passos com `overlap/gap/at`), `stagger` (com `from: center/end`) |
| árvore de nós | `node`, `drawTree`, `worldMatrix`, `locate` (DOMMatrix) |
| câmera/profundidade | `parallax`, `toScreen`, `rectToScreen`, `depthBlur` |
| máscaras | `wipe`, `iris`, `clipBox` |
| formas | `boxMix`, `roundRectPath`, `pathAt`, `resample`, `circlePoints`, `rectPoints`, `morph`, `polyPath` |
| tipografia | `layoutText`, `fitText`, `drawText` (devolve caixas por palavra), `textOnPath` |
| look | `glow`, `shadowed`, `vignette`, `lightPool`, `grain` |
| mídia/enquadramento | `drawMedia`, `frameRegions` (recorte que mantém regiões e nunca corta parcialmente um rosto), `cameraForRect`, `regions`, `regionsAt` |
| fala | `cueSpan`, `speechTimes` |
| rastreio de UI | `brightestColumn` (acha a linha de reprodução/divisória clara no quadro atual) |

## 6. Rejeitado, com justificativa

| Item | Motivo |
|---|---|
| Runtime da Motion Canvas (geradores, sinais, editor Vite) | framework redundante com o Creative Engine; segundo modelo de tempo |
| Código do motion3js | sem licença |
| Kit, looks, guia e SFX do Motion Graphics MAX | licença proíbe redistribuição; SFX não podem alimentar IA |
| Pacote de shader-transitions do HyperFrames | WebGL pesado sob SwiftShader (render por CPU) e efeito gratuito para o tipo de vídeo-alvo |
| "Templates" de cena por técnica / uma ferramenta MCP por técnica | contrário ao objetivo: o catálogo descreve mecanismos e o agente compõe |

## 7. Novas capacidades do Creative Engine

- **`sync.regions`** (`creative-engine.js` → `resolveContext`): na criação, mede rostos, faixas de texto e conteúdo da mídia nos instantes pedidos e grava em `__creativeContext.regions` (entra no hash; render continua função pura). Usado por `regionsAt`/`frameRegions` dentro da composição.
- **Vídeo seguindo os cortes da edição** (`creative-render-worker.js`): `<video data-segments='[[t0,src0],…]'>` mapeia o tempo local da composição para o tempo da origem por trechos; o seek acontece **antes** de `__creativeRender` (antes era depois, e `drawImage(video)` via o quadro anterior).
- **Mídia declarada legível em pixels** (`creative-source.js`): `<img/video/audio>` com `asset:` recebe `crossorigin="anonymous"`; o servidor do worker já responde `Access-Control-Allow-Origin: *`. Sem isso o frame de origem opaca deixava o canvas *tainted* e `getImageData` falhava. Não amplia acesso: só os assets que a composição declarou.
- Impressão digital da biblioteca: `creative-kit/2+`.

## 8. Creative Kit

Ver seção 5. Princípios: funções puras de `t` (determinismo verificado por captura em ordem embaralhada), nada de estado global entre quadros, custo baixo em CPU. Exemplo mínimo de cada técnica em `techniques.json`. `brightestColumn` é o único que lê pixels e depende da seção 7 (CORS).

## 9. MCP

- `creative_catalog action=techniques`: busca (`query`, `category`, `limit`) devolve resumos; `techniqueId="a,b"` devolve o detalhe; `includeRejected` mostra o que foi rejeitado e por quê.
- `creative_review action=framing`: mede um trecho da timeline (ou uma observação existente) — rostos (BlazeFace com recortes sobrepostos), rostos **medidos na origem e projetados pela transformação do clipe**, faixas de texto, ocupação — e sinaliza `FACE_CUT`, `EMPTY_FRAME`, `TEXT_TINY`, `FACE_LOST`, com folha anotada.
- `creative_review action=regions`: regiões medidas em px da origem para uma mídia (cache por arquivo).
- `creative_review action=observe`: agora também devolve `movements` (início, fim, pico, razões de início/fim) e `movementSheet` (5 quadros por movimento, incluindo antes do início e depois do fim), e sinaliza `MOTION_HARD_STOP`.
- `creative_composition create`: aceita `sync.regions`.

Nenhuma ferramenta nova por técnica.

## 10. Editor manual

Sem mudança de UI necessária: o Inspector (`web/editor/js/creative.js`, `paramForm`) já gera formulário a partir do `parameterSchema` da composição (cor → seletor, texto → campo, listas → JSON). A composição da prova expõe `accent`, `removedLabel` e `steps`. **Não verificado visualmente no app nesta etapa.**

## 11. Análise visual

`src/core/visual-framing.js` + `vision-worker.js`:

- **rostos**: detector em quadro inteiro + 9 recortes de meia escala (rostos pequenos dentro de UI gravada); decodifica cada instante uma vez a 2× e recorta em memória (de 371 s com *timeout* para ~100–130 s em 41 amostras); limiar 0,8 (abaixo disso havia falsos positivos em áreas escuras/plantas com 0,56–0,76; rostos reais ≈ 0,97);
- **rosto cortado**: o detector não vê um rosto do qual só aparece o queixo; por isso a geometria — rosto medido na origem levado ao quadro pela transformação do clipe — sinaliza também "logo fora da borda" (corpo em quadro, cabeça cortada);
- **cobertura** (corrigido nesta etapa): um vídeo só conta como escondido se a camada acima é uma composição/gráfico que **neste instante** cobre o quadro (estado avaliado com keyframes: escala ≥ 1, sem deslocamento, opacidade ≥ 0,99) **e é opaca — medido no alfa dos quadros de amostra do render aprovado**. A versão anterior exigia `!transform.scale`, que nunca era verdade (clipes anexados têm `scale: 1`), e gerava `FACE_CUT` falsos sob composições opacas;
- **revisão coerente**: framing sobre uma observação antiga não projeta rostos se a timeline mudou desde então (`mappedFacesSkipped`), em vez de misturar revisões;
- **texto**: faixas por contraste/bordas, sem OCR — localiza linhas e mede altura; não lê.

## 12. Revisão perceptual

- **movimentos** (`perceptual-review.js`): segmentos de movimento suavizado (≥ 0,45, tolerância 0,15 s, mínimo 0,25 s) com pico e posição do pico. Corrigido nesta etapa: as razões de início/fim agora são medidas no movimento bruto dos quadros realmente ativos; antes, a suavização acrescentava um quadro de cauda após uma parada seca e a razão final ficava ≈ 0,33 — `MOTION_HARD_STOP` (> 0,7) praticamente nunca disparava. Verificado com um caso de parada seca e um de *ease in/out* (este não dispara);
- **folha de movimentos**: 5 quadros por movimento (início −0,1 s, 25 %, meio, 75 %, fim +0,1 s), para julgar começo e fim, não só o meio;
- **legibilidade** (existente) foi o que apontou, no rascunho 1, dois textos visíveis por 0,2 s.

## 13. Antes/depois

Trecho: timeline 9,36–37,16 (27,8 s), a sequência do processo (9–27 s) mais o enquadramento problemático da gravação real (punch-ins em cut5/cut6/cut9).

Arquivos (prova isolada em `.qa/reference-integration/`; projeto QA `proj-e9d4a23e375d`, nenhum projeto real tocado):

- antes: `before/before-9.4-37.2.mp4` (recorte do `final.mp4` anterior);
- depois: `after/after-9.4-37.2.mp4` (export real 1080p do mesmo compositor do editor, `render_export` com `range`);
- lado a lado: `deliverables/before-after-side-by-side.mp4`;
- quadros pareados: `deliverables/before-after-frames.jpg` → `docs/images/refint-before-after.jpg`;
- movimento: `docs/images/refint-after-movements.jpg`; enquadramento: `docs/images/refint-before-framing.jpg`, `docs/images/refint-after-framing.jpg`; beat das cenas: `docs/images/refint-scenes-beat.jpg`;
- registro de todas as chamadas MCP (argumentos, resultados, tempos): `.qa/reference-integration/mcp-calls.jsonl`; passos revisados em `steps/*.json`.

![Antes (esquerda) e depois (direita), 8 instantes pareados](images/refint-before-after.jpg)

**Medido com as mesmas ferramentas nos dois** (`framing` a 1,5 amostra/s, 41 amostras; `observe` a 12 fps):

| Medida | Antes | Depois |
|---|---|---|
| `FACE_CUT` (cabeça cortada por punch-in) | 15 amostras (cut5, cut6, cut9) | 0 |
| `EMPTY_FRAME` | 2 trechos: 6,1 s (ocupação 1–4 %) e 8,1 s (6–10 %) | 0 |
| ocupação média | 0,245 | 0,287 |
| `TEXT_TINY` | 8/41 amostras | 16/41 amostras (ver seção 15) |
| movimentos detectados | 4 | 11 |
| textos rápidos demais (legibilidade do render) | — | 0 |

**Decisões** (cada uma motivada pela evidência da etapa anterior):

1. Diagnóstico do antes: o processo era uma linha fina num quadro vazio (EMPTY_FRAME 6,1 s + 8,1 s) e a tela real entrava com punch-ins que cortavam a cabeça (FACE_CUT geométrico). A fala diz "Veja na tela do editor… cada frase tem seu horário… a linha acompanha o vídeo": a evidência real precisa ficar legível.
2. Conceito: **a própria gravação é o objeto que o processo transforma**. Ela sai da tela cheia e vira cartão ("4 etapas"); a fala sai dela como texto; o texto mostra o corte com **dados reais** da gravação crua (falsa largada "Depois, usa essa." e pausas de 0,26/0,50/0,14 s, total −2,3 s) e recolhe com mola; trechos viram cenas com miniaturas do próprio material; a revisão passa por elas; tudo volta à gravação, que se abre na interface real.
3. Na interface real, em vez de punch-in: **desmontar** a UI em partes legíveis — cartão da frase ampliado 2,15×, prévia com o rosto escolhida por `frameRegions` com os rostos **medidos** como `avoid`, faixa da timeline com a linha de reprodução **rastreada no quadro** (`brightestColumn`), rótulo que a segue e anel no botão "Ir para trecho" ligado à linha. Remonta à tela cheia no fim para casar com o corte seguinte.
4. Rascunho 1 → 2: o fio da fala cruzava o texto (passou a terminar no início da linha falada); "−2,3 s" ficava 0,2 s (virou resultado persistente no trilho de etapas); "o processo" não era falado (removido).
5. Final v3 → v4: o `framing` do depois ainda marcava `EMPTY_FRAME` de 7,5 s nas cenas — eram cartões escuros com miniaturas ilegíveis (um quadro 1920 encolhido). Concordei com a medida; miniaturas refeitas no tamanho do cartão com quadro real, palavras, falsa largada riscada e cenas numeradas. Os `FACE_CUT` restantes eram falsos (vídeo coberto pela composição opaca) — corrigido no analisador (seção 11), não escondido.
6. Honestidade de medida: as faixas de texto medidas no cartão da frase são as linhas da frase; o carimbo de tempo mono pequeno **não** é detectado. O sublinhado, portanto, marca "frase", não "horário".

**Técnicas usadas** (todas do catálogo): `continuity.persistent-object`, `real-media.ui-inside-composition` (um `<video>` com `data-segments`, vários recortes por `drawMedia`), `real-media.face-safe-framing` (`frameRegions` + `regionsAt`), `typography.kinetic-layout` (palavras nos tempos da fala), `motion.spring-retarget` (recolhimento da linha removida, lupa da revisão), `motion.anticipation-overshoot`, `motion.overlap-follow-through` (fio da fala com `follow`), `camera.follow-object` (deriva lenta com `followCamera`, neutra na volta à tela), `av-sync.anchor-states` (todos os instantes por `cue()`, com fallback), `look.light-and-shadow` (`lightPool`, `shadowed`, `vignette`, `grain`), `reveal.progressive-stroke`.

**Sem código especial**: a composição (`.qa/reference-integration/src/process-v1.html`) usa só o kit, `sync` e `sync.regions`. As três mudanças de engine (seek antes do render, `data-segments`, CORS de mídia declarada) são gerais e foram encontradas porque a prova as exigiu.

## 14. Custos de render

Máquina local, render por CPU (SwiftShader), 3 sandboxes em paralelo, trechos de 4 s:

| Etapa | Tempo |
|---|---|
| criar composição com `sync.regions` (5 instantes, regiões em cache) | 1,1 s |
| rascunho (meia largura, meio fps, 27,8 s) | 77–87 s de parede; ~404 ms/quadro de worker |
| final 1080p30 (876 quadros) | **202 s de parede** (7,3× tempo real); worker 567 s, dos quais **seek de vídeo 388 s** e captura 140 s |
| `observe` 27,8 s | 68–86 s |
| `framing` 41 amostras (com rostos) | 99–204 s (detector 52–59 s; o resto é decodificação/projeção) |
| export do trecho (NVENC) | 44,5 s |

O gargalo da composição é o **seek do `<video>` por quadro** no Chromium sem GPU (68 % do tempo de worker), não o desenho.

## 15. Limitações

- `TEXT_TINY` dobrou no depois: a tela cheia da UI ("Veja na tela do editor", intencional) e a faixa da timeline mostrada 1:1 (está ali pela linha de reprodução, não para leitura). O detector não sabe a intenção; o veredito é meu e pode ser contestado.
- O cartão da frase é ampliado 2,15×; o carimbo de tempo (≈ 8 px na origem) continua pequeno e não é detectado como texto.
- `brightestColumn` acha "a coluna clara mais forte": funciona nesta UI (linha branca sobre faixa escura); em outra interface pode pegar outra divisória. É rastreio simples, não detecção semântica.
- Regiões (rostos/texto) são medidas em instantes amostrados (aqui 5); entre amostras vale a mais próxima.
- O detector de rosto é BlazeFace *short range*: perfis, rostos pequenos fora dos recortes e oclusões podem passar; o limiar 0,8 troca falsos positivos por possíveis perdas (`FACE_LOST` informa).
- Ocupação e texto são heurísticas de contraste; não julgam beleza nem intenção (`notJudged` em cada registro).
- O beat das cenas melhorou, mas ainda deixa a metade inferior do quadro vazia; é a parte mais fraca do depois.
- `MOTION_HARD_STOP` foi corrigido depois da medição do depois: a contagem de paradas bruscas da tabela (0) usa a métrica antiga e não foi refeita.
- Sem avaliação estética numérica: as comparações são medidas declaradas e inspeção dos quadros.
- O Inspector não foi verificado visualmente com esta composição nesta etapa.

## 16. Próximos gargalos

1. **Seek de vídeo no render**: decodificar a mídia uma vez (WebCodecs ou quadros pré-extraídos por FFmpeg servidos como imagens) em vez de `video.currentTime` por quadro — maior ganho disponível (≈ 2/3 do tempo).
2. **Texto pequeno de UI**: OCR leve local para distinguir carimbos/rótulos de linhas de texto e permitir "ampliar o que a fala cita".
3. **Rastreio de UI** além da coluna clara: diferença entre quadros restrita a uma região para seguir cursores, seleções e cliques.
4. **Regiões contínuas**: interpolar entre amostras (ou amostrar mais onde a câmera da gravação se move).
5. **Juízo de intenção para `TEXT_TINY`**: permitir que a composição declare regiões "contexto, não leitura" para o analisador não misturar com texto que precisa ser lido.
