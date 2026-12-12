# Open Creative Engine

O Phanes mantém Tauri, Node, Faster-Whisper, FFmpeg/NVENC, compositor Canvas e a timeline canônica. O agente conectado pelo MCP decide narrativa e estilo; o Core fornece medidas, contratos, execução e evidências. Não há modelo criativo interno nem API paga obrigatória.

## Reutilização e catálogo

O inventário auditado é `CREATIVE_REUSE_INVENTORY.json`: dez repositórios, commits fixos, arquivos de implementação examinados, licenças, dependências e decisões. Herk fornece 406 cards e 15 documentos de workflow; HyperFrames fornece 457 registros de blocos/componentes. Código elegível é distribuído com seus avisos. Nenhuma mídia AIS é incluída. Tokens são próprios, fontes OFL locais, GSAP e Three.js são pacotes locais fixos. Não há dependência de CDN durante o render.

Os 863 registros se dividem em 743 compatíveis após adaptação, 108 pendentes de dependências/assets e 12 bloqueados por licença/marca. Esses números **não significam 743 variantes visualmente homologadas**. Cada combinação de fonte, parâmetros e assets precisa de render determinístico, inspeção real e aprovação antes de entrar na timeline. A aprovação fica na composição do projeto; não promove silenciosamente todo o catálogo a pronto. Não houve revisão humana individual de todos os cards.

`scripts/vendor/import-creative-catalog.js` gera o catálogo a partir dos checkouts auditados em `.qa/open-engine/sources`; não executa scripts upstream. `scripts/vendor/audit-creative-sources.js` gera o inventário. Os fontes elegíveis já estão incluídos, portanto o usuário final não precisa clonar os repositórios.

O runtime completo HyperFrames, Remotion, Motion Canvas, Auto-Editor e MakeMyClip não foi incorporado. Modelos WhisperX/SAM 2 continuam opcionais e não instalados. Motion3js não tinha licença geral na raiz: apenas conceitos técnicos foram estudados; a cena de demonstração foi escrita com APIs públicas Three.js. OTIO tem bridge funcional opcional para a biblioteca oficial Python, sem promessa de paridade visual em outros editores.

## Fluxo manual

Abra um projeto, Biblioteca → Creative. Pesquise o catálogo e edite slots/parâmetros; ou crie uma composição em Código ou Camadas. No projeto, renderize a composição, veja os frames e o vídeo, registre a revisão e então insira na timeline. Editar a fonte invalida a aprovação. Uma edição não substitui automaticamente a mídia já vinculada aos clips: depois de revisar a nova versão, use atualizar clips, preservando cortes, transformações e keyframes. Faixas/clips bloqueados e revisões concorrentes são respeitados.

Código livre expõe fonte e parâmetros. Camadas estruturadas expõem hierarquia, tempo e transformações. Não há promessa de controles individuais para objetos arbitrários de JavaScript. A aba Motion clássica continua como criadora de modelos; novos renders também passam pelo contrato e pela revisão Creative. Mídias legadas renderizadas continuam utilizáveis. Código legado sem mídia não é executado implicitamente: deve ser recriado e revisado.

## Contrato `creative-composition/1`

Uma composição contém modo `library`, `modular` ou `code`; nome; duração de 0,5–60 s; FPS de 1–60; dimensões; seed; parâmetros e JSON Schema limitado; assets declarados; fonte; licença/proveniência; hash e revisão. Máximo 512 KiB de fonte, 128 KiB de parâmetros, 40 assets PNG/JPEG/WebP/MP4/WebM (512 MiB por arquivo, 1 GiB por composição). Só mídias já importadas no projeto são autorizadas. Dimensões de captura chegam a 1920 px de largura. As restrições são orçamentos de execução, não limites de quantidade de templates.

Exemplo mínimo de Código:

```html
<canvas width="1280" height="720"></canvas>
<script>
const x = document.querySelector('canvas').getContext('2d');
window.__creativeRender = (t, p) => {
  x.clearRect(0, 0, 1280, 720);
  x.fillStyle = p.color || '#b4a1ee';
  x.fillRect(100 + t * 40, 200, 240, 120);
};
</script>
```

Também são aceitos timelines GSAP pausados em `window.__timelines` e eventos `hf-seek`, inclusive `waitUntil`. GSAP é localizado pelo adaptador; Three.js pode ser importado com `import * as THREE from 'three'`. Não há resolução arbitrária de pacotes, addons ou scripts da internet. Dependências ausentes geram erro, sem substituir a cena por um desenho genérico. `asset:ID` em atributos aponta para assets declarados. Áudio é inserido nas faixas canônicas; composições não executam sua própria mixagem.

O render busca amostras início/meio/fim e repete os tempos em ordem inversa, exigindo hashes PNG idênticos. Quando os hashes divergem, ainda passa se a diferença for só ruído de rasterização: Δ≤1 em até 5% dos pixels ou Δ≤2 em até 0,05%. O resultado fica registrado em `diagnostics.rasterNoise`; acima disso, o render falha. Depois produz WebM VP9 lossless com alpha, com `-deadline realtime -cpu-used 8`. O modo segue lossless: o framemd5 é idêntico, inclusive o alpha. A largura padrão do render completo é a do projeto, até 1920; antes era 1280, e o export 1080p ampliava o overlay 1,5×. Em modo biblioteca sem `duration` explícita, a duração é a mínima declarada pelo componente. `spec.formatWarning` avisa quando a proporção do componente difere da do projeto. Slots de texto aceitam ênfase segura (`em`, `strong`, `b`, `i`, `br`, sem atributos); outras tags viram texto. O servidor de assets do worker atende HTTP Range (206); sem isso, cada seek de `<video>` baixava o arquivo inteiro. Não é uma prova formal de determinismo em todo tempo possível. O cache incorpora fonte, parâmetros, assets, adaptador, worker, versões das bibliotecas, intervalo e resolução, e verifica hashes dos arquivos antes de reutilizar. Um render parcial pode ser inspecionado; apenas o render completo revisado habilita inserção. Atualizações exigem `expectedHash`; operações na timeline usam `expectedRevision`.

A aprovação também fixa o nome e SHA-256 do WebM completo e o ID da evidência. Trocar a resolução de render exige aprovação dessa variante; consultar um cache restaura a variante correta. Aprovar somente stills/um trecho não autoriza inserir o vídeo completo. O hash da mídia é verificado antes de inserir/atualizar clips. Na importação do ZIP, esse vínculo permanece verificável mesmo sem o cache de render.

## Isolamento

O backend nunca avalia a fonte do agente em Node/Rust. Um supervisor nativo inicia o worker fixo suspenso e o inclui num Windows Job antes de retomá-lo: memória agregada 1536 MiB, CPU 50%, até 20 processos, limite 600 s e encerramento dos descendentes. Um novo perfil Chromium é aberto por pipe, com ambiente reduzido, sem segredos ou perfil do desktop. O sandbox Chromium permanece habilitado. O HTML fica em iframe de origem opaca (`sandbox=allow-scripts`) com CSP `default-src 'none'`, rede/worker/objetos/formulários/base bloqueados e dependências locais explícitas. O servidor efêmero serve somente arquivos autorizados com token, sem rotas da API desktop. O texto da fonte não é a barreira de segurança.

O worker usa render software Three.js/SwiftShader dentro do orçamento. Executar composições exige Windows, Edge/Chrome instalado e `creative-studio-sandbox.exe` disponível. Se faltarem, o engine bloqueia a execução. Não há fallback sem isolamento nem uso de `--no-sandbox`. A fila tem um render ativo e até quatro pendentes, lease por composição, jobs persistidos, cancelamento e retomada por cache após interrupção. O render de composições é separado só como etapa de geração de mídia: preview/export usam a mesma timeline e compositor existentes.

## MCP e direção

As sete ferramentas novas usam `action` para limitar a superfície anunciada:

| Ferramenta | Uso |
|---|---|
| `creative_catalog` | capacidades, busca paginada, metadados, slots, licenças, 15 workflows |
| `creative_composition` | criar/editar, render parcial/completo, status/cancelar, revisar, inserir/atualizar clips |
| `creative_assets` | busca local/online autorizada, proveniência/licença, decisões, repetição por intervalo de origem, pedidos de geração |
| `creative_reference` | frames e medições de vídeo importado, observações com timestamps, perfil original |
| `creative_preferences` | proposta, ativação explícita, rejeição, retirada e desfazer histórico |
| `creative_review` | inspecionar, abrir problema, corrigir, renderizar intervalo e registrar resultado |
| `creative_interchange` | estado e exportação opcional OTIO |

