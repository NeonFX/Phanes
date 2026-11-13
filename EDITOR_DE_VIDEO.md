# Editor de Vídeo — Creative Studio

Seção dedicada de edição (`/editor`, item **Editor de Vídeo** no menu; ex.: `http://127.0.0.1:4177/editor` em desenvolvimento ou na porta dinâmica `4177..4190` do aplicativo Desktop). É um editor com identidade própria — biblioteca, player, inspetor e timeline multitrilha — que opera sobre o **mesmo modelo canônico de timeline** usado pelas tools MCP. Nada depende de IA: Faster-Whisper é opcional e roda localmente.

> **Modo Desktop (`Creative Studio.exe`):** o editor roda nativamente no WebView2 conectado ao runtime autocontido (FFmpeg, Python/Faster-Whisper e Node empacotados), com ações nativas de **Revelar no Explorador** na biblioteca e exportação, **relink de mídia ausente** (`POST /api/projects/:id/media/relink`) e painel de **Configurações → Sistema e Dependências / Modelos Whisper / Integrações MCP**. Consulte [docs/DESKTOP_INSTALL_AND_BUILD.md](docs/DESKTOP_INSTALL_AND_BUILD.md) para detalhes de instalação e build.

## Como funciona

| Camada | Arquivo | Papel |
| --- | --- | --- |
| Compositor compartilhado | `src/core/compositor.js` | Desenha um instante da timeline em Canvas2D. O **mesmo código** roda no navegador (preview) e no Node (exportação), garantindo consistência. |
| Operações de edição | `src/core/timeline-engine.js`, `src/core/timeline-ops-ext.js` | Funções reutilizáveis (`addClip`, `splitClip`, `trimEdge`, `moveClip`, `deleteClips`, `setClip`, `addText`, `addTransition`, `setKeyframe`, `applyKeyframes`, `setMask`, `setChromaKey`, `setSpeedRamp`, `undo`, `redo`…). UI e MCP chamam as mesmas operações. |
| Exportação | `src/core/frame-exporter.js`, `render-service.js` | FFmpeg decodifica os quadros, o compositor compõe (`@napi-rs/canvas`) e o FFmpeg codifica (`h264_nvenc` quando disponível, senão `libx264`) com o grafo de áudio completo (volumes, fades, pan, velocidade constante, rampa de velocidade segmentada com `atempo`, áudio opcional em freeze frame, ducking, proteção contra clipping `alimiter` e normalização de loudness `loudnorm`). |
| Mídia | `src/core/media-service.js` | Miniaturas, filmstrips, waveforms em cache e proxies 720p em segundo plano para arquivos pesados. |
| Legendas | `src/core/caption-service.js`, `transcribe_json.py` | Importar/exportar SRT e gerar com Faster-Whisper local. |
| Tracking (P2) | `src/core/tracking-service.js` | Rastreamento 2D por correspondência de padrão; grava keyframes de posição no texto/overlay. |
| Interface | `web/editor/` | Módulos ES sem build: `store`, `player`, `timeline`, `library`, `inspector`, `exporter`, `shortcuts`, `home`. |

## Recursos

- **Projetos**: lista com pôster, busca/filtro instantâneo, criar a partir de modelos (16:9, 9:16, 1:1, abertura com título, vertical com legenda), duplicar, excluir, renomear (`PATCH /api/projects/:id`) e modal de **Diagnóstico** do sistema (`/api/status`: FFmpeg, NVENC, Faster-Whisper, HyperFrames e MCP). Salvamento automático a cada operação com controle de revisão (`expectedRevision`).
- **Biblioteca**: Mídia, Áudio, Texto, Legendas, Transições, Efeitos, **Motion 2D/3D** (criação e inserção direta de composições parametrizadas HyperFrames na timeline), **Inteligência de Mídia** e **Produção por Agente**. Importação por botão ou arrastando arquivos; arrastar para a timeline ou duplo clique para inserir no playhead.
- **Player**: preview composto em tempo real (sem renderizar MP4), play/pause, quadro a quadro, scrubbing, timecode, volume de monitor, proporção, qualidade do preview, **zoom do canvas (`50%` a `200%` e Ajustar)** e tela ampliada. Mover, redimensionar e girar direto no canvas com guias de centralização, além de **edição direta de vértices de máscara poligonal no canvas** (arrastar pontos, clicar em uma aresta para inserir novo vértice, `Alt+clique` para remover).
- **Timeline**: faixas de legendas, texto, sobreposição, vídeo e áudio; mover, reordenar (inserção magnética), aparar pelas bordas, dividir, excluir, ripple delete, duplicar, copiar/colar clipes e keyframes, agrupar, marcadores, snapping, zoom, seleção múltipla/retângulo, bloquear/ocultar/silenciar faixas, waveforms e miniaturas, desfazer/refazer.
- **Keyframes**: posição, escala, rotação, opacidade, volume e máscara. Criar (botão ◆ do inspetor, tecla `K`, duplo clique na trilha), mover (arrastar), excluir (duplo clique/`Del`/menu), escolher interpolação (linear, ease, hold) e **copiar/colar keyframes entre clipes** (`Ctrl+Alt+C` / `Ctrl+Alt+V` ou botões no inspetor).
- **Inspetor**: transformação, recorte, velocidade e **editor interativo de curva de speed ramp** (arrastar nós na curva, adicionar com duplo clique, remover com `Alt+clique`, opção `muteOnSpeedRamp` e toggle de áudio durante quadro congelado `playDuringFreeze`), áudio (volume, mudo, fades, balanço, proteção contra clipping e normalização de loudness), cor (exposição, brilho, contraste, saturação, temperatura), fades, transição, animações de entrada/saída, texto completo (fonte, tamanho, cor, alinhamento, fundo, contorno, sombra), "aplicar a todas as legendas" e **histórico de revisões da timeline com restauração em 1 clique**.
- **Transições**: corte seco, dissolver, fade, deslizar, cortina, zoom, flash — duração ajustável, idênticas no preview e na exportação.
- **P2**: máscaras (retângulo, arredondada, elipse, polígonos com edição direta de vértices no canvas) com suavização e keyframes; chroma key com conta-gotas, tolerância, suavidade e anti-spill (com reuso de scratch canvas); rampa de velocidade com curva arrastável e preservação de áudio; tracking 2D de movimento; modos de mesclagem e cadeia de efeitos por camada.
- **Exportação**: MP4/H.264, 720p/1080p/4K, 24/30/60 fps, qualidade configurável, normalização EBU R128 opcional (`audioNormalize`) e proteção contra clipping (`clippingProtection`), progresso real, cancelamento, download e histórico.
- **Inteligência de Mídia** (aba da biblioteca): estado da análise e segmentos com miniatura, transcrição, tags e avisos; clicar leva ao trecho e o botão `+` insere o segmento na timeline.
- **Produção por Agente** (aba da biblioteca): fase da produção, plano ativo, ciclos de revisão, renders, vídeo final e registro das operações feitas por MCP. Não há chat de IA na interface.
- **Atalhos**: configuráveis no botão de teclado da barra superior (salvos no navegador), incluindo copiar/colar keyframes (`Ctrl+Alt+C` / `Ctrl+Alt+V`) e zoom do canvas.
- **API REST & Concorrência**: validação com códigos HTTP semânticos (`400` para parâmetros/operações inválidas, `404` para recurso não encontrado, `409` para `REVISION_CONFLICT` ou `REVIEW_CYCLE_LIMIT_REACHED`, `413` para payload acima do limite). Em caso de `409 REVISION_CONFLICT`, o editor sincroniza a revisão automaticamente e exibe aviso não bloqueante.

