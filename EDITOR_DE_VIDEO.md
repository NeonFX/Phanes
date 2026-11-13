# Editor de Vídeo — Creative Studio

Seção dedicada de edição (`http://127.0.0.1:4177/editor`, item **Editor de Vídeo** no menu). É um editor com identidade própria — biblioteca, player, inspetor e timeline multitrilha — que opera sobre o **mesmo modelo canônico de timeline** usado pelas tools MCP. Nada depende de IA: Faster-Whisper é opcional e roda localmente.

## Como funciona

| Camada | Arquivo | Papel |
| --- | --- | --- |
| Compositor compartilhado | `src/core/compositor.js` | Desenha um instante da timeline em Canvas2D. O **mesmo código** roda no navegador (preview) e no Node (exportação), garantindo consistência. |
| Operações de edição | `src/core/timeline-engine.js`, `src/core/timeline-ops-ext.js` | Funções reutilizáveis (`addClip`, `splitClip`, `trimEdge`, `moveClip`, `deleteClips`, `setClip`, `addText`, `addTransition`, `setKeyframe`, `applyKeyframes`, `setMask`, `setChromaKey`, `setSpeedRamp`, `undo`, `redo`…). UI e MCP chamam as mesmas operações. |
| Exportação | `src/core/frame-exporter.js`, `render-service.js` | FFmpeg decodifica os quadros, o compositor compõe (`@napi-rs/canvas`) e o FFmpeg codifica (`h264_nvenc` quando disponível, senão `libx264`) com o grafo de áudio (volumes, fades, pan, velocidade, ducking). |
| Mídia | `src/core/media-service.js` | Miniaturas, filmstrips, waveforms em cache e proxies 720p em segundo plano para arquivos pesados. |
| Legendas | `src/core/caption-service.js`, `transcribe_json.py` | Importar/exportar SRT e gerar com Faster-Whisper local. |
| Tracking (P2) | `src/core/tracking-service.js` | Rastreamento por correspondência de padrão; grava keyframes de posição no texto/overlay. |
| Interface | `web/editor/` | Módulos ES sem build: `store`, `player`, `timeline`, `library`, `inspector`, `exporter`, `shortcuts`, `home`. |

## Recursos

- **Projetos**: lista com pôster, criar a partir de modelos (16:9, 9:16, 1:1, abertura com título, vertical com legenda), duplicar, excluir, renomear. Salvamento automático a cada operação; reabrir restaura tudo.
- **Biblioteca**: Mídia, Áudio, Texto, Legendas, Transições, Efeitos. Importação por botão ou arrastando arquivos; arrastar para a timeline ou duplo clique para inserir no playhead.
- **Player**: preview composto em tempo real (sem renderizar MP4), play/pause, quadro a quadro, scrubbing, timecode, volume de monitor, proporção, qualidade do preview, tela ampliada. Mover, redimensionar e girar direto no canvas com guias de centralização.
- **Timeline**: faixas de legendas, texto, sobreposição, vídeo e áudio; mover, reordenar (inserção magnética), aparar pelas bordas, dividir, excluir, ripple delete, duplicar, copiar/colar, agrupar, marcadores, snapping, zoom, seleção múltipla/retângulo, bloquear/ocultar/silenciar faixas, waveforms e miniaturas, desfazer/refazer.
- **Keyframes**: posição, escala, rotação, opacidade, volume e máscara. Criar (botão ◆ do inspetor, tecla `K`, duplo clique na trilha), mover (arrastar), excluir (duplo clique/`Del`/menu) e escolher interpolação (linear, ease, hold) direto na timeline.
- **Inspetor**: transformação, recorte, velocidade, áudio (volume, mudo, fades, balanço), cor (exposição, brilho, contraste, saturação, temperatura), fades, transição, animações de entrada/saída, texto completo (fonte, tamanho, cor, alinhamento, fundo, contorno, sombra) e "aplicar a todas as legendas".
- **Transições**: corte seco, dissolver, fade, deslizar, cortina, zoom, flash — duração ajustável, idênticas no preview e na exportação.
- **P2**: máscaras (retângulo, arredondada, elipse, polígonos) com suavização e keyframes; chroma key com conta-gotas, tolerância, suavidade e anti-spill; rampa de velocidade com curva editável; tracking de movimento; modos de mesclagem e cadeia de efeitos por camada.
- **Exportação**: MP4/H.264, 720p/1080p/4K, 24/30/60 fps, qualidade configurável, progresso real, cancelamento, download e histórico.
- **Inteligência de Mídia** (aba da biblioteca): estado da análise e segmentos com miniatura, transcrição, tags e avisos; clicar leva ao trecho e o botão `+` insere o segmento na timeline.
- **Produção por Agente** (aba da biblioteca): fase da produção, plano ativo, ciclos de revisão, renders, vídeo final e registro das operações feitas por MCP. Não há chat de IA na interface.
- **Atalhos**: configuráveis no botão de teclado da barra superior (salvos no navegador).

