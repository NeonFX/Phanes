# Arquitetura proposta — DeepCore Creator Studio

## Objetivo final

Um usuário cria uma produção, descreve o resultado, escolhe cenas do jogo e recebe um trailer ou vídeo de 5–15 minutos pronto para revisão. Codex/Claude faz planejamento, execução e QA; Roblox Studio fornece as cenas reais; OBS grava apenas a janela do jogo; FFmpeg e HyperFrames finalizam localmente.

## Implementado nesta entrega

**Frontend original com novo Estúdio IA** → **API HTTP local Node.js** → **arquivos do projeto e fila de jobs** → **Codex/Claude Code CLI para plano de cortes** → **FFmpeg ou HyperFrames** → **arquivo final e preview**.

Há mais duas rotas: `faster-whisper` transcreve vídeos sem serviço de transcrição pago; `obs-websocket` inicia e encerra gravações quando OBS estiver configurado.

## Integrações para atingir o fluxo realmente autônomo

### Ponte Roblox Studio → OBS (prioridade máxima)

Criar um pequeno `CinematicDirector` em Luau, isolado das mecânicas publicadas, que receba uma sequência de shots:

```json
{
  "sequence": "boss_reveal",
  "shots": [
    {
      "id": "opening",
      "durationSeconds": 6,
      "camera": { "mode": "spline", "fovStart": 72, "fovEnd": 48 },
      "actorCue": "boss_spawn",
      "hideHud": true,
      "capture": true
    }
  ]
}
```

Resolver `boss_spawn` em eventos que existam no jogo em vez de assumir nomes. Preparar, executar, sincronizar marcadores `shot_start`/`shot_end` com o OBS e escrever um manifest com nome, duração, ângulos, FPS e resultado. Garantir restauração das câmeras, personagens e iluminação ao final. A comunicação deve passar por canal autorizado e com limites de comandos; nunca executar script arbitrário recebido de páginas web.

### Indexação e linguagem visual de alta retenção

Transcrição com timestamps por vídeo, detecção de cenas, extração de frames, classificação de eventos (boss spawn, vitória, falha, bug, antes/depois), cortes J/L, mapas de intensidade musical, tags semânticas e busca reutilizável por trecho. As decisões de ritmo e narrativa devem se apoiar nos arquivos reais, não em timestamps inventados. Agrupar bibliotecas reutilizáveis de tipografia, lower thirds, 3D, impacto e transições premium.

### Edição, inspeção e revisão autônomas

O agente cria uma **Edit Decision List** versionada, gera a composição HyperFrames, renderiza um preview 720p, examina alguns frames amostrais e áudio, compara com storyboard, faz até duas correções direcionadas, renderiza final 1080p e registra por que escolheu cada tomada. Adicionar controles de aceitar/rejeitar e desfazer, sem loops ilimitados.

### UI completa de edição

Timeline com faixas de vídeo/áudio, preview sincronizado com seleção e scrub, inspector de clips, transições e efeitos, edição por prompt, histórico de versões e comparação lado a lado. Inicialmente a UI pode mostrar e modificar o HTML HyperFrames e a EDL estruturada, sem reinventar o motor de vídeo.

### Publicação e feedback

Exportações 16:9/9:16, miniaturas, título/descrição, publicação opcional mediante autorização, coleta de métricas do canal por integrações oficiais e ciclo de aprendizado editorial com dados reais. Nunca publicar automaticamente sem confirmação explícita.

## Regras de operação

- Não adicionar APIs pagas obrigatórias nem armazenar tokens de assinatura do usuário no frontend.
- Usar apenas executáveis locais autorizados; localhost não deve virar serviço público por padrão.
- Preservar cenas reais do DeepCore; elementos 3D externos são efeitos, não substitutos enganosos do jogo.
- Priorizar 1920×1080/16:9, viewport-only e cenas repetíveis. Sem loops de testes excessivos.
- Distinguir claramente `render aprovado pelo sistema` de `qualidade criativa aprovada por pessoa`.
