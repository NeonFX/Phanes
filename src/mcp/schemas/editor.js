'use strict';

// Tools MCP do Editor de Vídeo. Todas operam sobre o mesmo modelo canônico de timeline
// e as mesmas operações do Core usadas pela interface web (/editor).

const P = { type: 'string', description: 'ID do projeto' };
const REV = { type: 'string', description: 'Revisão base esperada (controle de concorrência otimista)' };
const CLIP = { type: 'string', description: 'ID do clipe na timeline' };
// curva do trecho que COMEÇA neste keyframe (src/engine/motion.js); o mesmo vocabulário vale em applyKeyframes (e) e nas rampas
const EASING = { type: 'string', description: 'Curva até o próximo keyframe: linear | hold | ease | <sine|quad|cubic|quart|quint|expo|circ|back|elastic|bounce>-<in|out|in-out> | back-out(1.7) overshoot | spring(0.3) mola (quique 0–0.8) | cubic-bezier(x1,y1,x2,y2) alças livres (y fora de 0–1 = antecipação/overshoot) | steps(n). Aliases: ease-in, ease-out, overshoot, anticipate, snap, smooth, spring.' };
const def = (name, description, properties, required = []) => ({
  name,
  description,
  inputSchema: { type: 'object', required: ['projectId', ...required], properties: { projectId: P, ...properties } }
});

const TRANSITIONS = require('../../engine/compositor').TRANSITION_TYPES;
// presets de texto (títulos) + a legenda padrão; os estilos só de legenda ficam em captions
const TEXT_PRESET_IDS = Object.entries(require('../../engine/compositor').TEXT_PRESETS).filter(([, p]) => !p.caption).map(([k]) => k);
const KF_PROPS = ['x', 'y', 'scale', 'rotation', 'opacity', 'volume', 'mask.x', 'mask.y', 'mask.w', 'mask.h', 'mask.feather'];

