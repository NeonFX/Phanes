# Creative Studio · Bloco C

## Estado inicial

O Creative Engine já executava HTML, Canvas e Three.js em Chromium isolado, com SwiftShader, Job Object do Windows, revisão de amostras e inserção pela timeline. O exportador canônico já tinha filas, cache, prévias regionais e paralelização condicionada à equivalência de áudio e vídeo. O Bloco B fornecia Camera Rig, keyframes de câmera, rastreamento de regiões, visão MediaPipe, leitura semântica e um fluxo de cortes verticais com heurísticas de fala. O editor React 19 e os módulos legados já compartilhavam estado, operações versionadas e SSE. A captura integrada existente era de voz.

## C1 · GLSL e GPU

Em **Mais → Ferramentas avançadas → Efeito GLSL**, escreva `vec4 effect(vec2 uv)`, escolha até três texturas do projeto e declare parâmetros. **Compilar e pré-visualizar** gera quadros. **Renderizar para revisão** gera o vídeo da composição e expõe as mesmas amostras. Depois de assistir e registrar a revisão, a inserção respeita a revisão atual da timeline.

O contrato usa GLSL ES 3.00 e WebGL2 com UV de origem no canto superior esquerdo. O motor fornece `u_time`, `u_timelineTime`, `u_resolution`, `u_seed`, `u_progress`, `u_audio`, `u_motion` e os samplers `u_input`, `u_second`, `u_mask`. O envelope de áudio e os dados de movimento vêm do contexto de sincronização já usado pelo Creative Engine. Uniformes `float`, `vec2`, `vec3` e `vec4` aceitam keyframes locais. Um parâmetro declarado como `gain` é lido como `u_gain`.

```glsl
vec4 effect(vec2 uv) {
    float wave = sin(uv.y * 36.0 + u_time * 6.0);
    vec2 point = uv + vec2(wave * 0.018 * u_gain, 0.0);
    vec4 from = texture(u_input, point);
    vec4 to = texture(u_second, uv - (point - uv));
    return mix(from, to, smoothstep(0.12, 0.90, u_progress));
}
```

O exemplo produz uma transição por deslocamento com duas fontes. O mesmo contrato permite refração, composição de máscara, RGB deslocado, ondas e efeitos procedurais por coordenada. Uma composição de código pode importar `creative/shader` e encadear o efeito com suas outras camadas. O projeto guarda fragmento, texturas, parâmetros e versões. O pass processa texturas dentro do render da composição. A inserção e a exportação da timeline usam o vídeo com alpha materializado pelo Creative Engine, como nas demais composições. Processamento GLSL ao vivo no compositor canônico e efeitos temporais com histórico de quadros estão pendentes.

### Isolamento

O contrato dedicado admite 8 KiB de fonte ASCII, 12 uniformes, até 64 keyframes por uniforme, três texturas RGBA8 limitadas à superfície e 2.073.600 pixels de saída. Proíbe diretivas, loops, arrays, buffers e samplers definidos pelo fragmento. Compilação e link reais ocorrem no WebGL2, com mensagens do compilador. Os assets passam pela resolução de mídia do projeto. A origem opaca, CSP, interceptação de rede e Job Object existentes limitam o processo. O worker usa CDP por pipe e mantém o sandbox e a lista de bloqueio de GPU do Chromium. O fechamento do navegador libera o contexto e as texturas. Há prazo de CDP, limite de processo e detecção de perda de contexto. A estabilidade temporal é verificada por renderização fora de ordem.

### Backend e fallback

Software é o padrão. `CREATIVE_STUDIO_CREATIVE_GPU=1` habilita a seleção local por render. `CREATIVE_STUDIO_CREATIVE_GPU_MIB` aceita uma estimativa de admissão de 64 a 512 MiB, com padrão de 128 MiB. O cálculo usa as dimensões do canvas. O driver e o Chromium podem alocar mais que a estimativa, especialmente quando uma composição HTML carrega outras superfícies 3D.