## Tools MCP do editor

Além de `timeline_apply_operations` (que aceita todas as operações), há tools dedicadas: `timeline_undo`, `timeline_redo`, `timeline_add_text`, `timeline_delete_clips`, `timeline_duplicate_clip`, `timeline_trim_edge`, `timeline_set_clip_properties`, `timeline_set_volume`, `timeline_set_speed`, `timeline_set_speed_ramp`, `timeline_freeze_frame`, `timeline_detach_audio`, `timeline_add_transition`, `timeline_set_keyframe`, `timeline_remove_keyframe`, `timeline_apply_keyframes`, `timeline_set_mask`, `timeline_set_chroma_key`, `timeline_set_compositing`, `timeline_group_clips`, `timeline_style_captions`, `captions_import_srt`, `captions_export_srt`, `captions_generate`, `tracking_attach`, `render_frame`. As tools de análise, plano criativo e produção estão em [docs/AGENT_VIDEO_PRODUCTION.md](docs/AGENT_VIDEO_PRODUCTION.md). O editor web detecta alterações feitas por agentes em ~2,5 s e atualiza a tela.

## Limitações conhecidas e pendências

- **Rampa de velocidade e quadro congelado** ficam sem o áudio original (preview e exportação).
- **Câmera lenta** repete quadros (sem interpolação de movimento).
- **Ducking** (abaixar música sob narração) agora também atua no preview, com a mesma curva da exportação. A equivalência foi conferida no código, não por medição de áudio; a exportação continua sendo a referência.
- **GIF** usa apenas o primeiro quadro; imagens entram com 5 s por padrão.
- **Desempenho da exportação**: cerca de 25–30 quadros/s em 1080p com NVENC (medido: 32 s de vídeo em ~17 s); 4K é proporcionalmente mais lento. Chroma key e máscaras com suavização custam mais por quadro.
- **Preview**: vários vídeos 1080p/4K simultâneos dependem da decodificação do navegador; proxies 720p são gerados automaticamente para arquivos pesados e a qualidade do preview pode ser reduzida no player.
- **Tracking** segue um padrão 2D (posição). Não acompanha escala/rotação e pode perder objetos que saem do quadro ou mudam muito de aparência.
- **Chroma key** é por distância de cor — suficiente para fundo verde/azul uniforme, não substitui um keyer profissional.
- **Efeitos avançados com HyperFrames/Three.js** continuam disponíveis pelas composições de motion (`motion_*`), inseridas na timeline como clipes; não há editor visual para elas dentro do editor.
- Texto: uma animação de entrada e uma de saída por clipe; sem animação por letra/palavra.
- Ainda não há: edição de pontos de polígono de máscara no canvas (usa presets ou MCP), gravação de voz, multicâmera, estabilização.
- Erros de validação de operação retornam HTTP 500 na API REST (a interface mostra a mensagem e recarrega a timeline).