Permissões read/edit/render são verificadas por ação; uma ferramenta de busca não dá permissão de escrita ou execução. A interface manual usa as mesmas operações via API local. Não há dependência de um cliente MCP específico. São 133 ferramentas anunciadas no total nesta versão, incluindo as existentes.

Antes de planejar, leia preferências ativas, material, transcrição, storyboard e evidências. Escolha cortes e gráficos com justificativa. Heurísticas de retomadas são sugestões que exigem decisão explícita; negação e contraste em português recebem atenção para não cortar explicações semanticamente diferentes. Uma semelhança lexical não prova erro de fala. Os clips vinculam uma versão renderizada explícita; exports não promovem drafts novos silenciosamente.

O fluxo de referência separa medições do Core de observações do agente e da direção original. Não clona cenas, marcas ou música nem transfere direitos. Preferências persistem por workspace/perfil; feedback começa como proposta e nunca reescreve produções sozinho.

Revisões trabalham em até 30 s. Abrir um problema reserva um ciclo da produção; corrigir aplica um lote com revisão esperada e bloqueios manuais; render usa só o intervalo; fechar exige preview concluído da revisão atual e observações. O limite de ciclos existente continua válido. Frames e trechos são orçamento do cliente, não notas inventadas de retenção.

## Assets, serviços e custos

A busca local indexa metadados, descrições, tags, hashes e licença por arquivo. O ledger mostra intervalos e sobreposições reutilizadas; relevância e continuidade são decisões do agente. Pexels exige `PEXELS_API_KEY`. Openverse é um conector de busca sujeito a disponibilidade e limites da API. Ambos exigem `allowOnline=true`, enviam só a consulta e devolvem links e direitos a revisar. Não fazem download automático. Pixabay, Freesound e Wikimedia foram avaliados, mas não têm conectores habilitados. Não houve chamada de geração paga nem envio de gravações.

Geração é um pedido persistido com autorização e teto de custo para um agente/provedor externo, seguido de importação local e proveniência. Não é uma implementação de geração de vídeo/voz nem um serviço já contratado. Cada arquivo mantém seus direitos; a licença de um catálogo não licencia toda a mídia encontrada nele.

Para OTIO configure `CREATIVE_STUDIO_OTIO_PYTHON` com um Python separado que tenha `opentimelineio`. O bridge preserva lanes/gaps, referências, intervalos e speed linear; efeitos/transforms/legendas ficam em metadados com warnings. O ZIP nativo completo é o formato de editabilidade integral. Essa dependência não aumenta a instalação padrão.

## Verificação e distribuição

`npm run creative:verify` executa os pontos críticos de isolamento, determinismo, aprovação, cache, export com alpha, concorrência de revisão e preferências. `npm run check` inclui parsing ES-module real do editor. `node scripts/verify/verify-project-manager-portability.js` verifica nove cenários existentes. `npm run desktop:installer` gera supervisor, desktop, runtime e NSIS. Nenhum teste sintético é certificado editorial.

O relatório de homologação e suas limitações está em `OPEN_CREATIVE_ENGINE_DELIVERY.md`. Ele distingue a demonstração real, as correções, as medições e o aceite editorial que ainda exige material bruto/referência e escuta humana.


## Portabilidade e timebase (14/11/2026)

Composições aceitam FPS racional e usam por padrão a taxa atual da timeline; o render recebe a razão exata. HTML servido pelo worker declara UTF-8, inclusive quando a fonte não possui meta charset.

Pacotes v2 incluem as amostras e o resultado da evidência ativa, sem transportar o cache completo. Uma importação só conserva a aprovação se fonte, parâmetros, dependências/assets, bibliotecas, worker/adaptador, amostras e bytes do render corresponderem. Se o pacote leve não contém as mídias necessárias, a aprovação é invalidada; render/revisão após relink continuam disponíveis. Pacotes v1 permanecem legíveis, mas aprovações sem evidência verificável não são presumidas válidas. Detalhes e evidência de round-trip: [PROFESSIONAL_EDITING_FUNDAMENTALS.md](../historico/PROFESSIONAL_EDITING_FUNDAMENTALS.md).

## Extensões profissionais (15/11/2026)

Resumo; detalhes, medições e pendências em [CREATIVE_STUDIO_PROFESSIONAL_CAPABILITIES.md](../historico/CREATIVE_STUDIO_PROFESSIONAL_CAPABILITIES.md).

- **`creative/kit`** (`src/assets/creative-runtime/creative-kit.js`): tempo (janelas, easing, `bezier`, `spring`, `track`), sincronia (`cue`, `env`, `marker`, `words`, `worldTime`), câmera 2D (`focusRect`, `cameraTrack`, `motionBlur`) e 3D pinhole (`camera3d`, `project`), tipografia por palavra (`revealWords`, `splitWords`/`animateWords`, `wordsFromSpeech`) e traçados progressivos (`strokePartial`, `drawSvgPath`). Funções puras de `t`.
- **`sync`** em create/update preenche `window.__creativeContext` (palavras da timeline editada ou da gravação, envelope RMS por quadro, marcadores) em tempo local; `timeOffset` dá um relógio de mundo comum a várias composições. O contexto entra no `sourceHash`: mudar o corte e reaplicar `sync` invalida a revisão, como deve. `syncState` (em list/get) detecta quando fala, marcadores, áudio ou a posição do clipe anexado mudaram; `attach`/`refresh` recusam com `SYNC_STALE` até `resync` (ou `allowStaleSync`).
- **Render**: `quality: "draft"` (meia largura, meio FPS, não aprovável); blocos de 4 s em sandboxes novos, em cache, retomáveis e paralelos (`parallel` 1–4, padrão por núcleos/RAM); `timing` por fase em todo resultado; encoder que morre informa o quadro.
- **Edição**: `parametersPatch`, `sourceEdits`, `history`/`revert`; `sheet` (folha de contato); `attach` com `segments`.
- **Regra de canvas**: sob SwiftShader, `ctx.filter` em canvas acelerado pode repetir a camada filtrada do quadro anterior (medido: círculo com blur duplicado; a verificação de determinismo rejeitou o render). Use `canvas2d()` do kit (canvas em CPU + `reset()` por quadro) e poucos offscreens, que ocupam a memória do Job.

## Mundos ancorados na fala e invalidação seletiva (16/11/2026)

Ver [CREATIVE_STUDIO_AUTONOMOUS_CREATIVE_DIRECTOR.md](../historico/CREATIVE_STUDIO_AUTONOMOUS_CREATIVE_DIRECTOR.md) §3–4 e §12.

- **Âncoras de fala em `creative_world`:** keyframes de `state` e `roles` de objetos aceitam `at: { quote, nth, edge: start|end, offset, after }` no lugar de um número.
  - A âncora é resolvida na fala **editada** a cada `status`/`sync-shots`, em tempo de mundo.
  - Âncora sem correspondência é descartada e listada, nunca inventada (`action: anchors`).
  - `nth` começa em 0, como `cue()` do kit.
- **Invalidação seletiva:**
  - Cada plano recebe só os keyframes que podem afetá-lo (`at < shot.to`, mais o primeiro).
  - O hash compartilhado cobre fonte, esquema, assets, objetos, dimensões e sync, mas não o estado inteiro.
  - Mudar um keyframe tardio (ou mover a fala que o ancora) desatualiza só os planos posteriores.
  - Mudar a **fonte** continua desatualizando todos os planos: sem prova de independência, o cache não é reaproveitado.
  - Prática medida: corrigir por `statePatch` custa 1–2 planos; corrigir pela fonte custa o mundo inteiro.
- **Armadilha registrada:** um comentário `//` inserido no meio de uma linha de código autoral apaga o resto da linha. Aconteceu na prova e foi pego pelo `take-compare`, não pela inspeção de quadros.

## Kit 2, regiões medidas e mídia legível (16/11/2026)

- `creative/kit` passa a `creative-kit/2` (primitivas de câmera, profundidade, nós, máscaras, morph, tipografia, look, enquadramento e rastreio simples de UI); técnicas descobríveis por `creative_catalog action=techniques`.
- `sync.regions: [{ mediaName, times | start,end,every }]` grava rostos/texto/conteúdo medidos em `__creativeContext.regions` (entra no hash) — use com `regionsAt` e `frameRegions`.
- `<video data-segments='[[t0,src0],…]'>` faz o vídeo seguir os cortes da edição; o worker posiciona os vídeos **antes** de `__creativeRender`, então `drawImage(video)` vê o quadro certo. Prefira `preload="metadata"` (com `auto` a página não fica ociosa e o carregamento estoura 10 s).
- `<img/video/audio src="asset:…">` recebe `crossorigin="anonymous"` automaticamente: pixels de mídia **declarada** podem ser lidos (`getImageData`) sem quebrar o isolamento do frame de origem opaca.
- Custo medido: em 1080p o seek de `<video>` por quadro domina (≈ 68 % do tempo de worker). Ver [CREATIVE_STUDIO_REFERENCE_INTEGRATION.md](../historico/CREATIVE_STUDIO_REFERENCE_INTEGRATION.md).

