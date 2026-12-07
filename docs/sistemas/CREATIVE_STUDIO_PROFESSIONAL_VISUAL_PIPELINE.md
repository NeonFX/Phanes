# Creative Studio — pipeline visual e câmera de direção

## Estado das etapas

| Etapa | Encontrado na retomada | Entrega |
|---|---|---|
| B1 · Cor | Motor compartilhado, arquivos `.cube`, Inspector, looks e MCP. O teste registrado alimentava o canvas do navegador com um still já decodificado. | Cor SDR com compatibilidade de projetos, importação e referência portável, controle animável e teste pelo player servido. |
| B2 · Óptica | Efeitos, camadas de ajuste e escopos já tinham código. A suíte interrompia antes da integração. O desfoque temporal dependia da ordem em que o player visitava quadros. | Efeitos determinísticos, ajuste por ordem da timeline, escopos serializáveis e desfoque de transformação amostrado pelo obturador. |
| B3 · Câmera | Existiam transformações, rastreio, recorte e helper 3D independentes. Campos de câmera já apareciam nos limites de keyframes sem efeito no render. | Keyframes de câmera na timeline, compilações de movimentos 2D e de duas camadas, rastreio e poses 3D no `creative/stage`. |
| B4 · Direção | Existiam planos, takes, análise semântica, preferências, proteção de intervalos e revisão. | Propostas de cor, câmera e FX renderizadas contra o original. O agente ou o editor registra o julgamento e aplica, rejeita ou pede outra proposta. |

## Arquitetura e composição

O Inspector React e o MCP editam a mesma timeline pelo `TimelineEngine`. Keyframes de câmera e ajustes vivem nos clipes. O histórico, as revisões, as faixas bloqueadas e a proteção de trechos passam pelas operações canônicas. O canvas do editor e o export chamam `compositor.renderFrame`. O Creative Engine continua renderizando cenas autorais no worker isolado, com dependências locais e o mesmo pipeline de aprovação e vinculação de mídia.

O compositor resolve a ordem de camadas, aplica geometria e filtros da camada, passa pela correção e LUT, executa a pilha óptica e mescla o resultado. Máscaras agem sobre a camada de origem. O recorte de apresentador reutiliza o mesmo frame e crop da fonte, aplica o matte e só então aceita tratamento independente. O desfoque de foco do recorte atua sobre o alfa da silhueta. Textos posicionados acima na timeline preservam a nitidez quando a camada de ajuste está abaixo deles.

## Cor e LUTs

- Exposição em luz linear com ombro de altas luzes, brilho, temperatura/matiz, faixas tonais, contraste, Lift/Gamma/Gain e saturação/vibração. A curva de contraste positivo preserva os extremos sem recortar antecipadamente o sinal. A LUT é aplicada depois da correção.
- `.cube` independente 3D de até 65³ com interpolação tetraédrica e 1D de até 4.096 pontos com interpolação linear. Limite de 8 MiB, contagem exata de amostras, domínio RGB validado, `LUT_1D_INPUT_RANGE`/`LUT_3D_INPUT_RANGE`, conteúdo finito e cache limitado. LUTs que combinam shaper 1D com tabela 3D precisam ser convertidas para uma tabela 3D independente antes da importação.
- A superfície de trabalho é RGB SDR. O LUT pode receber sinal sRGB ou Rec.709 com faixa completa ou vídeo. A volta usa a mesma convenção. O MP4 usa matriz BT.709, faixa de vídeo e YUV 4:2:0 sinalizados. Precisa de homologação específica para HDR, Log, RAW, wide gamut e monitores calibrados.
- A versão original da LUT fica no projeto e no pacote portátil. Retirar do catálogo mantém as revisões renderizáveis. A mesma LUT pode usar intensidades diferentes em cada clipe ou ajuste. `setColor` e `color-apply` validam a referência antes de editar. Projetos anteriores com os cinco controles clássicos continuam com o cálculo clássico até uma edição explícita pelo painel novo.
- 10 looks locais e editáveis. Use o original, a correção e o divisor no Inspector para julgar pele, pretos e realces na mídia concreta. Há reset geral, por controle e toggle. Histograma RGB/luma, waveform e vectorscope leem a imagem composta e atualizam com frequência limitada.

## Efeitos e camadas de ajuste

Film grain amostrado pelo tempo do quadro, halation e bloom com limiar de luma, aberração cromática, vinheta parametrizada, light leak, distorção de lente, VHS/CRT e motion blur de transformação. A pilha dos efeitos ópticos respeita a ordem dos itens. Efeitos clássicos de CSS/Canvas entram na fase inicial de filtro. É possível animar intensidade e parâmetros numéricos selecionados. O motion blur usa os estados de câmera e transformação em torno do instante do quadro, com ângulo de obturador, amostras e interpolação com alfa pré-multiplicado. O B2 não lança reconstrução de movimento interno do vídeo.

