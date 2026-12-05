# Instruções de Uso — Phanes MCP-First

Este guia explica como iniciar o **Phanes**, operar o editor NLE multicamadas no navegador e conectar clientes de IA externos via **Model Context Protocol (MCP)**.

---

## 1. Inicialização (Desktop Windows ou Modo Desenvolvimento)

### Opção 1 — Aplicativo Desktop (`Phanes Setup.exe`)
1. Execute o instalador **`Phanes Setup.exe`** (instalação por usuário em `%LOCALAPPDATA%\Programs\Phanes`; quem já tinha o Creative Studio continua na pasta antiga, com projetos e configurações preservados; sem necessidade de Node.js, FFmpeg ou Python globais).
2. Abra **Phanes** pelo Menu Iniciar ou Área de Trabalho.
3. No primeiro uso, o assistente inicial verifica automaticamente o runtime empacotado, detecta modelos Whisper existentes (incluindo cache HuggingFace) e exibe os diretórios locais em `%LOCALAPPDATA%\CreativeStudio`.
4. Para compilar o instalador localmente a partir do código-fonte, execute `npm run desktop:installer` (veja [docs/guias/DESKTOP_INSTALL_AND_BUILD.md](DESKTOP_INSTALL_AND_BUILD.md)).

### Opção 2 — Modo Desenvolvimento (Node.js local)
1. Certifique-se de ter **Node.js 22+** e **FFmpeg/FFprobe** instalados.
2. Na pasta do projeto (`e:\Vscode\Creative-Studio`), instale as dependências caso ainda não tenha feito:
   ```powershell
   npm install
   ```
3. Inicie o servidor Web + MCP HTTP:
   ```powershell
   npm start
   # ou clique duas vezes em iniciar.bat
   ```
4. Acesse **`http://127.0.0.1:4177`** no navegador.

---

## 2. Conectando Agentes de IA Externos via MCP

O Phanes **não** executa modelos de IA internamente nem exige chaves de API. Qualquer cliente compatível com MCP pode se conectar simultaneamente por **stdio** ou **Streamable HTTP**.

### Opção A — Transporte `stdio` (Claude Desktop, Codex CLI, Cursor, etc.)

No **Aplicativo Desktop**, use diretamente o lançador nativo `creative-studio-mcp.exe` (sem depender de Node.js global; os snippets prontos podem ser copiados em **Configurações → Integrações MCP**):

```json
{
  "mcpServers": {
    "phanes": {
      "command": "C:\\Users\\<SEU_USUARIO>\\AppData\\Local\\Programs\\Phanes\\creative-studio-mcp.exe",
      "args": []
    }
  }
}
```

Em **modo desenvolvimento**, aponte para `node` + `src/mcp/stdio.js`:

```json
{
  "mcpServers": {
    "phanes": {
      "command": "node",
      "args": ["e:/Vscode/Creative-Studio/src/mcp/stdio.js"]
    }
  }
}
```

### Opção B — Transporte `Streamable HTTP`

Com o servidor rodando (`Phanes.exe` ou `npm start`), aponte seu cliente MCP compatível com Streamable HTTP para:

- **URL:** `http://127.0.0.1:4177/mcp` (no modo Desktop, confira a porta ativa `4177..4190` na aba **Integrações MCP** ou em `%LOCALAPPDATA%\CreativeStudio\config\runtime-endpoint.json`)
- Se você definir a variável de ambiente `CREATIVE_STUDIO_MCP_TOKEN`, envie o header `Authorization: Bearer <SEU_TOKEN>`.

---

## 3. Fluxo Recomendado para Edição por Agente MCP

Quando conectado ao Phanes, você pode pedir ao seu agente de IA externo em linguagem natural:

> *"Liste meus projetos no Phanes, analise as mídias do projeto ativo, remova os silêncios na trilha V1, adicione legendas em CAP1, crie um card 3D de arquitetura em OV1, configure ducking na música em A2, renderize um preview e execute o QA técnico."*

O agente executará o seguinte ciclo determinístico pelas tools MCP:
1. **Descoberta:** `studio_get_capabilities`, `project_list`, `project_get`, `timeline_get`.
2. **Análise de Mídia:** `media_analyze` (waveform, cenas, silêncios e segmentos de fala ativa), `media_transcribe`, `audio_analyze_loudness`, `audio_detect_beats`.
3. **Edição com Controle de Revisão (`expectedRevision`):** `timeline_apply_operations` para inserir/cortar clips em `v1`/`v2`, legendas em `cap1`, ou operações individuais (`timeline_add_clip`, `timeline_split_clip`, `timeline_trim_clip`, `timeline_set_transition`).
4. **Motion Graphics 2D/3D:** `motion_list_templates` e `motion_create_composition` (com `attachToTimeline: true`).
5. **Mixagem de Áudio:** `audio_configure_ducking`, `audio_set_clip_volume`.
6. **Renderização e QA Técnico:** `render_preview` -> `qa_analyze_project` + `qa_analyze_export` -> ajustes finos -> `render_export`.

