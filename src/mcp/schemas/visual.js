'use strict';

const VISUAL_ACTIONS = [
  'capabilities',
  'looks',
  'luts',
  'lut-import',
  'lut-delete',
  'color-apply',
  'fx-apply',
  'adjustment-add', 'camera-apply', 'camera-presets', 'camera-preset-save',
  'scopes', 'direction-context', 'direction-audition', 'direction-list', 'direction-get', 'direction-review',
  'reframe-analyze', 'reframe-preview', 'reframe-apply', 'screen-list', 'screen-events', 'screen-zoom', 'cutout', 'cutout-status',
  'color-match', 'faces-detect', 'faces-status', 'faces-set'
];

const VISUAL_TOOL_DEFINITIONS = [
  {
    name: 'visual_pipeline',
    description: 'Cor, LUT, efeitos, escopos, camadas de ajuste e câmera. Para reenquadramento contínuo use reframe-analyze por clipe, reframe-preview para comparar e reframe-apply com reframeId e expectedRevision. Corrija os keyframes canônicos com timeline_set_keyframe. Screen Studio: screen-list, screen-events e screen-zoom aplicam o Camera Rig em gravações já importadas. cutout remove o fundo de um clipe de vídeo ou imagem (qualquer objeto; recurso opcional cutout, local): roda em segundo plano (wait=true espera; cutout-status acompanha), troca a mídia do clipe por uma com transparência e o que está embaixo aparece; chamar de novo devolve o fundo original. Sem o recurso: ADDON_MISSING (peça ao usuário para instalar). color-match iguala a cor de clipIds (ou all=true) à de referenceClipId ajustando os controles editáveis de cada um (exposição, balanço, contraste, saturação, tons) e herdando o look/LUT da referência (keepLook mantém o do clipe); strength 0–100; dryRun só mede (before/after = distância de aparência). faces-detect acha e acompanha os rostos de um clipe (recurso opcional faces, local; wait=true espera) e já os desfoca; faces-status acompanha; faces-set muda style (blur, pixelate, solid), amount, grow, enabled, liga/desliga um rosto (faceId + on, ex.: manter o apresentador visível) ou todos (on sem faceId); remove=true tira. A captura começa exclusivamente no desktop com consentimento do Windows.',
    inputSchema: {
      type: 'object',
      required: ['projectId', 'action'],
      properties: {
        projectId: { type: 'string', description: 'ID do projeto' },
        action: { type: 'string', enum: VISUAL_ACTIONS },
        expectedRevision: { type: 'string', description: 'Revisão base esperada (concorrência otimista)' },
        clipId: { type: 'string', description: 'ID do clipe ou camada de ajuste alvo' },
        reframeId: { type: 'string', description: 'Plano retornado por reframe-analyze.' },
        wait: { type: 'boolean', description: 'cutout e faces-detect: espera terminar.' },
        referenceClipId: { type: 'string', description: 'color-match: clipe cuja aparência os outros devem ter.' },
        clipIds: { type: 'array', maxItems: 60, items: { type: 'string' }, description: 'color-match: clipes a igualar.' },
        all: { type: 'boolean', description: 'color-match: iguala todos os clipes de vídeo/imagem à referência.' },
        strength: { type: 'number', minimum: 0, maximum: 100, description: 'color-match: quanto do ajuste aplicar (padrão 100).' },
        keepLook: { type: 'boolean', description: 'color-match: mantém o look/LUT de cada clipe e só corrige a diferença.' },
        dryRun: { type: 'boolean', description: 'color-match: mede sem aplicar.' },
        style: { type: 'string', enum: ['blur', 'pixelate', 'solid'], description: 'faces-set: estilo de cobertura.' },
        amount: { type: 'number', minimum: 0, maximum: 100, description: 'faces-set: intensidade do desfoque/pixelização.' },
        grow: { type: 'number', minimum: 0, maximum: 100, description: 'faces-set: quanto a área cresce além da cabeça (%).' },
        faceId: { type: 'string', description: 'faces-set: rosto (f1, f2…) a ligar/desligar com on.' },
        on: { type: 'boolean', description: 'faces-set: desfocar (true) ou manter visível (false).' },
        remove: { type: 'boolean', description: 'faces-set: remove o desfoque de rostos do clipe.' },
        captureId: { type: 'string', pattern: '^[a-f0-9]{32}$' },
        segment: { type: 'integer', minimum: 1, maximum: 32 },
        eventKind: { type: 'string', enum: ['move', 'left', 'right', 'scroll', 'scroll-x'] },
        offset: { type: 'integer', minimum: 0 },
        screenMode: { type: 'string', enum: ['click', 'follow'] },
        highlight: { type: 'boolean', description: 'Em screen-zoom, adiciona destaques editáveis aos cliques.' },
        format: { type: 'string', enum: ['9:16', '16:9', '1:1', '4:5'], description: 'Proporção do projeto ao aplicar reframe de clipe inteiro. Omitir usa a atual.' },
        content: { type: 'string', enum: ['auto', 'talking', 'interview', 'screen', 'gameplay', 'documentary'] },
        layout: { type: 'string', enum: ['auto', 'crop', 'contain'] },
        target: { type: 'array', minItems: 4, maxItems: 4, items: { type: 'number', minimum: 0, maximum: 1 }, description: 'Alvo manual [x,y,w,h] da fonte.' },
        exclude: { type: 'array', maxItems: 12, items: { type: 'array', minItems: 4, maxItems: 4, items: { type: 'number', minimum: 0, maximum: 1 } } },
        speaker: { type: 'string', description: 'Priorizar um falante com região registrada por speakers.' },
        zoom: { type: 'number', description: 'Ampliação adicional entre 1 e 2.' },
        margin: { type: 'number', description: 'Margem da câmera em fração do recorte, de .02 a .35.' },
        lock: { type: 'boolean', description: 'Trava o recorte no primeiro enquadramento.' },
        replace: { type: 'boolean', description: 'Substitui keyframes de posição/escala no trecho analisado.' },
        camera: {
          type: 'object',
          description: 'camera-apply: preset, savedPresetId, start/duration em segundos locais, easing, intensity (%), target {x,y} normalizado, from/to ou poses [{u,x,y,zoom,roll,blur,easing}] (u=0..1, x/y como fração do quadro, roll em graus e blur em px). trackId segue trajetória existente, depthPreset + backgroundClipId usa recorte e fundo independente. merge preserva pontos adicionais. reset remove canais de câmera.'
        },
        look: { type: 'string', description: 'ID de look cinematográfico editável (ex.: documentary-clean, film-warm, nocturne…)' },
        color: {
          type: 'object',
          description: 'Parâmetros de cor: enabled, exposure, brightness, contrast, temperature, tint, saturation, vibrance, highlights, shadows, whites, blacks (-100..100), gamma (0.2..3), lift/gammaWheel/gain {r,g,b,y}, curves {master|r|g|b: [[x,y],…] de 0 a 1; null volta à reta}, hsl {red|orange|yellow|green|aqua|blue|purple|magenta: {h,s,l} -100..100}'
        },
        lut: {
          type: ['object', 'string', 'null'],
          description: 'LUT 3D/1D: { id, intensity (0..100), enabled, inputRange (full|video), colorSpace (srgb|rec709) }, string ID ou null para remover'
        },
        mode: { type: 'string', enum: ['set', 'add', 'update', 'remove', 'toggle', 'reorder'], description: 'Modo de edição da pilha de efeitos ópticos (fx-apply)' },
        effects: {
          type: 'array',
          items: { type: 'object' },
          description: 'Lista completa ou item(ns) de efeito {id?, type, amount, enabled?, params?, preset?}'
        },
        effect: { type: 'object', description: 'Efeito único {id?, type, amount, enabled?, params?, preset?} para fx-apply add/update' },
        effectId: { type: 'string', description: 'ID ou tipo do efeito alvo em fx-apply update/remove/toggle/reorder' },
        index: { type: 'number', description: 'Nova posição (0-based) para reorder em fx-apply' },
        start: { type: 'number', description: 'Início na timeline em segundos (adjustment-add)' },
        end: { type: 'number', description: 'Fim do intervalo de direção em segundos' },
        intent: { type: 'string', description: 'Intenção narrativa e elemento a preservar na comparação' },
        operations: { type: 'array', maxItems: 16, items: { type: 'object' }, description: 'Proposta: setColor, setEffects, setCamera, addAdjustmentLayer ou setAdjustment' },
        count: { type: 'integer', minimum: 1, maximum: 3, description: 'Quantidade de pares original/proposta' },
        auditionId: { type: 'string', description: 'ID da comparação já renderizada' },
        decision: { type: 'string', enum: ['accept', 'reject'] },
        observation: { type: 'string', description: 'O que melhorou ou piorou na comparação real' },
        profileId: { type: 'string', description: 'Perfil editorial, quando aplicável' },
        materialType: { type: 'string', description: 'Material para aplicar preferências editoriais pertinentes' },
        duration: { type: 'number', description: 'Duração em segundos (adjustment-add)' },
        trackId: { type: 'string', description: 'ID da faixa de ajuste ou visual (adjustment-add)' },
        intensity: { type: 'number', description: '0..100 para adjustment-add. 0..1 controla velocidade e aceleração do reframe.' },
        blendMode: { type: 'string', description: 'Modo de mesclagem (normal, screen, multiply, overlay…)' },
        mask: { type: ['object', 'null'], description: 'Máscara opcional na camada de ajuste' },
        label: { type: 'string', description: 'Rótulo amigável (adjustment-add)' },
        time: { type: 'number', description: 'Instante em segundos na timeline para medir escopos (scopes)' },
        width: { type: 'number', description: 'Largura máxima da renderização para scopes (padrão 320)' },
        bypassAllVisual: { type: 'boolean', description: 'Medir escopos antes da correção/FX (scopes)' },
        enabled: { type: 'boolean', description: 'Habilitar/desabilitar correção de cor, efeito ou camada de ajuste' },
        reset: { type: 'boolean', description: 'Redefinir toda a correção de cor do clipe para o padrão neutro' },
        lutId: { type: 'string', description: 'ID do LUT para remover (lut-delete)' },
        filePath: { type: 'string', description: 'Caminho absoluto do arquivo .cube a importar (lut-import)' },
        content: { type: 'string', description: 'Conteúdo textual de um arquivo .cube (lut-import)' },
        name: { type: 'string', description: 'Nome amigável do LUT' },
        fileName: { type: 'string', description: 'Nome original do arquivo .cube' },
        colorSpace: { type: 'string', enum: ['srgb', 'rec709'] },
        inputRange: { type: 'string', enum: ['full', 'video'] },
        force: { type: 'boolean', description: 'Retirar a LUT do catálogo mesmo em uso. O arquivo segue disponível para clipes e histórico.' },
        summary: { type: 'string', description: 'Resumo opcional para histórico de revisão' },
        includeTimeline: { type: 'boolean', description: 'Incluir timeline completa na resposta (padrão: resumo)' }
      }
    }
  }
];

const VISUAL_TOOL_SCOPES = {
  visual_pipeline: 'read'
};

module.exports = {
  VISUAL_ACTIONS,
  VISUAL_TOOL_DEFINITIONS,
  VISUAL_TOOL_SCOPES
};
