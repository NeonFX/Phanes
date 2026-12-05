# Fundamentos profissionais de edição e compatibilidade de mídia

Implementação e validação: 14/11/2026. Sem commit, push ou alteração de projetos reais. Evidências locais em `.qa/editing-fundamentals/2026-11-14T20-44-58-245Z/`.

## Contratos implementados

- `timebase.js` compartilha taxas racionais com o editor. `fpsRate: {num,den}` é a taxa canônica de novos projetos; `fps` numérico continua disponível para consumidores antigos. Aceita 24000/1001, 24, 25, 30000/1001, 30, 50, 60000/1001 e 60, além de razões válidas entre 1 e 240 fps. FFmpeg recebe a razão exata. Metadados guardam separadamente FPS médio, taxa nominal e timebase da origem.
- Timestamps continuam em **segundos**, sem migração destrutiva ou reinterpretação de inteiros antigos como frames. Operações em lote aceitam `startFrame`, `durationFrames`, `atFrame` e `inPointFrame` explicitamente; este último usa a taxa de origem. A normalização de tempo deixa de truncar cada operação a milissegundos. Trocar FPS preserva os tempos existentes.
- `durationInfo` expõe `visualEnd`, `contentEnd` e `duration`. Clipes visuais visíveis e áudio normal determinam o fim; `extendsProduction:false` e `audio.fitToVideo:true` excluem um elemento desse cálculo. `settings.finalDuration` positivo substitui o fim calculado; `null` restaura o cálculo. Transições vivem dentro dos intervalos dos clipes. Música com `fitToVideo` acompanha esse fim e pode repetir com `audio.loop`, sem se estender recursivamente.
- J/L-cuts usam áudio destacado com vínculo ao vídeo e handles independentes de entrada e saída. J seguido de L no mesmo clipe preserva ambos. As vozes vizinhas continuam inteiras e podem ser mixadas na sobreposição. O retorno informa o offset efetivamente disponível; ausência de material causa erro transacional. `fade` é configurável. Movimentos, splits e ripple acompanham os vínculos.
- `applyLayout` usa o enquadramento e o crop existentes. Presets PiP nos quatro cantos, metades e pares horizontal/vertical, apresentador+tela, gameplay+webcam e demonstração+gráfico. Suporta `size`, `margin`, `seam`, `focus`, `zoom`, `radius`, `borderWidth`, `borderColor`, `shadow` e animação existente; posição/escala/rotação/opacidade continuam animáveis por keyframes. Não há compositor ou timeline paralelos.
- Rampas usam uma integral analítica compartilhada por preview, áudio, exportação e legendas. Pontos `{t,speed,e}` aceitam `linear`, `ease` e `hold`; ausência de `e` mantém a curva suave anterior. `setSpeedRamp` conserva o intervalo de origem e calcula a duração, salvo `keepDuration:true`; `ripple:true` acompanha os próximos clipes. Splits e trims preservam a parte correspondente da curva. Áudio usa segmentos com duração exata antes da concatenação, evitando drift acumulado. `audio.preservePitch` controla atempo versus mudança de frequência.
- Ducking respeita IDs das faixas e papéis de voz/música. Barramentos são preenchidos até o fim da produção para a trilha não desaparecer ao acabar a voz. `thresholdDb`, `reductionDb`, `minGainDb`, `attackMs` e `releaseMs` são configuráveis pelo editor e pela operação existente. Ganho mínimo usa uma mistura limitada com o sinal seco. Perfis de loudness existentes foram preservados.
- `media_correct_transcript` verifica revisão, bloqueios e ambiguidades antes de gravar, com rollback de arquivos em falhas normais de I/O. Atualiza legendas mantendo estilos/posição. Divergência manual ou correção que não pode ser mapeada com segurança produz `CAPTION_CORRECTION_AMBIGUOUS` sem gravação parcial. `dryRun` mostra o efeito. A UI expõe **Corrigir** na transcrição. Âncoras por palavra antiga podem resolver uma correção única pelo histórico de tempos; casos repetidos continuam exigindo desambiguação.
- Legendas por palavra guardam âncoras de origem para acompanhar cortes, movimento, ripple e velocidade. A geração de legendas também suporta áudio com rampa. Legendas antigas sem vínculo continuam válidas; apenas legendas com tempos por palavra podem receber vínculo automático seguro.

## Portabilidade v2

