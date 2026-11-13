# Produção de vídeo por agente MCP

Este guia explica como um cliente MCP externo usa o Creative Studio para transformar gravações brutas em um vídeo exportado. Vale para qualquer cliente que fale MCP (por `stdio` ou Streamable HTTP); nada aqui depende de um agente específico.

A divisão de trabalho é fixa:

- **O agente decide**: o que é relevante, a narrativa, os cortes, o ritmo, os textos.
- **O Creative Studio mede, guarda e executa**: analisa as mídias, indexa segmentos, valida o plano, edita a timeline, renderiza e inspeciona o resultado.

O Creative Studio não tem modelo de IA interno, não executa CLIs de agentes e não aceita comandos arbitrários. Toda ação passa por uma tool com esquema definido.

**O trabalho só termina quando existe um vídeo exportado e válido.** Um plano em JSON é um passo intermediário.

## Conectar

```bash
npm run mcp:stdio
```

Ou por HTTP, com o servidor web no ar (`npm start`), em `http://127.0.0.1:4177/mcp`. Os dois transportes leem e gravam o mesmo armazenamento, então o editor web mostra o que o agente faz e o agente vê o que foi editado à mão.

O prompt MCP `autonomous-video-production` (argumentos `projectId`, `creativeBrief`, `maxReviewCycles`) entrega o roteiro abaixo já preenchido.

## Fluxo

| Etapa | Objetivo | Tools principais |
|---|---|---|
| A. Conhecer | Saber o que existe e em que fase está | `production_get_status`, `project_list`, `project_get`, `media_list`, `timeline_get` |
| B. Analisar | Gerar e explorar o índice de segmentos | `media_analyze_project`, `media_get_analysis_status`, `media_list_segments`, `media_get_storyboard`, `media_get_transcript_range`, `media_search_transcript`, `media_get_audio_events`, `media_get_visual_events`, `media_get_frame`, `media_tag_segments` |
| C. Planejar | Registrar a narrativa e validar contra o material real | `creative_plan_create`, `creative_plan_update`, `creative_plan_validate` |
| D. Montar | Transformar o plano em timeline | `creative_plan_apply` |
| E. Refinar | Ajustar ritmo, enquadramento, textos, áudio | `timeline_apply_operations` e as demais `timeline_*`, `audio_*`, `motion_*` |
| F. Revisar | Encontrar e corrigir problemas | `qa_analyze_project`, `render_frame`, `render_preview`, `qa_analyze_export` |
| G. Exportar | Gerar e confirmar o arquivo final | `render_export`, `render_get_status`, `qa_analyze_export`, `production_get_status` |

### A. Conhecer o projeto

`production_get_status` é o ponto de entrada e de retomada. Devolve a fase (`empty`, `needs_analysis`, `analyzing`, `needs_plan`, `needs_apply`, `needs_review`, `rendering`, `needs_export`, `exported`), o próximo passo sugerido, o estado da análise, os planos, a revisão atual da timeline, renders, ciclos de revisão, arquivos exportados e as últimas operações.

Para criar um projeto e trazer gravações: `project_create` e `media_import` (o arquivo é copiado para o projeto; o original não é alterado).

### B. Analisar e explorar

`media_analyze_project` roda como job assíncrono. Ele espera até `waitSeconds` (padrão 20) e devolve o job; se ainda estiver rodando, acompanhe com `media_get_analysis_status`. `media_cancel_analysis` interrompe.

O que é medido, por mídia:

- **Visual**: resolução, FPS, duração, mudanças de cena, quadros pretos, quadros congelados, quadros representativos.
- **Áudio**: silêncios, pausas (classificadas como cortáveis ou naturais), loudness integrado, picos, clipping, batidas quando o áudio parece música.
- **Fala**: transcrição com tempo por palavra, se o Faster-Whisper estiver instalado.

O resultado fica em cache por arquivo. Reanalisar sem mudanças não reprocessa nada; trocar o arquivo invalida só aquela mídia.