## Cenas sobre filmagem e transporte de quadros (16/11/2026)

- `layout: 'overlay'` nas cenas narrativas: fundo transparente e véu de leitura só onde há texto;
  usado na produção cinematográfica (ver [CREATIVE_STUDIO_CINEMATIC_PRODUCTION.md](../historico/CREATIVE_STUDIO_CINEMATIC_PRODUCTION.md)).
- `emphasisTone` e conclusão `tone: 'credit'` mantêm a tipografia fiel ao sentido da fala.
- `mediaFrames` (quadros decodificados pelo FFmpeg no lugar do seek de `<video>`) é opt-in experimental:
  fora do Job custa ~230–345 ms/quadro e dentro do Job o renderer morre; o padrão permanece o seek
  verificado, sem afrouxar CSP, sandbox ou o Job.

## Prévia ao vivo no painel (10/12/2026)

O editor de composição (Modelos → Projeto → Editar parâmetros / Editar código) mostra a composição rodando: tocar, arrastar o tempo, mexer num parâmetro ou no código aparece na hora, sem renderizar. O que entra na timeline e na exportação continua sendo o render revisado.

- `src/core/creative/creative-live-preview.js` serve o mesmo documento do render (`prepareDocument`) por um servidor próprio, em outra porta, com token por sessão e a mesma CSP do worker (`sandbox allow-scripts`, sem rede). Rota da tela: `POST /api/creative-live` (não é ferramenta MCP). `parameters` e `html` no pedido valem só para a prévia; nada é gravado.
- Cada sessão usa um nome de host próprio (`pXXXX.localhost`). É outro site para o navegador, que o coloca em outro processo: laço infinito na composição não congela a janela, e recarregar depois de um travamento não herda o processo preso. Medido no Chrome e na janela real (WebView2).
- `src/assets/creative-runtime/live-preview.js` entra só no documento da prévia e repete os passos de `seekFrame` do worker (timelines pausadas, `hf-seek`, `.clip`, WAAPI, vídeos, `__creativeRender`). Conversa com o editor só por `postMessage`: `seek`/`ping` de um lado, `ready`/`frame`/`error`/`pong` do outro.
- `web/editor/js/creative-live.js` é o player: um pedido de instante por vez, recarga em iframe escondido que troca quando fica pronto (o instante não muda), e vigia: 3 s sem resposta remove o iframe e mostra o erro com "Recarregar".
- O botão de expandir põe a prévia por cima do monitor do editor (Esc volta); a escolha fica lembrada. O iframe não muda de lugar no documento, só passa a posição fixa: mover recarregaria a página.
- Limites: composição em camadas (`modular`) não tem prévia ao vivo; a prévia não mede determinismo nem os avisos de quadro (isso é do `look`/render); vídeo dentro da composição pode atrasar um quadro ao tocar.
- `scripts/verify/verify-creative-live.js` cobre posição igual à do render, parâmetro só na prévia, isolamento, token/host e o travamento.

## Resposta do render, contadores e determinismo (10/12/2026)

- Para o agente (MCP), o resultado do render vai enxuto (`compactRender` em `src/mcp/tools/creative.js`): instantes dos quadros em vez de caminhos, só o modo do backend, três números de tempo e até 8 textos rápidos demais, os piores primeiro. No caso medido caiu de 13,4 KB para menos de 2,5 KB. A tela (`transport: web`) e `result.json` seguem com tudo.
- Número que corre (contador, porcentagem) conta como um texto só, com o valor final, visível desde o primeiro valor (`mergeSpans` em `src/core/speech/text-timing.js`). Em render de trecho, texto que encosta na borda do trecho não é julgado: ele continua fora.
- O GSAP roda com `force3D: false` no documento montado. Com o padrão, o `translate3d` promovia o elemento a camada e a borda dependia do que a camada tinha mostrado antes: o mesmo instante diferia em 253 px (Δ36) no rascunho e o render caía como não determinístico sem a composição ter estado nenhum.
- Quando a falha é real, o erro diz a região em pixels da composição e o elemento que está nela (`div#bar.meter`), além das causas comuns.

## Vídeo por cenas com render reaproveitado (11/12/2026)

- `creative_composition action=create scenes=[id, …]` monta um vídeo em camadas com as composições em sequência (inícios calculados, duração = soma, tamanho e fps da primeira). Também aceita `{ compositionId, duration, parameters }` por cena.
- Cada camada é desenhada no próprio tempo local, então um bloco do render só depende das camadas que aparecem nele. A chave de cache do bloco usa só essas camadas, com o início relativo ao bloco, e os blocos são cortados nas fronteiras das cenas (`chunkKeyOf`, `sceneCuts` em `creative-engine.js`). O worker carrega só as camadas do bloco (`layerIds`).
- Medido num vídeo de 4 cenas de 4 s em 720p: mexer em uma cena renderizava tudo (22,7 s, 0 de 4 blocos do cache) e passou a refazer só ela (11 s, 3 de 4). Esticar a primeira cena em 1 s, que desloca as outras, reaproveita as três seguintes (11,3 s contra 28,3 s). O primeiro render caiu de 34,5 s para 16,5 s por não carregar camadas fora do bloco.
- Bloco reaproveitado em outra posição tem os instantes medidos (amostras, textos, avisos de quadro) deslocados junto.
- A cena agora vê o próprio contexto (duração, sincronia) dentro do vídeo, como quando é renderizada sozinha. Antes via a duração do vídeo inteiro.
- Correção: os parâmetros da cena eram copiados para dentro da camada e gravados no vídeo; mudar o texto de uma cena não chegava ao vídeo que a usava. Agora são lidos a cada montagem (parâmetros dados na própria camada continuam valendo).
- O vídeo guarda a versão de cada cena (`layerHashes`). Atualizar uma cena devolve `usedBy`; renderizar um vídeo com cena alterada devolve `staleScenes`. Para trazer a versão nova: `update` no vídeo só com `expectedHash`.
- Limite: vídeo em camadas montado antes desta mudança mantém os parâmetros congelados até ser remontado com as camadas sem `parameters`.

## Comparação de qualidade com o método do HyperFrames (11/12/2026)

- Medição: três pedidos iguais (lançamento, dado, tipografia cinética), cada um feito por um agente só com o guia do Phanes e por outro só com a skill do HyperFrames, todos renderizados no Phanes; um terceiro agente julgou as folhas de quadros sem saber a origem. Primeira rodada: HyperFrames 2 × 1 (lançamento por margem clara; dado e tipografia quase empatados). Nenhuma das seis chegou a nota de estúdio (6,4 a 7,6).
- O que explicou a diferença: história que começa pela tensão do público, um objeto que atravessa a peça, texto em tamanho de vídeo (não de interface), cor trocando na virada do argumento, uso do quadro inteiro, trechos parados.
- Resposta no guia: tema `peca` (studio action=guide topic=peca), escrito com nossas palavras: história em três frases, números antes do código, movimento, código que o render aceita, revisão como um estranho.
- Resposta nas ferramentas: avisos novos em look e render, `text_overflows_box` (texto sai do cartão) e `text_over_text` (dois textos pintados no mesmo lugar; atrás de placa opaca ou entrelinha apertada não conta). O aviso de contraste agora confere o que está pintado atrás do texto pelo ponto central e se cala quando o fundo é um elemento irmão.
- Limite: julgamento por quadros parados feito por modelo, três pedidos, uma execução de cada. Curvas, ritmo e som não foram julgados.

## Determinismo pelo estado dos elementos e peça motion sem voz (11/12/2026)

A medição às cegas de 11/12 (pedidos novos, Phanes pelo MCP real, em Mythos e Opus) mostrou dois defeitos do fluxo, corrigidos aqui.

**Reprovação falsa de animação.** O teste de determinismo comparava só pixels. O Chromium não rasteriza sempre igual um texto girando ou em escala: a mesma página, com exatamente o mesmo estado, saía com até 1.500 pixels diferentes (Δ4 a Δ8) depois de visitar outro instante. O render reprovava, apontava o elemento de cima naquele ponto (não o culpado) e o agente tirava a animação para passar.