---

## 4. Usando o programa

Tudo fica em uma interface só (`/editor`). O menu lateral tem:

- **Projetos:** criar, fixar, renomear, duplicar, arquivar, excluir (com backup), histórico/pontos de restauração, reconexão de mídias e pacotes `.zip`. Abrir um projeto leva ao editor.
- **Quadro:** kanban dos seus vídeos, com visão de **Calendário** (veja a seção 5).
- **Roteiros:** editor de texto com pastas, histórico e teleprompter (seção 5).
- **Publicação:** suas contas nas redes e os vídeos enviados, agendados ou esperando sua aprovação (seção 6).
- **Agente:** como conectar um cliente MCP, o que ele fez e as aprovações pendentes.
- **Modelos**, **Armazenamento** e **Sistema:** modelos de transcrição e voz, uso de disco e diagnóstico do ambiente.

No editor de um projeto:

1. **Biblioteca (esquerda):** abas de mídia, roteiro, áudio, texto, gráficos e efeitos. Envie vídeos, áudios e imagens e analise a mídia para ter cenas, silêncios, forma de onda e transcrição.
2. **Monitor (centro):** a reprodução é uma prévia rápida no navegador; o arquivo final é sempre renderizado pelo motor (FFmpeg).
3. **Inspetor (direita):** propriedades do clipe selecionado, legendas, áudio e revisão técnica.
4. **Timeline (embaixo):** 7 trilhas (`OV1`, `CAP1`, `V2`, `V1`, `A1`, `A2`, `A3`), marcadores, desfazer/refazer e revisões. O que um agente muda aparece ao vivo.

---

## 5. Organização: Quadro, Calendário e Roteiros

**Quadro**
- Crie cartões em qualquer coluna, arraste entre etapas (ou `Alt + setas`), abra um cartão para anotações, etiquetas, prazo, tarefas e para ligá-lo a um roteiro e a um vídeo.
- No menu de uma coluna, **Marcar como etapa final** faz os cartões dela contarem como concluídos (não ficam atrasados).
- **Calendário:** alterne no topo. Arraste um cartão para outro dia para remarcar; solte em **Sem data** para tirar o prazo; use `+` no dia para criar já com a data.

**Roteiros**
- Escreva em texto simples. `# Título` abre uma seção; `[marcação]` é indicação de cena e não conta como fala. O tempo de fala aparece ao lado, contra a meta.
- Organize em **pastas** e escreva o **briefing** da pasta (público, tom, formato): o agente segue esse briefing ao escrever ali.
- **Histórico** guarda cada versão anterior; **Teleprompter** rola o texto para gravar; **Criar vídeo** abre um projeto já ligado ao roteiro.

**Corte pelo roteiro** (gravou lendo o roteiro, com erros e repetições)
1. Importe a gravação no projeto ligado ao roteiro e analise a mídia (transcrição).
2. Na aba **Roteiro** da biblioteca, veja quantas falas foram gravadas, quais faltam e as tomadas de cada uma.
3. **Montar corte** coloca os melhores trechos na timeline, na ordem do texto. `Ctrl+Z` desfaz.

**Pelo agente (MCP)** — exemplos de pedidos que funcionam:
- "O que tenho para publicar esta semana?" → `kanban_board` `agenda`.
- "Passa o vídeo do microfone para Edição e marca para sexta." → `move-card` + `update-card` (`due`).
- "Escreve um roteiro de 60 s sobre X na pasta do canal." → `script_documents` `create` (seguindo o briefing da pasta).
- "Gravei o roteiro, monta o corte." → `script_documents` `takes` e `rough-cut`.

---

## 6. Publicação

Tudo é local e usa a **sua** conta: não há serviço pago no meio, e nada vai para a rede sem você aprovar na tela.