`backend=hardware` exige o opt-in e uma sessão WebGL2 efetiva sem indicação de rasterizador por software. `backend=auto` pode voltar para software quando o recurso está ocupado, indisponível ou perde o contexto. `SystemInfo` e o contexto de teste informam dispositivo e renderizador real. Um render de autoria em GPU por vez usa a lease compartilhada com NVENC, visão, Whisper e TTS nas rotas integradas. O fallback de software usa ANGLE/SwiftShader explícito, com o supervisor ativo.

## C2 · Auto-Reframe

Selecione um vídeo e abra **Mais → Ferramentas avançadas → Reenquadrar clipe**. O planejador decodifica amostras sequencialmente e cruza continuidade de rostos, confiança, turnos com região conhecida, trajetórias de `motion-track`, regiões anotadas em `scene-semantics` e evidência visual de movimento e texto. A análise de rostos reutiliza MediaPipe pelo serviço de profundidade. Sem modelo, a comparação e as outras fontes de evidência continuam disponíveis. A entrada pode ser vídeo de apresentador, entrevista, tela, gameplay ou documentário.

A câmera limita velocidade e aceleração, usa zona morta, conserva o último alvo por 0,8 s durante a perda e então retorna ao centro de forma gradual. A troca de cena reinicia a identidade acompanhada. Os destinos e a filtragem são avaliados no tempo local do clipe. O modo automático pode preservar o quadro inteiro em conteúdo sem alvo confiável ou quando o texto da interface está espalhado. Em retratos muito fechados, ele pode preservar espaço em volta do rosto com margens verticais. Há alvo manual, trajetória existente, regiões excluídas, margem, intensidade, zoom e trava. A revisão compara quadros do compositor real antes e depois.

Os formatos seguem o modelo existente de 9:16, 16:9 e 1:1. O 4:5 exige mudança transversal de formato e permanece pendente. Aplicar ao clipe inteiro pode mudar a proporção do projeto com confirmação implícita na ação **Aplicar keyframes** após a comparação. Subtrechos usam a proporção atual, preservam os pontos externos e misturam os limites. A instalação de keyframes passa por operações canônicas de posição e escala, verificando revisão, mídia, faixa e trechos protegidos. Corrija os pontos no Inspetor ou via MCP e use o desfazer do editor. Máscaras, recorte ou rotação manual avançada pedem um clipe preparado à parte. A associação de falantes depende de turnos e regiões já disponíveis.

## C3 · Multi-Shorts

O botão **Shorts** da barra do editor (também no card "Shorts de um vídeo" da tela inicial e no menu do projeto) é o único fluxo de Shorts da interface: busca trechos na timeline, deixa renomear, põe datas no Calendário, cria os projetos e exporta. Agentes usam as mesmas ações, que também aceitam um vídeo da mídia como fonte. Há proposta automática baseada em frases, início e desfecho completos, continuidade temática, densidade de fala, pausas e cobertura visual. Aproveita roteiro, marcadores, semântica de cenas, eventos sonoros, diarização e direção editorial quando disponíveis. Um perfil editorial de retenção pode orientar a revisão de ritmo. A avaliação editorial se limita às evidências do material. Evidências ausentes aparecem como pontos de revisão.

O plano guarda os trechos, contexto anterior e posterior e razões para cada candidato. A seleção reduz interseções e redundância temática e pode ser editada por meio de propostas manuais justificadas. A janela permite ver um quadro, selecionar, rejeitar, reconsiderar ou delegar a seleção disponível. Rearranjos de fala, inserts, ritmo e elementos gráficos podem ser trabalhados nos projetos derivados pelas ferramentas de edição existentes.

Os derivados 9:16 têm timeline independente, mídia por hardlink quando o volume permite e proveniência com revisão, candidato e intervalo. A criação aplica C2 a cada clipe utilizável e reaproveita as evidências de cena e fala do projeto longo. Projetos com reenquadramento indisponível preservam o quadro inteiro para revisão. O tratamento de voz e limpeza já aplicados à gravação são reaproveitados. O derivado habilita proteção de picos e oferece normalização de volume, ligada por padrão no fluxo Multi-Shorts. A derivação atual se concentra em vídeo e voz editáveis, com rampas recortadas. Elementos criativos complexos, textos e a mixagem multicanal completa do longo pedem revisão no derivado.