- O worker agora guarda, em cada instante conferido, o estado de todos os elementos (`collectState`: transformação, opacidade, cores, recorte, filtro, traço, posição e tamanho, atributos de SVG, texto e pseudo-elementos).
- Na segunda visita, se os pixels diferem mas o estado é idêntico e a diferença é pequena (até 2% dos pixels, até Δ64), é desenho do navegador: passa e fica registrado em `diagnostics.rasterNoise` com `sameState: true`.
- Se o estado difere, o erro diz o elemento, a propriedade e os dois valores ("div#a has opacity = 1 on the first visit and 0 after…") e lista as causas comuns (dois tweens na mesma propriedade sem `immediateRender:false`).
- Conteúdo que não dá para ler (canvas, WebGL, vídeo) ou página com mais de 4.000 elementos mantém a regra antiga, só por pixels.

**Peça motion sem gravação e sem voz.** Não havia gênero nem caminho: `edit_brief` só oferecia `motion-ad` (fala obrigatória) e a ordem de trabalho do servidor era toda de gravação.

- Gênero `motion-piece` (18º): sem fala, começa em `produced`, estrutura tensão → virada → fecho; `edit_brief suggest` o propõe quando não há gravação nem áudio.
- Instruções do servidor: linha própria na ordem de trabalho. Tema `peca`: seção 6 (entrega) e a regra dos dois `fromTo`.
- A resposta do render final traz `delivery`: o WebM é a prova para aprovar; o vídeo do usuário sai de review → attach → export.
- O aviso de tempo de leitura deixou de mandar usar só o kit Canvas.

Cobertura: `verify-creative-engine` (erro com elemento e propriedade; texto girando e em escala passa) e `verify-retention` (18 gêneros).

## Passada rápida: a peça inteira medida sem render (11/12/2026)

`creative_composition action=scan` (motor: `creativeEngine.scan`, medidas em `creative-scan.js`) percorre a peça inteira a 10 amostras por segundo, em quadros de 192 px, sem codificar vídeo. Uma peça de 10–15 s em 1080p leva 9–14 s; o render final das mesmas peças levava 2–3 min, e era só nele que o tempo de leitura aparecia.

O que devolve, em `checks` com `fix`:

| Aviso | Regra |
|---|---|
| `nothing_changes` | mais de ~1,3 s em que, a cada meio segundo, menos de 3,5% das células do quadro mudam (deriva lenta conta como parado) |
| `long_final_hold` | o mesmo, no fim, por mais de ~2,6 s |
| `first_frame_empty`, `empty_frame_mid` | menos de 0,4% do quadro com conteúdo no começo, ou por 0,2 s ou mais no meio |
| `frame_underused` | por 1,5 s ou mais tudo o que aparece cabe em menos de 35% do quadro |
| `side_never_used` | um terço do quadro recebe menos de 4% do conteúdo na peça inteira |
| `text_too_fast` | tempo de leitura (a mesma regra do render) |
| corte, contraste, caixa, sobreposição, texto miúdo | os avisos de quadro do look, agora em todos os instantes |

`verified` lista o que foi conferido, para distinguir "conferido e limpo" de "não rodou"; `measured` traz os números (parte do tempo sem novidade, maior trecho, caixa média do conteúdo).

- Os limiares vieram da medição às cegas: as peças julgadas paradas tinham 49–55% do tempo sem novidade; as que enchiam o quadro, caixa média de 62–75%, contra 44–55% das vazias. Conferido nas doze peças: os avisos caem nos trechos que os avaliadores apontaram.
- Peça sem WebGL, canvas ou vídeo é desenhada direto em CPU (`--disable-gpu`): a GPU emulada (SwiftShader) custava ~500 ms por captura numa peça simples, contra ~50 ms. Os pixels do scan só servem para medir. O render final continua no SwiftShader; trocar ali mudaria os pixels aprovados e fica para uma avaliação própria.
- Correção junto: o tempo de leitura de uma composição fora da timeline marcava todo texto como "cortado pelo fim do vídeo" (usava a duração da timeline vazia).
- Não mede: ideia, riqueza do desenho, hierarquia, elemento de outro ato aparecendo antes da hora. Fundo em degradê forte infla a medida de conteúdo (erra para o lado de não avisar).

Cobertura: `verify-creative-engine` (peça com os cinco defeitos de propósito; peça limpa sem aviso; cache).

## Segunda medição e acabamento (11/12/2026)

Com determinismo pelo estado, gênero `motion-piece` e scan, a medição às cegas foi repetida só em Opus, com pedidos novos (`.qa/runs/qualidade-20261211/rodada2-opus`): o Phanes pelo MCP ficou à frente nos três pedidos com os três avaliadores (5,86 contra 4,76 do método do HyperFrames). Uma execução por braço; o braço de controle variou 0,5 ponto entre rodadas sem mudar nada. Acabamento foi o único critério sem vantagem, e ilustração a segunda nota mais baixa. O que entrou por causa disso:

- `words_glued`: frase dividida em um elemento por palavra em que duas ficaram sem espaço ("aos60?"); só avisa quando as outras palavras da mesma linha têm espaço e, no scan, quando dura três amostras.
- `text_cut_by_mask`: texto parado 0,7 s ou mais com menos de 85% dos glifos à mostra dentro de um `overflow:hidden` (revelação em andamento não conta; a folga da entrelinha não conta).
- O scan confere o determinismo em 10 pontos da peça, pelo estado: antes, um defeito no meio da peça só aparecia no render final, no bloco em que caísse.
- O erro de determinismo prefere a propriedade do próprio elemento à caixa do pai (que muda por causa do filho). Transformação identidade escrita pelo GSAP (CSS ou atributo SVG) é igual a nenhuma.
- Número que corre (rótulo que acompanha um cursor) deixa de ser cobrado como texto rápido demais.
- Tema novo do manual, `desenho`: desenhar o objeto e não a interface, um material por peça, construção em SVG por partes, tamanhos e áreas livres do vertical, regras por tipo de peça, acabamento.

Não havia biblioteca 2D pronta para apontar: a biblioteca visual é de modelos 3D e ícones de jogo. Falta medir o efeito desta rodada.

## Render em CPU para peças sem WebGL (11/12/2026)

No modo software o Chromium desenhava tudo pelo SwiftShader, uma GPU emulada no processador. Para DOM, SVG, CSS e canvas 2D isso é trabalho dobrado. Agora o motor escolhe por peça (`needsGl`): com three.js, shader, `creative/stage`, contexto webgl ou webgpu, continua no SwiftShader (`raster: 'gl'`); o resto é desenhado direto pelo rasterizador do Chromium (`--disable-gpu`, `raster: 'cpu'`). `opts.raster` força um dos dois; o valor entra na chave do render e em `renderer.raster`.

Medido em peças reais de 10 a 15 s, 1080p, render final completo:

| Peça | GPU emulada | CPU | SSIM | Alfa |
|---|---|---|---|---|
| vertical, feira de adoção | 245 s | 28 s | 0,9957 | idêntico |
| dados, carro e bicicleta | 214 s | 30 s | 0,9981 | idêntico |
| vertical com 17 desfoques | 90 s | 32 s | 0,9888 | idêntico |
| explicação, gráfico | 62 s | 31 s | 0,9998 | idêntico |
| explicação, cartões e gráfico | falhou (tempo esgotado num bloco) | 22 s | | |

- O quadro mais diferente da peça de menor SSIM foi conferido lado a lado: sem diferença visível (a diferença está em granulação e antisserrilhamento). Peça de teste com 3D, backdrop-filter, mix-blend-mode, blur, clip-path, mask, canvas 2D e ruído SVG: SSIM 0,9889, igual a olho.
- Em CPU nenhuma das peças teve ruído de rasterização entre visitas ao mesmo instante; no SwiftShader isso acontecia e era a origem das reprovações falsas de determinismo.
- Evidência portátil (`portable-evidence.js`) aceita o campo novo e continua aceitando evidência antiga, sem o campo.
- Renders guardados em cache antes desta mudança têm outra chave: são refeitos na primeira vez (como em toda atualização do worker).
- Canvas voltou à regra por pixels no teste de determinismo: a leitura dos pixels do canvas varia no SwiftShader mesmo com desenho igual.
- Não medido: o modo hardware (placa real), e peças com vídeo dentro da composição em CPU além do que os verificadores cobrem.

## Respostas mais limpas para o agente (11/12/2026)

Atritos relatados pelos agentes nas duas medições, corrigidos:

- `look`: folhas de até 6 quadros (8 no vertical), com o instante numa faixa embaixo de cada quadro; 12 quadros vêm em duas folhas (`sheets`). A resposta do MCP não traz mais a lista de arquivos. `waitedFor` avisa quando havia render na frente.
- `render`: `video`, `evidenceId` e `sourceHash` são os primeiros campos da resposta.
- Contraste: `suggestedColor` é a própria cor do texto levada em direção ao claro ou ao escuro até passar, não sempre branco ou preto.
- `edit_brief set`: `approach` aceita até 240 caracteres (cortava em 60 sem avisar).
- `project create`: a duração mostrada segue `targetDurationSeconds` (respondia "10:00" para uma peça de 15 s).

Fica para depois: descrições de parâmetros em inglês no manual por ferramenta, e o tipo do projeto ("longo") para peças curtas.

## Terceira medição às cegas (11/12/2026)

Mesmos dois braços em Opus, pedidos novos (por que dormir fixa o estudo, 15 s; feira de troca de livros, vertical, 10 s; água do banho, 12 s), três avaliadores em Opus sobre folhas a 3 quadros por segundo.

| Pedido | Phanes | Método HyperFrames | Preferido |
|---|---|---|---|
| a, explicação | 5,41 | 5,63 | HyperFrames, 3 de 3 |
| b, vertical | 5,22 | 6,52 | HyperFrames, 3 de 3 |
| c, dados | 6,19 | 5,37 | Phanes, 3 de 3 |
| média | 5,61 | 5,84 | |

Por critério (Phanes menos HyperFrames): cor +0,67, transições +0,33, tipografia +0,11, ilustração 0, hierarquia −0,11, ritmo −0,56, acabamento −0,67, história −0,89, quadro −1,00. Trechos sem novidade: Phanes 28%, 22% e 0%; HyperFrames 46%, 47% e 53%. Render final do Phanes: 16 a 17 s por peça (CPU).

Leitura: na rodada 2 o Phanes ganhou as três, nesta perdeu duas. Uma execução por braço e pedidos diferentes a cada rodada: a diferença entre rodadas é do tamanho da diferença entre os braços, então nenhuma das duas rodadas prova vantagem. O que se repete nos defeitos apontados é mais útil que a média:

- A peça vertical do Phanes deixou a metade de baixo do quadro vazia o vídeo inteiro e o scan não acusou (a caixa média era 42%, acima do limite de 35% por trecho).
- Na peça a, o agente pôs um movimento sem sentido (linhas que somem e são reescritas) para satisfazer o aviso de "nada muda".
- Primeiro quadro sem título e textos cortados no meio de uma revelação por máscara aparecem nas folhas.
- História: a outra versão explicou o mecanismo (hipocampo, córtex); a do Phanes só afirmou.

Corrigido depois da rodada:

- `frame_underused` também pela média: conteúdo em menos de 50% do quadro na peça inteira. A peça vertical desta rodada passa a ser acusada.
- `nothing_changes` devolve `changedPct` (quanto mudou em cada trecho) e `needPct`.
- `first_frame_without_title`: primeiro quadro sem texto quando o título entra em até 1,5 s (não pega título escondido por máscara, que conta como presente).
- O scan revisita um a cada dois instantes de trás para a frente (antes, uns 10 pontos).
- Manual: no vertical a margem é do texto e o desenho ocupa a altura inteira; esconder texto em máscara com yPercent 135 ou mais; `isolation:isolate` para brilho dentro de objeto; `cols` do sheet vai de 2 a 8.

Não resolvido: o aviso de "nada muda" ainda mede área e pode induzir movimento sem sentido; a etapa de história do manual não obriga a explicar o porquê; o efeito destas correções não foi medido.

### Depois da terceira medição: "nada muda" e história

- `nothing_changes` reconhece mudança progressiva: o trecho é cortado onde o acumulado desde o seu começo passa de 5% das células com mudança forte (tanque enchendo, linha sendo escrita). Deriva lenta de escala continua contando como parada. O texto do aviso pede para avançar a história ou encurtar, e diz para não inventar movimento só para passar.
- Manual, tema `peca`: explicação mostra o mecanismo (frase com causa, um objeto para cada parte, a cena explica sem o texto) e cada movimento responde a "o que isso diz?".
- Não medido com agentes.

## Quarta medição às cegas (11/12/2026)

Mesmo método, pedidos novos (turbulência, 15 s; Cine na Laje, vertical, 10 s; ônibus em corredor, 12 s), depois das correções da terceira rodada.

| Pedido | Phanes | Método HyperFrames | Preferido |
|---|---|---|---|
| a, explicação | 6,48 | 4,74 | Phanes, 3 de 3 |
| b, vertical | 5,41 | 5,89 | HyperFrames, 3 de 3 |
| c, dados | 6,41 | 5,00 | Phanes, 3 de 3 |
| média | 6,10 | 5,21 | |

Por critério (Phanes menos HyperFrames): ilustração +2,67, cor +1,89, quadro +1,33, ritmo +0,78, história +0,56, tipografia +0,44, hierarquia +0,22, transições +0,22, acabamento −0,11. Caixa média do conteúdo do Phanes: 81%, 90% e 63% (na rodada 3 a vertical tinha 42%).

Placar das quatro rodadas (pedidos ganhos pelo Phanes): 0 de 3, 3 de 3, 1 de 3, 2 de 3. Uma execução por braço e pedidos diferentes em cada uma: a variação entre rodadas continua grande, e avaliadores são modelos olhando folhas, não gente vendo o vídeo.

O que se repete contra o Phanes, nas quatro rodadas: acabamento (nota 4,67 de novo). Nesta: texto cortado no meio da revelação por máscara em vários instantes, legenda da cena anterior arrastada sobre a seguinte, carimbo que estoura a largura no vertical, texto de apoio miúdo para celular, últimos 2,5 s da vertical parados, transições com sobras da cena anterior nas bordas.

Atrito relatado pelo agente: `update` pede o HTML inteiro e o hash a cada edição (sem caminho de arquivo); o erro de determinismo nomeia o elemento só como `g`; `nothing_changes` mostrava 3,5 de 3,5 por arredondamento (corrigido: duas casas); o gênero motion-piece exige som e não há como registrar "peça muda a pedido"; o WebM com alfa do render pesa 56 a 77 MB.

### Depois da quarta medição: acabamento

- `transitions.times` no scan: o meio de cada troca de cena (pico de mudança de 30% do quadro ou mais), para o agente olhar com look onde sobram restos da cena anterior.
- `text_reveal_slow`: texto cortado pela máscara por 0,5 s ou mais enquanto entra ou sai. As revelações da rodada 4 duravam menos que isso; o corte que os avaliadores viram é o quadro do meio de uma revelação rápida, que continua sem aviso.
- `long_final_hold` a partir de 2,3 s (era 2,6): a vertical da rodada 4 passa a ser acusada.
- Texto miúdo no vertical: piso de ~40 px em 1080 de largura (era 24).
- O erro de determinismo localiza elemento sem id: "g (22º g dentro de g#kernels)".
- `changedPct` com duas casas.
- Manual: conferir os instantes de transitions, texto girado cabe no quadro o movimento todo, final de 1,5 a 2 s com algo se mexendo.
- Não feito: `update` por caminho de arquivo, registrar "peça muda a pedido" no brief, WebM menor. Efeito não medido com agentes.

### Segundo juiz na rodada 4: Gemini Neon high

As mesmas folhas cegas da rodada 4 foram julgadas três vezes pelo Gemini Neon (modo high, pelo agy). Médias Phanes / HyperFrames: a 7,78 / 5,41 (Phanes, 3 de 3), b 5,33 / 7,41 (HyperFrames, 3 de 3), c 7,30 / 7,37 (HyperFrames, 2 de 3); geral 6,80 / 6,73. O Opus tinha dado 6,10 / 5,21 e a peça c ao Phanes por unanimidade.

Por critério no Gemini (Phanes menos HyperFrames): ilustração +1,78, cor +1,56, quadro +1,00, hierarquia +0,11, ritmo −0,11, história −0,56, tipografia −0,56, acabamento −1,11, transições −1,44. Os defeitos citados são os mesmos do Opus. As próximas rodadas usam os dois juízes.

## Quinta medição às cegas, dois juízes (11/12/2026)

Depois das mudanças de acabamento. Pedidos novos (por que o pão cresce, 15 s; Corrida do Bairro, vertical, 10 s; lâmpada incandescente e LED, 12 s). Três julgamentos do Opus e três do Gemini Neon high sobre as mesmas folhas.

