# DeepCore Creator Studio — plataforma local de produção audiovisual

Esta versão amplia o HTML original sem trocar seu visual e sem apagar suas telas de planejamento. Acrescenta **Estúdio IA**, upload de vídeos, áudio e imagens, execução de tarefas, integração por CLI com Claude Code/Codex, renderização local por FFmpeg ou HyperFrames, transcrição opcional com Faster-Whisper, storyboard e controle do OBS via obs-websocket.

## Iniciar no Windows

1. Extraia **a pasta completa** do ZIP. Não abra `index.html` sozinho.
2. Instale o [Node.js 22+](https://nodejs.org/) e [FFmpeg](https://ffmpeg.org/download.html). Confirme no terminal: `node -v`, `ffmpeg -version` e `ffprobe -version`.
3. Execute **`iniciar.bat`**. O site abre em **http://127.0.0.1:4177**. A janela do terminal precisa permanecer aberta.
4. Abra **Estúdio IA** no menu lateral, selecione ou crie uma ficha de produção e importe gravações brutas (MP4/MOV/MKV/WebM), trilha opcional e outras mídias.
5. Para testar a infraestrutura **sem consumir seus limites de IA**, escolha **Montagem rápida, sem IA** + **FFmpeg** + 720p e clique em **Executar produção**. O resultado aparecerá com preview e download no painel.

Se `node` ou `ffmpeg` não forem encontrados depois de instalados, abra um novo terminal para atualizar o PATH. O servidor escuta somente **127.0.0.1**, não expõe arquivos à internet e salva a mídia sob `workspace/`.

## Conectar seus agentes sem API paga

- Instale e faça login no **Codex CLI** (`codex`) com sua conta compatível de ChatGPT, ou no **Claude Code** (`claude`) com sua assinatura compatível.
- Confira que `codex --version` ou `claude --version` funciona no mesmo terminal que inicia o servidor.
- Escolha **Edição planejada por IA** e o provedor no formulário. A plataforma entrega ao agente a descrição do vídeo, durações dos arquivos e frames de storyboard. Codex recebe uma amostra de imagens locais como anexos; Claude pode ler as imagens da pasta de trabalho.
- A IA deve retornar um plano com nomes **reais** das mídias e cortes por timecode. O servidor valida esses limites antes do render.
- Para criar animações com o agente, selecione **HyperFrames** e mantenha **Agente cria motion graphics 2D/3D** marcado. O segundo passo dá ao agente permissão de editar somente o arquivo da composição no workspace; se falhar, o servidor tenta usar a composição-base.

**Importante:** ChatGPT no navegador não executa comandos no seu computador. É preciso instalar Codex CLI ou Claude Code e autorizar as respectivas contas. O uso programático depende dos limites e regras das assinaturas. Não usa API keys nem créditos adicionais obrigatórios. Não há integração direta com Argon nesta versão.

## Ativar o HyperFrames (gratuito, local)

Com Node.js 22+, navegador Chromium compatível e FFmpeg instalados, use:

```powershell
npx hyperframes doctor
npx hyperframes skills update
```

No primeiro uso, o `npx` pode baixar pacotes gratuitos. O motor renderiza composições HTML/CSS e pode precisar instalar seu navegador de renderização. A plataforma cria `workspace/projects/<projeto>/hyperframes-<job>/index.html`, chama `hyperframes lint` e `hyperframes render` localmente. A composição também pode ser aberta separadamente para correções posteriores.

Documentação: https://github.com/heygen-com/hyperframes

## Transcrição de narração

Para transcrever localmente:

```powershell
python -m pip install faster-whisper
```

Escolha **Transcrição local (Whisper)** e execute. Os arquivos `transcript.txt` e `transcript.srt` são salvos no workspace. Rode essa tarefa antes da edição por IA, para que o agente possa relacionar as falas com a estrutura do vídeo. A primeira execução do modelo precisa baixá-lo; depois o processamento é local. Por padrão é utilizado o modelo `small` na CPU para compatibilidade. Para configurar CUDA, é necessário instalar as dependências do CTranslate2 compatíveis com o Windows e definir `DEEPCORE_WHISPER_DEVICE=cuda`.

## Conectar OBS para capturar os trailers

1. No OBS, vá em **Ferramentas → Configurações do servidor WebSocket**, ative o servidor e escolha uma senha.
2. Crie uma cena com **Captura de Janela** apontada para a janela do Roblox/Play Test. Recorte a área de forma que só o **viewport** apareça; valide 1920×1080/16:9 e preferencialmente 60 FPS quando o PC sustentar.
3. Inicie o servidor por um PowerShell que tenha a mesma senha configurada:

```powershell
cd "CAMINHO_DA_PASTA_EXTRAIDA"
$env:OBS_PASSWORD = "SENHA_CONFIGURADA_NO_OBS"
node server.js
```

4. No Estúdio IA use **Status**, **Iniciar gravação** e **Encerrar gravação**. A conexão padrão é `ws://127.0.0.1:4455` e pode ser alterada por `OBS_WS_URL`. A senha não é armazenada no navegador.

**Roblox Studio MCP**: esta versão ainda **não controla o Roblox Studio diretamente**. O comando **Direção / storyboard Roblox** solicita a Codex/Claude um documento com planos e exemplos de scripts Luau; o agente precisa de uma ponte adicional (Studio MCP conectado ao ambiente do usuário, controle de estados do jogo e sincronização de captura com OBS) para executar e filmar boss fights sem intervenção.

## Usar o projeto original e preservar seus dados

O arquivo `index.html` recebido foi preservado como base. Continuam disponíveis o pipeline de ideias, roteiros, biblioteca e métricas manuais. A diferença é a nova página **Estúdio IA**. Dados dos cartões e fichas ficam em `localStorage`; uploads, jobs, composições e MP4s ficam em `workspace/` no disco.

Se você já usava o HTML original pelo navegador, **abra o arquivo original, clique em Exportar e depois importe o JSON na versão local**. O localStorage de `file://` é diferente do de `http://127.0.0.1:4177`, então os dados não migram automaticamente.

Não compartilhe a pasta `workspace/`: ela pode conter narrações, vídeos e transcrições privados. Faça backups periódicos da pasta e dos JSONs exportados pelo site.

## O que já funciona e o que não está completo

| Recurso | Situação |
|---|---|
| Interface e fichas existentes | Preservadas |
| Upload, biblioteca local de mídia e preview | Implementados |
| Fila de execução com logs e downloads | Implementada |
| Montagem e exportação MP4 via FFmpeg | Implementada e validada com vídeo de teste |
| Mistura de música importada | Implementada e validada com áudio de teste |
| Transcrição local | Implementada; requer `faster-whisper` e ainda não testada no seu PC |
| Planejamento de cortes por Codex/Claude | Integrado via CLI; requer autenticação e validação no seu PC |
| Motion 2D/3D por agente no HyperFrames | Integrado como etapa experimental; não validado neste ambiente |
| Captura OBS via WebSocket | Comandos implementados; requer OBS configurado; não validado no seu PC |
| Controle automático de câmera/boss pelo Studio MCP | **Ainda não implementado na plataforma** |
| Análise de cenas, mixagem cinematográfica avançada e auto-correção visual iterativa | **Ainda não completos** |
| Timeline interativa tipo Premiere/Resolve | **Ainda não implementada** |
| Publicação no YouTube / analytics automático | **Ainda não implementados** |

**Conclusão:** é uma primeira versão operacional do motor local, não uma plataforma 100% autônoma e cinematográfica pronta para produção. O próximo grande passo é integrar o **Cinematic Mode** dentro do Roblox e fechar o ciclo **dirigir → capturar → editar → revisar → renderizar**, com checkpoints e intervenção humana só para aprovar.