Consultas, todas paginadas e com filtros:

- `media_list_segments`: filtra por mídia, tipo (`speech`, `scene`, `audio`, `image`), texto, tags, papel, duração, intervalo. A resposta já vem compacta; `detail: "full"` traz todos os campos.
- `media_get_storyboard`: devolve uma folha de quadros numerados como imagem do protocolo, mais os tempos de cada quadro.
- `media_get_frame`: um quadro em um tempo exato.
- `media_get_transcript_range` e `media_search_transcript`: fala por intervalo e busca por termo.
- `media_get_audio_events` e `media_get_visual_events`: eventos brutos por intervalo.

Os IDs de segmento (`seg-…`) são estáveis enquanto o arquivo não muda.

O que o agente conclui sobre o material é gravado com `media_tag_segments` (tags, descrição, papel narrativo, nota de 1 a 5, relevância). As anotações sobrevivem a reanálises e aparecem nas listagens seguintes.

### C. Planejar

O plano descreve o vídeo usando só material real:

```json
{
  "projectId": "meu-projeto",
  "planId": "corte-principal",
  "title": "Como funciona o sistema",
  "objective": "Explicar o recurso em menos de um minuto",
  "audience": "Quem nunca usou o produto",
  "format": { "aspectRatio": "16:9", "resolution": "1080p", "fps": 30, "targetDuration": 55 },
  "structure": [
    {
      "id": "abertura", "role": "hook", "title": "Abertura",
      "items": [
        {
          "id": "a1", "segmentId": "seg-…", "trimPauses": true,
          "title": { "text": "O problema", "preset": "cinematic", "duration": 2.5 },
          "broll": [{ "segmentId": "seg-…", "at": 1.2, "duration": 1.5 }],
          "rationale": "A primeira fala já apresenta o tema"
        }
      ]
    },
    {
      "id": "meio", "role": "development",
      "items": [
        { "id": "d1", "mediaName": "gravacao-02.mp4", "start": 12.4, "end": 31.0,
          "removeRanges": [{ "start": 18.2, "end": 20.9, "reason": "repetição" }],
          "transition": { "type": "dissolve", "duration": 0.4 } }
      ]
    }
  ],
  "audio": [{ "id": "trilha", "role": "music", "mediaName": "trilha.mp3", "start": 0, "volume": 0.25, "fadeOut": 1.5 }],
  "titles": [{ "id": "final", "text": "Obrigado por assistir", "preset": "minimal", "atBeat": "meio", "offset": 0.3, "duration": 2 }],
  "captions": { "mode": "transcript", "stylePreset": "caption", "maxChars": 38 },
  "rationale": "Fala como fio condutor, apoio visual sobre a fala, música discreta"
}
```

Cada item da estrutura é um trecho da faixa principal, na ordem em que aparece. Efeitos sonoros entram em `audio` com `role: "sfx"`; `atItem` + `syncPeak: true` alinha o pico do som ao ponto de corte.

`creative_plan_validate` confere cada referência e devolve erros com código, por exemplo `MEDIA_NOT_FOUND`, `SEGMENT_NOT_FOUND`, `TIMECODE_OUT_OF_RANGE`, `EMPTY_RANGE`, `UNKNOWN_TRANSITION`, e avisos como `CUT_INSIDE_WORD` e `DURATION_OFF_TARGET`. Um plano com erro não pode ser aplicado.

`creative_plan_update` aceita um `patch` nos campos gerais ou `operations` pontuais (`upsertBeat`, `removeBeat`, `moveBeat`, `upsertItem`, `removeItem`). Cada alteração aumenta a revisão do plano; `expectedPlanRevision` protege contra sobrescrita.

### D. Montar a timeline

`creative_plan_apply` compila o plano em operações e as aplica em uma única transação. Use `clearTimeline: true` para montar do zero e `dryRun: true` para ver o que seria feito sem alterar nada.