| Pedido | Opus: Phanes / HyperFrames | Gemini: Phanes / HyperFrames | Preferido |
|---|---|---|---|
| a, explicação | 6,70 / 5,33 | 7,48 / 5,33 | Phanes, 6 de 6 |
| b, vertical | 5,37 / 6,15 | 5,30 / 6,26 | HyperFrames, 6 de 6 |
| c, dados | 6,33 / 5,56 | 7,78 / 6,26 | Phanes, 6 de 6 |
| média | 6,14 / 5,68 | 6,85 / 5,95 | |

Por critério (Phanes menos HyperFrames), Opus e Gemini: história +0,89 e +1,00; quadro +0,56 e +1,00; ilustração +0,89 e +2,44; ritmo +0,78 e +2,67; transições +1,11 e +0,89; cor +0,78 e +0,11; tipografia −0,22 e +0,11; hierarquia −0,56 e 0,00; acabamento −0,11 e −0,11. Trechos sem novidade: Phanes 15%, 0% e 23%; HyperFrames 50%, 49% e 80%.

Leitura: os dois juízes concordam nos três pedidos. Transições passaram de negativas (rodada 4, Gemini −1,44) para positivas nos dois, mas é uma rodada só, com pedidos diferentes. A vertical perdeu pela terceira rodada seguida, nos dois juízes: cinco linhas empilhadas no mesmo tamanho, sem hierarquia; fita da medalha passando por trás do título; pino caindo em cima do texto; céu roxo que lê como noite. Acabamento continua empatado ou atrás: texto miúdo (selos, rótulos de relógio e de gráfico), palavra cortada no quadro do meio de uma revelação, quadro vazio no meio de uma transição (c, ~6 s).

Atrito novo do agente: o render da vertical falhou por determinismo num texto que se move ("5633 px differ"), com scan e look aprovados; resolveu com will-change: transform, sem entender a causa. Não investigado. Também: o manual por ação devolve o mesmo texto para todas as ações; o look nem sempre traz `checks`; elemento invisível derruba o determinismo.

### Depois da quinta medição: a peça vertical

As três verticais do Phanes que perderam (rodadas 3, 4 e 5) eram uma cena só que ia acumulando linhas do mesmo tamanho; as do outro método trocavam de fundo e davam uma informação por vez.

- `text_stacked_same_size`: quatro linhas ou mais do mesmo tamanho (até 1,3×), uma embaixo da outra na mesma coluna, por 1,5 s ou mais. Palavras da mesma linha contam como uma; rótulos espalhados de gráfico não contam.
- `single_scene`: peça de 8 s ou mais sem nenhuma troca que mude 30% do quadro.
- Rodados nas 18 peças das rodadas 3 a 5: as três verticais do Phanes são acusadas por pelo menos um dos dois (a da rodada 3 também por quadro mal ocupado); nenhuma vertical do outro método é. Fora das verticais: lista empilhada dispara numa peça do Phanes que ganhou (caderno, rodada 3) e cena única em duas peças de dados do outro método que perderam.
- Manual, tema `desenho`: vertical é sequência de atos (uma informação por vez, grande, com seu objeto e seu fundo), quadro final com no máximo três níveis, nada passando por trás ou por cima de texto, hora do dia na cor do céu.
- Efeito com agente: medido em seguida, só na vertical.

## Sexta medição: só verticais, dois juízes (11/12/2026)

Depois dos avisos de lista empilhada e de cena única e da parte do manual sobre vertical. Três pedidos verticais de 10 s (Brechó Solidário, Conserte sua bike, Noite do Jogo de Tabuleiro).

| Pedido | Opus: Phanes / HyperFrames | Gemini: Phanes / HyperFrames | Preferido |
|---|---|---|---|
| a, brechó | 6,44 / 4,63 | 7,93 / 4,93 | Phanes, 6 de 6 |
| b, oficina de bike | 7,00 / 5,74 | 8,67 / 5,37 | Phanes, 6 de 6 |
| c, jogos de tabuleiro | 6,30 / 4,30 | 8,22 / 3,56 | Phanes, 6 de 6 |
| média | 6,58 / 4,89 | 8,27 / 4,62 | |

Nas três rodadas anteriores a vertical do Phanes tinha perdido nos dois juízes. Aqui as três peças do Phanes são sequências de atos com um objeto por informação; duas das três do outro método ficaram numa cena só com texto empilhado. Os avisos novos não dispararam no último scan de nenhuma peça do Phanes: o agente já escreveu em atos a partir do manual. Trechos sem novidade: Phanes 11%, 0% e 0%; HyperFrames 44%, 72% e 27%.

Limites: uma execução por braço; o braço de controle saiu fraco nesta rodada (4,6 a 4,9, contra 5,2 a 5,95 nas anteriores); juízes são modelos sobre folhas. Acabamento continua o critério mais fraco no Opus (−0,22): primeiro quadro quase vazio nas três, palavra cortada no quadro do meio de uma revelação, rodapé do cartão final miúdo.

Tempo de produção dos três vídeos: Phanes 30,1 min (25,2 min do modelo, 4,9 min em ferramentas, 435 mil tokens de saída), HyperFrames 16,3 min (14,7 e 1,6; 184 mil tokens). Decisão do usuário em 11/12: não encurtar a escrita nem as voltas do agente; a qualidade vem dessas iterações.

Atrito relatado: scan e render medem tempo de leitura de jeitos diferentes (scan limpo, render reprova por 0,03 s); `<use href="#symbol">` não desenha e nada avisa; texto coberto por cortina de transição não conta como sumido; mudança de uma linha refaz todos os blocos do render.

### Depois da sexta medição: acabamento e três falhas da ferramenta

- `first_frame_weak`: o primeiro quadro tem menos de 35% da tinta típica da peça (mediana). Dispara nas três verticais do Phanes da sexta rodada, que os juízes marcaram como "primeiro quadro quase vazio". Manual: o primeiro quadro é a capa, a abertura parte dele.
- Texto miúdo no vertical: piso de 44 px em 1080 de largura (o número do manual). Os rodapés da sexta rodada já tinham 44 px ou mais e mesmo assim foram julgados miúdos; o manual passa a pedir 52 px em até duas linhas no rodapé do quadro final. Sem aviso medido para isso.
- Tempo de leitura: folga de 0,1 s (era 0,02). Scan (10 por segundo) e render (30) medem o mesmo texto com até 0,1 s de diferença; o scan passava e o render reprovava por 0,03 s.
- `svg_use_broken`: `<use>` que aponta para id inexistente, para fora do documento ou que não ocupa área. Não reproduzi a falha do agente: `<use href>`, `xlink:href`, criado por innerHTML e por createElementNS desenham normalmente.
- Determinismo com o mesmo estado: além de diferença fraca em até 2% dos pixels, passa diferença forte em até 0,5% (texto que se move é redesenhado em outra fração de pixel conforme o que veio antes). Era a falha do render da vertical na rodada 5 (5633 px em 2 milhões), que o agente contornou com will-change. Não reproduzida aqui; a regra foi afrouxada pelo relato.
- Palavra cortada no meio de uma revelação por máscara: sem aviso, de propósito. É o defeito mais citado pelos juízes, mas eles olham folhas a 3 quadros por segundo; numa revelação de 0,3 s o quadro do meio existe em qualquer vídeo e não é defeito para quem assiste. Só continua acusado o texto parado pela metade (0,7 s) e a revelação lenta (0,5 s).

## Sétima medição: mista, dois juízes (11/12/2026)

Depois das mudanças de acabamento. Pedidos novos (por que o céu é azul, 15 s; Mutirão da Horta, vertical, 10 s; filas de padaria, 12 s).

| Pedido | Opus: Phanes / HyperFrames | Gemini: Phanes / HyperFrames | Preferido |
|---|---|---|---|
| a, explicação | 6,07 / 4,89 | 6,11 / 5,59 | Phanes, 6 de 6 |
| b, vertical | 5,85 / 5,48 | 7,22 / 5,74 | Phanes, 6 de 6 |
| c, dados | 6,33 / 4,59 | 7,81 / 5,56 | Phanes, 6 de 6 |
| média | 6,09 / 4,99 | 7,05 / 5,63 | |

Por critério (Phanes menos HyperFrames), Opus e Gemini: quadro +2,11 e +2,67; ilustração +2,22 e +1,56; cor +1,78 e +1,00; ritmo +1,33 e +2,11; história +1,22 e +1,44; hierarquia +0,89 e +1,56; tipografia +0,22 e +0,89; transições +0,33 e +0,44; acabamento −0,22 e +1,11.

