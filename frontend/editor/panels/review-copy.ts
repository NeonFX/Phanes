// Texto do Revisar para quem edita: o problema em uma frase e o porquê em outra, sem siglas, régua técnica ou
// nome de ferramenta. A mensagem original do backend (com números, alvos e referências) continua em "Detalhes"
// e é o que agentes e o QA leem. Item sem texto aqui cai na mensagem original.

export interface CheckLike {
  id: string; status: 'pass' | 'warn' | 'info' | 'na'; message: string;
  measured?: unknown; target?: string; timeRange?: [number, number]; ranges?: Array<{ start: number; end: number; seconds?: number }>;
}
export interface Plain { title: string; why?: string; quote?: string }

const sec = (v: unknown) => {
  const n = Number(v);
  if (!Number.isFinite(n)) return '';
  if (n >= 60) { const m = Math.floor(n / 60), s = Math.round(n % 60); return s ? `${m} min ${s} s` : `${m} min`; }
  return `${n < 10 ? Math.round(n * 10) / 10 : Math.round(n)} s`.replace('.', ',');
};
const range = (t?: string) => { const m = String(t || '').match(/(-?[\d.]+)\s*[–-]\s*(-?[\d.]+)/); return m ? [Number(m[1]), Number(m[2])] : null; };
const quoted = (msg: string) => msg.match(/\(?"([^"]{4,})"\)?/)?.[1];
const n = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

/** Título quando está tudo certo (lista "em ordem"). */
const PASS: Record<string, string> = {
  HOOK_SPEECH_START: 'A fala começa logo', HOOK_OPENER: 'Abre direto no assunto', HOOK_PROMISE: 'O começo promete algo concreto',
  HOOK_FIRST_VISUAL: 'A imagem muda cedo', HOOK_DENSITY: 'O começo tem variação de imagem', HOOK_ON_SCREEN: 'A promessa aparece na tela',
  CHAPTER_MARKERS: 'Capítulos marcados na tela', CHAPTER_MAP: 'A lista anunciada aparece na tela', OPEN_LOOP: 'Guarda uma curiosidade para o fim',
  CTA: 'O pedido vem no fim', DEAD_TAIL: 'Termina logo depois da fala', PACE_OPENING: 'Começo com ritmo', PACE_BODY: 'Ritmo no meio do vídeo',
  PACE_FRONT_LOAD: 'Começo mais intenso que o resto', STATIC_BASE: 'Nenhum trecho parado demais', BASE_RUN: 'Falas longas têm apoio visual',
  INSERT_SHARE: 'Equilíbrio entre você e as imagens', INSERT_STILL: 'Imagens de apoio com movimento', REFRAME_VARIETY: 'Os cortes variam o enquadramento',
  SCENE_CADENCE: 'Cenas no ritmo', BEAT_DENSITY: 'Animação com movimento', WORD_SYNC: 'Animações caem nas palavras', SHOT_LENGTH: 'Planos na duração certa',
  SHOT_VARIETY: 'A duração dos planos varia', BEAT_SYNC: 'Cortes na batida', FOCUS_ZOOM: 'Aproxima onde a ação acontece', SPEAKER_ID: 'Quem fala é apresentado',
  SPEAKER_FRAMING: 'A câmera acompanha quem fala', SPEECH_PACE: 'Fala em bom ritmo', DEAD_AIR: 'Sem pausas longas'
};