Transcrição apenas orienta a decisão. Legendas completas exigem solicitação com justificativa quando a política de texto está livre. Preferências de ausência de legenda e destaques seletivos são respeitadas. Destaques, textos e tipografia têm os controles canônicos de cada derivado. O fluxo de Cortes Verticais anterior também passou a exigir seleção explícita de legendas.

A exportação compartilha os jobs MP4. Cada item tem nome, resolução, FPS, progresso, cancelamento e retomada. A verificação técnica é a do exportador canônico e o resultado fica disponível no projeto derivado. A aceitação editorial exige assistir a cada trecho.

## C4 · Screen Studio

O botão **Gravar** da barra usa Windows Graphics Capture pelo filtro `gfxcapture` do FFmpeg. O processo é controlado no desktop Tauri/Rust. Captura monitor, janela ou área delimitada por pixels físicos, com 15/24/30/60 FPS e limite de 720p ou 1080p. Dispositivos DirectShow fornecem microfone e webcam. A opção de áudio do sistema depende de um dispositivo de loopback disponível na máquina. A prévia local dura até 20 s e pode testar nível do microfone com consentimento. Um diálogo nativo nomeia a fonte e os dispositivos em cada início. Há borda do Windows e indicador no editor, inclusive com o painel fechado.

O gravador mantém tela, webcam opcional e áudio em streams do mesmo segmento, usando timestamps do relógio comum de entrada e resampling assíncrono do áudio. Pausar finaliza o segmento e libera as fontes. Retomar abre outro segmento, mantendo o intervalo de pausa fora do vídeo. O Rust ancora os eventos de mouse a um relógio monotônico, usa coordenadas normalizadas da área capturada, inclui DPI e registra posição, cliques e scroll. A telemetria é opt-in, filtra eventos fora da área/janela e se desliga ao sair de captura. A sessão usa Job Object com teto de 1.536 MiB de RAM e dois processos, filas de entrada limitadas, watchdog e limites de duração e tamanho. O descarte exige confirmação na interface. Uma captura finalizada fica recuperável para importação se o aplicativo for fechado.

Ao parar, a importação demultiplexa as faixas em MP4s separados e transporta os offsets medidos pela sondagem do segmento. Tela e webcam ficam independentes na timeline, com PiP opcional. O roteiro selecionado é associado ao recibo da captura. O teleprompter e os fluxos de tomadas são os do Organizador. Transcrição local é opt-in e usa modelos instalados. Os eventos geram zoom de clique, câmera seguindo cursor e spotlight editável. O Screen Studio grava poses usando o Camera Rig do Bloco B e oferece os dados para estilos de cursor/pós-produção por composição.

Trocas de dimensão, DPI e comportamento de janela minimizada dependem do driver WGC. Eventos de janela que mudou de tamanho são ignorados até que haja correspondência com a geometria do segmento. A medição de latência física, drift prolongado, pausa/retomada com dispositivos, monitor secundário físico e estabilidade de capturas extensas exige uma sessão autorizada no desktop.

## Contratos MCP

| Fluxo | Superfície | Operações principais |
| --- | --- | --- |
| Descoberta | `creative_catalog` | `capabilities` retorna contrato GLSL, disponibilidade do supervisor, políticas e backends |
| GLSL | `creative_composition` | `create/update` com `shader`, `render` com `stillsOnly` ou intervalo, `review`, `attach/refresh` |
| Auto-Reframe | `visual_pipeline` | `reframe-analyze`, `reframe-preview`, `reframe-apply` com `reframeId` e `expectedRevision` |
| Correção manual | Ferramentas de timeline | Keyframes, proteção de intervalo, histórico, desfazer e refazer |
| Multi-Shorts | `vertical_cuts` | `shorts-analyze`, `shorts-propose`, `shorts-decide`, `shorts-create`, `shorts-list`, `shorts-export`, `shorts-cancel` |
| Material capturado | `visual_pipeline` | `screen-list`, `screen-events` e `screen-zoom` |