**Conectar o YouTube (uma vez)**
1. No [Google Cloud](https://console.cloud.google.com/), crie um projeto e ative a **YouTube Data API v3** e, para a aba Desempenho, a **YouTube Analytics API**.
2. Configure a tela de consentimento OAuth (tipo Externo) e adicione sua conta como usuário de teste.
3. Crie uma credencial **ID do cliente OAuth** do tipo **App para computador**.
4. No programa, abra **Publicação → Conectar**, cole o **Client ID** e a **chave do cliente** e autorize no navegador.

O "?" do diálogo repete esses passos. Em modo "Teste" o Google pede para reconectar a cada 7 dias; publicar o app ("Em produção") tira esse prazo. Duas opções vêm marcadas: **Gerenciar os vídeos por aqui** (legendas, playlists, mudar ou cancelar a data) e **Ver o desempenho do canal** (só leitura dos números, para a aba Desempenho e a retenção na timeline). Desmarcadas, o programa só envia; dá para **Conectar de novo** depois.

**Padrões do canal** (menu ⋯ da conta): rodapé da descrição, tags fixas, categoria, visibilidade, horário habitual, playlists e legendas. Cada publicação nova já vem com eles; o rodapé e as tags fixas entram também nas propostas do agente.

As credenciais ficam só neste computador, cifradas e protegidas pela sua conta do Windows. **Desconectar** (menu ⋯ da conta) revoga o acesso e apaga os tokens; **Esquecer**, no diálogo Conectar, apaga também o Client ID e a chave.

**Publicar um vídeo**
1. Exporte o vídeo. Depois clique em **Publicar** — na janela de exportação, no menu do projeto, no cartão do Quadro ou em **Publicação → Publicar vídeo**.
2. Confira título, descrição, tags e miniatura. A data do cartão ligado ao vídeo já vem sugerida. Em **Miniatura › Criar**, o programa monta três candidatas com quadros do vídeo e o visual do projeto; escreva o texto (2–5 palavras), clique em **Outras** para gerar de novo e clique na que preferir.
3. Escolha **Agora** (privado, não listado ou público) ou **Agendar** (o vídeo sobe privado e o próprio YouTube publica na data, mesmo com o computador desligado).
4. Logo abaixo do arquivo ficam o que vai junto: **Legendas** (as da timeline ou, sem elas, a transcrição; o menu ao lado troca o idioma ou usa um arquivo SRT), **Playlists** e **Checagem** — confere volume, silêncios, tela preta e duração do arquivo antes de enviar. A checagem só avisa; não impede o envio.
5. O botão principal diz o que vai acontecer. Durante o envio dá para fechar a janela; se a rede cair ou o programa fechar, **Retomar** continua de onde parou.

Depois de agendado, abra a publicação para **mudar a data**, **cancelar o agendamento** (o vídeo fica privado; nada é apagado) ou abrir no YouTube/Studio. As publicações com data aparecem no **Calendário** do Quadro, junto do cartão. Quando o vídeo vai ao ar, o cartão ligado vai sozinho para a etapa final.

**Preferências** (engrenagem no topo da Publicação): **Cartão acompanha a publicação** liga ou desliga essa mudança de etapa; **Avisos do Windows** (no aplicativo) mostra um aviso na área de notificação quando o agente propõe ou algo muda com o programa em segundo plano — clicar no aviso traz a janela de volta.

**Desempenho**
A aba **Desempenho**, no topo da Publicação, mostra os números reais do canal em 7, 28 ou 90 dias ou 1 ano: visualizações, tempo assistido, inscritos e média assistida, cada um comparado com o período anterior; o gráfico diário (troque a métrica no topo dele; **Tabela** mostra os mesmos números em linhas); os vídeos mais vistos e de onde veio o público. O YouTube fecha os números com cerca de dois dias de atraso, por isso o período termina antes de hoje.

Clique num vídeo (ou em **Desempenho**, numa publicação enviada) para ver a **retenção**: a curva de quem ainda está assistindo em cada ponto, com as maiores quedas e os trechos revistos marcados, comparada com vídeos de duração parecida. No editor, o botão de retenção na barra da timeline liga a faixa **Retenção** acima das trilhas: passe o mouse para ver a porcentagem e o que se fala naquele ponto; clique para ir até lá. Se o vídeo foi editado depois de publicado, um aviso lembra que a curva é da versão enviada.

Se a aba pedir permissão, use **Conectar de novo** com **Ver o desempenho do canal** marcada; se disser que a API está desligada, ative a **YouTube Analytics API** no Google Cloud. Impressões e taxa de cliques da miniatura não vêm pela API (veja no YouTube Studio).

**Instagram e TikTok (envio manual)**
Escolha a rede no diálogo e use **Preparar para postar**: o programa monta a legenda e as hashtags para copiar, abre a página da rede e você posta. Depois, **Marcar como publicada**.

**Pelo agente (MCP)**
- "Prepara a publicação do vídeo X para sexta às 18h." → `publishing` `prepare` (com `publishAt`). A proposta fica **aguardando aprovação**: um ponto acende em **Publicação** e você clica em **Revisar** para aprovar, editar ou recusar.
- "O que está agendado?" → `publishing` `list` / `status`; "o que tenho para publicar esta semana?" → `kanban_board` `agenda`.
- "Põe na playlist de tutoriais e manda as legendas." → `publishing` `playlists` e `update` (`playlistIds`, `captions`); "confere o arquivo antes" → `check`.
- "Como foi o canal no último mês?" → `publishing` `performance` (`days: 28`); "onde o público saiu do último vídeo?" → `retention` (`projectId`), com as quedas e o que se fala em cada uma — bom para planejar o próximo corte.
- O agente não tem como aprovar, conectar ou desconectar contas, nem recebe credenciais. `publish_prepare_package` continua gerando o pacote de metadados e capítulos do projeto; `publish_get_status` mostra o pacote e as publicações do projeto.

**Se algo falhar**, a publicação mostra o motivo e o que fazer: cota diária da API esgotada (com a hora em que zera), limite de envios do canal, conexão expirada (**Reconectar**) ou um campo recusado pela rede.

---

## 7. Acabamento: som, texto e cortes verticais

**Limpar a voz** (gravação caseira com ventilador, chiado ou zumbido)
1. Selecione o clipe de áudio ou de vídeo na timeline. No inspetor, abra **Tratamento**.
2. O painel mede a gravação: **Ruído** (fundo), **Fala** e **Margem** entre os dois, em dB. Zumbido e saturação acendem um aviso.
3. Ligue **Limpeza**: ela entra com o recomendado para a medida. Ajuste **Ruído** e **Entre frases**, escolha **Zumbido** 50 Hz ou 60 Hz e, se precisar, **Estalos** e **Saturação**.
4. Em **Voz**, escolha **Auto**, **Natural**, **Podcast**, **Locução** ou **Celular**. **Ajuste fino** abre os controles.
5. **Aplicar em** escolhe entre a gravação inteira (todos os clipes dela) e só este clipe. **A/B** toca o original para comparar. Um `Ctrl+Z` desfaz cada mudança.

O áudio limpo é gerado em segundo plano. Enquanto isso, o preview toca o original, e a exportação usa o mesmo áudio limpo do preview. A limpeza tira o fundo, não o eco da sala.

**Editar pelo texto**
1. Na biblioteca, abra **Transcrição**. Se a gravação ainda não tiver texto, clique em **Transcrever**.
2. Clique numa palavra para ir até ela. Arraste, ou use Shift+clique, para selecionar um trecho.
3. Aperte `Delete` (ou **Cortar**). O trecho sai do vídeo, da voz, da trilha e das legendas ao mesmo tempo, e `Ctrl+Z` desfaz.
4. **Tirar hesitações** corta os "ahn" e "é…" marcados. A busca no topo acha uma palavra; `Enter` vai para a próxima.

**Cortes verticais** (Shorts, Reels e TikTok a partir do vídeo longo)
1. No editor de um vídeo horizontal com 30 s ou mais, clique em **Cortes** no topo, ou use o menu do projeto › **Cortes verticais…**. O vídeo precisa ter a fala transcrita.
2. Escolha **Curtos**, **Médios** ou **Longos**. Os três melhores trechos já vêm marcados. Leia o gancho de cada um, ajuste o título e marque ou desmarque.
3. Escolha o **primeiro dia** e a **frequência** (todo dia, dia sim dia não, a cada 3 dias, toda semana ou sem data). **Legendas** e **Cartão no Quadro** vêm ligados.
4. **Criar** faz um projeto 9:16 por trecho, com a câmera seguindo o rosto, legendas palavra a palavra e um cartão no Calendário. Leva alguns segundos por corte.
5. **Ver no Calendário** mostra a série. **Abrir** leva a cada corte para revisar e exportar. Nada é publicado sozinho.

**Exportar mais rápido**
Exportações longas se dividem sozinhas em trechos renderizados ao mesmo tempo e saem juntas num arquivo só; exportações curtas continuam como antes. Num corte vertical tirado de um vídeo deitado, só a faixa que aparece na tela é decodificada, já no tamanho final, e a exportação leva cerca de metade do tempo de antes. Para forçar a exportação em sequência, defina `CREATIVE_STUDIO_EXPORT_WORKERS=1` antes de abrir o programa.

**Pelo agente (MCP)**
- "Limpa o áudio da gravação." → `audio_treatment` `analyze` e `apply` (`cleanup: "recommended"`).
- "Corta de 'isso é' até 'simples'." → `transcript_edit` `delete` com `fromText`/`toText` (use `dryRun` para ver antes); "tira os ahn" → `fillers`.
- "Faz três miniaturas com o texto 3 erros de edição." → `thumbnail_studio` `frames` (folha de contato) e `propose`; você escolhe no **Publicar**.
- "Tira cinco cortes verticais e distribui um por dia a partir de segunda." → `vertical_cuts` `propose` e `create` (`schedule: { start, everyDays: 1 }`).
