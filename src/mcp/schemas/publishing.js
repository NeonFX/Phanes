'use strict';
// Publicação nas redes do usuário. O agente prepara e propõe; aprovar e enviar é do usuário, na página Publicação.
const S = { type: 'string' }, B = { type: 'boolean' };
const STATES = ['draft', 'awaiting_approval', 'ready', 'uploading', 'processing', 'scheduled', 'published', 'failed', 'canceled'];

const PUBLISHING_TOOL_DEFINITIONS = [{
  name: 'publishing',
  description:
    'Publicação do vídeo exportado nas redes do usuário (página "Publicação"; as datas aparecem no Calendário do quadro) e desempenho do canal. ' +
    'Você prepara e propõe; quem envia é o usuário, depois de conferir e aprovar na interface. Não existe ação de aprovar aqui: nada vai para a rede por esta ferramenta sozinha, e tudo que você cria ou altera fica "aguardando aprovação". ' +
    'accounts lista as redes e as contas conectadas, sem credenciais, com os padrões de cada canal (defaults: rodapé da descrição, tags fixas, categoria, visibilidade, horário habitual, playlists, legendas) e o que a conta permite (capabilities): no YouTube o programa envia pela API e agenda na própria rede; no Instagram (conta profissional) e no TikTok envia pela API sem agendamento (TikTok: privacy draft = rascunho no app); sem conta, assistido (o programa prepara o texto e o usuário posta). Conectar conta e mudar os padrões é só do usuário. ' +
    'sources lista as exportações prontas (jobId); só uma exportação final pode ser publicada. ' +
    'prepare cria a proposta a partir de jobId: sem title/description/tags, usa o título do projeto e monta a descrição com os capítulos dos marcadores da timeline (o YouTube só mostra capítulos com 3 ou mais marcas, a primeira em 00:00 e 10 s entre elas). Os padrões do canal entram sozinhos; o rodapé e as tags fixas entram mesmo quando você manda o seu texto. ' +
    'publishAt (data e hora com fuso, ex. 2026-12-01T18:00:00-03:00) agenda: o vídeo fica privado até a data e então público. Sem publishAt, privacy diz como ele entra (private, unlisted, public). ' +
    'playlists lista as playlists do canal; playlistIds põe o vídeo nelas depois do envio. captions=true envia as legendas do projeto como faixa de legendas (das legendas da timeline ou, sem elas, da transcrição); captionLanguage é o idioma (pt-BR, en…). ' +
    'check passa o arquivo pela inspeção técnica (quadros pretos, áudio ausente, silêncio, volume, pico) e guarda o resultado na proposta para o usuário ver (quality); não impede o envio. ' +
    'update altera uma proposta que ainda não foi enviada; schedule muda só a data (publishAt, ou null para publicar assim que for aprovada). ' +
    'list e status consultam; status com refresh=true pergunta à rede. Estados: draft, awaiting_approval, ready (assistida e aprovada, ou rascunho do TikTok no app, esperando o usuário postar), uploading, processing (enviado, aguardando confirmação do TikTok), scheduled, published, failed (error.message diz o motivo: cota, limite do canal, conexão expirada), canceled. validation traz erros que impedem o envio e avisos. ' +
    'cancel desiste de uma proposta; em envio em andamento ou vídeo já agendado exige confirm=true (o vídeo agendado perde a data e fica privado na rede; nada é apagado). ' +
    'performance traz os números reais do canal no período (days: 7, 28, 90 ou 365): visualizações, tempo assistido, duração e porcentagem médias, inscritos, comparação com o período anterior, vídeos mais vistos e fontes de tráfego; com publication ou videoId, os números de um vídeo e a curva de retenção. ' +
    'retention (projectId ou publication) devolve a retenção real do vídeo publicado em segundos do vídeo, com as maiores quedas, os trechos revistos e o que se fala em cada ponto: use para aprender o que segurou ou perdeu o público antes de editar o próximo. A API não informa impressões nem taxa de cliques da miniatura. Sem a permissão de métricas, a resposta diz que o usuário precisa conectar de novo. ' +
    'Teste A/B de título e miniatura (YouTube): variants grava de 2 a 3 versões ({ title, thumbnailPath, note }; A é a principal, a que vai na proposta e no envio; primary troca); cada versão testa UMA ideia diferente (outro ângulo, número contra pergunta, rosto contra objeto), nunca a mesma frase reescrita. test-start, com o vídeo já na rede, devolve os passos do "Testar e comparar" do Studio (sem API: o usuário inicia lá) e marca em teste; o YouTube escolhe pela maior fatia do tempo de exibição. test-result registra a vencedora (winner, shares em %) e vira uma preferência proposta no aprendizado editorial; test-history mostra o que as vencedoras deste canal tinham em comum: leia antes de escrever títulos novos. ' +
    'cardId liga a publicação a um cartão do quadro (suggestedDate é a data do cartão); quando o vídeo vai ao ar o cartão vai sozinho para a etapa final. Só proponha publicação quando o usuário pedir.',
  inputSchema: {
    type: 'object', required: ['action'], additionalProperties: false,
    properties: {
      action: { type: 'string', enum: ['accounts', 'sources', 'playlists', 'prepare', 'update', 'schedule', 'check', 'list', 'status', 'cancel', 'performance', 'retention', 'variants', 'test-start', 'test-result', 'test-history'] },
      publication: { ...S, description: 'id da publicação (update, schedule, check, status, cancel; em performance e retention aponta o vídeo que ela enviou)' },
      provider: { ...S, description: 'Rede: youtube (padrão), instagram ou tiktok. accounts lista as disponíveis' },
      accountId: { type: ['string', 'null'], description: 'Conta conectada (de accounts). Com uma só conta da rede, ela é usada sozinha; null = modo assistido' },
      assisted: { ...B, description: 'prepare: true prepara para o usuário postar manualmente mesmo havendo conta conectada' },
      jobId: { ...S, description: 'Exportação a publicar (de sources ou de render_export)' },
      exportFile: { ...S, description: 'Alternativa a jobId: nome de um vídeo na pasta de exportações do projeto (exige projectId)' },
      projectId: { ...S, description: 'sources/list: filtra por projeto; prepare: projeto de onde vêm título e capítulos quando não há jobId; retention: projeto cujo vídeo publicado será lido' },
      cardId: { type: ['string', 'null'], description: 'Cartão do quadro ligado à publicação (kanban_board); null desliga' },
      title: { ...S, maxLength: 300, description: 'YouTube aceita até 100 caracteres' },
      description: { ...S, maxLength: 20000, description: 'YouTube aceita até 5000 bytes; em Instagram/TikTok vira a legenda' },
      tags: { type: 'array', maxItems: 100, items: { type: 'string', maxLength: 100 }, description: 'YouTube: até 500 caracteres somados; em Instagram/TikTok viram hashtags' },
      categoryId: { type: ['string', 'null'], description: 'YouTube: id da categoria (ex. 22 Pessoas e blogs, 27 Educação, 28 Ciência e tecnologia, 24 Entretenimento, 20 Jogos, 10 Música)' },
      privacy: { ...S, enum: ['public', 'unlisted', 'private', 'draft', 'friends', 'followers'], description: 'Visibilidade ao enviar sem agendar (padrão: a do canal, ou private; TikTok: draft). unlisted só YouTube; draft, friends e followers só TikTok' },
      publishAt: { type: ['string', 'null'], description: 'Data e hora da publicação, ISO 8601 com fuso; null tira o agendamento' },
      madeForKids: { ...B, description: 'YouTube: conteúdo feito para crianças (padrão false)' },
      syntheticMedia: { ...B, description: 'YouTube: declara conteúdo alterado ou sintético realista (padrão false)' },
      notifySubscribers: { ...B, description: 'YouTube: avisa os inscritos (padrão: o do canal)' },
      thumbnailPath: { type: ['string', 'null'], description: 'Miniatura JPG/PNG já existente dentro da pasta do projeto; null remove' },
      playlistIds: { type: ['array', 'null'], maxItems: 10, items: { type: 'string', maxLength: 64 }, description: 'YouTube: playlists (ids de action=playlists) em que o vídeo entra depois do envio; null ou [] tira todas' },
      captions: { ...B, description: 'YouTube: true envia as legendas do projeto como faixa de legendas; false não envia' },
      captionLanguage: { ...S, maxLength: 20, description: 'Idioma da faixa de legendas (BCP-47: pt-BR, en, es…)' },
      state: { ...S, enum: STATES, description: 'list: filtra por estado' },
      from: { ...S, description: 'list: primeiro dia AAAA-MM-DD (pela data de publicação)' },
      to: { ...S, description: 'list: último dia AAAA-MM-DD, inclusive' },
      limit: { type: 'integer', minimum: 1, maximum: 200 },
      days: { type: 'integer', enum: [7, 28, 90, 365], description: 'performance: tamanho do período (padrão 28). O período termina dois dias atrás, quando a rede já fechou os números' },
      videoId: { ...S, maxLength: 32, description: 'performance: id do vídeo na rede (de performance videos[]), quando não há publicação local' },
      refresh: { ...B, description: 'status: consulta a rede antes de responder; playlists, performance e retention: busca de novo em vez de usar o que está guardado' },
      variants: { type: ['array', 'null'], maxItems: 3, items: { type: 'object', additionalProperties: false, properties: { title: { ...S, maxLength: 300 }, thumbnailPath: { type: ['string', 'null'], description: 'JPG/PNG dentro da pasta do projeto' }, note: { ...S, maxLength: 300, description: 'a ideia que esta versão testa' } } }, description: 'variants: versões A, B, C na ordem; null apaga' },
      primary: { ...S, enum: ['A', 'B', 'C'], description: 'variants: versão que vai na proposta e no envio (padrão A)' },
      winner: { ...S, enum: ['A', 'B', 'C'], description: 'test-result: versão vencedora no Studio' },
      shares: { type: 'object', additionalProperties: { type: 'number', minimum: 0, maximum: 100 }, description: 'test-result: % do tempo de exibição de cada versão, ex. { "A": 46.2, "B": 53.8 }' },
      confirm: B
    }
  }
}];
const PUBLISHING_TOOL_SCOPES = Object.fromEntries(PUBLISHING_TOOL_DEFINITIONS.map(t => [t.name, 'read']));

module.exports = { PUBLISHING_TOOL_DEFINITIONS, PUBLISHING_TOOL_SCOPES };