As rotas React chamam as mesmas operações de autoria e edição. Início, pausa, retomada, paragem e cancelamento da captura são comandos Tauri da janela principal. O MCP só recebe operações sobre gravações já importadas.

## Performance e fidelidade

A medição de autoria usa o supervisor local, Edge/Chromium, RTX 3070 Ti de 8 GiB, projeto isolado e composições de 640×360 a 12 FPS. São execuções curtas sem cache. A coluna ms/quadro inclui amostras de determinismo e mede composição, screenshot, redimensionamento e espera de encoder. O total inclui preparação, worker e armazenamento. Cada linha é uma única observação.

| Caso | Antes, software | Depois, software | Depois, GPU | ms/quadro antes / software / GPU |
| --- | ---: | ---: | ---: | ---: |
| Three.js | 3.598 ms | 2.897 ms | 3.061 ms | 33 / 34 / 38 |
| 2D em camadas | 3.464 ms | 2.800 ms | 2.927 ms | 33 / 45 / 40 |
| Transição 2D | 3.356 ms | 2.820 ms | 2.950 ms | 31 / 49 / 41 |
| Footage com efeito | 3.975 ms | 3.915 ms | 3.229 ms | 62 / 80 / 43 |
| Intervalo de 0,5 s | 3.190 ms | 3.095 ms | 2.607 ms | 29 / 60 / 40 |

O carregamento anterior esperava ociosidade de rede e ficou em 1.002–1.037 ms nestas amostras. Após a mudança, carga e inicialização dos recursos declarados ficaram em 68–404 ms no software e 68–262 ms na GPU. O lançamento variou de 292 a 321 ms antes, 318 a 401 ms no software atualizado e 453 a 493 ms com GPU. O custo total menor em várias amostras curtas acompanha a redução da espera fixa. A GPU acelerou o caso de footage desta amostra e teve custo maior no Three.js leve. Cenas 3D pesadas e throughput de 3–5× tempo real exigem medições próprias.

Em uma repetição instrumentada do trecho de footage (0,01–0,99 s), software e GPU levaram 3.623 e 3.149 ms, com 71 e 43 ms/quadro. A CPU de sistema ficou em 57% e 44%, e o pico amostrado da árvore de processos em 600 e 660 MiB. Em duas leituras por execução, a GPU de sistema indicou média de 1% e 2% e pico global de VRAM de 2.010 e 2.145 MiB. A curta janela e a atividade compartilhada limitam a precisão destas leituras. O shader com vídeo e uniformes animados mediu 2.586 ms no worker de software e 2.393 ms no worker de GPU, ambos a 46 ms/quadro.

O worker calcula o hash de saída por stream e incorpora os runtimes e o backend à chave. O exportador canônico conserva a política de regiões e de paralelismo já existente. A leitura visual do reenquadramento usa buffers pequenos sequenciais. As abas React de reenquadramento, Shorts e captura são carregadas sob demanda. `scripts/bench/bench-creative-render.js` aceita `--backend` e `--gpu-metrics` e registra CPU de sistema, memória dos descendentes e, quando disponível, métricas globais de utilização/VRAM via `nvidia-smi`. VRAM é uma leitura de toda a GPU, sujeita aos outros aplicativos.

As amostras do mesmo shader e backend foram comparadas em prévia e render final. O MP4 usa a mídia exata aprovada. A prova com duas texturas verificou no MP4 a cor da camada onde a máscara era opaca e a cor do fundo onde era transparente. Diferenças entre rasterizadores pedem revisão na variante efetiva. Reframe e zoom de cursor são keyframes compartilhados entre prévia e MP4.

## Verificação e limites