- A revisão anterior da timeline fica como snapshot (`timeline_restore_revision` volta a ela).
- Os clipes recebem IDs determinísticos: `<planId>.<itemId>`.
- Reaplicar o mesmo plano sem mudanças não faz nada (`alreadyApplied`).
- O resultado é a timeline normal do editor, editável à mão.

### E. Refinar

Use `timeline_apply_operations` para vários ajustes de uma vez. Informe sempre `expectedRevision`: se a timeline mudou desde a última leitura (por outro cliente ou pelo editor web), a resposta é `REVISION_CONFLICT` e nada é alterado. Leia a timeline de novo e repita.

Composições de motion (`motion_create_composition`) entram como clipes; textos, transições, keyframes, máscaras, velocidade e volume têm tools próprias (`timeline_add_text`, `timeline_add_transition`, `timeline_set_keyframe`, `timeline_set_speed`, `timeline_set_volume`, `audio_configure_ducking`).

### F. Revisar

- `qa_analyze_project` examina a timeline sem renderizar. Cada problema traz `code`, `severity` (`error`, `warning`, `info`), `category`, `timeRange`, `clipId` e, quando há, `suggestedOperation`. Exemplos: `TIMELINE_GAP`, `TEXT_OUT_OF_FRAME`, `TEXT_LOW_CONTRAST`, `TEXT_TOO_BRIEF`, `SPEECH_CUT_MID_WORD`, `SOURCE_AUDIO_CLIPPING`, `UNPLANNED_SILENCE`, `AUDIO_MUTED_FREEZE_FRAME`, `AUDIO_DROPPED_SPEED_RAMP`.
- `render_frame` com `times` devolve uma folha com até 12 quadros da timeline editada, sem exportar.
- `render_preview` com `range` renderiza só um trecho curto em 720p.
- `qa_analyze_export` (com `jobId`) inspeciona o arquivo renderizado: validade, duração, quadros pretos, silêncio, clipping, loudness, e anexa quadros amostrados.

Não há nota de qualidade, retenção ou "score": o relatório lista problemas mensuráveis. Julgar se o vídeo está bom é papel do agente, olhando os quadros e lendo a transcrição.

**Ciclos de revisão (impostos pelo servidor).** Uma chamada com `reviewCycle: true` (em `qa_analyze_project`) ou `reviewCycle !== false` (padrão em `qa_analyze_export`) consome um ciclo. O padrão são dois ciclos por rodada de produção; o cliente pode alterar o teto com `maxReviewCycles` (em `production_get_status`, nas tools de QA ou em `review.maxCycles` do plano). Ao atingir `cyclesUsed >= maxCycles`, a última revisão permitida devolve `limitReached: true` e qualquer tentativa adicional de abrir novo ciclo de revisão é bloqueada pelo servidor com erro `REVIEW_CYCLE_LIMIT_REACHED` (HTTP `409`), a menos que `maxReviewCycles` seja aumentado explicitamente ou que a inspeção final do export use `reviewCycle: false`.

### G. Exportar

`render_export` enfileira o job. Com `waitSeconds` a chamada espera esse tempo; se não terminar, continue com `render_get_status`. Depois confirme com `qa_analyze_export` (`reviewCycle: false`, para não gastar um ciclo) e feche com `production_get_status`, que passa a `exported` e informa `finalVideo` com `matchesCurrentTimeline`.

Se a timeline for editada depois, o export deixa de ser tratado como atual e a fase volta para `needs_export`.

## Retomar depois de uma queda

Tudo o que importa está em disco: análise, anotações, planos, revisões da timeline, estado dos ciclos e registro de operações. Uma sessão nova chama `production_get_status` e continua da fase indicada.

- Repetir `media_analyze_project` reaproveita o cache.
- Repetir `creative_plan_create` com o mesmo `planId` e `creative_plan_apply` do mesmo plano não duplica nada.
- Jobs de render órfãos (`running` ou `queued` deixados por um processo encerrado) são limpos automaticamente na inicialização do servidor (`server.js`) e marcados como `interrupted` em `studio-state.json` e em `production_get_status`; basta solicitar o render novamente.