Para ajustar todos os elementos de um trecho, use **Camada de ajuste** na timeline. Ela processa o que já foi composto abaixo e aceita look, LUT, efeitos, intensidade, máscara e mesclagem. Mover, aparar, duplicar, mudar ordem e desativar atuam sobre a camada. Os clipes de origem mantêm seus dados.

## Câmera

O painel **Câmera** tem aproximação, recuo, crash zoom, pan, tilt, Ken Burns, câmera na mão, whip pan e deriva. Os movimentos são dados combináveis. A aplicação gera canais de pan X/Y, zoom, rotação e desfoque, editáveis nos losangos e na tabela de keyframes. É possível salvar os canais do clipe como um movimento no projeto. No MCP, `camera-apply` aceita poses próprias, intensidade, alvo normalizado, duração, easing, sobreposição de pontos com `merge` e reaplicação de um movimento salvo. Os offsets são aditivos ao enquadramento de base.

O rastreio usa trajetórias produzidas por `media_semantics` ou por uma região marcada no player pelo editor. As amostras têm confiança, o avanço usa o tempo de origem do clipe e o deslocamento é limitado pela margem disponível no quadro. Trechos fracos degradam para os pontos confiáveis. O rastreador de correlação tem limites de oclusão e mudanças de perspectiva.

Com um recorte válido e uma placa de fundo independente sobreposta na timeline, **Câmera 2,5D** gera parallax, transferência de foco, aproximação em profundidade e dolly zoom aproximado. Posicione a placa abaixo do recorte e acima do vídeo original, ou oculte a faixa da fonte. Cor e efeitos podem ser ajustados em cada uma das duas camadas. O sistema trabalha com dois planos e alfa. A qualidade da segmentação, a perspectiva, a exposição relativa e a escolha do fundo determinam a integração visual. Fundo reconstruído, profundidade contínua, paralaxe com oclusões e luz volumétrica ficam fora desse contrato.

Em cenas Three.js, use `directorCamera(stage, spec, { targetObject, dof })` de `creative/stage`. `spec` aceita dolly, órbita, grua, truck, pan/tilt e poses com posição, alvo, FOV, foco e roll. Distância focal pode definir FOV usando a área de filme da câmera Three.js. Uma cena pode mover o alvo com eventos, batidas ou palavras e chamar o rig no mesmo `__creativeRender(t)`. Para a edição no Inspector, declare o parâmetro `camera` no schema da composição e siga o fluxo de render, revisão e atualização da mídia. O autor ainda pode usar `cameraRig` com poses próprias ou controlar `stage.camera` diretamente.

## MCP e direção visual

| Ação de `visual_pipeline` | Uso |
|---|---|
| `capabilities`, `looks`, `luts`, `scopes` | Consultar o contrato e medir o quadro composto. |
| `lut-import`, `lut-delete`, `color-apply` | Gerenciar `.cube` do projeto e corrigir um clipe ou ajuste. |
| `fx-apply`, `adjustment-add` | Editar a pilha óptica e adicionar camada. |
| `camera-apply`, `camera-presets`, `camera-preset-save` | Construir, ler e reutilizar movimentos. Use as operações de keyframe existentes para editar pontos. |
| `direction-context`, `direction-audition`, `direction-list`, `direction-get`, `direction-review` | Ler a cena, testar sem escrever na timeline, ver os quadros e registrar a decisão. |

O fluxo começa com a intenção e o detalhe que precisa continuar legível. O contexto reúne anotações semânticas existentes, trechos de fala, preferências, arte, planos, marcações e trajetórias. A proposta é simulada com a transação canônica e retorna pares de quadros e medições de brilho, contraste, saturação e clipping. Antes de aplicar, revisão e dependências são conferidas. Rejeitar mantém o original. A UI mostra as comparações em **Direção → Comparações visuais**. Para julgar cadência, continuidade e transições, a revisão de takes e de trechos em movimento continua disponível em `creative_direction` e `creative_review`. Os números de escopo dão suporte ao julgamento, que cabe ao agente ou editor que inspeciona o material.

## Fidelidade, desempenho e validação

As rotinas de cor e óptica são compartilhadas entre navegador e Node. Ainda há diferenças de decodificador, resolução, proxy, amostragem de canvas e compressão. O pipeline trabalha em CPU e usa LUT composta em cache. No modo Auto, o player baixa a resolução de trabalho se o compositor ultrapassa o orçamento de quadro durante a reprodução. O indicador informa a prévia otimizada. A pausa restaura a resolução normal e a qualidade Alta permite priorizar a imagem durante a reprodução. O export mantém a resolução e a precisão selecionadas.

