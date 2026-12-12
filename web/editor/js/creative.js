import { state, h, api, apiUrl, toast, refreshMedias, reloadTimeline, snapFrame, mediaUrl, on, emit, fmtDecimal, fmtNum } from './store.js';
import { openModal, openMenu, chip, hint, searchBox, glyph, moreButton, iconEl, pillBar } from './ui.js';
import { livePlayer } from './creative-live.js';

let projectId = null, panel = 'catalog', viewMode = 'curated', curatedGroup = 'all', showUnavailable = false;
let query = '', provider = '', category = '', availability = '', offset = 0;
let catalog = null, allCatalogItems = null, compositions = [], selected = null, busy = false, mount;
let live = null; // prévia ao vivo da composição aberta no editor (uma por vez)
const call = (tool, args = {}) => api(`/creative/${tool}`, { json: { projectId: state.projectId, ...args } });
// Erros do backend viram frases curtas que dizem o que fazer: o código e o texto em inglês não vão para a tela.
const ERROR_PT = {
  FULL_RENDER_REQUIRED: 'Rascunho não entra na timeline. Faça o render final e tente de novo.',
  COMPOSITION_CONFLICT: 'A composição mudou depois deste render. Renderize a versão atual e tente de novo.',
  EDIT_CONFLICT: 'A composição foi alterada em outro lugar. Reabra-a e repita a alteração.', // mesmo código do backend, ao salvar/restaurar com versão antiga
  INVALID_EVIDENCE: 'O render não pôde ser validado. Renderize de novo; se repetir, a animação não é determinística.',
  SYNC_STALE: 'A timeline mudou sob esta composição. Ressincronize, renderize e tente de novo.',
  ANALYSIS_STALE: 'A mídia sincronizada foi substituída. Refaça a análise dela (Mídia → Análise) e ressincronize.',
  RENDER_REQUIRED: 'Esta versão ainda não tem render final. Renderize e tente de novo.',
  ASSET_CHANGED: 'Um arquivo usado pela composição foi substituído. Renderize de novo.',
  NO_ATTACHMENTS: 'Esta composição não está mais na timeline. Use Inserir na timeline.'
};
ERROR_PT.REVIEW_REQUIRED = ERROR_PT.RENDER_REQUIRED;
function errText(e) {
  const code = e?.data?.code, msg = e?.message || '';
  if (code === 'COMPOSITION_CONFLICT' && /expectedHash|before updating/i.test(msg)) return ERROR_PT.EDIT_CONFLICT;
  // falhas do render que dizem onde está o problema: em português, com o instante, o elemento e a região
  const nd = /Non-deterministic composition at ([\d.]+)s(?: in region ([\d,]+ → [\d,]+))?(?: \(element there: (.+?)\)(?=:|\.))?/.exec(msg);
  if (nd) return `A animação não é determinística: em ${nd[1]} s o mesmo instante saiu diferente${nd[3] ? ` no elemento ${nd[3]}` : ''}${nd[2] ? ` (região ${nd[2]})` : ''}. Algo guarda estado entre os quadros; tudo precisa depender só do tempo.`;
  const se = /Composition script error \([^)]*\): (.+)/s.exec(msg);
  if (se) return `Erro no script da composição: ${se[1].slice(0, 300)}`;
  return ERROR_PT[code] || (/allowStaleSync/.test(msg) ? ERROR_PT.SYNC_STALE : msg || 'Não foi possível concluir.');
}
const button = (text, action, primary = false) => h('button', { class: `btn sm${primary ? ' primary' : ''}`, onclick: async () => { try { await action(); } catch (e) { toast(errText(e), true); } } }, text);
const note = text => h('div', { class: 'note' }, text);
const SYNC_LABEL = { anchor: 'posição', words: 'fala', markers: 'marcadores', audio: 'áudio', media: 'mídia substituída' };

// Categorias técnicas traduzidas para português humano no catálogo avançado.
const CATEGORY_PT = {
  '3d': '3D',
  '3d-motion': 'Motion 3D',
  '3d-object': 'Objetos 3D',
  'advanced-motion': 'Movimento avançado',
  annotation: 'Anotações',
  app: 'Aplicativos',
  background: 'Fundos',
  branding: 'Identidade visual',
  broadcast: 'Transmissão / TV',
  camcorder: 'Câmera / HUD',
  camera: 'Movimentos de câmera',
  captions: 'Legendas cinéticas',
  carousel: 'Carrosséis',
  character: 'Personagens',
  code: 'Código e terminal',
  'code-animation': 'Código animado',
  collage: 'Colagem',
  'color-grading': 'Tratamento de cor',
  component: 'Componentes',
  cursor: 'Cursor e cliques',
  curtain: 'Cortinas',
  data: 'Gráficos e dados',
  'data-viz': 'Visualização de dados',
  diagram: 'Diagramas',
  effect: 'Efeitos visuais',
  effects: 'Efeitos extras',
  filmed: 'Estilo filmado',
  flash: 'Flash editorial',
  'freeze-frame': 'Quadro congelado',
  handwritten: 'Traço à mão',
  hero: 'Aberturas / Hero',
  highlight: 'Destaques',
  'html-in-canvas': 'HTML em Canvas',
  'hyperframes:example': 'Exemplos HyperFrames',
  instrument: 'Instrumentos e medidores',
  label: 'Etiquetas e destaques',
  'light-leak': 'Vazamento de luz',
  'liquid-glass-html-in-canvas': 'Vidro líquido (Canvas)',
  logo: 'Logotipos',
  'lower-third': 'Lower-thirds',
  'mock-ui': 'Telas e interfaces',
  motion: 'Motion',
  'motion-primitive': 'Primitivas de movimento',
  notification: 'Notificações',
  orchestration: 'Orquestração de cenas',
  overview: 'Resumos e listas',
  placeholder: 'Molduras / Placeholder',
  pointer: 'Indicadores e setas',
  process: 'Processos e fluxos',
  'product-demo': 'Demonstração de produto',
  prop: 'Objetos de cena',
  section: 'Capítulos e seções',
  showcase: 'Vitrine de produto',
  snow: 'Neve e partículas',
  social: 'Redes sociais',
  'social-overlay': 'Sobreposição social',
  stage: 'Palcos e cenários',
  starfield: 'Campo estelar',
  stat: 'Estatísticas',
  text: 'Textos',
  texture: 'Texturas',
  'torn paper': 'Papel rasgado',
  transition: 'Transições',
  'transition-primitive': 'Primitivas de transição',
  typography: 'Tipografia cinética',
  'ui-flow': 'Fluxos de interface',
  vfx: 'VFX',
  'video-primitive': 'Primitivas de vídeo',
  vignette: 'Vinhetas',
  webgl: 'WebGL / 3D',
  webgpu: 'WebGPU (experimental)'
};

// Vitrine curada de modelos verificados e prontos offline (sem WebGPU experimental nem dependências ausentes).
const CURATED_GROUPS = [
  { id: 'all', label: 'Todos' },
  { id: 'titles', label: 'Títulos' },
  { id: 'lower', label: 'Lower-thirds' },
  { id: 'data', label: 'Dados' },
  { id: 'explainer', label: 'Explicativo' },
  { id: 'social', label: 'Social e UI' },
  { id: 'style', label: 'Código e estilo' }
];

// Só entra aqui modelo que renderiza em qualidade final com os valores padrão (teste: criar e renderizar cada um).
// Ficaram de fora, até o modelo do catálogo ser corrigido: Cartão de capítulo e Título prismático (resultado muda
// entre duas capturas do mesmo instante), Onda tipográfica, Fluxograma à mão e Balão de fala à mão (dependem de
// arquivos externos, bloqueados no render) e Gráfico de barras (sem linha do tempo controlável).
const CURATED_MODELS = [
  { id: 'studio.signal-to-story', title: 'Sinal → História', group: 'explainer', desc: 'Fluxo narrativo editorial em 4 etapas sincronizável à fala.', visual: 'process', accent: '#9ef3cb' },
  { id: 'vox-explainer.t1.section.markerbox', title: 'Título com marca-texto', group: 'titles', desc: 'Destaque editorial estilo documentário.', visual: 'marker', accent: '#f4c64f' },
  { id: 'hyperframes:mk-callout-highlight', title: 'Destaque palavra a palavra', group: 'titles', desc: 'Frase que ilumina cada palavra conforme o ritmo.', visual: 'sweep', accent: '#eeb879' },
  { id: 'kallaway.t1.section.aurora-bars', title: 'Abertura Aurora', group: 'titles', desc: 'Barras luminosas suaves atrás do título principal.', visual: 'aurora', accent: '#7fe0b0' },
  { id: 'vox-explainer.t2.lower-third.bar-slab', title: 'Lower-third com barra', group: 'lower', desc: 'Identificação de pessoa ou cargo com barra lateral.', visual: 'lower', accent: '#eeb879' },
  { id: 'vox-explainer.t2.lower-third.marker', title: 'Lower-third grifado', group: 'lower', desc: 'Tarja editorial com marcação em destaque.', visual: 'lowerMarker', accent: '#f4c64f' },
  { id: 'vox-explainer.t2.lower-third.index-tab', title: 'Etiqueta de índice', group: 'lower', desc: 'Aba discreta de capítulo ou fonte no canto.', visual: 'tab', accent: '#6ec4a8' },
  { id: 'vox-explainer.t2.label.bracket', title: 'Chamada com colchete', group: 'lower', desc: 'Aponta para um detalhe do quadro com rótulo.', visual: 'tag', accent: '#f09458' },
  { id: 'vox-explainer.t2.label.margin-note', title: 'Nota de margem', group: 'lower', desc: 'Anotação lateral limpa para contexto rápido.', visual: 'note', accent: '#a78bfa' },
  { id: 'hyperframes:bar-chart-race', title: 'Corrida de barras', group: 'data', desc: 'Ranking dinâmico com barras que se ultrapassam.', visual: 'race', accent: '#3fb6c6' },
  { id: 'hyperframes:conic-progress-ring', title: 'Anel de progresso', group: 'data', desc: 'Porcentagem circular com preenchimento animado.', visual: 'ring', accent: '#6cc070' },
  { id: 'vox-explainer.t1.stat.giant-left', title: 'Número em destaque', group: 'data', desc: 'Dado gigante à esquerda com explicação ao lado.', visual: 'stat', accent: '#eeb879' },
  { id: 'vox-explainer.t1.stat.odometer', title: 'Contador odômetro', group: 'data', desc: 'Números girando até o valor final.', visual: 'odometer', accent: '#f09458' },
  { id: 'vox-explainer.t1.overview.timeline-3up', title: 'Linha do tempo 3 passos', group: 'explainer', desc: 'Três marcos horizontais em sequência clara.', visual: 'timeline', accent: '#74a8f7' },
  { id: 'vox-explainer.t1.overview.numbered-list', title: 'Lista numerada', group: 'explainer', desc: 'Tópicos organizados com numeração destacada.', visual: 'list', accent: '#eeb879' },
  { id: 'vox-explainer.t1.overview.checklist', title: 'Checklist animado', group: 'explainer', desc: 'Itens marcados em sequência para resumos.', visual: 'checklist', accent: '#6cc070' },
  { id: 'hyperframes:yt-comment-card', title: 'Cartão de comentário', group: 'social', desc: 'Comentário social surgindo sobre o vídeo.', visual: 'comment', accent: '#74a8f7' },
  { id: 'hyperframes:thread-message-stack', title: 'Conversa em bolhas', group: 'social', desc: 'Pilha editável de mensagens em sequência.', visual: 'chat', accent: '#6cc070' },
  { id: 'hyperframes:ai-answer-rank', title: 'Consulta em interface', group: 'social', desc: 'Pergunta digitada em chat com resposta ranqueada.', visual: 'ui', accent: '#c792ea' },
  { id: 'hyperframes:app-showcase', title: 'Vitrine de app', group: 'social', desc: 'Apresentação de produto com telas flutuantes.', visual: 'showcase', accent: '#3fb6c6' },
  { id: 'hyperframes:code-typing', title: 'Código digitando', group: 'style', desc: 'Trecho de código aparecendo tecla a tecla.', visual: 'code', accent: '#9ef3cb' },
  { id: 'hyperframes:code-diff', title: 'Comparação de código', group: 'style', desc: 'Antes e depois com linhas adicionadas e removidas.', visual: 'diff', accent: '#6cc070' },
  { id: 'hyperframes:camcorder-hud', title: 'HUD de filmadora', group: 'style', desc: 'Sobreposição REC, bateria e timecode sobre o vídeo.', visual: 'hud', accent: '#ec6b5f' },
  { id: 'hyperframes:editorial-flash-overlay', title: 'Flash editorial', group: 'style', desc: 'Clarão estilizado para marcar troca de ritmo.', visual: 'flash', accent: '#eeb879' }
];