Placar das sete rodadas em pedidos ganhos pelo Phanes (juízes Opus): 0, 3, 1, 2, 2, 3 (só verticais), 3. A vertical ganhou pela segunda rodada seguida, por margem pequena no Opus (5,85 a 5,48).

Acabamento segue o ponto mais fraco no Opus. Defeitos citados pelos dois juízes: quadro inteiro vazio (só o fundo) por um instante no meio de uma transição (peça c, ~6,3 s; peça b, ~1,3 s), que o aviso de tela vazia não pega porque dura menos de 0,2 s; rodapé miúdo no cartão final da vertical; texto branco sobre a terra atravessado pelas raízes; rótulos em mono ilegíveis; explicação que abre com céu noturno para falar do céu de dia. E, como sempre, palavra cortada no quadro do meio de uma revelação.

Atrito do agente: não há exemplo de `__creativeRender(t)` com DOM/SVG no manual; a resposta do render confunde para peça muda (WebM com alfa de 23 a 85 MB, "é a prova, não o arquivo do usuário"); o vertical de 10 s não comporta todas as informações pela régua de leitura e o manual não diz o que priorizar; o render da vertical levou 57 s.

### Depois da sétima medição

- `bare_frame_mid`: a tela fica só com o fundo (no máximo um selo ou rodapé, menos de 1,5% de tinta) por 0,2 s ou mais entre duas cenas cheias. O aviso antigo (`empty_frame_mid`) só pegava tela totalmente vazia. Dispara na peça c da sétima rodada (o quadro azul liso que os dois juízes citaram) e em duas peças da quinta; não dispara nas outras peças do Phanes das rodadas 5 e 7.
- `creative_composition action=deliver`: grava o MP4 final (H.264, yuv420p, sem som, fundo opaco; `background` escolhe a cor onde a peça é transparente) na pasta de exportações do projeto, a partir do render final, sem passar pela timeline. É a entrega da peça muda que é o vídeo inteiro. A vertical de 10 s da sétima rodada sai com 3 MB (o WebM com alfa tem 23 MB); a segunda chamada reaproveita o arquivo. Com som ou junto de outras cenas o caminho continua sendo attach e export.
- Manual: no vertical de 10 s a prioridade é o quê, quando e onde; o resto vira objeto desenhado com uma ou duas palavras ou vai só para o quadro final.

## Oitava medição: mista, dois juízes (11/12/2026)

Depois de `bare_frame_mid`, `deliver` e da prioridade do vertical. Pedidos novos (como funciona uma vacina, 15 s; Cine na Praça, vertical, 10 s; água para lavar a louça, 12 s).

| Pedido | Opus: Phanes / HyperFrames | Gemini: Phanes / HyperFrames | Preferido |
|---|---|---|---|
| a, explicação | 6,37 / 5,11 | 7,93 / 5,44 | Phanes, 6 de 6 |
| b, vertical | 6,48 / 5,63 | 8,07 / 4,63 | Phanes, 6 de 6 |
| c, dados | 6,41 / 6,04 | 7,37 / 7,44 | HyperFrames, 4 de 6 |
| média | 6,42 / 5,59 | 7,79 / 5,84 | |

Por critério (Phanes menos HyperFrames), Opus e Gemini: ilustração +1,78 e +2,00; cor +1,67 e +2,67; quadro +1,44 e +2,33; ritmo +0,78 e +3,22; história +0,67 e +1,56; transições +0,56 e +1,89; hierarquia +0,44 e +1,00; tipografia +0,33 e +1,33; acabamento −0,22 e +1,56.

A média do Phanes é a mais alta das oito rodadas nos dois juízes, mas o acabamento no Opus não saiu de −0,22 (terceira rodada seguida) e a peça de dados perdeu na preferência: a do HyperFrames comparava os dois jeitos lado a lado na mesma régua e mostrava os 80 litros de diferença; a do Phanes separou em cenas.

Defeitos citados pelos dois juízes nas peças do Phanes: título cortado pela cortina da troca de cena (não é a revelação do próprio texto: é a cortina passando por cima de um texto parado); texto do quadro final do vertical miúdo ("traga cadeira ou canga", "pipoca R$ 5"), agora agravado pela regra nova que manda o secundário para o quadro final; desenho atravessando texto (torneira sobre a palavra "fechada", facho de luz sobre a data), que `text_over_text` não vê porque o que cobre não é texto; metade do quadro vazia por um instante na troca; rótulos miúdos.

O agente usou `deliver` nas três peças (MP4 de 2,1 a 3,3 MB contra WebM de 14 a 43 MB). Atrito: o texto do render ainda mistura deliver com review → attach → export; `studio guide` por ação devolve o texto da ferramenta inteira; render repetido com o mesmo sourceHash refaz tudo (~30 s); look devolve quadros de 960 px.

### Depois da oitava medição

- `text_covered_by_shape`: uma forma pintada que não é texto tapa parte de uma linha (where: over), ou o texto está na frente mas parte dele cai sobre uma forma de cor parecida com a dele, contraste abaixo de 2 (where: under), por 0,7 s ou mais. Amostra três alturas da linha (a última na linha de base, para pegar o que encosta por baixo) a cada meia letra. Não conta: traço fino (sublinhado), placa ou moldura que envolve a linha inteira, linha que está atrás de uma placa inteira (a cena seguinte), preenchimento em degradê, mistura de camadas, desfoque. Dispara na torneira sobre "fechada" da oitava rodada; nas outras onze peças do Phanes das rodadas 5 a 8 dispara uma vez (um caso antigo que não conferi). Cortina de troca de cena passando por cima do título (0,2 a 0,4 s) não é acusada: é orientação no manual.
- Manual: no vertical, informação secundária ganha um ato curto próprio (objeto grande e uma ou duas palavras grandes) em vez de ir miúda para o quadro final; no quadro final todo texto com 64 px ou mais. Os textos julgados miúdos na oitava rodada tinham 44 a 64 px: parte do julgamento vem das folhas em miniatura (270 px de largura), então não há aviso medido novo. Comparação de dois números: no mesmo quadro, na mesma régua, com a diferença desenhada. O texto da cena que sai some antes de a cortina passar. A entrega da peça muda (deliver) encerra sem review, attach nem export.

## Nona medição: reduzida, só dados e vertical (12/12/2026)

Depois de `text_covered_by_shape` e das mudanças de manual (comparação na mesma régua, ato próprio para a informação secundária do vertical, 64 px no quadro final, entrega). Quatro pedidos: carro e bicicleta em 6 km (dados), lâmpada incandescente e LED (dados), Feira de Trocas de Livros (vertical), Aula Aberta de Forró (vertical).

| Pedido | Opus: Phanes / HyperFrames | Gemini: Phanes / HyperFrames | Preferido |
|---|---|---|---|
| a, dados | 6,04 / 5,48 | 6,44 / 6,59 | Phanes, 4 de 6 |
| b, dados | 6,74 / 5,52 | 8,19 / 5,56 | Phanes, 6 de 6 |
| c, vertical | 6,89 / 4,19 | 7,74 / 5,37 | Phanes, 6 de 6 |
| d, vertical | 6,78 / 4,07 | 7,89 / 5,52 | Phanes, 6 de 6 |
| média | 6,61 / 4,81 | 7,56 / 5,76 | |

Por critério (Phanes menos HyperFrames), Opus e Gemini: ritmo +2,67 e +2,42; história +2,25 e +2,17; hierarquia +2,08 e +2,17; quadro +2,08 e +2,17; ilustração +1,75 e +1,25; tipografia +1,58 e +1,50; transições +1,50 e +2,33; acabamento +1,25 e +1,83; cor +1,00 e +0,42.

Acabamento ficou positivo no Opus pela primeira vez desde a quarta rodada, e as duas peças de dados compararam na mesma régua com a diferença desenhada (40 e 25 min com "15 min a menos"; 60 e 9 W com "51 W a menos"). Ressalva: pedidos diferentes dos da oitava rodada e uma execução por braço; o braço de controle fez verticais fracos (cartaz parado com texto empilhado).

Defeitos que os dois juízes repetem nas peças do Phanes: cena que abre quase vazia depois da troca (fundo chapado com uma legenda apagada, antes de o desenho entrar: a ~6,3 s, c ~4 s e ~8 s, d ~4,7 s), que `bare_frame_mid` não pega porque há uma legenda na tela; rótulos miúdos na peça de dados em 1920×1080; rodapé do quadro final do vertical ainda pequeno; trecho parado de 1,5 a 2 s (barras prontas, fecho).