/** O que fazer, por item. Devolve null para cair na mensagem original. */
function todo(c: CheckLike): Plain | null {
  const m = c.message, count = c.ranges?.length || 0;
  switch (c.id) {
    case 'HOOK_SPEECH_START': return { title: `A fala só começa em ${sec(c.measured)}`, why: 'O começo fica sem conteúdo, e muita gente sai antes disso.' };
    case 'HOOK_OPENER': return { title: 'O vídeo abre com cumprimento ou apresentação', why: 'Comece pela frase mais forte: o resultado, o problema ou a promessa.', quote: quoted(m) };
    case 'HOOK_PROMISE': {
      const said = Array.isArray(c.measured) ? (c.measured as string[]) : [];
      return said.length
        ? { title: 'A promessa do começo pode ficar mais concreta', why: 'Um número ou um resultado no começo dá motivo para ficar.' }
        : { title: 'O começo não diz o que a pessoa vai ganhar', why: 'Diga logo o resultado, faça uma pergunta ou fale direto com quem assiste.' };
    }
    case 'HOOK_FIRST_VISUAL': return c.measured === null || c.measured === undefined
      ? { title: 'A imagem não muda em nenhum momento', why: 'Um close, um corte ou uma imagem de apoio no começo segura a atenção.' }
      : { title: `A primeira mudança de imagem só vem em ${sec(c.measured)}`, why: 'Mostre algo novo nos primeiros segundos: o resultado, um exemplo ou um close.' };
    case 'HOOK_DENSITY': return { title: 'O começo tem pouca variação de imagem', why: 'Os primeiros segundos decidem se a pessoa fica. Variar o enquadramento já ajuda.' };
    case 'HOOK_ON_SCREEN': return { title: 'A promessa só é ouvida, não vista', why: 'Um título, um número ou uma imagem na tela no começo reforça o que você diz.' };
    case 'CHAPTER_MARKERS': {
      const [, a, b] = m.match(/(\d+)\/(\d+)/) || [];
      return { title: 'Alguns capítulos começam sem marcação na tela', why: `${a && b ? `${a} de ${b} têm um título ou imagem na entrada. ` : ''}Marcar cada um ajuda a pessoa a saber onde está.` };
    }
    case 'CHAPTER_MAP': return { title: 'Você anuncia os itens, mas não mostra a lista', why: 'Mostrar a lista na tela quando você a anuncia ajuda a acompanhar.' };
    case 'CHAPTER_COUNT': return { title: 'O número de itens anunciado não bate com o que encontrei', why: 'Confira a transcrição nesses pontos.' };
    case 'CHAPTER_INFERRED': return { title: 'Não reconheci como alguns capítulos começam', why: 'Corrija a transcrição nesses pontos para os capítulos ficarem no lugar certo.' };
    case 'OPEN_LOOP_UNPAID': return { title: 'Uma promessa ficou sem resposta', why: 'Entregue o que foi prometido ou tire a promessa: promessa esquecida custa confiança.', quote: quoted(m) };
    case 'OPEN_LOOP': return { title: 'Nenhuma curiosidade guardada para o fim', why: 'Anunciar algo cedo e entregar no fim dá motivo para assistir até o final.' };
    case 'CTA': return c.timeRange
      ? { title: 'O pedido final vem cedo demais', why: 'Depois dele o vídeo continua. Leve o pedido para o fim.' }
      : { title: 'O vídeo termina sem dizer o que fazer', why: 'Feche com um pedido só: seguir, comentar ou clicar no link.' };
    case 'CTA_EARLY': return { title: 'Você pede algo antes de entregar valor', why: 'Pedir no começo costuma fazer gente sair. Se mantiver, seja breve.' };
    case 'CTA_SHORT': return { title: 'O pedido final passa rápido demais', why: 'Deixe tempo para ler e agir.' };
    case 'DEAD_TAIL': return { title: `${sec(c.measured)} sem fala no final`, why: 'Termine logo depois da última frase: encerramento longo faz gente sair antes do fim.' };
    case 'SPEAKER_ID': return { title: 'Quem fala não é apresentado na tela', why: 'Nome e cargo no começo dão peso ao que a pessoa diz.' };
    case 'PACE_OPENING': return { title: 'O começo está parado', why: 'Concentre cortes, closes e imagens de apoio no começo: é quando a pessoa decide ficar.' };
    case 'PACE_BODY': return { title: 'O meio do vídeo fica parado', why: 'Varie o enquadramento ou coloque imagens de apoio ao longo do vídeo.' };
    case 'PACE_FRONT_LOAD': return { title: 'O começo não é mais movimentado que o resto', why: 'Vídeos que prendem costumam ter o começo mais intenso.' };
    case 'STATIC_BASE': return { title: count ? `${n(count, 'trecho fica', 'trechos ficam')} muito tempo com a mesma imagem` : 'Há trechos com a mesma imagem por muito tempo', why: `${c.measured ? `O maior tem ${sec(c.measured)}. ` : ''}Um close, um corte ou uma imagem de apoio resolve.` };
    case 'BASE_RUN': return { title: count ? `${n(count, 'fala longa', 'falas longas')} sem nenhuma imagem de apoio` : 'Falas longas sem imagem de apoio', why: 'Uma imagem que mostra o que você explica ajuda a acompanhar.' };
    case 'INSERT_SHARE': {
      const share = Number(c.measured), r = range(c.target);
      if (r && share < r[0]) return { title: 'Quase só você na tela', why: 'Imagens que mostram o que você explica deixam o vídeo mais fácil de acompanhar.' };
      if (r && share > r[1]) return { title: 'Você quase não aparece', why: 'Voltar para o seu rosto entre as imagens dá confiança.' };
      return null;
    }
    case 'INSERT_LONG': return { title: count ? `${n(count, 'imagem de apoio fica', 'imagens de apoio ficam')} tempo demais` : 'Imagens de apoio longas demais', why: 'Volte para você entre uma ideia e outra.' };
    case 'INSERT_STILL': return { title: 'Imagens de apoio paradas demais', why: 'Faça a imagem mudar em etapas; parada, ela vira slide.' };
    case 'REFRAME_VARIETY': return { title: 'Os cortes quase não mudam o enquadramento', why: 'Alternar plano aberto e close a cada corte transforma o corte seco em ritmo.' };
    case 'SCENE_CADENCE': return c.status === 'info'
      ? { title: 'Não consegui medir as trocas de cena', why: 'A peça aparece como uma cena só. Divida a animação em cenas para medir o ritmo.' }
      : { title: 'As cenas duram demais', why: 'Em peças curtas, trocas de cena frequentes seguram a atenção.' };
    case 'BEAT_DENSITY': return { title: 'A animação muda pouco', why: 'Mais movimento por segundo mantém a atenção em peças curtas.' };
    case 'WORD_SYNC': return { title: 'As animações não caem nas palavras', why: 'Animar cada elemento na palavra que o nomeia deixa a peça mais clara.' };
    case 'SHOT_LENGTH': {
      const r = range(c.target), med = Number(c.measured);
      return r && med > r[1]
        ? { title: 'Os planos estão longos para este tipo de vídeo', why: 'Corte no movimento e deixe só o melhor de cada plano.' }
        : { title: 'Os planos estão curtos para este tipo de vídeo', why: 'Dê tempo para a imagem ser vista.' };
    }
    case 'SHOT_VARIETY': return { title: 'Todos os planos têm quase a mesma duração', why: 'Alongue os planos fortes e encurte na subida da música.' };
    case 'BEAT_SYNC': {
      const [, on, of] = m.match(/(\d+)\/(\d+) cortes/) || [];
      return on ? { title: `Só ${on} de ${of} cortes caem na batida`, why: 'Neste tipo de vídeo, corte fora da batida chama atenção.' }
        : { title: 'A batida da música ainda não foi marcada', why: 'Marcar a batida permite alinhar os cortes à música.' };
    }
    case 'FOCUS_ZOOM': return { title: 'A tela aparece inteira o tempo todo', why: 'No celular, aproximar onde a ação acontece facilita a leitura.' };
    case 'SPEAKER_FRAMING': return /ainda não detectados/.test(m)
      ? { title: 'Ainda não sei quem fala em cada momento', why: 'Reconhecer as vozes permite enquadrar cada pessoa na vez dela.' }
      : { title: 'A câmera não acompanha quem fala', why: 'Vá para quem fala nas falas longas e volte ao plano aberto nas trocas rápidas.' };
    case 'SPEECH_PACE': {
      const r = range(c.target), wpm = Number(c.measured);
      if (r && wpm < r[0]) return { title: 'A fala está lenta para este formato', why: 'Tirar pausas e hesitações deixa o ritmo mais firme.' };
      if (r && wpm > r[1]) return { title: 'A fala está muito rápida', why: 'Dê tempo para quem lê o texto na tela.' };
      return null;
    }
    case 'DEAD_AIR': return { title: count || Number(c.measured) ? `${n(count || Number(c.measured), 'pausa longa', 'pausas longas')} na fala` : 'Pausas longas na fala', why: 'Pausa sem nada na tela faz a pessoa sair. O primeiro corte tira pausas e retomadas.' };
  }
  return null;
}

export function plainCheck(c: CheckLike): Plain {
  if (c.status === 'pass') return { title: PASS[c.id] || c.message };
  return todo(c) || { title: c.message };
}

/** Direção do item, para não oferecer uma correção ao contrário (fala rápida não pede "primeiro corte"). */
export function isSlowSpeech(c: CheckLike) {
  const r = range(c.target), wpm = Number(c.measured);
  return Boolean(r && Number.isFinite(wpm) && wpm < r[0]);
}

export const FAMILY_LABEL: Record<string, string> = {
  presenter: 'Com apresentador', conversation: 'Conversa', screen: 'Gravação de tela', footage: 'Imagens e música', motion: 'Animação'
};