## Respostas compactas

- Pagine (`offset`, `limit`) e filtre por intervalo (`start`, `end`).
- Deixe `media_list_segments` no modo compacto (padrão) e use `severity` nas tools de QA.
- Imagens chegam como conteúdo `image` do protocolo, junto do JSON. Folhas de quadros custam menos que quadros avulsos.

## Recursos MCP

`studio://projects/{projectId}/production`, `/segments`, `/plans`, `/timeline`, `/media`, `/revisions`, `/qa`.

## Na interface

O editor web ganhou duas abas na biblioteca:

- **Inteligência de Mídia**: estado da análise, segmentos com miniatura, transcrição, tags e avisos. Clicar leva ao trecho; o botão `+` insere o segmento na timeline.
- **Produção por Agente**: fase, plano ativo, ciclos de revisão, renders, vídeo final e o registro das operações feitas por MCP.

Não há chat de IA na interface. A edição manual continua igual.

## Prompt de referência

O mesmo texto é servido pelo prompt MCP `autonomous-video-production`.

```text
Você está conectado ao Creative Studio por MCP. Sua tarefa é produzir um vídeo completo no projeto "<projectId>" a partir das gravações brutas, usando apenas as ferramentas MCP. O Creative Studio mede, guarda e executa; as decisões editoriais são suas.
Briefing: <objetivo, público, formato e duração>

Regras
- Só use mídias, segmentos e timecodes que as ferramentas devolveram. Nunca invente arquivos nem tempos.
- Um plano em JSON não é o vídeo. O trabalho termina quando render_export conclui e qa_analyze_export confirma um arquivo válido.
- Prefira operações em lote e respostas compactas: pagine listas, peça intervalos, use "severity" nas revisões.
- Informe expectedRevision ao editar a timeline; em conflito, leia a timeline de novo antes de repetir.
- Em caso de dúvida sobre o estado (ou ao retomar uma sessão), chame production_get_status.

Etapas
A. Conhecer: production_get_status, project_get, media_list, timeline_get.
B. Analisar: media_analyze_project (acompanhe com media_get_analysis_status). Depois explore com media_list_segments, media_get_storyboard (imagem), media_get_transcript_range, media_search_transcript, media_get_audio_events e media_get_visual_events. Registre sua leitura com media_tag_segments (tags, descrição, papel narrativo).
C. Planejar: creative_plan_create com objetivo, público, formato e duração, estrutura narrativa (beats com itens: segmentId ou mediaName+start+end), cortes (removeRanges, trimPauses), B-roll, títulos, legendas, música e justificativas. Valide com creative_plan_validate e corrija com creative_plan_update até não haver erros.
D. Montar: creative_plan_apply (clearTimeline=true para montar do zero). A revisão anterior fica como snapshot.
E. Refinar: timeline_apply_operations e as demais tools de timeline para ritmo, enquadramento, transições, textos e áudio.
F. Revisar (até 2 ciclos): qa_analyze_project (reviewCycle=true), render_frame com "times" para ver quadros-chave, render_preview com "range" para trechos curtos e qa_analyze_export (jobId) para inspecionar o arquivo. Corrija os problemas em lote. Ao atingir o limite de ciclos, corrija só erros bloqueantes.
G. Exportar: render_export, acompanhe com render_get_status, confirme com qa_analyze_export (reviewCycle=false) e encerre com production_get_status. Relate: arquivo final, duração, plano aplicado, revisões feitas e pendências conhecidas.
```

## O que está pronto