// Prévia visual estilizada por arquétipo: cada cartão se distingue imediatamente pela composição e paleta.
function cardArt(visual, accent = '#eeb879') {
  const bg = {
    process: 'linear-gradient(135deg,#0f1b24,#1a333c)',
    chapter: 'linear-gradient(135deg,#181510,#282117)',
    marker: 'linear-gradient(135deg,#1e1d19,#2f2a1d)',
    prism: 'linear-gradient(135deg,#101829,#211735)',
    sweep: 'linear-gradient(135deg,#1b1712,#2b2216)',
    wave: 'linear-gradient(135deg,#1a1426,#2d1d3c)',
    aurora: 'linear-gradient(135deg,#0e2420,#173938)',
    lower: 'linear-gradient(135deg,#141720,#212636)',
    lowerMarker: 'linear-gradient(135deg,#1c1b15,#2c2718)',
    tab: 'linear-gradient(135deg,#101f1f,#1c3234)',
    tag: 'linear-gradient(135deg,#211713,#332219)',
    note: 'linear-gradient(135deg,#191624,#28213a)',
    bars: 'linear-gradient(135deg,#111a2c,#1c2c4a)',
    race: 'linear-gradient(135deg,#0e2128,#183a44)',
    ring: 'linear-gradient(135deg,#102119,#1a3829)',
    stat: 'linear-gradient(135deg,#1a1610,#2d2416)',
    odometer: 'linear-gradient(135deg,#211712,#342218)',
    timeline: 'linear-gradient(135deg,#121a28,#1e2c44)',
    list: 'linear-gradient(135deg,#191713,#2b251c)',
    checklist: 'linear-gradient(135deg,#112018,#1b3526)',
    hand: 'linear-gradient(135deg,#221e14,#332c1a)',
    comment: 'linear-gradient(135deg,#131b2b,#1f2d47)',
    chat: 'linear-gradient(135deg,#112119,#1a3326)',
    ui: 'linear-gradient(135deg,#181526,#292140)',
    showcase: 'linear-gradient(135deg,#0f2026,#1a3640)',
    bubble: 'linear-gradient(135deg,#221d14,#342b1a)',
    code: 'linear-gradient(135deg,#0f1a1b,#182d2f)',
    diff: 'linear-gradient(135deg,#121f18,#1d3326)',
    hud: 'linear-gradient(135deg,#211314,#331c1e)',
    flash: 'linear-gradient(135deg,#221c12,#3a2d18)'
  }[visual] || 'linear-gradient(135deg,#17181f,#242633)';

  const shapes = {
    process: `<path d="M24 50 C52 24, 108 76, 136 42" fill="none" stroke="${accent}" stroke-width="2.4" stroke-dasharray="4 3"/><circle cx="24" cy="50" r="7" fill="${accent}"/><circle cx="80" cy="48" r="7" fill="#fff" opacity=".88"/><circle cx="136" cy="42" r="8" fill="${accent}"/>`,
    chapter: `<text x="24" y="57" fill="${accent}" font-family="Georgia,serif" font-size="30" font-weight="700">01</text><line x1="68" y1="26" x2="68" y2="64" stroke="${accent}" opacity=".45" stroke-width="1.5"/><rect x="78" y="34" width="58" height="9" rx="2" fill="#f3ead8"/><rect x="78" y="49" width="38" height="5" rx="2" fill="#bdb3a3" opacity=".7"/>`,
    marker: `<rect x="20" y="31" width="120" height="24" rx="3" fill="${accent}" opacity=".9"/><rect x="30" y="39" width="96" height="8" rx="2" fill="#141310"/><rect x="44" y="61" width="72" height="5" rx="2" fill="#f3ead8" opacity=".6"/>`,
    prism: `<text x="80" y="53" text-anchor="middle" fill="#60d5ff" opacity=".65" font-family="Inter,sans-serif" font-size="22" font-weight="800" dx="-2">TÍTULO</text><text x="80" y="53" text-anchor="middle" fill="#ff6b9a" opacity=".6" font-family="Inter,sans-serif" font-size="22" font-weight="800" dx="2">TÍTULO</text><text x="80" y="53" text-anchor="middle" fill="#ffffff" font-family="Inter,sans-serif" font-size="22" font-weight="800">TÍTULO</text>`,
    sweep: `<rect x="20" y="34" width="36" height="10" rx="3" fill="#fff" opacity=".35"/><rect x="61" y="31" width="46" height="16" rx="4" fill="${accent}"/><rect x="67" y="36" width="34" height="6" rx="2" fill="#14120e"/><rect x="112" y="34" width="28" height="10" rx="3" fill="#fff" opacity=".35"/><rect x="38" y="55" width="84" height="6" rx="3" fill="#fff" opacity=".28"/>`,
    wave: `<text x="80" y="55" text-anchor="middle" fill="#fff" font-family="Inter,sans-serif" font-size="22"><tspan font-weight="300" opacity=".6">Aa</tspan><tspan font-weight="800" fill="${accent}">Bb</tspan><tspan font-weight="400" opacity=".7">Cc</tspan></text>`,
    aurora: `<rect x="18" y="18" width="124" height="14" rx="7" fill="${accent}" opacity=".22"/><rect x="32" y="36" width="96" height="14" rx="7" fill="${accent}" opacity=".38"/><rect x="28" y="38" width="104" height="10" rx="3" fill="#fff"/><rect x="52" y="56" width="56" height="5" rx="2.5" fill="${accent}"/>`,
    lower: `<rect x="14" y="52" width="4" height="22" rx="2" fill="${accent}"/><rect x="24" y="53" width="76" height="9" rx="2" fill="#fff"/><rect x="24" y="66" width="52" height="6" rx="2" fill="#bdb3a3" opacity=".8"/>`,
    lowerMarker: `<rect x="16" y="50" width="96" height="15" rx="2" fill="${accent}"/><rect x="22" y="55" width="70" height="5" rx="2" fill="#15140f"/><rect x="16" y="69" width="60" height="5" rx="2" fill="#fff" opacity=".65"/>`,
    tab: `<path d="M16 58 h64 l10 16 H16 Z" fill="${accent}"/><rect x="24" y="64" width="48" height="5" rx="2" fill="#0d1818"/>`,
    tag: `<circle cx="38" cy="62" r="5" fill="${accent}"/><path d="M42 58 L66 34 H82" fill="none" stroke="${accent}" stroke-width="2"/><rect x="82" y="23" width="60" height="22" rx="4" fill="#fff" opacity=".92"/><rect x="90" y="31" width="44" height="6" rx="2" fill="#1d1815"/>`,
    note: `<rect x="94" y="14" width="52" height="62" rx="4" fill="#fff" opacity=".12"/><rect x="94" y="14" width="3" height="62" fill="${accent}"/><rect x="104" y="24" width="34" height="6" rx="2" fill="#fff"/><rect x="104" y="36" width="30" height="4" rx="2" fill="#fff" opacity=".55"/><rect x="104" y="45" width="24" height="4" rx="2" fill="#fff" opacity=".4"/>`,
    bars: `<rect x="26" y="54" width="20" height="22" rx="3" fill="#fff" opacity=".32"/><rect x="54" y="42" width="20" height="34" rx="3" fill="#fff" opacity=".55"/><rect x="82" y="30" width="20" height="46" rx="3" fill="#fff" opacity=".8"/><rect x="110" y="16" width="20" height="60" rx="3" fill="${accent}"/>`,
    race: `<rect x="20" y="18" width="114" height="12" rx="3" fill="${accent}"/><rect x="20" y="36" width="90" height="12" rx="3" fill="#fff" opacity=".72"/><rect x="20" y="54" width="68" height="12" rx="3" fill="#fff" opacity=".45"/><rect x="20" y="72" width="46" height="8" rx="3" fill="#fff" opacity=".28"/>`,
    ring: `<circle cx="80" cy="45" r="25" fill="none" stroke="#fff" opacity=".15" stroke-width="8"/><circle cx="80" cy="45" r="25" fill="none" stroke="${accent}" stroke-width="8" stroke-dasharray="116 157" stroke-linecap="round" transform="rotate(-90 80 45)"/><text x="80" y="50" text-anchor="middle" fill="#fff" font-family="Inter,sans-serif" font-size="14" font-weight="700">74%</text>`,
    stat: `<text x="20" y="58" fill="${accent}" font-family="Inter,sans-serif" font-size="34" font-weight="800">3.4×</text><rect x="102" y="34" width="40" height="6" rx="2" fill="#fff"/><rect x="102" y="46" width="32" height="5" rx="2" fill="#fff" opacity=".55"/>`,
    odometer: `<rect x="24" y="25" width="26" height="40" rx="4" fill="#0d0c0a" stroke="${accent}" stroke-opacity=".5"/><rect x="55" y="25" width="26" height="40" rx="4" fill="#0d0c0a" stroke="${accent}" stroke-opacity=".5"/><rect x="86" y="25" width="26" height="40" rx="4" fill="#0d0c0a" stroke="${accent}" stroke-opacity=".5"/><rect x="117" y="25" width="20" height="40" rx="4" fill="${accent}"/><text x="37" y="52" text-anchor="middle" fill="#fff" font-family="monospace" font-size="20" font-weight="700">2</text><text x="68" y="52" text-anchor="middle" fill="#fff" font-family="monospace" font-size="20" font-weight="700">4</text><text x="99" y="52" text-anchor="middle" fill="#fff" font-family="monospace" font-size="20" font-weight="700">8</text><text x="127" y="52" text-anchor="middle" fill="#14120e" font-family="monospace" font-size="16" font-weight="700">%</text>`,
    timeline: `<line x1="28" y1="45" x2="132" y2="45" stroke="#fff" opacity=".3" stroke-width="2"/><circle cx="34" cy="45" r="8" fill="#fff" opacity=".8"/><circle cx="80" cy="45" r="8" fill="#fff" opacity=".8"/><circle cx="126" cy="45" r="9" fill="${accent}"/><rect x="22" y="60" width="24" height="4" rx="2" fill="#fff" opacity=".5"/><rect x="68" y="60" width="24" height="4" rx="2" fill="#fff" opacity=".5"/><rect x="112" y="60" width="28" height="4" rx="2" fill="${accent}"/>`,
    list: `<text x="24" y="30" fill="${accent}" font-family="monospace" font-size="11" font-weight="700">01</text><rect x="44" y="22" width="90" height="7" rx="2" fill="#fff"/><text x="24" y="50" fill="${accent}" font-family="monospace" font-size="11" font-weight="700">02</text><rect x="44" y="42" width="74" height="7" rx="2" fill="#fff" opacity=".75"/><text x="24" y="70" fill="${accent}" font-family="monospace" font-size="11" font-weight="700">03</text><rect x="44" y="62" width="84" height="7" rx="2" fill="#fff" opacity=".55"/>`,
    checklist: `<circle cx="30" cy="26" r="6" fill="${accent}"/><path d="M27 26l2 2 4-4" stroke="#0f1712" stroke-width="1.8" fill="none"/><rect x="44" y="23" width="84" height="6" rx="2" fill="#fff"/><circle cx="30" cy="46" r="6" fill="${accent}"/><path d="M27 46l2 2 4-4" stroke="#0f1712" stroke-width="1.8" fill="none"/><rect x="44" y="43" width="72" height="6" rx="2" fill="#fff" opacity=".8"/><circle cx="30" cy="66" r="6" fill="none" stroke="${accent}" stroke-width="1.8"/><rect x="44" y="63" width="64" height="6" rx="2" fill="#fff" opacity=".45"/>`,
    hand: `<rect x="18" y="30" width="38" height="28" rx="5" fill="none" stroke="${accent}" stroke-width="2" stroke-dasharray="6 2"/><path d="M58 44 Q74 36 86 44" fill="none" stroke="#fff" stroke-width="2"/><rect x="92" y="28" width="48" height="32" rx="5" fill="${accent}" opacity=".2" stroke="${accent}" stroke-width="2"/>`,
    comment: `<rect x="16" y="24" width="128" height="44" rx="8" fill="#fff" opacity=".12" stroke="#fff" stroke-opacity=".18"/><circle cx="34" cy="42" r="9" fill="${accent}"/><rect x="50" y="34" width="44" height="6" rx="2" fill="#fff"/><rect x="50" y="45" width="80" height="5" rx="2" fill="#fff" opacity=".6"/><rect x="50" y="54" width="56" height="5" rx="2" fill="#fff" opacity=".4"/>`,
    chat: `<rect x="18" y="16" width="82" height="18" rx="9" fill="#fff" opacity=".18"/><rect x="60" y="40" width="82" height="18" rx="9" fill="${accent}"/><rect x="18" y="64" width="66" height="14" rx="7" fill="#fff" opacity=".14"/>`,
    ui: `<rect x="20" y="14" width="120" height="62" rx="6" fill="#0d0b14" stroke="#fff" stroke-opacity=".18"/><rect x="28" y="22" width="104" height="12" rx="4" fill="#fff" opacity=".12"/><rect x="28" y="40" width="76" height="6" rx="2" fill="${accent}"/><rect x="28" y="52" width="94" height="5" rx="2" fill="#fff" opacity=".45"/><rect x="28" y="61" width="64" height="5" rx="2" fill="#fff" opacity=".3"/>`,
    showcase: `<rect x="22" y="20" width="34" height="56" rx="6" fill="#fff" opacity=".18" transform="rotate(-7 39 48)"/><rect x="62" y="12" width="38" height="66" rx="7" fill="${accent}" opacity=".25" stroke="${accent}" stroke-width="1.6"/><rect x="104" y="20" width="34" height="56" rx="6" fill="#fff" opacity=".18" transform="rotate(7 121 48)"/>`,
    bubble: `<path d="M26 22 h108 a8 8 0 0 1 8 8 v28 a8 8 0 0 1 -8 8 H68 l-18 14 v-14 H26 a8 8 0 0 1 -8 -8 V30 a8 8 0 0 1 8 -8 Z" fill="${accent}" opacity=".18" stroke="${accent}" stroke-width="2"/><rect x="36" y="36" width="84" height="6" rx="3" fill="#fff"/><rect x="36" y="48" width="58" height="5" rx="2.5" fill="#fff" opacity=".6"/>`,
    code: `<rect x="16" y="14" width="128" height="62" rx="5" fill="#091011" stroke="${accent}" stroke-opacity=".35"/><circle cx="26" cy="23" r="2.3" fill="#ec6b5f"/><circle cx="34" cy="23" r="2.3" fill="#eeb879"/><circle cx="42" cy="23" r="2.3" fill="#6cc070"/><rect x="26" y="34" width="44" height="5" rx="2" fill="${accent}"/><rect x="76" y="34" width="42" height="5" rx="2" fill="#fff" opacity=".75"/><rect x="34" y="45" width="76" height="5" rx="2" fill="#fff" opacity=".5"/><rect x="26" y="56" width="52" height="5" rx="2" fill="${accent}" opacity=".75"/>`,
    diff: `<rect x="16" y="14" width="128" height="62" rx="5" fill="#0a120d" stroke="#fff" stroke-opacity=".16"/><rect x="22" y="24" width="116" height="14" rx="2" fill="#ec6b5f" opacity=".25"/><rect x="28" y="29" width="66" height="4" rx="2" fill="#f8a49c"/><rect x="22" y="44" width="116" height="16" rx="2" fill="#6cc070" opacity=".28"/><rect x="28" y="50" width="84" height="4" rx="2" fill="#9ef3cb"/>`,
    hud: `<path d="M18 28V16h12M142 28V16h-12M18 62v12h12M142 62v12h-12" fill="none" stroke="#fff" opacity=".7" stroke-width="2"/><circle cx="32" cy="28" r="4" fill="#ec6b5f"/><text x="41" y="32" fill="#fff" font-family="monospace" font-size="10" font-weight="700">REC</text><text x="80" y="70" text-anchor="middle" fill="#fff" opacity=".8" font-family="monospace" font-size="10">00:01:24:08</text>`,
    flash: `<circle cx="80" cy="45" r="34" fill="${accent}" opacity=".25"/><circle cx="80" cy="45" r="18" fill="${accent}" opacity=".55"/><path d="M80 12 L85 40 L114 45 L85 50 L80 78 L75 50 L46 45 L75 40 Z" fill="#fff"/>`
  }[visual] || '';

  return h('span', { class: 'cr-art', style: { background: bg }, html: `<svg viewBox="0 0 160 90" aria-hidden="true">${shapes}</svg>` });
}