Atrito do agente: o tempo de leitura cobrado não bate com a fórmula do manual (1,81 s para "9h às 13h"); os avisos de movimento empurram para movimento inventado; `--connect` ainda manda render → attach para peça muda; look disse determinístico e o scan falhou.

### Depois da nona medição

- `scene_opens_empty`: depois de uma troca de cena (pico de mudança), a tela fica com menos de 35% da tinta típica daquela cena por 0,3 s ou mais, até o desenho entrar. Dispara na peça de dados da nona rodada (6,5 a 6,9 s, o "quadro verde quase vazio" que os juízes citaram) e em duas peças das rodadas 7 e 8; não dispara nos verticais da nona, onde o caso é mais leve (pegadas entrando num piso vazio) e a cena inteira tem pouca tinta. Manual: toda cena abre com o elemento principal no lugar.
- Texto miúdo no horizontal: piso de 28 px em 1080 de altura (era 24). Manual: rótulo de barra, de eixo e legenda de gráfico são texto para ler, 36 px ou mais.
- Manual, leitura: a régua cobrada é 0,5 s + 0,3 s por palavra (mínimo 0,8 s), mais 0,15 s para cada outro texto que entra junto, e cada elemento é medido sozinho. Era o que o código já fazia; o manual só dizia a primeira parte.
- Instruções de conexão: peça motion muda termina em scan → render → deliver, não em attach.

## Décima medição: mista, dois juízes (12/12/2026)

Depois de `scene_opens_empty`, do piso de 28 px no horizontal e dos ajustes de manual. Pedidos novos (por que o pão cresce, 15 s; Corrida do Bairro Novo, vertical, 10 s; dinheiro no colchão contra rendendo juros, 12 s).

| Pedido | Opus: Phanes / HyperFrames | Gemini: Phanes / HyperFrames | Preferido |
|---|---|---|---|
| a, explicação | 6,19 / 4,56 | 7,04 / 4,22 | Phanes, 6 de 6 |
| b, vertical | 6,26 / 5,52 | 7,78 / 5,67 | Phanes, 6 de 6 |
| c, dados | 5,67 / 5,11 | 7,19 / 7,11 | Phanes, 5 de 6 |
| média | 6,04 / 5,06 | 7,33 / 5,67 | |

Por critério (Phanes menos HyperFrames), Opus e Gemini: ilustração +1,56 e +2,56; cor +1,22 e +1,67; transições +1,22 e +1,22; história +1,11 e +1,67; ritmo +1,11 e +1,78; acabamento +0,89 e +1,22; tipografia +0,67 e +1,67; hierarquia +0,56 e +1,67; quadro +0,44 e +1,56.

Primeira rodada mista em que o Phanes leva os três pedidos na preferência dos dois juízes (17 de 18) com acabamento positivo nos dois (+0,89 e +1,22). A peça de dados continua a mais apertada (7,19 a 7,11 no Gemini).

Defeitos citados pelos dois juízes nas peças do Phanes: legendas de cena pequenas num canto na explicação (o texto perde para o desenho); resumo do quadro final do vertical pequeno, pela quarta rodada; fecho parado por 1,7 a 3 s; rótulo atravessado pelo topo de um desenho ("R$ 12.000" pela pilha, por menos de 0,7 s); metade do quadro vazia na troca de fundo; palavra cortada no quadro do meio da entrada; texto laranja sobre fundo laranja ("miolo"), que `low_contrast` não acusou.

Atrito do agente: o render final do vertical falhou por não determinismo (48 mil pixels com diferença de até 2 níveis numa etiqueta girando com ease elástico) que look e scan não acusaram, e não aproveitou blocos do cache; troca de fundo claro para claro não conta como troca de cena; tempo de leitura da frase final (2,6 s) bate com `long_final_hold` (2,3 s); as instruções de conexão dizem que o nível produced não sai sem trilha, e o pedido era mudo.

### Depois da décima medição: atrito relatado pelo agente

- **Alarme falso de determinismo no render final.** Uma etiqueta girando com `elastic.out` reprovou o bloco com 48 mil pixels diferentes e Δ máximo 2 (2,3% do quadro vertical, acima dos 2% tolerados), com o estado de todos os elementos idêntico. Com estado idêntico, diferença de até 8 níveis agora é aceita em até 30% do quadro e fica registrada em `rasterNoise`. Não há caso no verificador: o ruído do rasterizador não se reproduz de propósito.
- **Blocos não reaproveitados depois da falha.** Não é defeito: o agente editou a peça para contornar, o hash mudou e os blocos são de outra fonte. Sem o alarme falso, o contorno deixa de existir.
- **Resumo miúdo no quadro final do vertical** (quatro rodadas seguidas): aviso novo `final_card_text_small` no scan, para texto que fica até o fim com menos de 60 px em 1080 de largura.
- **Fim parado × tempo de leitura.** O `long_final_hold` some quando o trecho parado cabe no tempo de leitura do último texto (mais 0,4 s).
- **Texto dos avisos e das instruções.** `single_scene` diz que troca de claro para claro não conta; a regra de trilha em produced/showcase abre exceção para peça muda pedida pelo usuário.

### Décima primeira medição (reduzida: três verticais de 10 s)

Pedidos novos (mutirão de plantio, noite de jogos, brechó solidário), um braço por método em Opus, três juízes Opus e três Gemini Neon high sobre folhas de 3 quadros por segundo. Material em `.qa/runs/qualidade-20261211/rodada11-verticais/`.

| Pedido | Opus: Phanes / HyperFrames | Gemini: Phanes / HyperFrames | Preferência |
|---|---|---|---|
| a (mutirão) | 6,07 / 4,85 | 7,11 / 4,93 | Phanes 6 de 6 |
| b (jogos) | 6,78 / 5,41 | 8,04 / 5,85 | Phanes 6 de 6 |
| c (brechó) | 7,15 / 5,30 | 8,37 / 5,41 | Phanes 6 de 6 |
| Média | 6,67 / 5,19 | 7,84 / 5,40 | 18 de 18 |

Acabamento: +1,11 (Opus) e +3,33 (Gemini). Maiores diferenças: hierarquia (+2,89 / +3,56) e quadro (+2,89 / +3,22).

- **Render final:** nenhum falhou no braço Phanes (na rodada anterior um falhou por alarme falso de determinismo). É uma execução só; não prova que o alarme sumiu.
- **`final_card_text_small` não disparou:** o agente já escreveu o fecho com 64 px ou mais, e mesmo assim os juízes Opus ainda chamam os dados do fecho de pequenos. Na folha cada quadro tem 270 px de largura; a queixa é de proporção contra o título, não de tamanho absoluto.
- **Defeitos ainda citados:** abertura parada por ~1,3 s e fecho parado por ~1,5 s; palavra cortada pela máscara no quadro do meio de uma entrada; frase do pedido encurtada ("Monitores ensinam", "renda pra biblioteca").
- **Atrito novo do agente:** `look` com o primeiro instante diferente de 0 acusou determinismo falso (26 mil pixels num título; com 0 na frente passa), o que parece carregamento de fonte no primeiro quadro capturado; scan e render cobram tempos de leitura diferentes para o mesmo texto; o quadro final com título e três linhas não cabe na régua de leitura em 10 s; linha quebrada com `<br>` conta como texto separado.

### Depois da décima primeira medição

- **Alarme falso de determinismo no look (e a causa do alarme no render final).** `will-change: transform` num elemento que muda de escala faz o Chromium guardar o desenho da camada na escala da primeira pintura e depois só esticar o bitmap; o mesmo instante sai mais ou menos nítido conforme o que foi visitado antes (medido num título com scale 1,05→1: 19 a 26 mil pixels, Δ88 a Δ101). O worker troca `will-change` de transform/scale/rotate/translate por `filter` nas folhas de estilo e nos estilos em linha, antes de desenhar: mantém contexto de empilhamento e bloco de contenção, e a camada é redesenhada na escala exata de cada quadro. Caso no `verify-creative-engine` (falha sem a troca, passa com ela). Limite: `will-change` posto por script depois da carga não é trocado.
- **Leitura: scan e render discordavam.** O acréscimo de 0,15 s por texto que surge junto contava rótulos miúdos do desenho (horas num tabuleiro), e a amostragem diferente mudava quem caía no mesmo grupo. Agora só soma texto de tamanho parecido (≥ 60% do corpo). Na peça medida, scan e render passaram a apontar os mesmos dois textos (os do fecho, cortados pelo fim do vídeo). Caso no `verify-mix-and-readability`.
- **Manual:** cada linha separada por `<br>` conta como um texto; fecho que vai até o fim do vídeo é avisado, não reprovado.