- Análise de mídia em job assíncrono, com cache por arquivo, cancelamento e invalidação quando o arquivo muda.
- Índice persistente de segmentos com IDs estáveis e anotações do agente.
- Storyboards e quadros entregues como imagem do protocolo.
- Plano criativo persistente, com revisão, validação contra o material real e aplicação transacional e idempotente.
- Revisão técnica por problema, intervalo e severidade, para timeline, preview e export, com **limite de ciclos de revisão (`maxReviewCycles`) imposto no servidor** (`REVIEW_CYCLE_LIMIT_REACHED`, HTTP `409`).
- Quadros e trechos curtos da timeline sem exportar o vídeo inteiro.
- Estado de produção consultável e retomável; limpeza automática de jobs órfãos (`interrupted`) no startup do servidor e registro das operações por MCP.
- Painéis "Inteligência de Mídia", "Produção por Agente" e "Motion 2D/3D" no editor.
- Preservação de áudio em rampas de velocidade por time-stretching segmentado (`atempo`), áudio opcional em quadro congelado (`playDuringFreeze`), normalização de loudness (`audioNormalize`), proteção contra clipping (`clippingProtection`) e ducking da música sob a fala no preview e na exportação.
- Sincronia de efeito sonoro com o ponto de corte (`syncPeak`).

## Limitações

- **Transcrição depende do Faster-Whisper local** (opcional). Sem ele, a análise continua, mas não há fala indexada, busca por termo nem legendas automáticas; `media_transcribe` informa a ausência e não gera texto.
- **Não há descrição semântica automática das imagens.** O Creative Studio entrega quadros; quem interpreta o conteúdo é o agente, que precisa aceitar imagens. Um cliente sem visão trabalha só com transcrição e eventos.
- **Rampa de velocidade usa time-stretching segmentado.** O áudio é preservado por fatias contíguas com `atempo` (a menos que `muteOnSpeedRamp: true` seja definido no clipe, caso em que a revisão avisa com `AUDIO_DROPPED_SPEED_RAMP`). Quadros congelados ficam mudos por padrão (`AUDIO_MUTED_FREEZE_FRAME`), mas preservam o áudio contínuo quando `playDuringFreeze: true`.
- **Detecção de música e de batidas é heurística** e pode errar em áudio misto.
- **Checagens de texto usam a geometria calculada** (posição, tamanho, contraste estimado contra o quadro), não leitura OCR do quadro renderizado.
- **O ducking do preview usa ganho no navegador**; a exportação FFmpeg com `alimiter`/`loudnorm` continua sendo a referência de loudness.
- **Um render por vez.** Jobs de render em execução quando o processo é interrompido não retomam do meio do arquivo: são marcados automaticamente como `interrupted` na inicialização do servidor e precisam ser reenfileirados.

## Aceite

`scripts/agent-production-acceptance.js` é um cliente MCP real (SDK oficial, transporte `stdio`) que percorre três cenários em um armazenamento isolado:

1. **Principal**: projeto, importação, análise, consultas, plano, aplicação, revisão (incluindo verificação do bloqueio `REVIEW_CYCLE_LIMIT_REACHED` ao exceder `maxCycles`), correção, exportação e validação final com `reviewCycle: false`.
2. **Recuperação**: a conexão é encerrada depois do planejamento e uma sessão nova retoma pelos IDs persistidos.
3. **Sincronia**: o que o agente fez aparece na API da interface e uma edição manual é vista pelas consultas MCP seguintes.

```bash
npm run acceptance -- --media <pasta-com-gravações>
```

Último resultado nesta máquina: 41 de 41 verificações, 49 chamadas MCP, export 1280×720 de 14,2 s com vídeo e áudio (NVENC). A inspeção do arquivo não achou erros bloqueantes; ficou um aviso de silêncio (`EXPORT_SILENCE`) perto de 9,7 s, vindo do material de teste.

**Escopo do teste de aceite.** O script exercita o protocolo MCP real de ponta a ponta (stdio + HTTP, persistência, cache, concorrência `REVISION_CONFLICT`, imposição de `REVIEW_CYCLE_LIMIT_REACHED`, renderização e inspeção do MP4) usando mídias de teste e decisões editoriais determinísticas. Ele comprova a integridade técnica e operacional da plataforma, mas não avalia julgamento criativo de um LLM em gravações abertas.