## Tools MCP do editor

Além de `timeline_apply_operations` (que aceita todas as operações), há tools dedicadas: `timeline_undo`, `timeline_redo`, `timeline_add_text`, `timeline_delete_clips`, `timeline_duplicate_clip`, `timeline_trim_edge`, `timeline_set_clip_properties`, `timeline_set_volume`, `timeline_set_speed`, `timeline_set_speed_ramp`, `timeline_freeze_frame`, `timeline_detach_audio`, `timeline_add_transition`, `timeline_set_keyframe`, `timeline_remove_keyframe`, `timeline_apply_keyframes`, `timeline_set_mask`, `timeline_set_chroma_key`, `timeline_set_compositing`, `timeline_group_clips`, `timeline_style_captions`, `captions_import_srt`, `captions_export_srt`, `captions_generate`, `tracking_attach`, `render_frame`. As tools de análise, plano criativo e produção estão em [docs/AGENT_VIDEO_PRODUCTION.md](docs/AGENT_VIDEO_PRODUCTION.md). O editor web detecta alterações feitas por agentes em ~2,5 s e atualiza a tela.

## Limitações conhecidas e pendências

- **Rampa de velocidade (áudio segmentado)**: o áudio em rampas de velocidade é preservado na exportação dividindo o clipe em segmentos contíguos com `atempo` encadeado (a menos que `clip.audio.muteOnSpeedRamp` esteja ativo), e quadros congelados permitem manter o áudio original contínuo via `clip.audio.playDuringFreeze`. Em curvas de velocidade muito abruptas, a divisão em segmentos é uma aproximação discreta.
- **Câmera lenta**: quadros reduzidos abaixo da taxa original repetem frames (sem interpolação de movimento por optical flow).
- **Ducking e medição de áudio**: o ducking (abaixar música sob narração) atua no preview e na exportação com a mesma curva, e a exportação aplica limitador anti-clipping (`alimiter`) e normalização opcional (`loudnorm`). O preview no navegador usa ganho Web Audio/HTMLMediaElement e a exportação FFmpeg continua sendo a referência de loudness.
- **GIF**: usa apenas o primeiro quadro; imagens estáticas entram com 5 s por padrão.
- **Desempenho da exportação**: cerca de 25–30 quadros/s em 1080p com NVENC (medido: 32 s de vídeo em ~17 s); 4K é proporcionalmente mais lento. Chroma key e máscaras com suavização custam mais por quadro.
- **Preview**: vários vídeos 1080p/4K simultâneos dependem da decodificação do navegador; proxies 720p são gerados automaticamente para arquivos pesados e a qualidade do preview pode ser reduzida no player.
- **Tracking 2D vs 3D**: o rastreamento segue um padrão 2D por correspondência de template (posição X/Y). Não realiza rastreamento de câmera 3D nem acompanha escala/rotação automaticamente, e pode perder objetos que saem do quadro ou mudam muito de aparência.
- **Chroma key**: opera por distância de cor com dessaturação de spill em Canvas2D — suficiente para fundo verde/azul uniforme, mas não substitui um keyer cromático profissional.
- **Texto**: uma animação de entrada e uma de saída por clipe; sem animação individual por letra/palavra.
- **Ainda não há**: gravação de voz (voiceover) direto no navegador, edição multicâmera sincronizada e estabilização óptica de vídeo.
