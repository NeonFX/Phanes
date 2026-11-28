'use strict';
// Motion Studio: cenas de motion editáveis na timeline (grafo de camadas com hierarquia, keyframes, câmera 2.5D,
// luzes, máscaras, efeitos e componentes paramétricos). Uma tool com "action", operações genéricas validadas.
const S = { type: 'string' }, N = { type: 'number' }, B = { type: 'boolean' }, O = { type: 'object' };

const ACTIONS = ['capabilities', 'components', 'create', 'get', 'edit', 'set-graph', 'look', 'inspect', 'undo', 'redo'];

const MOTION_TOOL_DEFINITIONS = [{
  name: 'motion_scene',
  description: [
    'Cenas de motion design editáveis na timeline canônica (clipe type=motion): camadas texto/forma/caminho SVG/imagem/vídeo/grupo/null/partículas/raios',
    'com pai-filho, âncora, máscaras (feather, invert), track matte, blend, efeitos em pilha com keyframes, câmera 2.5D/3D com DOF e luzes.',
    'Mesmo renderizador no preview e no export. Fluxo: capabilities/components → create (componente ou grafo) → look (quadros) → inspect (legibilidade,',
    'área segura, sobreposição) → edit (ops) → look de novo. undo/redo desfazem pela timeline. Guia: studio://guide/tier-s §12.'
  ].join(' '),
  inputSchema: {
    type: 'object', required: ['action'],
    properties: {
      projectId: { type: 'string', description: 'ID do projeto (dispensável em capabilities/components)' },
      action: { type: 'string', enum: ACTIONS },
      clipId: { ...S, description: 'Cena motion (get/edit/set-graph/look/inspect). look/inspect sem clipId: todas as cenas motion.' },
      component: { ...S, description: 'create: id do componente (ver action=components). Vira nós comuns, todos editáveis.' },
      params: { ...O, description: 'create: parâmetros do componente (texto, cores, listas, energy 0.4–2).' },
      variant: S,
      graph: { ...O, description: 'create/set-graph: grafo { nodes:[{id?,type,parent?,children?,...props,keyframes?,anim?}], camera, lights, params }.' },
      ops: {
        type: 'array', items: O, maxItems: 200,
        description: 'edit (e create após o componente): lista de { op } — add {nodes, parent?, index?} | update/set {id|ids, props} | remove {id|ids} | duplicate {id, offset?} | group {ids, name?} | ungroup {id} | reorder {id, index} | reparent {id, parent} | keys {id, prop, keys:[{t,v,ease?}]} (prop null limpa) | ease {id, prop, ease} | anim {id, add:[…]|set:[…]|remove:"exit"|true} | shift {id|ids, dt} | camera {props?, keys? (mescla), keyframes? (substitui tudo), behaviors?} | lights {set|add|remove} | params {set} | settings {props} | instantiate {component, params, x, y, prefix?}'
      },
      start: N, duration: N, x: N, y: N,
      trackId: S, label: S, notes: S,
      transform: O,
      times: { type: 'array', items: N, maxItems: 12, description: 'look/inspect: instantes locais da cena (s). Padrão: espalhados pela duração.' },
      width: { ...N, description: 'look: largura de cada quadro (padrão 480).' },
      full: { ...B, description: 'get: devolve o grafo completo (padrão: resumo em árvore + parâmetros).' },
      dryRun: { ...B, description: 'edit: valida e mostra o resultado sem gravar.' },
      expectedRevision: N
    }
  }
}];

const MOTION_TOOL_SCOPES = Object.fromEntries(MOTION_TOOL_DEFINITIONS.map(t => [t.name, 'read']));
const MOTION_EDIT_ACTIONS = { motion_scene: ['create', 'edit', 'set-graph', 'undo', 'redo'] };
module.exports = { MOTION_TOOL_DEFINITIONS, MOTION_TOOL_SCOPES, MOTION_EDIT_ACTIONS };
