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
