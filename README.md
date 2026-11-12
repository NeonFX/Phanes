# DeepCore Creator Studio

Plataforma **local** para organizar, captar e editar produções audiovisuais do **DeepCore**: episódios de Roblox Dev com IA, vídeos curtos e trailers cinematográficos de bosses e cutscenes.

A aplicação mantém o Creator Studio original e adiciona uma área **Estúdio IA**. A proposta é evoluir para uma produção ponta a ponta com ferramentas gratuitas e agentes nas assinaturas já existentes (Codex/ChatGPT e Claude Code), sem exigir serviços pagos por minuto de vídeo.

> **Estado do projeto:** protótipo operacional. Upload, fila e exportação local em MP4 via FFmpeg foram testados. Edição por agentes, HyperFrames e OBS dependem de instalação/configuração e ainda precisam ser validados no computador de destino. **Roblox Studio MCP e direção automatizada de boss fights ainda não estão integrados à plataforma.**

## Início rápido (Windows)

**Pré-requisitos:** Node.js 22 ou superior e FFmpeg/FFprobe no `PATH`.

1. Clone ou baixe o repositório.
2. Execute `iniciar.bat` ou `node server.js` na pasta do projeto.
3. Abra `http://127.0.0.1:4177`.
4. Vá a **Estúdio IA**, crie/selecione uma produção, importe um clipe e teste **Montagem rápida** com **FFmpeg**.

Não é necessário instalar dependências npm para iniciar o servidor HTTP (usa os módulos nativos do Node.js).

```powershell
node --version
ffmpeg -version
ffprobe -version
node server.js
```

## Recursos

| Recurso | Situação |
|---|---|
| Pipeline editorial, roteiros por cenas, checklists, biblioteca de assets e métricas | Disponível no navegador; fichas persistidas em `localStorage` |
| Upload e gerenciamento local de mídia | Implementado |
| Processamento em fila, registros e download | Implementado |
| Montagem rápida com FFmpeg e música importada | Implementado e testado com arquivos sintéticos |
| Planejamento de cortes com Codex CLI / Claude Code | Integração por CLI; não validado com contas do usuário |
| Render com HyperFrames + motion graphics gerados por agente | Experimental; necessita instalação/validação |
| Transcrição local Faster-Whisper | Opcional; depende de Python/pacote |
| Start/stop OBS via obs-websocket | Implementado; depende de OBS configurado |
| Direção e execução de cenas no Roblox Studio via MCP | **Pendente** |
| Revisão inteligente autônoma, edição de timeline e publicação automática | **Pendente** |

## Documentação

- [Instruções detalhadas, dependências e conexões](INSTRUCOES.md)
- [Arquitetura e próximos passos](ARQUITETURA_E_PROXIMOS_PASSOS.md)

## Segurança e privacidade

- O servidor utiliza `127.0.0.1` por padrão e não deve ser exposto diretamente à internet.
- Gravações, áudios, composições temporárias, saídas e outros dados de produção ficam em `workspace/`, que é ignorada pelo Git.
- **Não envie** `.env`, chaves, tokens, senhas do OBS, mídia privada ou transcrições com informações pessoais ao repositório.
- O projeto é um protótipo local. Revise permissões e saídas antes de permitir que agentes executem comandos ou modifiquem cenas.

## Desenvolvimento

- `index.html`: interface principal, incluindo o organizador de produção.
- `studio-ui.js`: recursos da área Estúdio IA.
- `server.js`: servidor local e orquestração do pipeline de mídia.
- `transcribe.py`: transcrição opcional.
- `iniciar.bat`: inicialização para Windows.

Acompanhe o trabalho futuro em [Arquitetura e próximos passos](ARQUITETURA_E_PROXIMOS_PASSOS.md). O projeto não implementa ainda um editor autônomo cinematográfico completo.