| Verificação | Resultado observado |
|---|---|
| LUT e grade em 960×540, mesma entrada RGBA no navegador e no Node | Diferença média 0 nos canais. Still → H.264 4:2:0 com diferença média de 2,346 níveis RGB em 255. |
| Efeitos, ajuste e MP4 em 960×540 | A camada afetou dois clipes e respeitou ordem e intervalo. Still → MP4 com diferença média de 0,935 nível RGB em 255. |
| Player real → MP4 em 480×270, LUT importada, câmera e halation | Diferença média de 4,005 níveis RGB em 255. Em 4,54% dos valores de canal, a diferença passou de 20 níveis. As luzes pequenas perderam nitidez no arquivo de teste. |
| Tracking de rosto | 24 keyframes úteis no trecho, deslocamento normalizado acumulado de 0,086 e confiança média 0,901 no rastreador local. |
| Órbita Three.js e foco no objeto | Três instantes distintos e ordem de leitura embaralhada aprovada pelo worker. |
| Prévia automática no Chrome | Largura de trabalho caiu de 928 px para 696 px durante a reprodução e voltou a 928 px na pausa. |
| Microbenchmark CPU, uma correção + halation + grão | Mediana de 46,5 ms por quadro em 960×540 e 215,5 ms em 1920×1080 com precisão maior. Inclui leitura e escrita de pixels em um canvas Node, com cache aquecido. O teste usa seis quadros de uma placa sintética e não estima FPS sustentado no editor. |

- **Testes automatizados** com projetos isolados numa pasta temporária (`--keep` guarda em `.qa/runs`). `verify-block-b1-color.js` cobre parser, interpolação, MCP, arquivo portátil, browser/Node com a mesma entrada e codificação. `verify-block-b2-fx-layers.js` mede efeitos em luminância, quadro repetido, movimento, intensidade e ordem de ajuste sobre dois clipes. `verify-block-b-director.js` usa o player Chrome servido, LUT importada, MCP ↔ Inspector, undo/redo, comparações de cor/câmera, recorte MediaPipe existente e câmera em Three.js isolado.
- **Demonstrado com material real** em amostras curtas da cidade ao anoitecer, captura de tela de edição e apresentadora recortada. A comparação da cidade mostra uma aproximação discreta e conserva pontos de luz. Aberração forte na gravação de tela contamina textos e bordas. A versão limpa foi preservada. A montagem 2,5D mostra separação de foco e deslocamento relativo, cuja credibilidade depende de combinar a iluminação das placas. A órbita 3D mostra perspectiva e acompanhamento do objeto em quadros renderizados pelo worker.
- **Validação humana pendente** para acabamento da edição em movimento, tempo de percepção em cortes vizinhos, operação na janela desktop, playback com diversos codecs e monitores e conforto em sessões longas. Os materiais de QA foram inspecionados na execução. Playback 4K sustentado, paridade de todos os proxies e qualificação de HDR/Log também permanecem sem medição.

Evidências da verificação integrada em [relatório de QA](../../.qa/block-b/director/2026-11-20T13-44-34-135Z/report.json), [cor e câmera na cidade](../../.qa/block-b/director/2026-11-20T13-44-34-135Z/film-audition.jpg), [captura de tela](../../.qa/block-b/director/2026-11-20T13-44-34-135Z/screen-rejected.jpg), [apresentadora e rack focus](../../.qa/block-b/director/2026-11-20T13-44-34-135Z/depth-comparison.jpg) e [órbita 3D](../../.qa/block-b/director/2026-11-20T13-44-34-135Z/stage-orbit.jpg). A regressão dedicada de edição reabriu uma cópia do pacote legado e aprovou 10 verificações de cortes, vínculos, rampas, revisões, legendas, FPS e áudio associado.

## Leitura competitiva

O conjunto já sustenta um fluxo de acabamento **SDR** com look editável, ajuste por camada, câmera motivada e revisão por evidência. Os maiores gargalos para competir em color grading especializado são gerenciamento de cor por câmera e entrega, HDR/Log/RAW, secundárias e qualificação em monitor. Resolve documenta gerenciamento próprio e ACES, processamento HDR de 32 bits, controles por zonas e escopos HDR. [Blackmagic Design · DaVinci Resolve Color](https://www.blackmagicdesign.com/products/davinciresolve/color)

Para competir em composição complexa, faltam um editor gráfico de trajetórias temporal/espacial, tracking mais robusto e profundidade consistente para transparências e múltiplos objetos. O After Effects documenta câmera com planos focais, abertura e desfoque e integração com objetos 3D e níveis de transparência. A aplicação do Creative Studio cobre as trajetórias declaradas no sandbox e a aproximação com duas camadas de mídia. [Adobe · câmeras e pontos de interesse](https://helpx.adobe.com/after-effects/desktop/work-with-layers/camera-layer/cameras-lights-points-interest.html) · [Adobe · profundidade de campo em 3D](https://helpx.adobe.com/after-effects/desktop/work-with-3d-composition/work-with-3d-scene-depth-data/enable-in_engine-depth-of-field-in-advanced-3d.html)