const EDITOR_TOOL_DEFINITIONS = [
  def('timeline_undo', 'Desfaz a última alteração da timeline (mesmo histórico usado pelo editor web).', {}),
  def('timeline_redo', 'Refaz a última alteração desfeita da timeline.', {}),
  def('timeline_add_text', 'Adiciona um clipe de texto/título à timeline usando um preset editável (' + TEXT_PRESET_IDS.join(', ') + ').', {
    text: { type: 'string' },
    preset: { type: 'string', enum: TEXT_PRESET_IDS },
    start: { type: 'number', description: 'Início em segundos' },
    duration: { type: 'number' },
    trackId: { type: 'string' },
    style: { type: 'object', description: 'fontFamily, fontSize, bold, italic, uppercase, color, align, bgColor, bgOpacity, strokeColor, strokeWidth, shadow*, maxWidth…' },
    transform: { type: 'object', description: 'x, y (px a partir do centro), scale, rotation, opacity' },
    asCaption: { type: 'boolean', description: 'Cria na faixa de legendas' },
    expectedRevision: REV
  }, ['text']),
  def('timeline_delete_clips', 'Remove um ou mais clipes; com ripple=true fecha o espaço deixado (ripple delete); com sync as outras faixas e os marcadores também andam.', {
    clipIds: { type: 'array', items: { type: 'string' } }, ripple: { type: 'boolean' }, sync: { type: 'boolean', description: 'com ripple: leva as outras faixas e os marcadores' }, expectedRevision: REV
  }, ['clipIds']),
  def('timeline_duplicate_clip', 'Duplica um clipe (por padrão logo após o original).', {
    clipId: CLIP, start: { type: 'number' }, trackId: { type: 'string' }, expectedRevision: REV
  }, ['clipId']),
  def('timeline_trim_edge', 'Apara a borda esquerda ou direita de um clipe até o instante "to" da timeline. ripple fecha (ou abre) o espaço: o que vem depois anda junto; com sync as outras faixas desbloqueadas e os marcadores também andam.', {
    clipId: CLIP, edge: { type: 'string', enum: ['left', 'right'] }, to: { type: 'number' }, ripple: { type: 'boolean' }, sync: { type: 'boolean', description: 'com ripple: leva as outras faixas e os marcadores' }, expectedRevision: REV
  }, ['clipId', 'edge', 'to']),
  def('timeline_set_clip_properties', 'Altera propriedades de um clipe: text, label, duration, transform {x,y,scale,rotation,opacity,crop*,fit}, audio {volume,muted,fadeIn,fadeOut,pan,levelLocked,voice} (voice = tratamento de voz não destrutivo {enabled,hpf,mudFreq,mudGain,deess,ratio,thresholdDb,attackMs,releaseMs,presenceFreq,presenceGain,airGain,makeupDb}; prefira voice_narration treat, que deriva os valores da medida), video {fadeIn,fadeOut}, color {enabled,lookId,exposure,brightness,contrast,temperature,tint,saturation,vibrance,highlights,shadows,whites,blacks,gamma,lift,gammaWheel,gain,lut}, style (texto), animation {in:{type,duration},out,loop:{type,speed}} (tipos em capabilities.director.animations), blendMode, effects.', {
    clipId: CLIP, properties: { type: 'object' }, expectedRevision: REV
  }, ['clipId', 'properties']),
  def('timeline_set_volume', 'Define volume, mudo, fades e balanço de áudio de um clipe.', {
    clipId: CLIP, volume: { type: 'number', description: '0 a 4 (1 = original)' }, muted: { type: 'boolean' },
    fadeIn: { type: 'number' }, fadeOut: { type: 'number' }, pan: { type: 'number', description: '-1 (esquerda) a 1 (direita)' }, expectedRevision: REV
  }, ['clipId']),
  def('timeline_set_speed', 'Define velocidade constante (0.1x a 8x) de um clipe; a duração é recalculada.', {
    clipId: CLIP, speed: { type: 'number' }, expectedRevision: REV
  }, ['clipId', 'speed']),
  def('timeline_set_speed_ramp', 'Aplica rampa de velocidade por curva: pontos {t: 0..1 (posição no clipe), speed}. points=null remove a rampa. Clipes com rampa são exportados sem o áudio original.', {
    clipId: CLIP, points: { type: ['array', 'null'], items: { type: 'object', properties: { t: { type: 'number' }, speed: { type: 'number' }, e: { type: 'string', description: 'Curva até o próximo ponto (mesmo vocabulário de easing; curvas com overshoot viram ease)' } } } }, expectedRevision: REV
  }, ['clipId']),
  def('timeline_freeze_frame', 'Insere um quadro congelado do clipe de vídeo no instante "at" da timeline.', {
    clipId: CLIP, at: { type: 'number' }, duration: { type: 'number' }, expectedRevision: REV
  }, ['clipId', 'at']),
  def('timeline_clean_image', 'Limpa a imagem de um clipe de vídeo: denoise 0–3 (ruído/grão; 1 é rápido, 2 e 3 são lentos e limpam bem mais), deflicker (luz que pisca entre quadros), deband (faixas em degradês). Gera a mídia tratada do trecho usado, com 2 s de sobra de cada lado, e troca a fonte do clipe; chamar de novo com outras opções refaz a partir da original, e tudo desligado volta a ela. Faça antes de smooth-slow, reverse, fundo removido ou stems.', {
    clipId: CLIP, denoise: { type: 'integer', minimum: 0, maximum: 3 }, deflicker: { type: 'boolean' }, deband: { type: 'boolean' }, expectedRevision: REV
  }, ['clipId']),
  def('timeline_smooth_slow', 'Câmera lenta suave: num clipe de vídeo com velocidade constante menor que 1, calcula os quadros intermediários pelo movimento (em vez de repetir quadros). O clipe passa a tocar a mídia nova em 1x com a mesma duração na timeline (até 120 s); on=false volta à velocidade e ao trecho originais. É lento e pode deixar rastro em movimento muito rápido ou com oclusão: confira um quadro do meio.', {
    clipId: CLIP, on: { type: 'boolean' }, expectedRevision: REV
  }, ['clipId']),
  def('timeline_reverse_clip', 'Toca o clipe (vídeo ou áudio) de trás para frente, ou volta ao normal se já estiver invertido. Gera uma cópia invertida do trecho usado (mídia nova no projeto) e troca a fonte do clipe; o áudio separado ligado vai junto. Desfazer volta ao trecho original mesmo depois de cortes.', {
    clipId: CLIP
  }, ['clipId']),
  def('timeline_multicam', 'Multicam: várias câmeras (e um som externo) da mesma cena num grupo sincronizado pelo som. create: clipIds (clipes já na timeline, um por câmera) e/ou medias (da biblioteca); devolve as câmeras (a1, a2...) com o deslocamento e como cada uma sincronizou (unsynced lista as que ficaram pela posição). switch: clipId + angle troca a câmera do trecho; com at (segundos na timeline) corta ali e troca dali em diante. auto: corta sozinho para a câmera de quem fala, numa transação (pelo volume de cada câmera; se elas ouvem o mesmo som, pelos turnos de fala de speakers, com a câmera de cada pessoa em map ou pelo movimento da boca); minShot = plano mínimo em s (padrão 1.5), wide = câmera do plano aberto para trocas rápidas, dryRun só devolve os planos. audio: de qual câmera vem o som (id da câmera) ou follow (segue a imagem). list mostra câmeras e trechos. break desfaz o grupo (os trechos ficam como clipes comuns). Os trechos são clipes de vídeo normais: corte, cor e efeitos valem neles.', {
    mode: { type: 'string', enum: ['create', 'switch', 'auto', 'audio', 'list', 'break'] }, method: { type: 'string', enum: ['auto', 'level', 'speakers'] }, minShot: { type: 'number' }, lead: { type: 'number' }, wide: { type: 'string' }, dryRun: { type: 'boolean' },
    map: { type: 'object', description: 'falante → câmera ({ S1: "a1", S2: "a2" }) ou microfone → câmera ({ a3: "a1" })' }, clipIds: { type: 'array', items: { type: 'string' } }, medias: { type: 'array', items: { type: 'string' } },
    sync: { type: 'string', enum: ['audio', 'position', 'start'], description: 'audio (padrão): pelo som, caindo para a posição dos clipes; start: as mídias começam juntas' },
    clipId: CLIP, multicamId: { type: 'string' }, angle: { type: 'string', description: 'id da câmera (a1, a2...) ou o número dela' }, at: { type: 'number' },
    audio: { type: 'string', description: 'id da câmera que dá o som, ou follow' }, name: { type: 'string' }, expectedRevision: REV
  }),
  def('timeline_compound', 'Clipe composto. Com clipIds (2+, de qualquer faixa, com pelo menos um de imagem; o áudio ligado vai junto) junta tudo num clipe só que se move, corta, divide e recebe cor, efeitos, máscara e transição como um vídeo; o som do conjunto vira uma mixagem gravada. Com clipId de um composto, desfaz: os clipes voltam às faixas, recortados na parte que o composto mostra (exige velocidade 1×; o ajuste do próprio composto não passa para eles). Sem nenhum dos dois, lista o que há dentro de cada composto. Para editar por dentro: desfazer, editar, juntar de novo. mode (create|break|list) força o modo.', {
    mode: { type: 'string', enum: ['create', 'break', 'list', 'open', 'close'], description: 'open (clipId ou compoundId): edita por dentro, o conteúdo vira a timeline aberta; close grava de volta (discard=true descarta)' }, clipIds: { type: 'array', items: { type: 'string' } }, clipId: CLIP, compoundId: { type: 'string' }, discard: { type: 'boolean' }, name: { type: 'string' }, expectedRevision: REV
  }),
  def('timeline_detach_audio', 'Separa o áudio de um clipe de vídeo em um clipe próprio numa faixa de áudio.', { clipId: CLIP, expectedRevision: REV }, ['clipId']),
  def('timeline_fit_music', 'Ajusta um clipe de música para o final dela cair no fim do vídeo (ou em end): corta um trecho do meio (música longa) ou repete um trecho (curta), sempre em compassos inteiros, onde o som das batidas combina; a sobra de até um compasso sai do começo. Vira clipes comuns na mesma faixa (clip.musicFit marca o grupo; chamar de novo refaz a partir do original). dryRun devolve o plano sem mexer.', {
    clipId: CLIP, end: { type: 'number', description: 'Instante da timeline onde a música deve terminar. Padrão: fim do vídeo.' }, dryRun: { type: 'boolean' }
  }, ['clipId']),
  def('audio_stems', 'Separa voz e acompanhamento (recurso opcional stems, local). separate inicia a separação de uma mídia inteira em segundo plano (mediaName) e status acompanha; as duas partes viram mídias do projeto (<nome>-voz-… e <nome>-instrumental-…). apply aplica num clipe: keep=voice (só a voz), music (só a música), both (as duas em clipes de áudio) ou original (desfaz). Sem o recurso instalado devolve ADDON_MISSING: peça ao usuário para instalar (studio action=addon-install).', {
    action: { type: 'string', enum: ['separate', 'status', 'apply'] }, mediaName: { type: 'string' }, clipId: CLIP, keep: { type: 'string', enum: ['voice', 'music', 'both', 'original'] }
  }, ['action']),
  def('media_visual_search', 'Busca pelo que APARECE na imagem das mídias do projeto, com um modelo local (recurso opcional search; sem ele devolve ADDON_MISSING: peça ao usuário para instalar com studio action=addon-install). action=search: query em linguagem natural, de preferência concreta ("mulher de camisa branca", "rua à noite", "tela do computador"); devolve trechos { mediaName, start, end, time, score, strength forte|boa|fraca } ordenados; lista vazia = nada parecido. Dispara a indexação do que falta e devolve index { indexed, pending, state, progress }: com pending > 0 repita depois. action=index indexa em segundo plano (mediaNames opcional), status acompanha, cancel para. É pré-filtro: confirme olhando o quadro (media action=frame). Não lê fala (use media action=search) nem reconhece pessoas pelo nome.', {
    action: { type: 'string', enum: ['search', 'index', 'status', 'cancel'] }, query: { type: 'string' }, limit: { type: 'number', minimum: 1, maximum: 100 },
    perMedia: { type: 'number', minimum: 1, maximum: 20 }, mediaNames: { type: 'array', items: { type: 'string' } }
  }, ['action']),
  def('audio_match_timbre', 'Iguala o timbre (a "cor" do som) de clipes ao de um clipe de referência: mede o espectro médio da parte com som de cada um e aplica um EQ estático por clipe (clip.audio.match, 11 bandas, ±9 dB), depois do tratamento de voz, igual no preview e na exportação. Não mexe no volume (use audio action=balance). Por padrão os outros clipes da mesma gravação recebem o mesmo EQ (sameMedia=false limita aos clipIds). off=true tira. dryRun mede sem aplicar. before/after = diferença de timbre em dB RMS. É um EQ: não tira reverberação de sala.', {
    referenceClipId: CLIP, clipIds: { type: 'array', maxItems: 60, items: { type: 'string' } }, strength: { type: 'number', minimum: 0, maximum: 100 },
    sameMedia: { type: 'boolean' }, off: { type: 'boolean' }, dryRun: { type: 'boolean' }, expectedRevision: REV
  }, ['clipIds']),
  def('timeline_add_transition', 'Aplica uma transição na entrada do clipe (usa o clipe anterior adjacente da mesma faixa). transitionType "none" volta ao corte seco.', {
    clipId: CLIP, transitionType: { type: 'string', enum: TRANSITIONS }, duration: { type: 'number' }, expectedRevision: REV
  }, ['clipId', 'transitionType']),
  def('timeline_set_keyframe', 'Cria ou atualiza um keyframe de uma propriedade animável no instante "time" (segundos a partir do início do clipe).', {
    clipId: CLIP, property: { type: 'string', description: 'Propriedade animável (x, y, scale, rotation, opacity, volume, mask.*, depth, tiltX, tiltY, adjustment.intensity, color.*, fx.<id>.*, camera.*, depth.*)' }, time: { type: 'number' }, value: { type: 'number' },
    easing: EASING, expectedRevision: REV
  }, ['clipId', 'property', 'time', 'value']),
  def('timeline_remove_keyframe', 'Remove um keyframe (por índice ou instante). Sem índice/instante, limpa todos os keyframes da propriedade.', {
    clipId: CLIP, property: { type: 'string', description: 'Propriedade animável (x, y, scale, rotation, opacity, volume, mask.*, depth, tiltX, tiltY, adjustment.intensity, color.*, fx.<id>.*, camera.*, depth.*)' }, index: { type: 'number' }, time: { type: 'number' }, expectedRevision: REV
  }, ['clipId', 'property']),
  def('timeline_apply_keyframes', 'Aplica listas completas de keyframes: { propriedade: [{ t, v, e }] } (e = curva até o próximo keyframe, vocabulário de timeline_set_keyframe.easing). replace=true substitui todos os keyframes do clipe.', {
    clipId: CLIP, keyframes: { type: 'object' }, replace: { type: 'boolean' }, expectedRevision: REV
  }, ['clipId', 'keyframes']),
  def('timeline_set_motion', 'Qualidade do movimento de uma camada (vídeo, imagem, texto ou gráfico), igual no preview e na exportação. motionBlur {shutter: graus 15–720 (180 = cinema), samples 2–32}: desfoque de movimento pelo obturador, só onde a camada anda (posição, escala, giro, trajetória, transições); true liga com o padrão, null desliga. motionPath {mode: smooth|linear, tension -1..1, orient, orientOffset}: com keyframes de x e y nos MESMOS instantes, a posição passa pelos pontos numa curva suave (arco) e a curva de cada keyframe dita o ritmo; orient gira a camada na direção do movimento; null volta à reta.', {
    clipId: CLIP, motionBlur: { type: ['object', 'boolean', 'null'] }, motionPath: { type: ['object', 'null'] }, expectedRevision: REV
  }, ['clipId']),
  def('timeline_set_mask', 'Define a máscara de um clipe: type rect|rounded|ellipse|polygon, x,y,w,h (frações da camada, centro em 0), rotation, feather, invert, points (polígono, -0.5..0.5). mask=null remove.', {
    clipId: CLIP, mask: { type: ['object', 'null'] }, expectedRevision: REV
  }, ['clipId']),
  def('timeline_set_chroma_key', 'Chroma key: color (#rrggbb), tolerance, softness e spill (0-100). chromaKey=null remove.', {
    clipId: CLIP, chromaKey: { type: ['object', 'null'] }, expectedRevision: REV
  }, ['clipId']),
  def('timeline_set_compositing', 'Composição por camada: modo de mesclagem (normal, multiply, screen, overlay…), opacidade e cadeia de efeitos [{type: ' + require('../../engine/optical-fx').ALL_EFFECT_TYPES.join('|') + ', amount 0-100, enabled, params, preset}].', {
    clipId: CLIP, blendMode: { type: 'string' }, opacity: { type: 'number' }, effects: { type: 'array', items: { type: 'object' } }, expectedRevision: REV
  }, ['clipId']),
  def('timeline_group_clips', 'Agrupa clipes (movem e são selecionados juntos) ou desagrupa com ungroup=true.', {
    clipIds: { type: 'array', items: { type: 'string' } }, ungroup: { type: 'boolean' }, expectedRevision: REV
  }, ['clipIds']),
  def('timeline_style_captions', 'Aplica estilo, posição e/ou animação a todas as legendas da timeline.', {
    style: { type: 'object' }, transform: { type: 'object' }, animation: { type: 'object' }, expectedRevision: REV
  }),
  def('captions_import_srt', 'Importa legendas do conteúdo de um arquivo SRT, VTT ou ASS para a faixa de legendas. O formato é detectado sozinho; marcação de estilo do arquivo é descartada (o estilo vem de stylePreset).', {
    srt: { type: 'string', description: 'Conteúdo textual do arquivo (.srt, .vtt ou .ass)' }, format: { type: 'string', enum: ['srt', 'vtt', 'ass'], description: 'Só para forçar; sem ele, detecta pelo conteúdo' }, replaceExisting: { type: 'boolean' }, stylePreset: { type: 'string', enum: ['caption', 'highlight', 'minimal', 'cap-karaoke', 'cap-pop', 'cap-box', 'cap-reveal', 'cap-heat', 'cap-news', 'cap-outline', 'cap-viral', 'cap-boxed', 'cap-clean'] }
  }, ['srt']),
  def('captions_export_srt', 'Exporta as legendas em SRT (padrão), VTT ou ASS (format); o texto vem em srt para SRT e em text para qualquer formato. source=auto (padrão): legendas visíveis quando existem; sem legendas na tela, a transcrição da fala editada (transcrição não precisa virar legenda visível para gerar SRT). captions | transcript forçam a origem.', { source: { type: 'string', enum: ['auto', 'captions', 'transcript'] }, format: { type: 'string', enum: ['srt', 'vtt', 'ass'] } }),
  def('captions_translate', 'Tradução de legendas feita por você, o agente: o Phanes não traduz, só entrega e aplica. Sem translations: devolve as legendas da faixa (clipId, tempo, texto, comfortChars). Com translations=[{clipId,text}] para TODAS as legendas, targetLang e mode: replace troca o texto (desfazível), newTrack cria outra faixa e mantém a original, srt só devolve o arquivo. Devolve fastReading: legendas rápidas demais para ler. Antes de traduzir leia studio action=guide topic=traducao.', {
    trackId: { type: 'string' },
    targetLang: { type: 'string', description: 'en, es, pt-BR, ja…' },
    mode: { type: 'string', enum: ['replace', 'newTrack', 'srt'] },
    translations: { type: 'array', items: { type: 'object', required: ['clipId', 'text'], properties: { clipId: { type: 'string' }, text: { type: 'string' } } } },
    stack: { type: 'boolean' }, expectedRevision: REV
  }),
  def('captions_generate', 'Cria legendas VISÍVEIS da fala inteira (Faster-Whisper local). Transcrição não é legenda: só use quando o usuário pediu legendas (editorial_preferences captions=full) ou quando você decidiu que este vídeo pede legenda — nesse caso informe reason. Bloqueado com captions=none/selective.', { reason: { type: 'string', description: 'Justificativa editorial (obrigatória em direção livre)' },
    language: { type: 'string', description: 'auto, pt, en, es…' }, model: { type: 'string', enum: ['base', 'small', 'medium'] },
    clipIds: { type: 'array', items: { type: 'string' } }, stylePreset: { type: 'string', enum: ['caption', 'highlight', 'minimal', 'cap-karaoke', 'cap-pop', 'cap-box', 'cap-reveal', 'cap-heat', 'cap-news', 'cap-outline', 'cap-viral', 'cap-boxed', 'cap-clean'] },
    maxChars: { type: 'number' }, replaceExisting: { type: 'boolean' }
  }),
  def('tracking_attach', 'Motion tracking: rastreia uma região do vídeo (x,y,w,h normalizados 0..1 no quadro da mídia) a partir de "at" e grava keyframes de posição em targetClipId (texto/overlay). Sem targetClipId retorna apenas a trajetória.', {
    clipId: CLIP, targetClipId: { type: 'string' }, region: { type: 'object' }, at: { type: 'number' }, until: { type: 'number' },
    offsetX: { type: 'number' }, offsetY: { type: 'number' }
  }, ['clipId', 'region']),
  def('render_frame', 'Renderiza um quadro da timeline (mesmo compositor do preview e da exportação) e salva como imagem para inspeção visual.', {
    time: { type: 'number', description: 'Instante em segundos' }, width: { type: 'number', description: 'Largura em px (padrão 960)' }, format: { type: 'string', enum: ['jpeg', 'png'] }
  }, ['time'])
];

const EDITOR_TOOL_SCOPES = Object.fromEntries(EDITOR_TOOL_DEFINITIONS.map(t => [t.name, 'edit']));
EDITOR_TOOL_SCOPES.captions_export_srt = 'read';
EDITOR_TOOL_SCOPES.render_frame = 'render';

module.exports = { EDITOR_TOOL_DEFINITIONS, EDITOR_TOOL_SCOPES };