async function work(fn) { if (busy) return; busy = true; render(); try { return await fn(); } catch (e) { toast(errText(e), true); } finally { busy = false; render(); } }
async function load() {
  const pid = state.projectId;
  const reqs = [
    call('creative_catalog', {
      action: 'resources',
      kind: 'creative-component',
      query,
      source: provider || undefined,
      category: category || undefined,
      availability: availability || (!showUnavailable && viewMode === 'advanced' ? 'ready,compatible' : undefined),
      offset,
      limit: 24
    }),
    call('creative_composition', { action: 'list' })
  ];
  if (!allCatalogItems) {
    reqs.push(call('creative_catalog', { action: 'resources', kind: 'creative-component', limit: 1000 }));
  }
  const [cat, comps, full] = await Promise.all(reqs);
  if (pid !== state.projectId) return;
  catalog = cat;
  if (full?.items) allCatalogItems = full.items;
  setCompositions(comps.compositions);
  for (const c of compositions) if (c.lastJob && ['running', 'queued'].includes(c.lastJob.status) && !jobs.has(c.id)) track(c, c.lastJob); // render iniciado pelo agente
  render(); notifyJobs();
}
/** Lista nova: os cartões de render passam a apontar para a versão atual de cada composição. */
function setCompositions(list) {
  compositions = list;
  for (const j of jobs.values()) j.comp = list.find(c => c.id === j.comp.id) || j.comp;
}
function previewImages(result) {
  const frames = result._images || [];
  return h('div', { class: 'creative-samples' }, frames.map((i, n) => h('figure', {}, h('img', { src: `data:${i.mimeType};base64,${i.data}`, alt: `Quadro ${n + 1}` }), h('figcaption', {}, `${fmtDecimal(result.diagnostics?.frames?.[n]?.time || 0, 2)} s`))));
}
const timingLabel = r => r.cached ? ' · Render reaproveitado do cache.' : r.renderSeconds ? ` · Render em ${fmtDecimal(r.renderSeconds, 1)} s${r.chunked ? ` (${r.chunks.length} blocos, ${r.chunks.filter(c => c.cached).length} do cache, ${r.timing.parallel} em paralelo)` : ''}${r.timing?.msPerFrame ? `, ${r.timing.msPerFrame} ms/quadro` : ''}.` : '';