| Etapa | Implementado | Testado | Demonstrado em material real | Validado por humano |
| --- | --- | --- | --- | --- |
| C1 | Autoria GLSL com texturas/keyframes, preview, revisão, inserção e backend GPU opcional | Compilador, limites, repetibilidade, export MP4, versão, undo, identificação da RTX e fallback com lease ocupada | Shader com textura de vídeo aplicado a um trecho da referência | Pendente |
| C2 | Câmera contínua, evidência por amostra, configuração de alvo e correção de keyframes | Comparação, revisão obsoleta, preservação de pontos externos, movimento, troca de falantes e perda de alvo controladas | Trecho da mídia de referência do repositório reenquadrado e exportado | Pendente |
| C3 | Candidatos com justificativa, derivados independentes, lote e retomada | Dois derivados, hardlinks, origem preservada, política sem texto, cancelamento e retomada | 80 s da referência analisados com Whisper local (260 palavras e 16 cenas), com dois MP4s derivados de 34,9 s e 22,3 s | Pendente |
| C4 | Comandos nativos, fonte e dispositivos, prévia, importação, telemetria, Camera Rig | Quatro testes Rust, incluindo limpeza de processo, WebView2 nativo em estado inativo e importação de dois segmentos gerados, com offsets de 112 ms para áudio e 167 ms para webcam, eventos e exportação | Captura com dispositivos reais pendente de consentimento local | Pendente |

Durante a verificação, a detecção de GPU foi corrigida para testar contexto WebGL2 efetivo quando o CDP omite o status. O suporte a clipes existentes usa `mediaKind`, inclusive quando o tipo canônico é `media`. A seleção editorial passou a recusar aberturas explicitamente dependentes, como “Ou seja”. A sincronização de câmera auxiliar usa o instante sondado do stream após arredondamento para o frame rate do contêiner. A prova do encoder corrigiu o intervalo de progresso para `0.5` segundo e a seleção da prévia para emitir o primeiro quadro disponível. Com entradas sintéticas em tempo real, o FFmpeg produziu duas faixas de vídeo, áudio mixado, imagem de prévia e medição de nível.

O navegador de QA compilou, revisou e inseriu um shader e aplicou Auto-Reframe pelo React. O detector MediaPipe foi executado em oito segundos da referência, com rosto observado em 18 de 49 amostras do plano. Passaram também as verificações direcionadas de cortes verticais (8), exportação paralela (6) e região de exportação (5), incluindo equivalência de emendas e áudio.

O relatório usa projetos isolados em `.qa/advanced-baseline/`. Os registros de benchmark incluem `before-sandbox/bench.json`, `after-software/bench.json`, `after-hardware/bench.json` e `after-hardware/with-resource-metrics.jsonl`. A prova de Shorts em material real está em `shorts-real-1795189673494/real-exports.json`. A validação perceptiva de movimento, textos, ritmo, qualidade de áudio e câmera depende de sessões de uso por pessoas. O setup principal, as gravações e os projetos do usuário ficaram fora da execução de QA.

## Referências técnicas

- [GPU no Chromium headless](https://chromium.googlesource.com/chromium/src/+/HEAD/docs/gpu/using-gpu-hardware-in-headless-chrome.md) e [modos do SwiftShader](https://chromium.googlesource.com/chromium/src/+/main/docs/gpu/swiftshader.md).
- [Especificação GLSL ES 3.00](https://registry.khronos.org/OpenGL/specs/es/3.0/GLSL_ES_Specification_3.00.pdf).
- [Windows Graphics Capture](https://learn.microsoft.com/en-us/uwp/api/windows.graphics.capture) e [eventos de mouse do Windows](https://learn.microsoft.com/en-us/windows/win32/winmsg/lowlevelmouseproc).
- [Filtro gfxcapture do FFmpeg](https://ffmpeg.org/doxygen/trunk/vsrc__gfxcapture_8c_source.html) e [opções de timestamp e mux do FFmpeg](https://www.ffmpeg.org/ffmpeg-all.html).
