'use strict';
// Organização pessoal do usuário: quadro kanban e roteiros. As mesmas operações servem a interface (telas Quadro e Roteiros).
const S = { type: 'string' }, B = { type: 'boolean' };
const position = { type: 'integer', minimum: 0, description: '0 = topo/primeira. Sem position, entra no fim.' };
const def = (name, description, actions, props) => ({ name, description, inputSchema: { type: 'object', required: ['action'], additionalProperties: false, properties: { action: { type: 'string', enum: actions }, ...props } } });

const ORGANIZER_TOOL_DEFINITIONS = [
  def('kanban_board',
    'Quadro kanban do usuário (organização dos vídeos e tarefas; aparece na tela "Quadro" e muda ao vivo). ' +
    'get devolve as colunas em ordem (done=true marca a etapa final: cartões nela contam como concluídos), cada uma com seus cartões em ordem (id, title, notes, labels, due, checklist, projectId, scriptId; com vídeo ligado, projectStage = etapa real do projeto: idea, recorded, editing, exported, scheduled, published) — leia antes de alterar. ' +
    'agenda responde "o que tenho para esta semana / para publicar até sexta": cartões com prazo entre from e to (padrão hoje + 6 dias), dia a dia, mais overdue (atrasados fora da etapa final), unscheduled (quantos estão sem data) e publications (vídeos agendados ou planejados para publicar no período; ferramenta publishing). Para marcar ou mudar a data use update-card com due (aparece no Calendário do quadro). ' +
    'add-card cria (title obrigatório; column = id ou nome da coluna, padrão a primeira). update-card altera campos do cartão; checklist substitui a lista inteira. ' +
    'move-card muda de coluna e/ou de posição (column e/ou position) — é o que usar quando o usuário pede para "mover", "passar para" ou "marcar como" uma etapa. ' +
    'archive-card tira do quadro sem apagar (archived=false devolve); delete-card apaga de vez e exige confirm=true. ' +
    'add-column, rename-column, update-column (name e/ou done), move-column e delete-column organizam as etapas (delete-column com cartões exige moveCardsTo). ' +
    'card aceita o cardId ou o título exato; column aceita o id ou o nome (sem diferenciar acentos/maiúsculas). ' +
    'Ligue o cartão ao trabalho com projectId (project_list) e scriptId (script_documents). Só mexa no quadro quando o usuário pedir ou quando combinar isso com ele; não invente cartões.',
    ['get', 'agenda', 'add-card', 'update-card', 'move-card', 'archive-card', 'delete-card', 'add-column', 'rename-column', 'update-column', 'move-column', 'delete-column'],
    {
      card: { type: 'string', description: 'cardId ou título exato do cartão' },
      column: { type: 'string', description: 'id ou nome da coluna' },
      title: { type: 'string', maxLength: 200 },
      notes: { type: 'string', maxLength: 20000, description: 'Descrição livre do cartão' },
      labels: { type: 'array', maxItems: 12, items: { type: 'string', maxLength: 40 } },
      due: { type: ['string', 'null'], description: 'Prazo AAAA-MM-DD; null remove' },
      checklist: { type: 'array', maxItems: 60, items: { type: 'object', additionalProperties: false, required: ['text'], properties: { id: S, text: { type: 'string', maxLength: 300 }, done: B } } },
      projectId: { type: ['string', 'null'], description: 'Projeto de vídeo ligado ao cartão; null desliga' },
      scriptId: { type: ['string', 'null'], description: 'Roteiro ligado ao cartão; null desliga' },
      position,
      archived: B,
      name: { type: 'string', maxLength: 60, description: 'Nome da coluna (add-column, rename-column, update-column)' },
      done: { ...B, description: 'add-column/update-column: true marca a coluna como etapa final (cartões nela contam como concluídos e não ficam atrasados)' },
      from: { type: 'string', description: 'agenda: primeiro dia AAAA-MM-DD (padrão hoje)' },
      to: { type: 'string', description: 'agenda: último dia AAAA-MM-DD, inclusive (padrão from + 6 dias)' },
      moveCardsTo: { type: 'string', description: 'delete-column: coluna que recebe os cartões' },
      includeArchived: B,
      query: { type: 'string', description: 'get: filtra cartões por texto' },
      confirm: B
    }),
  def('script_documents',
    'Textos do usuário (tela "Textos"), organizados em pastas: roteiros (kind "script", padrão: fala com tempo estimado) e notas (kind "note": ideias, briefings, legendas; sem tempo de fala). ' +
    'list devolve título, pasta, tempo estimado de fala (~150 palavras/min, sem contar títulos "# Seção" nem marcações "[entre colchetes]"), meta de duração e um trecho; filtre com folder, query ou unfiled. ' +
    'get devolve o texto inteiro (offset/limit em caracteres para roteiros longos), as seções com o tempo de cada uma e, se a pasta tiver, folderBrief: o briefing da pasta (público, tom, formato) — siga-o ao escrever ou editar. ' +
    'create grava um roteiro novo (title, body, folder); update altera title/body/tags/projectId/targetSeconds e também organiza (folder = id ou nome, null tira da pasta; pinned fixa no topo); append acrescenta text ao fim sem reescrever o resto. ' +
    'delete manda para a lixeira (restore traz de volta) e exige confirm=true. script aceita o scriptId ou o título exato. ' +
    'Pastas: folders lista (com briefing e meta padrão de duração), create-folder (name, brief, targetSeconds), update-folder (folder + name/brief/targetSeconds/position), delete-folder (confirm=true; os roteiros ficam sem pasta, ou vão para a lixeira com deleteScripts=true). ' +
    'Histórico: toda troca de texto guarda a versão anterior; versions lista, version devolve o texto de uma (revision) e restore-version volta para ela. ' +
    'Formato do texto: Markdown simples (**negrito**, *itálico*, ==destaque==, listas "- ", tarefas "- [ ] ", citação "> ", links [texto](url)); uma linha "# Título" (até ###) abre uma seção (gancho, desenvolvimento, chamada final) e "[marcações]" são indicações de cena/corte. Títulos, marcações e formatação não contam como fala. Se a meta (targetSeconds) existir, escreva para caber nela. ' +
    'Para fazer um vídeo de um roteiro: start-video cria o projeto já ligado ao roteiro, com um marcador de capítulo por seção no tempo estimado de fala (format 16:9, 9:16 ou 1:1); depois produza no projeto (voice_narration, edit_brief, timeline_*). Para ligar a um projeto que já existe: update projectId. ' +
    'Corte pelo roteiro (o usuário gravou a si mesmo lendo o texto, com erros e regravações): takes casa a transcrição das gravações do projeto com o roteiro e devolve, fala por fala, todas as tomadas (com nota 0–1), a escolhida (prefer "last" = a última boa, padrão; "best" = a de maior nota), status recorded/partial/missing, o que foi dito fora do roteiro (offScript) e os trechos já na ordem do roteiro (segments). rough-cut monta isso na timeline (um clipe por trecho + marcador de capítulo por seção; dryRun=true só mostra). Precisa de fala transcrita (media_analyze_project transcribe=true). ' +
    'O texto é do usuário: em update envie baseRevision (a revision lida) para não passar por cima de uma edição dele; se vier SCRIPT_CONFLICT, leia de novo e reaplique. Não reescreva nem reorganize roteiros sem ele pedir.',
    ['list', 'get', 'create', 'update', 'append', 'delete', 'restore', 'folders', 'create-folder', 'update-folder', 'delete-folder', 'versions', 'version', 'restore-version', 'takes', 'rough-cut', 'start-video'],
    {
      script: { type: 'string', description: 'scriptId ou título exato do roteiro' },
      title: { type: 'string', maxLength: 200 },
      body: { type: 'string', maxLength: 500000, description: 'Texto completo (Markdown simples; "# Título" abre seção; "[...]" não é falado)' },
      kind: { type: 'string', enum: ['script', 'note'], description: 'create/update: roteiro (script, padrão) ou nota (note)' },
      text: { type: 'string', maxLength: 500000, description: 'append: trecho a acrescentar ao fim' },
      tags: { type: 'array', maxItems: 20, items: { type: 'string', maxLength: 40 } },
      projectId: { type: ['string', 'null'], description: 'Projeto de vídeo feito a partir deste roteiro; null desliga' },
      folder: { type: ['string', 'null'], description: 'Pasta (folderId ou nome). Em create/update define a pasta do roteiro (null = sem pasta); em list filtra; em update-folder/delete-folder é a pasta alvo' },
      unfiled: { ...B, description: 'list: só roteiros fora de pastas' },
      pinned: { ...B, description: 'update/create: fixa o roteiro no topo da lista' },
      targetSeconds: { type: ['integer', 'null'], minimum: 1, maximum: 21600, description: 'Meta de duração da fala em segundos (roteiro ou padrão da pasta); null remove' },
      name: { type: 'string', maxLength: 80, description: 'create-folder/update-folder: nome da pasta' },
      brief: { type: 'string', maxLength: 8000, description: 'create-folder/update-folder: briefing que vale para os roteiros da pasta (público, tom, formato, o que evitar)' },
      position,
      deleteScripts: { ...B, description: 'delete-folder: manda os roteiros da pasta para a lixeira em vez de deixá-los sem pasta' },
      revision: { type: 'integer', minimum: 1, description: 'version/restore-version: revisão guardada (de versions)' },
      baseRevision: { type: 'integer', minimum: 1, description: 'update/append: revision lida; evita sobrescrever uma edição mais nova' },
      keepPrevious: { type: 'boolean', description: 'update/append: guarda o texto atual no histórico antes de gravar (use antes de uma reescrita grande)' },
      format: { type: 'string', enum: ['16:9', '9:16', '1:1', '4:5'], description: 'start-video: formato do projeto (padrão 16:9)' },
      force: { ...B, description: 'start-video: cria outro projeto mesmo que o roteiro já tenha um' },
      mediaName: { type: 'string', description: 'takes/rough-cut: só esta gravação (padrão: todas as mídias transcritas do projeto)' },
      prefer: { type: 'string', enum: ['last', 'best'], description: 'takes/rough-cut: qual tomada escolher quando a fala foi regravada' },
      minScore: { type: 'number', minimum: 0.4, maximum: 1, description: 'takes/rough-cut: nota mínima para contar como tomada (padrão 0.6)' },
      compact: { ...B, description: 'takes: devolve só as falas que pedem atenção (faltando, parciais ou regravadas)' },
      trackId: { type: 'string', description: 'rough-cut: faixa de destino (padrão: v1 para gravação com vídeo, a1 para gravação só de áudio)' },
      start: { type: 'number', minimum: 0, description: 'rough-cut: onde começar na timeline (padrão: fim do que já está na faixa)' },
      markers: { ...B, description: 'rough-cut: cria um marcador de capítulo por seção do roteiro (padrão true)' },
      dryRun: { ...B, description: 'rough-cut: devolve as operações sem alterar a timeline' },
      expectedRevision: { type: 'string', description: 'rough-cut: revisão esperada da timeline' },
      query: { type: 'string', description: 'list: busca no título, nas etiquetas e no texto' },
      offset: { type: 'integer', minimum: 0 },
      limit: { type: 'integer', minimum: 1 },
      confirm: B
    })
];
const ORGANIZER_TOOL_SCOPES = Object.fromEntries(ORGANIZER_TOOL_DEFINITIONS.map(t => [t.name, 'read']));

module.exports = { ORGANIZER_TOOL_DEFINITIONS, ORGANIZER_TOOL_SCOPES };