/* ------------------------------------------------------------------ renders observáveis (jobs) */
const jobs = new Map(); // compositionId → { comp, quality, job, active }
const jobViews = new Set();
let pollTimer = null;
const PHASE = { queued: 'Na fila', launch: 'Abrindo sandbox do Chromium', load: 'Carregando composição', determinism: 'Verificando determinismo', render: 'Renderizando', frames: 'Renderizando quadros', encode: 'Finalizando codificação', concat: 'Montando blocos', finalize: 'Gravando resultado' };
const fmt = ms => { const s = Math.max(0, Math.round(ms / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
// then: { mode: 'insert' | 'refresh', start, projectId } — o que fazer quando o render final terminar
function track(comp, job, quality = job.quality || 'final', then = null) { jobs.set(comp.id, { comp, quality, job, active: ['running', 'queued'].includes(job.status), ...(then ? { then } : {}) }); if (!pollTimer) pollTimer = setInterval(poll, 800); }
async function poll() {
  const active = [...jobs.values()].filter(j => j.active);
  if (!active.length) { clearInterval(pollTimer); pollTimer = null; return; }
  await Promise.all(active.map(async j => {
    try {
      const { job } = await call('creative_composition', { action: 'status', jobId: j.job.id });
      j.job = job;
      if (!['running', 'queued'].includes(job.status)) {
        j.active = false;
        if (job.status === 'completed' && j.then) { const then = j.then; delete j.then; await finishRender(j.comp, then); }
        else if (job.status === 'completed') { toast(`${j.quality === 'draft' ? 'Rascunho' : 'Render'} de "${j.comp.name}" concluído.`); load().catch(() => {}); }
        else toast(`Render de "${j.comp.name}": ${job.status === 'cancelled' ? 'cancelado' : job.status === 'interrupted' ? 'interrompido' : 'falhou'}. Blocos prontos ficam no cache.`, job.status !== 'cancelled');
      }
    } catch (e) { j.active = false; j.job = { ...j.job, status: 'failed', error: e.message }; }
  }));
  notifyJobs();
}
function notifyJobs() { emit('creative-jobs', {}); for (const v of jobViews) { if (!v.el.isConnected) { jobViews.delete(v); continue; } v.el.replaceChildren(...jobCard(v.compId)); } }
function jobView(compId) { const el = h('div', { class: 'cr-job-view' }); jobViews.add({ el, compId }); el.replaceChildren(...jobCard(compId)); return el; }
const THEN_PT = { insert: 'inserir na timeline', refresh: 'atualizar o clipe' };
async function startRender(comp, quality = 'final', then = null) {
  const running = jobs.get(comp.id);
  if (running?.active) {
    // o pedido de inserir/atualizar pega carona no render final em andamento da mesma versão
    if (!then || running.quality !== 'final' || (running.job.sourceHash && comp.sourceHash && running.job.sourceHash !== comp.sourceHash)) return toast(then ? 'Há outro render desta composição em andamento. Aguarde ou cancele e tente de novo.' : 'Este render já está em andamento.');
    running.then = then; notifyJobs();
    return toast(`Render em andamento. Ao terminar: ${THEN_PT[then.mode]}.`);
  }
  const r = await call('creative_composition', { action: 'render', compositionId: comp.id, quality, wait: false, ...(quality === 'final' ? { width: Math.min(1920, comp.width || 1920) } : {}) });
  if (r.job) { track(comp, r.job, quality, then); notifyJobs(); return; }
  jobs.set(comp.id, { comp, quality, job: { status: 'completed', cached: true, quality, sourceHash: r.sourceHash, evidenceId: r.evidenceId }, active: false, result: r });
  notifyJobs();
  if (quality !== 'final') return showResult(comp, quality, r);
  if (then) return finishRender(comp, then);
  toast(`Render de "${comp.name}" pronto (do cache). Clique em ${clipsOf(comp.id).length ? 'Atualizar clipe' : 'Inserir na timeline'}.`);
  await load();
}

/* ------------------------------------------------------------------ inserir / atualizar o clipe */
// nota gravada na aprovação: sem prévia aberta não se afirma que alguém viu o resultado
const DIRECT_NOTE = 'Inserido ou atualizado diretamente pela interface.', SEEN_NOTE = 'Aprovado visualmente na interface.';
const clipsOf = id => (state.timeline?.clips || []).filter(k => k.compositionId === id);
/** Fim dos avisos de nova versão: o próximo passo depende de a composição já estar na timeline. */
const nextStep = id => clipsOf(id).length ? ' Renderize para atualizar o clipe.' : ' Renderize para inserir na timeline.';
/** Render FINAL da versão atual: o backend só grava renderEvidenceId/renderedMediaName para um render final completo e zera os dois a cada nova versão. Rascunho e render de versão anterior não contam. */
const finalReady = c => Boolean(c?.renderEvidenceId && c.renderedMediaName && !c.assetsChanged?.length);
/** Há clipe na timeline que ainda não usa o render final atual. */
const clipsBehind = c => clipsOf(c.id).some(k => k.mediaName !== c.renderedMediaName);
/** Etiqueta do render em relação à versão atual da composição. */
function renderStatus(c) {
  if (finalReady(c)) return ['Pronta', 'ok'];
  const done = [jobs.get(c.id)?.job, c.lastJob].find(x => x?.status === 'completed');
  if (clipsOf(c.id).length || c.assetsChanged?.length || (done?.sourceHash && done.sourceHash !== c.sourceHash)) return ['Desatualizada', 'warn'];
  return done?.quality === 'draft' ? ['Rascunho', 'info'] : ['Sem render', 'warn'];
}
/** Estado atual no backend: o item da lista ou do cartão de render pode ser de uma versão anterior. */
async function current(comp) {
  const r = await call('creative_composition', { action: 'get', compositionId: comp.id });
  const cur = { ...r.composition, syncState: r.syncState, lastJob: r.lastJob, assetsChanged: r.assetsChanged };
  const i = compositions.findIndex(c => c.id === cur.id);
  if (i >= 0) compositions[i] = cur;
  const j = jobs.get(cur.id); if (j) j.comp = cur;
  return cur;
}
const syncBlock = c => { if (c.syncState?.stale) throw new Error(c.syncState.needsAnalysis?.length ? ERROR_PT.ANALYSIS_STALE : ERROR_PT.SYNC_STALE); };
/** Aprova o render final da versão atual (nota padrão, se ainda não aprovado) e insere no playhead ou atualiza os clipes que já estão na timeline. */
async function commitRender(cur, mode, { start = snapFrame(state.playhead), notes = '' } = {}) {
  syncBlock(cur);
  const rv = cur.review;
  if (notes || !(rv?.approved && rv.sourceHash === cur.sourceHash && rv.evidenceId === cur.renderEvidenceId)) {
    await call('creative_composition', { action: 'review', compositionId: cur.id, sourceHash: cur.sourceHash, evidenceId: cur.renderEvidenceId, approved: true, reviewer: 'desktop-user', notes: notes || DIRECT_NOTE });
  }
  if (mode === 'refresh') await call('creative_composition', { action: 'refresh', compositionId: cur.id, expectedRevision: state.timeline.revision });
  else await call('creative_composition', { action: 'attach', compositionId: cur.id, start, expectedRevision: state.timeline.revision });
  jobs.delete(cur.id);
  await Promise.all([refreshMedias(), reloadTimeline(true), load()]);
  emit('creative-changed', { compositionId: cur.id });
  toast(mode === 'refresh' ? `Clipe de "${cur.name}" atualizado. Corte, posição e keyframes preservados.` : `"${cur.name}" inserido na timeline.`);
}
/**
 * Botão principal (mode 'insert' | 'refresh'): com render final da versão atual, conclui em 1 clique. Sem ele
 * (só rascunho, parâmetros editados ou nunca renderizada), dispara o render final no cartão de progresso/cancelar
 * de sempre e conclui quando terminar.
 */
async function applyRender(comp, mode = 'insert') {
  const start = snapFrame(state.playhead);
  await work(async () => {
    const cur = await current(comp);
    syncBlock(cur);
    if (finalReady(cur)) return commitRender(cur, mode, { start });
    await startRender(cur, 'final', { mode, start, projectId: state.projectId });
  });
}
/** Fim do "renderizar e inserir/atualizar": confere no backend que o render final é da versão atual antes de concluir. */
async function finishRender(comp, then) {
  if (then.projectId !== state.projectId) return;
  try {
    const cur = await current(comp);
    if (!finalReady(cur)) throw new Error(ERROR_PT.COMPOSITION_CONFLICT);
    await commitRender(cur, then.mode, { start: then.start });
  } catch (e) { toast(errText(e), true); load().catch(() => {}); }
}

async function showResult(comp, quality, cachedResult = null) {
  if (quality !== 'draft') return showFinal(comp, cachedResult);
  await work(async () => {
    const r = cachedResult || await call('creative_composition', { action: 'render', compositionId: comp.id, quality });
    const sheet = await call('creative_composition', { action: 'sheet', compositionId: comp.id, evidenceId: r.evidenceId, sheetFps: Math.min(4, 24 / Math.max(1, comp.duration)), cols: 4 });
    const img = sheet._images?.[0];
    openModal({ title: `Rascunho · ${comp.name}`, width: 960, body: h('div', {}, img ? h('img', { src: `data:${img.mimeType};base64,${img.data}`, alt: 'Folha de contato do rascunho', style: { width: '100%' } }) : null,
      note(`Folha de contato: ${sheet.frames} quadros a ${sheet.fps} fps, da esquerda para a direita.${timingLabel(r)} Rascunhos servem para revisar movimento; use o render final para inserir.`)) });
  });
}
/** Prévia do render final da versão atual. Com a composição já na timeline, a ação principal atualiza o clipe em vez de inserir outro. */
async function showFinal(comp, cachedResult = null) {
  await work(async () => {
    const cur = await current(comp);
    if (!finalReady(cur)) throw new Error(ERROR_PT.RENDER_REQUIRED);
    const r = [cachedResult, jobs.get(cur.id)?.result].find(x => x?.evidenceId === cur.renderEvidenceId) || null; // quadros e tempos só se forem deste render
    const placed = clipsOf(cur.id).length > 0;
    const notes = h('textarea', { class: 'field', placeholder: 'Observação opcional (ex.: legibilidade, ritmo ou enquadramento)…', rows: 2 });
    const media = h('video', { src: mediaUrl(cur.renderedMediaName, false), controls: true, style: { width: '100%', maxHeight: '340px', background: '#18181e' } });
    const apply = mode => async () => { await commitRender(cur, mode, { notes: notes.value.trim() || SEEN_NOTE }); dlg.close(); };
    const dlg = openModal({ title: `Prévia · ${cur.name}`, width: 860, body: h('div', {}, media, r ? previewImages(r) : null, note(`Confira a prévia antes de ${placed ? 'atualizar o clipe' : 'inserir na timeline'}.${r ? timingLabel(r) : ''}`), notes,
      h('div', { class: 'row', style: { marginTop: '8px', gap: '8px' } },
        placed ? (clipsBehind(cur) ? button('Atualizar clipe', apply('refresh'), true) : null) : button('Aprovar e inserir na timeline', apply('insert'), true),
        placed ? button('Inserir outra cópia', apply('insert')) : null,
        button('Só aprovar', async () => {
          await call('creative_composition', { action: 'review', compositionId: cur.id, sourceHash: cur.sourceHash, evidenceId: cur.renderEvidenceId, approved: true, reviewer: 'desktop-user', notes: notes.value.trim() || SEEN_NOTE });
          dlg.close(); toast('Composição aprovada e pronta para a timeline.'); await load(); emit('creative-changed', { compositionId: cur.id });
        }))) });
  });
}
function jobCard(compId) {
  const j = jobs.get(compId);
  if (!j) return [];
  const job = j.job, L = job.live, comp = j.comp;
  const title = `${j.quality === 'draft' ? 'Rascunho' : 'Render final'}${L ? ` · ${L.width}×${L.height} · ${fmtNum(L.fps || 0, 2)} fps` : job.width ? ` · ${job.width}×${job.height}` : ''}`;
  if (j.active) {
    const phase = PHASE[L?.phase] || PHASE[job.status] || 'Processando';
    const c = L?.chunks;
    const lines = [
      c && L.chunked ? `Blocos: ${c.done + c.cached}/${c.total} prontos (${c.cached} do cache) · ${c.running} em execução · ${c.pending} pendentes · ${L.parallel} em paralelo` : null,
      L?.frames?.total ? `Quadros ${L.frames.done}/${L.frames.total}` : null,
      L ? `Decorrido ${fmt(L.elapsedMs)}${L.etaMs != null ? ` · restante ~${fmt(L.etaMs)} (pela taxa observada)` : ' · estimativa após os primeiros quadros'}` : null,
      j.then ? `Ao terminar: ${THEN_PT[j.then.mode]}` : null
    ].filter(Boolean);
    const pct = L?.percent;
    return [h('div', { class: 'cr-job' },
      h('div', { class: 'cr-job-head' }, h('b', {}, title), h('span', {}, pct != null && (L.phase === 'render' || L.phase === 'frames') ? `${pct}%` : '')),
      h('div', { class: 'muted' }, phase),
      h('div', { class: `progress${pct == null ? ' is-wait' : ''}` }, h('i', { style: { width: `${pct ?? 100}%` } })),
      ...lines.map(t => h('div', { class: 'muted cr-job-line' }, t)),
      h('div', { class: 'row' }, button('Cancelar', async () => { await call('creative_composition', { action: 'cancel', jobId: job.id }); toast('Cancelando: os processos deste render serão encerrados.'); })))];
  }
  if (job.status === 'completed') {
    const final = j.quality === 'final', placed = clipsOf(compId).length > 0;
    const stale = Boolean(job.sourceHash && comp.sourceHash && job.sourceHash !== comp.sourceHash); // a composição mudou depois deste render
    // já na timeline: o principal atualiza o clipe existente; outra cópia só por pedido explícito
    const main = placed ? (stale ? 'Renderizar e atualizar' : 'Atualizar clipe') : (stale ? 'Renderizar e inserir' : 'Inserir na timeline');
    return [h('div', { class: 'cr-job done' }, h('div', { class: 'cr-job-head' }, h('b', {}, title), h('span', {}, stale ? 'desatualizado' : job.cached ? 'do cache' : 'pronto')),
      h('div', { class: 'row wrap' },
        final && (!placed || stale || clipsBehind(comp)) ? button(main, () => applyRender(comp, placed ? 'refresh' : 'insert'), true) : null,
        final && placed ? button('Inserir outra cópia', () => applyRender(comp, 'insert')) : null,
        stale ? null : button(final ? 'Ver prévia' : 'Ver folha de contato', () => showResult(comp, j.quality, j.result), !final),
        button('Fechar', () => { jobs.delete(compId); notifyJobs(); })))];
  }
  const failed = job.failedChunk ? ` Bloco ${job.failedChunk.index + 1} (${fmtDecimal(job.failedChunk.start, 1)}–${fmtDecimal(job.failedChunk.end, 1)} s) ${job.status === 'cancelled' ? 'interrompido' : 'falhou'}.` : '';
  return [h('div', { class: 'cr-job err' }, h('div', { class: 'cr-job-head' }, h('b', {}, title), h('span', {}, { cancelled: 'cancelado', interrupted: 'interrompido', failed: 'falhou' }[job.status] || job.status)),
    h('div', { class: 'muted cr-job-line' }, `${failed}${job.cachedChunks ? ` ${job.cachedChunks} bloco(s) prontos no cache serão reaproveitados.` : ''}`),
    job.error ? h('details', {}, h('summary', {}, 'Ver erro'), h('pre', { class: 'cr-job-err' }, job.error)) : null,
    h('div', { class: 'row' }, button(job.status === 'failed' ? 'Tentar novamente' : 'Retomar', () => startRender(comp, j.quality, j.then || null), true), button('Fechar', () => { jobs.delete(compId); notifyJobs(); })))];
}

/* ------------------------------------------------------------------ parâmetros editáveis */
const HEX = /^#[0-9a-f]{6}$/i;
function paramForm(schema, values, onChange) {
  const props = schema?.properties && Object.keys(schema.properties).length ? schema.properties : Object.fromEntries(Object.keys(values).map(k => [k, {}]));
  return Object.entries(props).map(([key, sp]) => {
    const v = values[key] ?? sp.default;
    const type = sp.type || (Array.isArray(v) ? 'array' : v === null ? 'string' : typeof v);
    const set = val => { values[key] = val; onChange(values); };
    let input;
    if (type === 'boolean') input = h('input', { type: 'checkbox', checked: Boolean(v), onchange: e => set(e.target.checked) });
    else if (type === 'number' || type === 'integer') input = h('input', { class: 'field', type: 'number', value: v ?? '', min: sp.minimum, max: sp.maximum, step: type === 'integer' ? 1 : 'any', onchange: e => set(type === 'integer' ? Math.round(+e.target.value) : +e.target.value) });
    else if (type === 'string' && sp.enum) input = h('select', { class: 'field', onchange: e => set(e.target.value) }, sp.enum.map(o => h('option', { value: o, selected: o === v }, o)));
    else if (type === 'string' && (HEX.test(v || '') || /colou?r|cor\b/i.test(key))) input = h('input', { type: 'color', value: HEX.test(v || '') ? v : '#ffffff', onchange: e => set(e.target.value) });
    else if (type === 'string') input = (sp.maxLength || 0) > 80 || String(v || '').length > 60 ? h('textarea', { class: 'field', rows: 2, maxLength: sp.maxLength, oninput: e => set(e.target.value) }, v ?? '') : h('input', { class: 'field', value: v ?? '', maxLength: sp.maxLength, oninput: e => set(e.target.value) });
    else if (type === 'object' && v && typeof v === 'object' && !Array.isArray(v) && Object.values(v).every(x => HEX.test(x))) input = h('div', { class: 'row' }, Object.entries(v).map(([k2, c]) => h('label', { class: 'cr-swatch', title: k2 }, h('input', { type: 'color', value: c, onchange: e => set({ ...values[key], [k2]: e.target.value }) }), k2)));
    else input = h('textarea', { class: 'field creative-json', rows: 3, onchange: e => { try { set(JSON.parse(e.target.value)); e.target.classList.remove('bad'); } catch { e.target.classList.add('bad'); toast(`JSON inválido em "${key}"`, true); } } }, JSON.stringify(v ?? null, null, Array.isArray(v) && v.length > 4 ? 1 : 0));
    return h('label', { class: 'creative-label' }, sp.title || sp.description?.slice(0, 40) || key, input);
  });
}

/* ------------------------------------------------------------------ editor de composição */
async function versionsOf(comp) {
  await work(async () => {
    const r = await call('creative_composition', { action: 'history', compositionId: comp.id });
    const rows = r.versions.map(v => h('div', { class: 'creative-project-item' }, h('b', {}, v.name || comp.name), h('span', {}, `${String(v.updatedAt || '').slice(0, 16).replace('T', ' ')} · ${v.sourceHash.slice(0, 10)} · ${v.review?.approved ? 'era revisada' : 'não revisada'}`),
      h('div', { class: 'row' }, button('Restaurar', () => work(async () => { await call('creative_composition', { action: 'revert', compositionId: comp.id, toHash: v.sourceHash, expectedHash: r.current.sourceHash }); await load(); toast(`Versão restaurada.${nextStep(comp.id)}`); })))));
    openModal({ title: `Versões · ${comp.name}`, width: 640, body: h('div', {}, note(`Atual: ${r.current.sourceHash.slice(0, 10)}.`), ...(rows.length ? rows : [note('Nenhuma versão anterior: o histórico começa na primeira atualização.')])) });
  });
}
function compositionEditor(comp = null) {
  const item = selected?.sourceFile ? selected : null;
  const curatedMeta = item ? CURATED_MODELS.find(m => m.id === item.id) : null;
  const name = h('input', { class: 'field', value: comp?.name || curatedMeta?.title || (item ? prettyName(item.name) : 'Composição original'), placeholder: 'Nome' });
  const duration = h('input', { class: 'field', type: 'number', min: .5, max: 120, step: .5, value: comp?.duration || item?.duration?.min || 4 });
  const values = JSON.parse(JSON.stringify(comp?.parameters || {}));
  const parameters = h('textarea', { class: 'field creative-json', rows: 6, value: JSON.stringify(values, null, 2), 'aria-label': 'Parâmetros JSON' });
  const sync = () => { parameters.value = JSON.stringify(values, null, 2); live?.reload(); };
  const slots = item?.slots || [];
  const fields = comp ? paramForm(comp.parameterSchema, values, sync) : slots.filter(s => typeof s === 'string' || ['text', 'richtext'].includes(s.type)).slice(0, 30).map(s => {
    const key = typeof s === 'string' ? s : s.name;
    return h('label', { class: 'creative-label' }, s.label || pretty(key), h('input', { class: 'field', placeholder: s.label || pretty(key), maxLength: s.maxChars || 400, value: values[key] || '', oninput: e => { values[key] = e.target.value; sync(); } }));
  });
  const source = h('textarea', { class: 'field creative-code', rows: 13, spellcheck: false, 'aria-label': 'Fonte HTML da composição', value: comp?.html || '<!doctype html><html><body><canvas width="1280" height="720"></canvas><script>\nconst c=document.querySelector("canvas"),x=c.getContext("2d",{willReadFrequently:true});\nwindow.__creativeRender=(t,p)=>{\n x.clearRect(0,0,1280,720);\n x.fillStyle="#16161d";x.fillRect(0,0,1280,720);\n x.fillStyle=p.color||"#eeb879";x.fillRect(96,300,Math.min(1088,t*300),4);\n x.fillStyle="#f3f0e9";x.font="700 72px Inter";x.fillText(p.title||"Uma ideia em movimento",96,250);\n};\n</script></body></html>' });
  const layers = h('textarea', { class: 'field creative-code', rows: 8, 'aria-label': 'Camadas JSON', value: JSON.stringify(comp?.layers || [{ id: 'base', compositionId: compositions[0]?.id || '', start: 0, duration: 4, x: 0, y: 0, scale: 1, opacity: 1, keyframes: [] }], null, 2) });
  const mode = comp?.mode || (item ? 'library' : panel === 'modular' ? 'modular' : 'code');
  // prévia ao vivo: o que estiver nos campos (parâmetros e código), sem salvar nem renderizar
  if (comp?.id && mode !== 'modular') {
    live = livePlayer({ compositionId: comp.id, overrides: () => { let p = values; try { p = JSON.parse(parameters.value || '{}'); } catch { /* JSON pela metade: fica o último válido */ } return { parameters: p, ...(mode === 'code' ? { html: source.value } : {}) }; } });
    parameters.addEventListener('input', () => live?.reload(600));
    source.addEventListener('input', () => live?.reload(600));
  }
  const advanced = h('details', { class: 'cr-advanced' }, h('summary', {}, mode === 'code' ? 'Avançado: parâmetros em JSON e código-fonte' : 'Avançado: parâmetros em JSON'), parameters, mode === 'code' ? source : null);
  const saveComp = async (andRender = false) => {
    const input = { action: comp ? 'update' : 'create', compositionId: comp?.id, expectedHash: comp?.sourceHash, name: name.value, duration: +duration.value, mode, parameters: JSON.parse(parameters.value || '{}'), componentId: comp?.componentId || item?.id };
    if (mode === 'code') input.html = source.value;
    if (mode === 'modular') input.layers = JSON.parse(layers.value);
    const created = await call('creative_composition', input);
    selected = null; panel = 'project';
    await load();
    const savedComp = created?.composition || compositions.find(c => c.id === comp?.id) || compositions[compositions.length - 1];
    if (andRender && savedComp) {
      toast('Composição criada · iniciando renderização…');
      await startRender(savedComp, 'final');
    } else {
      toast('Composição salva no projeto.');
    }
  };
  return h('div', { class: 'creative-form' },
    curatedMeta ? h('div', { class: 'cr-editor-hero' }, cardArt(curatedMeta.visual, curatedMeta.accent), h('div', {}, h('b', {}, curatedMeta.title), h('span', {}, curatedMeta.desc)))
      : item ? note(`${ORIGIN_LABEL[item.origin] || item.provider || item.origin} · ${categoryLabel(item.category)}\n${item.description && !BOILERPLATE.test(item.description) ? item.description : (item.reason || '')}`)
      : note(mode === 'modular' ? 'Combine composições do projeto com hierarquia, tempo e keyframes.' : comp ? 'Altere os campos abaixo; os parâmetros brutos ficam em Avançado.' : 'HTML, CSS, Canvas e Three.js. Renderização: window.__creativeRender(t, params).'),
    live?.el,
    h('label', { class: 'creative-label' }, 'Nome', name), h('label', { class: 'creative-label' }, 'Duração em segundos', duration), ...fields,
    mode === 'modular' ? layers : null,
    advanced,
    h('div', { class: 'row wrap', style: { gap: '6px' } },
      button(comp ? 'Salvar e renderizar' : 'Criar e renderizar', () => work(() => saveComp(true)), true),
      button(comp ? 'Só salvar' : 'Só salvar no projeto', () => work(() => saveComp(false))))
  );
}

const prettyName = name => { const t = String(name || '').split('.').slice(-2).join(' · ').replace(/[-_]+/g, ' ').trim(); return t ? t[0].toUpperCase() + t.slice(1) : String(name || ''); };
const pretty = v => { const t = String(v || '').replace(/[-_]+/g, ' ').trim(); return t ? t[0].toUpperCase() + t.slice(1) : ''; };
const categoryLabel = c => CATEGORY_PT[String(c || '').toLowerCase()] || pretty(c);
const NL = String.fromCharCode(10);
const ORIGIN_LABEL = { herk: 'Herk Edit Kit', hyperframes: 'HyperFrames', 'studio-professional': 'Phanes' };
const MODE_LABEL = { code: 'Código', library: 'Da biblioteca', modular: 'Camadas' };
const CAT_GLYPH = [[/section|title|chapter|intro|outro|brand|logo|heading/, 'title'], [/stat|data|chart|counter|number|metric/, 'bars'], [/lower-third/, 'lower'], [/label|callout|annotation|caption|quote|badge/, 'tag'],
  [/overview|diagram|process|flow|timeline|map|step/, 'process'], [/transition|flash|freeze/, 'panes'], [/carousel|showcase|gallery|slide/, 'cards'], [/mock-ui|social|app|chat|phone/, 'ui'], [/code|terminal/, 'code'],
  [/3d|webgl|webgpu|canvas/, 'cube'], [/camera|camcorder/, 'camera'], [/handwritten|sketch|draw/, 'hand'], [/effect|glass|particle|light/, 'spark']];
const CAT_ACCENT = { section: '#eeb879', 'lower-third': '#f4c64f', stat: '#5b8def', data: '#3fb6c6', label: '#f09458', overview: '#74a8f7', process: '#9ef3cb', social: '#6cc070', code: '#9ef3cb', handwritten: '#f4c64f', typography: '#c792ea', camcorder: '#ec6b5f', showcase: '#3fb6c6', 'mock-ui': '#c792ea', transition: '#eeb879', effect: '#a78bfa' };
const catGlyph = c => (CAT_GLYPH.find(([re]) => re.test(String(c || '').toLowerCase())) || [null, 'frame'])[1];
const BOILERPLATE = /^adapted source; visual review required$/i;
const AVAIL_CHIP = { ready: ['Pronto', 'ok'], experimental: ['Experimental', 'warn'], 'missing-dependency': ['Falta instalar', 'danger'], 'blocked-license': ['Bloqueado', 'danger'], unavailable: ['Indisponível', 'danger'] };

function curatedCatalogView() {
  const byId = new Map((allCatalogItems || catalog?.items || []).map(i => [i.id, i]));
  const list = () => {
    const q = query.trim().toLowerCase();
    const matched = CURATED_MODELS
      .map(m => ({ ...m, item: byId.get(m.id) }))
      .filter(m => {
        if (m.item && ['blocked-license', 'unavailable', 'missing-dependency'].includes(m.item.availability)) return false;
        if (curatedGroup !== 'all' && m.group !== curatedGroup) return false;
        if (!q) return true;
        return `${m.title} ${m.desc} ${m.id} ${m.group}`.toLowerCase().includes(q);
      });
    return matched.length ? h('div', { class: 'cr-curated-grid' }, matched.map(m => h('button', {
      type: 'button',
      class: 'cr-curated-card',
      disabled: !m.item,
      title: `${m.title} — ${m.desc}`,
      onclick: () => { if (m.item) { selected = m.item; render(); } }
    },
      cardArt(m.visual, m.accent),
      h('span', { class: 'cr-curated-body' },
        h('b', {}, m.title),
        h('small', {}, m.desc))))) : h('div', { class: 'pn-empty' }, h('b', {}, 'Nenhum destaque encontrado'),
          h('button', { type: 'button', class: 'btn sm', style: { marginTop: '8px' }, onclick: () => { viewMode = 'advanced'; offset = 0; work(load); } }, 'Buscar no catálogo avançado'));
  };
  let results = list();
  // digitar troca só os resultados: o campo continua o mesmo, com foco e cursor
  const search = searchBox({
    placeholder: 'Buscar nos destaques…',
    'aria-label': 'Buscar nos modelos em destaque',
    value: query,
    oninput: e => { query = e.target.value; const next = list(); results.replaceWith(next); results = next; }
  });

  return [
    search,
    pillBar(CURATED_GROUPS, curatedGroup, id => { curatedGroup = id; render(); }),
    !allCatalogItems && !catalog ? h('div', { class: 'pn-empty' }, h('b', {}, 'Carregando biblioteca curada…')) : null,
    results
  ];
}

function advancedCatalogView() {
  const go = () => { offset = 0; selected = null; return work(load); };
  const submit = e => { if (e.target.value === query) return; query = e.target.value; go(); };
  const search = searchBox({ placeholder: 'Buscar no catálogo avançado…', 'aria-label': 'Buscar no catálogo avançado', value: query, onkeydown: e => { if (e.key === 'Enter') submit(e); }, onsearch: submit });
  const cats = Object.entries(catalog?.facets?.category || {}).filter(([k]) => k.startsWith('creative-component:')).map(([k, n]) => [k.split(':').slice(1).join(':'), n]).sort((a, b) => b[1] - a[1]);
  const av = catalog?.availabilityLegend || {};
  const health = catalog?.health?.['creative-component'];
  const items = catalog?.items || [];
  return [
    search,
    h('div', { class: 'cr-filters' },
      h('select', { 'aria-label': 'Origem', onchange: e => { provider = e.target.value; go(); } }, [['', 'Origem: todas'], ...Object.entries(ORIGIN_LABEL)].map(([v, label]) => h('option', { value: v, selected: provider === v }, label))),
      h('select', { 'aria-label': 'Categoria', onchange: e => { category = e.target.value; go(); } }, [h('option', { value: '' }, 'Categoria: todas'), ...cats.map(([c, n]) => h('option', { value: c, selected: category === c }, `${categoryLabel(c)} (${n})`))]),
      showUnavailable ? h('select', { 'aria-label': 'Disponibilidade', onchange: e => { availability = e.target.value; go(); } }, [h('option', { value: '' }, 'Estado: todos'), ...Object.entries(av).map(([k, label]) => h('option', { value: k, selected: availability === k }, label.split(' — ')[0]))]) : null),
    h('label', { class: 'cr-adv-toggle' },
      h('input', { type: 'checkbox', checked: showUnavailable, onchange: e => { showUnavailable = e.target.checked; if (!showUnavailable) availability = ''; go(); } }),
      'Mostrar itens experimentais ou indisponíveis'),
    health?.errors?.length ? h('div', { class: 'pn-banner warn' }, h('div', { class: 'grow' }, h('b', {}, 'Parte do catálogo não carregou'), health.errors.join(' · '))) : null,
    !catalog ? h('div', { class: 'pn-empty' }, h('b', {}, 'Carregando catálogo…'), '') : null,
    h('div', { class: 'cr-list' }, items.map(item => {
      const usable = !['blocked-license', 'unavailable', 'missing-dependency'].includes(item.availability);
      const isId = /^[a-z0-9]+(?:[._-][a-z0-9]+)+$/i.test(item.name) && item.name.includes('.');
      const desc = item.description && !BOILERPLATE.test(item.description) ? item.description : null;
      const meta = [ORIGIN_LABEL[item.origin] || item.origin, categoryLabel(item.category), item.duration ? `${item.duration.min}–${item.duration.max} s` : null].filter(Boolean).join(' · ');
      const mark = AVAIL_CHIP[item.availability];
      const accent = CAT_ACCENT[String(item.category || '').toLowerCase()] || '#eeb879';
      return h('button', { type: 'button', class: 'cr-item', disabled: !usable, title: [desc, isId ? item.name : null, item.availabilityLabel, item.reason, item.license ? `Licença: ${item.license}` : null].filter(Boolean).join(NL), onclick: () => { selected = item; render(); } },
        h('span', { class: 'cr-thumb', style: { '--gl-accent': accent }, html: glyph(catGlyph(item.category)) }),
        h('span', { class: 'cr-item-main' },
          h('span', { class: 'cr-item-top' }, h('b', {}, isId ? prettyName(item.name) : item.name), mark ? chip(mark[0], mark[1], { plain: true }) : null),
          h('small', {}, meta)));
    })),
    catalog && !items.length ? h('div', { class: 'pn-empty' }, h('b', {}, catalog.total === 0 && !query && !category ? 'Catálogo vazio' : 'Nenhum modelo encontrado')) : null,
    catalog && items.length ? h('div', { class: 'cr-pager' },
      h('button', { class: 'btn sm', disabled: offset === 0, onclick: () => { offset = Math.max(0, offset - 24); selected = null; work(load); } }, 'Anterior'),
      h('span', {}, `${offset + 1}–${offset + items.length} de ${catalog.total}`),
      h('button', { class: 'btn sm', disabled: catalog.nextOffset == null, onclick: () => { if (catalog?.nextOffset != null) { offset = catalog.nextOffset; selected = null; work(load); } } }, 'Próxima')) : null
  ];
}

function catalogPanel() {
  if (selected?.sourceFile) return [h('div', { class: 'pn-actions' }, button('← Voltar aos modelos', () => { selected = null; render(); })), compositionEditor()];
  const usableCount = (allCatalogItems || []).filter(i => !['blocked-license', 'unavailable', 'missing-dependency'].includes(i.availability)).length;
  const switcher = h('div', { class: 'cr-mode-bar', role: 'tablist', 'aria-label': 'Modo da biblioteca' },
    h('button', { type: 'button', role: 'tab', class: `cr-mode-btn${viewMode === 'curated' ? ' on' : ''}`, 'aria-selected': String(viewMode === 'curated'), title: `${CURATED_MODELS.length} modelos curados em destaque`, onclick: () => { if (viewMode !== 'curated') { viewMode = 'curated'; render(); } } }, 'Destaques'),
    h('button', { type: 'button', role: 'tab', class: `cr-mode-btn${viewMode === 'advanced' ? ' on' : ''}`, 'aria-selected': String(viewMode === 'advanced'), title: usableCount ? `Catálogo completo (${usableCount} modelos)` : 'Catálogo completo', onclick: () => { if (viewMode !== 'advanced') { viewMode = 'advanced'; offset = 0; work(load); } } }, 'Avançado'));
  return [switcher, ...(viewMode === 'curated' ? curatedCatalogView() : advancedCatalogView())];
}

const assetNote = list => list?.length ? h('div', { class: 'note err' }, `Asset substituído desde a aprovação (${list.join(', ')}): renderize de novo antes de inserir ou atualizar clipes.`) : null;
const mediaLabel = name => state.medias.find(m => m.name === name)?.displayName || name;
const canResync = s => s?.stale && !s.needsAnalysis?.length;
const syncNote = s => !s?.stale ? null
  : s.needsAnalysis?.length ? h('div', { class: 'note err' }, `O conteúdo de ${s.needsAnalysis.map(mediaLabel).join(', ')} foi substituído. As palavras sincronizadas ainda são do arquivo antigo: refaça a transcrição/análise dessa mídia (Mídia → Análise) e depois ressincronize.`)
  : note(`A timeline mudou sob esta composição (${s.changed.map(k => SYNC_LABEL[k] || k).join(', ')}). Ressincronize e renderize antes de atualizar os clipes.`);
const author = c => c.createdBy ? ` · criada por ${c.createdBy === 'desktop-user' ? 'você' : c.createdBy}${c.updatedBy && c.updatedBy !== c.createdBy ? `, editada por ${c.updatedBy === 'desktop-user' ? 'você' : c.updatedBy}` : ''}` : '';
async function resync(c) { await call('creative_composition', { action: 'resync', compositionId: c.id, expectedHash: c.sourceHash }); await load(); emit('creative-changed', { compositionId: c.id }); toast(`Sincronia reaplicada à timeline atual como nova versão (Versões permite voltar).${nextStep(c.id)}`); }
async function openEditor(c) { const r = await call('creative_composition', { action: 'get', compositionId: c.id }); selected = { ...r.composition, html: r.html }; panel = 'project'; render(); }
function projectPanel() {
  if (selected?.html !== undefined) return [h('div', { class: 'pn-actions' }, button('← Voltar', () => { selected = null; render(); })), compositionEditor(selected)];
  return [...compositions.map(c => {
    // só o render FINAL da versão atual vale para inserir; sem ele o botão principal renderiza antes (mesmo cartão de progresso)
    const final = finalReady(c), placed = clipsOf(c.id).length > 0, main = !canResync(c.syncState);
    const [label, tone] = renderStatus(c);
    return h('div', { class: 'creative-project-item' },
      h('div', { class: 'pn-row' }, h('b', { class: 'pn-name grow' }, c.name),
        c.syncState ? chip(c.syncState.stale ? 'Fora de sincronia' : 'Sincronizada', c.syncState.stale ? 'warn' : '', { plain: true }) : null,
        chip(label, tone, { plain: true })),
      h('span', {}, `${MODE_LABEL[c.mode] || c.mode} · ${c.duration} s${author(c)}`),
      syncNote(c.syncState), assetNote(c.assetsChanged), jobView(c.id),
      !jobs.has(c.id) && c.lastJob && ['failed', 'interrupted', 'cancelled'].includes(c.lastJob.status) ? note(`Último render ${({ failed: 'falhou', interrupted: 'foi interrompido', cancelled: 'foi cancelado' })[c.lastJob.status]}${c.lastJob.cachedChunks ? ` (${c.lastJob.cachedChunks} blocos no cache)` : ''}. O próximo render retoma do cache.`) : null,
      h('div', { class: 'pn-actions' },
        canResync(c.syncState) ? button('Ressincronizar', () => work(() => resync(c)), true) : null,
        // já na timeline: atualizar o clipe existente (outra cópia fica no menu); fora dela: inserir
        placed
          ? (final && !clipsBehind(c) ? null : button(final ? 'Atualizar clipe' : 'Renderizar e atualizar', () => applyRender(c, 'refresh'), main))
          : button(final ? 'Inserir na timeline' : 'Renderizar e inserir', () => applyRender(c, 'insert'), main),
        final ? button('Prévia', () => showResult(c, 'final', jobs.get(c.id)?.result || null)) : null,
        h('span', { class: 'spacer' }),
        moreButton([
          { label: 'Editar parâmetros', icon: 'edit', action: () => work(() => openEditor(c)) },
          placed ? { label: 'Inserir outra cópia', icon: 'plus', action: () => applyRender(c, 'insert') } : null,
          { label: final ? 'Renderizar de novo' : 'Só renderizar', icon: 'refresh', action: () => startRender(c, 'final').catch(e => toast(errText(e), true)) },
          { label: 'Rascunho rápido', icon: 'play', action: () => startRender(c, 'draft').catch(e => toast(errText(e), true)) },
          { label: 'Versões', icon: 'reset', action: () => versionsOf(c) }
        ])));
  }),
  compositions.length ? null : h('div', { class: 'pn-empty' }, h('b', {}, 'Nenhuma composição ainda'),
    h('div', { class: 'pn-actions', style: { justifyContent: 'center', marginTop: '8px' } }, h('button', { class: 'btn sm primary', onclick: () => { panel = 'catalog'; viewMode = 'curated'; selected = null; render(); } }, 'Explorar destaques')))];
}

/* ------------------------------------------------------------------ inspetor: clipe de composição */
export function compositionSection(clip, section) {
  const box = h('div', { class: 'cr-insp' }, note('Carregando composição…'));
  const el = section('composition', 'Composição criativa', box);
  const refill = () => fillInspector(box, clip).catch(e => box.replaceChildren(h('div', { class: 'note err' }, `Composição indisponível: ${e.message}`)));
  inspectorViews.add({ box, compositionId: clip.compositionId, refill });
  refill();
  return el;
}
const inspectorViews = new Set();
let listTimer = null;
on('creative-changed', ({ compositionId, kind } = {}) => {
  for (const v of inspectorViews) {
    if (!v.box.isConnected) { inspectorViews.delete(v); continue; }
    if (!compositionId || v.compositionId === compositionId) v.refill();
  }
  // versão salva pelo inspetor ou pelo agente: etiquetas e cartões de render não podem continuar na versão anterior
  if (!state.projectId || (kind && !compositionId) || (!mount?.isConnected && !jobs.size)) return;
  clearTimeout(listTimer);
  listTimer = setTimeout(async () => {
    const pid = state.projectId;
    try {
      const comps = await call('creative_composition', { action: 'list' });
      if (pid !== state.projectId) return;
      setCompositions(comps.compositions);
      if (mount?.isConnected && panel === 'project' && !selected) render();
      notifyJobs();
    } catch {}
  }, 300);
});
async function fillInspector(box, clip) {
  const r = await call('creative_composition', { action: 'get', compositionId: clip.compositionId });
  const c = r.composition;
  if (r.lastJob && ['running', 'queued'].includes(r.lastJob.status) && !jobs.has(c.id)) track(c, r.lastJob);
  const values = JSON.parse(JSON.stringify(c.parameters || {}));
  let dirty = false;
  const save = button('Salvar parâmetros (nova versão)', async () => {
    await call('creative_composition', { action: 'update', compositionId: c.id, expectedHash: c.sourceHash, parametersPatch: values });
    toast(`Nova versão salva.${nextStep(c.id)}`); emit('creative-changed', { compositionId: c.id });
  }, true);
  save.disabled = true;
  const fields = paramForm(c.parameterSchema, values, () => { dirty = true; save.disabled = false; });
  const final = finalReady({ ...c, assetsChanged: r.assetsChanged });
  const outdated = final && clip.mediaName !== c.renderedMediaName;
  box.replaceChildren(...[
    h('div', { class: 'muted cr-job-line' }, `${c.name} · ${c.mode} · ${c.duration}s · ${!final ? 'sem render final desta versão' : outdated ? 'render novo pronto' : 'clipe atualizado'}${author(c)}`),
    r.syncState ? h('div', { class: `cr-av ${r.syncState.stale ? 'warn' : 'ok'}` }, r.syncState.stale ? 'Sincronia desatualizada' : 'Sincronizada com a fala') : null,
    syncNote(r.syncState), assetNote(r.assetsChanged),
    outdated ? note('Este clipe usa um render anterior da composição. "Atualizar clipe" troca a fonte preservando corte, posição e keyframes.') : null,
    jobView(c.id),
    ...(fields.length ? fields : [note('Esta composição não expõe parâmetros; edite o código-fonte em Modelos → Código.')]),
    h('div', { class: 'row wrap' },
      fields.length ? save : null,
      canResync(r.syncState) ? button('Ressincronizar', () => resync(c), true) : null,
      button('Rascunho', () => startRender(c, 'draft')),
      final ? button('Renderizar', () => startRender(c, 'final')) : button('Renderizar e atualizar', () => applyRender(c, 'refresh'), !canResync(r.syncState)),
      button('Versões', () => versionsOf(c)),
      outdated ? button('Atualizar clipe', () => applyRender(c, 'refresh'), true) : null,
      button('Editar código', async () => { state.libraryTab = 'creative'; emit('library-tab', 'creative'); await openEditor(c); }))
  ].filter(node => node != null && node !== false));
  if (dirty) save.disabled = false;
}

function assetsPanel() {
  const q = h('input', { class: 'field', placeholder: 'Assunto ou tags do recurso' }), results = h('div');
  const search = async () => { const r = await call('creative_assets', { action: 'search', query: q.value }); results.replaceChildren(...r.items.map(m => h('div', { class: 'creative-project-item' }, h('b', {}, m.displayName || m.name), h('span', {}, `${m.kind} · ${m.width || '—'}×${m.height || '—'} · ${m.duration != null ? `${fmtDecimal(m.duration, 1)} s` : '—'}`), note(m.provenance.license || 'Licença ainda não registrada'), button('Registrar origem e licença', () => provenance(m))))); };
  return [h('div', { class: 'row' }, q, button('Pesquisar mídia local', search)), note('Recursos externos precisam de origem e licença registradas por arquivo.'), results, button('Ver provedores', async () => { const r = await call('creative_assets', { action: 'providers' }); openModal({ title: 'Fontes de assets', body: h('div', {}, r.providers.map(p => note(`${p.id}: ${p.available ? 'disponível' : p.reason || `configure ${p.keyEnv}`} `))) }); })];
}
function provenance(m) {
  const license = h('input', { class: 'field', placeholder: 'Licença e titular dos direitos' }), url = h('input', { class: 'field', placeholder: 'URL de origem (opcional para arquivo próprio)' }), desc = h('textarea', { class: 'field', placeholder: 'Descrição e relação com o assunto' });
  openModal({ title: `Origem · ${m.displayName || m.name}`, body: h('div', { class: 'creative-form' }, license, url, desc, button('Confirmar direitos e registrar', async () => { await call('creative_assets', { action: 'register', mediaName: m.name, origin: 'local', license: license.value, sourceUrl: url.value, description: desc.value, rightsConfirmed: true }); toast('Origem registrada.'); }, true)) });
}
const MAIN_PANELS = [['catalog', 'Biblioteca'], ['project', 'Projeto'], ['code', 'Código']];
const MORE_PANELS = [['modular', 'Camadas'], ['assets', 'Recursos']];
function render() {
  live?.destroy(); live = null;
  if (!mount) return;
  const go = key => { panel = key; selected = null; render(); };
  const more = MORE_PANELS.find(([k]) => k === panel);
  const nav = h('div', { class: 'pn-tabs creative-nav', role: 'tablist' },
    MAIN_PANELS.map(([key, label]) => h('button', { type: 'button', role: 'tab', 'aria-selected': String(panel === key), class: `pn-tab${panel === key ? ' on' : ''}`, onclick: () => go(key) }, label, key === 'project' && compositions.length ? h('i', {}, String(compositions.length)) : null)),
    h('button', { type: 'button', class: `pn-tab${more ? ' on' : ''}`, 'aria-haspopup': 'menu', title: 'Camadas e recursos',
      onclick: e => { const r = e.currentTarget.getBoundingClientRect(); openMenu(r.left, r.bottom + 4, MORE_PANELS.map(([key, label]) => ({ label, icon: panel === key ? 'check' : '', action: () => go(key) }))); } }, more ? more[1] : 'Mais', iconEl('chevron', 11)));
  const stale = compositions.filter(c => c.syncState?.stale).length;
  const running = [...jobs.values()].filter(j => j.active).length;
  const content = panel === 'catalog' ? catalogPanel() : panel === 'project' ? projectPanel() : panel === 'assets' ? assetsPanel() : [compositionEditor()];
  // um render vindo de fora (carga do catálogo, fim de um job) não tira o foco nem o cursor de quem está digitando na busca
  const typing = document.activeElement?.type === 'search' && mount.contains(document.activeElement) ? document.activeElement : null;
  const caret = typing && [typing.selectionStart, typing.selectionEnd];
  mount.replaceChildren(...[h('div', { class: 'pn-head' }, h('b', {}, 'Modelos'), busy ? chip('Aguarde…', '', { busy: true }) : running ? chip(`${running} render${running > 1 ? 's' : ''}`, 'accent', { busy: true }) : panel === 'catalog' ? h('span', { class: 'pn-count' }, viewMode === 'curated' ? `${CURATED_MODELS.length} destaques` : `${catalog?.total || 0} modelos`) : null,
      panel === 'project' ? hint('Composições criadas aqui ou pelo agente. Renderize e insira na timeline com 1 clique.')
        : panel === 'catalog' ? hint('Escolha um destaque curado, personalize os textos e clique em Criar e renderizar. O catálogo completo fica em Avançado.') : null), nav,
    stale && panel !== 'project' ? h('button', { type: 'button', class: 'pn-banner warn cr-stale-banner', onclick: () => go('project') }, h('span', { class: 'grow' }, h('b', {}, `${stale} ${stale > 1 ? 'composições fora' : 'composição fora'} de sincronia`), 'Abrir Projeto para ressincronizar')) : null,
    ...content].filter(node => node != null && node !== false));
  const field = typing && mount.querySelector('.pn-search input');
  if (field) { field.value = typing.value; field.focus(); try { field.setSelectionRange(caret[0], caret[1]); } catch {} }
}

let syncTimer = null, lastRev = null;
on('timeline', () => {
  const rev = state.timeline?.revision;
  if (!state.projectId || rev === lastRev) return;
  lastRev = rev; clearTimeout(syncTimer);
  syncTimer = setTimeout(async () => {
    // inserir, atualizar ou apagar um clipe muda a ação principal (Inserir × Atualizar clipe) mesmo sem sincronia
    if (!compositions.some(c => c.context?.sync) && !document.querySelector('.cr-insp')) { if (mount?.isConnected && panel === 'project' && !selected) render(); if (jobs.size) notifyJobs(); return; }
    try { const comps = await call('creative_composition', { action: 'list' }); setCompositions(comps.compositions); if (mount?.isConnected) render(); if (jobs.size) notifyJobs(); emit('creative-sync', { stale: compositions.filter(c => c.syncState?.stale).map(c => c.id) }); } catch {}
  }, 700);
});
export function creativeTab() {
  mount = h('div', { class: 'creative-panel' });
  if (projectId !== state.projectId) { projectId = state.projectId; catalog = null; allCatalogItems = null; compositions = []; selected = null; jobs.clear(); load().catch(e => toast(e.message, true)); }
  else load().catch(() => {});
  render(); return [mount];
}

/* ------------------------------------------------------------------ API para o inspetor React */
// o inspetor React mostra a mensagem do erro lançado: vai em português, como nos avisos daqui
const pt = fn => async (...args) => { try { return await fn(...args); } catch (e) { e.message = errText(e); throw e; } };
export const compositionApi = {
  get: compositionId => call('creative_composition', { action: 'get', compositionId }),
  saveParameters: pt(async (c, parametersPatch) => {
    const r = await call('creative_composition', { action: 'update', compositionId: c.id, expectedHash: c.sourceHash, parametersPatch });
    emit('creative-changed', { compositionId: c.id });
    return r;
  }),
  draft: pt(c => startRender(c, 'draft')),
  render: pt(c => startRender(c, 'final')),
  review: c => showResult(c, 'final', jobs.get(c.id)?.result || null),
  versions: c => versionsOf(c),
  resync: pt(c => resync(c)),
  refreshClips: c => applyRender(c, 'refresh'),
  cancel: jobId => call('creative_composition', { action: 'cancel', jobId }),
  openInEngine: async c => { state.libraryTab = 'creative'; emit('library-tab', 'creative'); await openEditor(c); },
  canResync,
  job: compositionId => { const j = jobs.get(compositionId); return j ? { quality: j.quality, active: j.active, job: j.job } : null; },
  track: (c, job) => { if (job && ['running', 'queued'].includes(job.status) && !jobs.has(c.id)) { track(c, job); notifyJobs(); } },
  dismissJob: compositionId => { jobs.delete(compositionId); notifyJobs(); },
  PHASE
};
