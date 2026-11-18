'use strict';
// Publicação nas redes do usuário. O agente prepara e propõe; aprovar e enviar é do usuário, na página Publicação.
const S = { type: 'string' }, B = { type: 'boolean' };
const STATES = ['draft', 'awaiting_approval', 'ready', 'uploading', 'scheduled', 'published', 'failed', 'canceled'];

const PUBLISHING_TOOL_DEFINITIONS = [{
  name: 'publishing',
  description:
    'Publicação do vídeo exportado nas redes do usuário (página "Publicação"; as datas aparecem no Calendário do quadro). ' +
    'Você prepara e propõe; quem envia é o usuário, depois de conferir e aprovar na interface. Não existe ação de aprovar aqui: nada vai para a rede por esta ferramenta sozinha, e tudo que você cria ou altera fica "aguardando aprovação". ' +
    'accounts lista as redes e as contas conectadas, sem credenciais: no YouTube o programa envia pela API e agenda na própria rede; Instagram e TikTok são assistidos (o programa prepara o texto e o usuário posta pela página da rede). Conectar conta também é só do usuário. ' +
    'sources lista as exportações prontas (jobId); só uma exportação final pode ser publicada. ' +
    'prepare cria a proposta a partir de jobId: sem title/description/tags, usa o título do projeto e monta a descrição com os capítulos dos marcadores da timeline (o YouTube só mostra capítulos com 3 ou mais marcas, a primeira em 00:00 e 10 s entre elas). ' +
    'publishAt (data e hora com fuso, ex. 2026-12-01T18:00:00-03:00) agenda: o vídeo fica privado até a data e então público. Sem publishAt, privacy diz como ele entra (private, unlisted, public). ' +
    'update altera uma proposta que ainda não foi enviada; schedule muda só a data (publishAt, ou null para publicar assim que for aprovada). ' +
    'list e status consultam; status com refresh=true pergunta à rede. Estados: draft, awaiting_approval, ready (assistida e aprovada, esperando o usuário postar), uploading, scheduled, published, failed (error.message diz o motivo: cota, limite do canal, conexão expirada), canceled. validation traz erros que impedem o envio e avisos. ' +
    'cancel desiste de uma proposta; em envio em andamento ou vídeo já agendado exige confirm=true (o vídeo agendado perde a data e fica privado na rede; nada é apagado). ' +
    'cardId liga a publicação a um cartão do quadro (suggestedDate é a data do cartão). Só proponha publicação quando o usuário pedir.',
  inputSchema: {
    type: 'object', required: ['action'], additionalProperties: false,
    properties: {
      action: { type: 'string', enum: ['accounts', 'sources', 'prepare', 'update', 'schedule', 'list', 'status', 'cancel'] },
      publication: { ...S, description: 'id da publicação (update, schedule, status, cancel)' },
      provider: { ...S, description: 'Rede: youtube (padrão), instagram ou tiktok. accounts lista as disponíveis' },
      accountId: { type: ['string', 'null'], description: 'Conta conectada (de accounts). Com uma só conta da rede, ela é usada sozinha; null = modo assistido' },
      assisted: { ...B, description: 'prepare: true prepara para o usuário postar manualmente mesmo havendo conta conectada' },
      jobId: { ...S, description: 'Exportação a publicar (de sources ou de render_export)' },
      exportFile: { ...S, description: 'Alternativa a jobId: nome de um vídeo na pasta de exportações do projeto (exige projectId)' },
      projectId: { ...S, description: 'sources/list: filtra por projeto; prepare: projeto de onde vêm título e capítulos quando não há jobId' },
      cardId: { type: ['string', 'null'], description: 'Cartão do quadro ligado à publicação (kanban_board); null desliga' },
      title: { ...S, maxLength: 300, description: 'YouTube aceita até 100 caracteres' },
      description: { ...S, maxLength: 20000, description: 'YouTube aceita até 5000 bytes; em Instagram/TikTok vira a legenda' },
      tags: { type: 'array', maxItems: 100, items: { type: 'string', maxLength: 100 }, description: 'YouTube: até 500 caracteres somados; em Instagram/TikTok viram hashtags' },
      categoryId: { type: ['string', 'null'], description: 'YouTube: id da categoria (ex. 22 Pessoas e blogs, 27 Educação, 28 Ciência e tecnologia, 24 Entretenimento, 20 Jogos, 10 Música)' },
      privacy: { ...S, enum: ['public', 'unlisted', 'private'], description: 'Visibilidade ao enviar sem agendar (padrão private)' },
      publishAt: { type: ['string', 'null'], description: 'Data e hora da publicação, ISO 8601 com fuso; null tira o agendamento' },
      madeForKids: { ...B, description: 'YouTube: conteúdo feito para crianças (padrão false)' },
      syntheticMedia: { ...B, description: 'YouTube: declara conteúdo alterado ou sintético realista (padrão false)' },
      notifySubscribers: { ...B, description: 'YouTube: avisa os inscritos (padrão true)' },
      thumbnailPath: { type: ['string', 'null'], description: 'Miniatura JPG/PNG já existente dentro da pasta do projeto; null remove' },
      state: { ...S, enum: STATES, description: 'list: filtra por estado' },
      from: { ...S, description: 'list: primeiro dia AAAA-MM-DD (pela data de publicação)' },
      to: { ...S, description: 'list: último dia AAAA-MM-DD, inclusive' },
      limit: { type: 'integer', minimum: 1, maximum: 200 },
      refresh: { ...B, description: 'status: consulta a rede antes de responder' },
      confirm: B
    }
  }
}];
const PUBLISHING_TOOL_SCOPES = Object.fromEntries(PUBLISHING_TOOL_DEFINITIONS.map(t => [t.name, 'read']));

module.exports = { PUBLISHING_TOOL_DEFINITIONS, PUBLISHING_TOOL_SCOPES };