O manifesto v2 mantém leitura de v1. Pacotes completos e leves incluem JSONs de inteligência, transcrições, timestamps, cenas, metadados, fingerprints, planos, estado editorial e QA. Jobs, leases e temporários são excluídos. Só o conjunto de amostras da evidência ativa da composição é transportado; caches completos de render não são copiados.

Na importação, o núcleo verifica fonte, parâmetros, assets, bibliotecas, worker, adaptador, intervalo renderizado, hashes das amostras e bytes do render aprovado. Uma aprovação só permanece se esse conjunto corresponder. Pacote leve sem mídias perde a aprovação ativa e preserva seu histórico; após relink é possível renderizar/revisar novamente. JSONs removem credenciais e caminhos da máquina original; caminhos internos são reconstruídos no destino. Evidências de QA importadas são históricas, não uma nova análise do MP4 no destino.

Não foi acrescentada ferramenta MCP. `project_create`, `timeline_get`, `timeline_apply_operations`, `media_correct_transcript`, render e QA existentes cobrem os novos contratos. Respostas compactas agora incluem taxa racional e duração efetiva.

## Validação prática

| Evidência | Resultado |
|---|---|
| Cenário A: fala, J + L, trilha curta em loop, ducking, legendas/correção, PiP animado e rampa visual | MP4 de 13,5 s, NVENC; QA sem erros, quadros pretos ou silêncios inesperados |
| Áudio do MP4 A | −16,2 LUFS integrado e −1,8 dBTP; perfil de −16 LUFS/−1,5 dBTP |
| Retranscrição do MP4 A | Três frases completas, incluindo “configurações” e a última palavra “adicionar”; texto salvo em `audio-report.json` |
| Cenário B: origem e projeto 30000/1001 | Corte no frame 60 = 2,002 s; 300 frames = 10,01 s; MP4 com razão exata e 300 frames; reabertura e pacote preservaram os tempos |
| Preview × export A/B | Comparação por SSIM em oito instantes alinhados ao frame; valores e PNGs em `report.json` |
| Ducking no AAC final, com portadoras separáveis | Música reduzida em 10,29 dB durante voz; retorno a menos de 1 dB do nível original, respeitando o ganho mínimo |
| Velocidade de áudio | 2× com pitch preservado em 440 Hz e alterado em 880 Hz; rampa suave com 440 Hz e cauda audível, sem drift por concatenação |
| Cenário C em outro diretório de armazenamento | Transcrição corrigida recuperada sem reanálise; timeline preservada; aprovação válida mantida; fonte/render alterados e pacote leve sem mídias invalidaram a aprovação |
| Testes de contratos | 10 verificações: vínculos, split/ripple, âncoras em rampas, troca de FPS, trim da curva, bloqueios, ambiguidade manual, geração de legendas sobre rampa, clipes de um frame e taxas de origem independentes |
| Regressões existentes | Portabilidade 9/9; Creative Engine 10/10, incluindo sandbox, alpha, cache e invalidação |

Os testes usam narração sintética local já existente e vídeo de tela simulado, além de padrões de movimento e tons para medição. Não são uma sessão com voz humana. A retranscrição e as medições acústicas não substituem escuta humana prolongada. As oito taxas passaram no teste de índices ao longo de seis horas; exports completos desta entrega cobrem 25 e 30000/1001. Não houve benchmark de vídeo com seis horas.

Verificadores reproduzíveis: `verify-editing-fundamentals.js`, `verify-editing-audio.js`, `verify-editing-portability.js` e `verify-editing-contracts.js`. O primeiro usa os fixtures locais da auditoria; a aprovação no terceiro exige evidência explicitamente inspecionada e notas do revisor.

## Desktop

O runtime foi reconstruído com Node 24.15.0, FFmpeg 9.0.2, Python 3.12.3 e Faster-Whisper 1.2.1; `cargo build --release` e NSIS concluíram. Os 33 arquivos de produto alterados conferem por SHA-256 entre fonte e runtime preparado para distribuição. O manifesto contém cerca de 11 mil arquivos e aproximadamente 907,6 MB descompactados. `desktop-report.json` e `packaged-hashes.json` registram hashes, versões e instalador final.

O executável `build-runtime/Phanes.exe --smoke-test` passou com `PATH` mínimo usando exclusivamente Node/Python/FFmpeg empacotados. O launcher `creative-studio-mcp.exe` respondeu com 134 ferramentas e criou um projeto em 30000/1001.

Houve **cliques nativos reais** com Computer Use (`@oai/sky`), em `desktop-workspace`/`desktop-appdata` isolados:

1. Studio → Home do editor → projeto antigo v1 com 24 clipes → Home.
2. Abertura da edição de 15 clipes, scrub e preview com vídeo, PiP e legendas.
3. Aplicação de preset PiP no inspector e alteração do release do ducking de 500 para 600 ms.
4. Salvar e reabrir; o release de 600 ms e o layout permaneceram.
5. Criação pela UI de `QA Native Novo Fracionario` em 30000/1001; importação de `fractional.mp4` pelo seletor nativo do Windows e inserção na timeline.
6. Exportação pela UI de `QA-Desktop-Edicao-720p.mp4`: 1280×720/25 fps, NVENC, 5,9 s de render. QA do arquivo final aprovado: −16,2 LUFS/−1,8 dBTP, sem preto ou silêncio inesperado.

A última verificação descobriu e corrigiu `qa_analyze_export(jobId)` para destinos personalizados: o QA agora utiliza o caminho de saída validado e registrado no job, em vez de procurar apenas na pasta interna do projeto. Nenhum caminho absoluto arbitrário foi adicionado como argumento da ferramenta. A correção foi exercitada com o MP4 exportado pela janela nativa e incorporada ao instalador final.

Evidências: `native-report.json`, `native-export.png`, `native-reopened.png`, `native-new-fractional.png` e árvores de acessibilidade na pasta desta validação. Não houve captura CDP de todas as exceções da sessão; os cliques e resultados acima são as observações efetivamente homologadas. A instalação já existente do usuário não foi substituída: a homologação usa o executável reconstruído e o instalador novo é entregue separadamente.

## Arquivos para revisão

| Área | Arquivos principais |
|---|---|
| Tempo e mídia | `src/engine/timebase.js`, `timeline-engine.js`, `media-service.js`, `render-service.js`, `creative-engine.js` |
| Edição e preview | `src/core/timeline/timeline-ops-ext.js`, `timeline-links.js`, `compositor.js`, `web/editor/js/player.js`, `inspector.js` |
| Mix e export | `src/core/export/frame-exporter.js`, `creative-plan-service.js`, `qa-service.js`, `web/editor/js/exporter.js` |
| Portabilidade | `src/core/project/project-package-service.js`, `portable-evidence.js` |
| Transcrição e legendas | `src/core/speech/transcript-correction-service.js`, `media-intelligence-service.js`, `caption-service.js`, `speech-editing.js`, `web/editor/js/intelligence.js` |
| MCP/REST | `src/mcp/schemas/{index,production,creative}.js`, `src/mcp/tools/{index,production}.js`, `server.js` |
| Verificação | `scripts/verify/verify-editing-{fundamentals,audio,portability,contracts,desktop}.js` |

Instalador definitivo: `dist/Phanes Setup.exe`, **347.164.792 bytes (331,08 MiB)**. SHA-256: `79b571b1f2aef967baab668cee93dfecd54ab234eee6d6f8c1c16082f45f1bb0`. O resumo consolidado de evidências é `delivery-summary.json` na pasta de QA; esses metadados finais foram registrados após o empacotamento.

## Limites

- Entrada VFR é reamostrada para o FPS do projeto; `inPointFrame` pressupõe origem CFR. Use tempos em segundos para origem VFR. Não há timecode SMPTE drop-frame.
- Reverse ainda não é suportado; velocidades negativas são rejeitadas claramente.
- O áudio de rampas é aproximado em segmentos com alvo de 250 ms e limite de 512 segmentos; rampas acima de 128 s usam segmentos maiores. O mapa temporal e a duração são comuns; o timbre transitório pode diferir do playback contínuo do navegador.
- Preview usa WebAudio e elementos HTML; loudnorm/limiter e codificação AAC pertencem à exportação. Não se afirma identidade acústica amostra a amostra entre monitor e MP4.
- O navegador reproduz áudio normalmente entre 0,25× e 4×; extremos suportados pelo exportador exigem revisão do export. Não se aplica rampa automaticamente à fala.
- J/L aplicado diretamente sobre um clipe que já possui rampa exige editar primeiro os handles ou trabalhar no áudio destacado. Rampas aplicadas depois do J/L mantêm o mapa comum dos vínculos.
- Não houve nova homologação de catálogo vertical, benchmark 3D, gravação humana longa ou teste em outra máquina. As otimizações anteriores de render e o isolamento Chromium foram mantidos.
