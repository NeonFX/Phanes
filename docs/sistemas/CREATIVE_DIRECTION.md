# Phanes: direção criativa autoral (15/11/2026)

Este documento mostra como o agente passa a dirigir um vídeo com liberdade real, sem um sistema paralelo. Tudo continua passando pela timeline canônica (`applyOperations`), pelo Creative Engine (sandbox Chromium com Job do Windows e iframe opaco) e pela porta de revisão (sourceHash + evidenceId). Nenhum projeto real foi alterado.

O texto separa três coisas:
- **Implementado:** código e ferramentas.
- **Demonstrado:** medido em execução, com os números citados.
- **Julgamento estético pendente:** o que só o usuário pode aprovar.

---

## 1. Diagnóstico: o que limitava o agente

| Limite | Evidência no código anterior | Efeito |
|---|---|---|
| O workflow só aceitava `studio.signal-to-story`, com no máximo 6 cenas | `skill-execution.js` (limite 6; o build reescrevia as cenas) | Todo vídeo saía com o mesmo "visual de template" |
| O diretor tinha vocabulário fechado | 8 tipos de cena no `narrative-scenes` | O plano editorial não conseguia expressar ideias novas |
| Não havia mundo nem objeto persistente | "A Linha" refez o mundo à mão, com troca de strings entre composições | Continuidade visual cara e frágil; cada cena era uma ilha |
| A revisão se baseava só em quadros parados | `creative_review` tinha inspect/render, sem métrica temporal | Não via cortes, flashes, trechos parados ou palavras cortadas; não comparava antes e depois |
| Nada protegia decisões aprovadas | Não existia faixa protegida nem grant | O agente podia desfazer o que o usuário aprovou |
| O usuário não tinha como pedir ao agente dentro do editor | — | Direção só pelo chat; sem histórico, versões ou comparação |
| Re-render era tudo ou nada | Composição = unidade de render | Ajustar 1 s de uma cena de 30 s custava a cena inteira |

## 2. Melhorias implementadas

| Área | Arquivo(s) | O que faz |
|---|---|---|
| Contexto do ator | `src/core/agent/agent-context.js` | AsyncLocalStorage que distingue usuário (web, rest-api, http, internal, web-ui) de agente (qualquer outro transporte, como o MCP stdio) |
| Faixas protegidas | `src/core/timeline/range-protection.js`, `timeline-engine.js` | Operações `protectRange`, `unprotectRange`, `grantRange` e `revokeGrant`, que só o usuário executa. Depois das operações, `enforce()` compara o conteúdo de cada faixa. Um ripple uniforme é permitido e move a faixa junto. Qualquer outra mudança feita pelo agente é rejeitada com `PROTECTED_RANGE` (409). Undo, redo e restauração de revisão também passam pela proteção |
| Takes | `creative-direction.js`, operação `restoreClips` em `timeline-ops-ext.js` | Snapshot dos clipes de um trecho, com observação perceptual; pode ser restaurado de forma transacional |
| Revisão perceptual | `src/core/review/perceptual-review.js` | Veja a seção 4 |
| Mundos criativos | `src/core/creative/creative-world.js`, kit (`world`, `shot`, `stateAt`, `roleOf`) | Veja a seção 3 |
| Plano editorial livre | `src/core/direction/creative-direction.js` | Brief, beats com vocabulário livre (citações de início e fim), objetos, necessidades de assets, observações, análise estrutural, pedidos do usuário e takes |
| Workflow generalizado | `src/core/production/skill-execution.js`, `schemas/workflow.js` | Até 60 cenas. Uma cena pode ser composição autoral (`compositionId`, nunca reescrita), qualquer componente ou `signal-to-story`. Com `useDirector:false` nada é gerado. A montagem é genérica (trilha, inPoint, transform, eventos) |
| MCP | `schemas/direction.js`, `tools/direction.js`, `security.js`, `server.js` | Ferramentas `creative_direction` (18 ações) e `creative_world` (9 ações), com escopos read/edit; `creative_review` ganhou observe, observation, observations e compare. Total: 145 ferramentas |
| Editor | `web/editor/js/direction.js`, `library.js`, `timeline.js`, `editor.css` | Aba **Direção** e faixas protegidas desenhadas na régua |

## 3. Autoria e direção: novas capacidades

**`creative_world`: um mundo, vários planos.**
- Uma fonte HTML autoral, com `parameters`, `objects` (papéis no tempo: `roles:[{at, meaning}]`) e `state` (keyframes por objeto).
- O mundo é fatiado em planos (`shot {shotId, from, to}`). Cada plano é uma composição normal (`w-<mundo>-<plano>`), com render, revisão e attach próprios.
- O tempo do mundo é contínuo: um objeto atravessa os cortes sem trabalho manual.
- `kit.stateAt()` interpola o estado do objeto; `roleOf()` diz o que o objeto significa naquele instante.

**Invalidação seletiva.**
- `worldInputKey` = fonte + parâmetros efetivos do plano + objetos e estado.
- Um patch de parâmetro em um plano invalida só aquele plano. Uma edição da fonte invalida todos.
- `status` lista os planos desatualizados e o custo estimado (ms por quadro × quadros).
- `history` e `revert` guardam versões por `worldHash`.
- `save` exige `expectedHash` (concorrência otimista; demonstrado no Short, onde um save sem hash foi recusado com `WORLD_CONFLICT`).

**`creative_direction`: o plano não impõe estilo.**
- Os beats são texto livre com intenção. Mudar um beat `approved` exige `reason`.
- `context` reúne, numa chamada só: fala segmentada em frases, pausas, clipes, mundos, faixas protegidas, pedidos abertos e orientação.
- Os workflows `professional-talking-head`, `narrative-explainer` e `software-demonstration` deixam de forçar o visual de template:
  - O diretor só sugere cenas.
  - O agente pode trocar qualquer cena por uma composição autoral ou por um plano de mundo.
  - Com `useDirector:false`, o agente monta tudo sozinho.

## 4. Ciclo de revisão: observar → criticar → revisar → re-render parcial → comparar → manter a melhor versão

**`creative_review observe` / `creative_direction observe`.**
- Renderiza uma prévia do trecho pela fila normal e decodifica em RGB 160×90.
- Mede:
  - energia de movimento;
  - cortes (≥10 e ≥2,2× a vizinhança de ±1 s);
  - picos;
  - flashes (Δluma > 45 com retorno em até 0,25 s);
  - trechos parados (movimento < 0,25 por 2 s ou mais);
  - quadros pretos (mais de 97% dos pixels abaixo de 16, por 0,2 s ou mais);
  - palavras cortadas na borda de um clipe (consulta ±3 s na transcrição de origem);
  - cortes visuais no meio de palavras;
  - pausas de fala maiores que 1,2 s.
- Gera tiras de sequência rotuladas (`@napi-rs/canvas`).

**Regras do relatório.**
- Cada flag é marcada como `technical` (fato mensurável) ou `heuristic` (indício).
- O campo `notJudged` lista o que a ferramenta **não** julga: estética, ritmo emocional e legibilidade tipográfica.
- Nenhuma nota numérica é inventada.

**`take-save` / `take-compare` / `take-restore`.**
- Uma versão do trecho vira take, com observação anexada.
- `compare` monta uma folha lado a lado e a diferença das métricas.
- `restore` reaplica os clipes em uma transação nova (desfazível).

**Re-render parcial.**
- Na prática acontece em dois níveis: o plano do mundo (só os planos desatualizados) e o render em blocos e em rascunho que já existia.
- `creative_composition sheet` gera a folha de contato de um rascunho para crítica multimodal antes do render final.

## 5. Integração MCP e editor manual

- **Agente (MCP).** `creative_direction` e `creative_world` passam pelo mesmo `executeMcpTool` e pelo mesmo `agent-context`:
  - Quando o agente tenta proteger, aceitar ou escolher, recebe `USER_DECISION_REQUIRED`.
  - Quando tenta mudar uma faixa protegida, recebe `PROTECTED_RANGE`.
- **Usuário: aba "Direção" no editor.**
  - Seleção de trecho (entrada/saída ou seleção da timeline).
  - Instrução em linguagem natural, com atalhos de frases.
  - "Pedir ao agente": cria um pedido que aparece em `context.openRequests`.
  - "Manter exatamente como está": cria uma proteção, desenhada como faixa verde na régua.
  - "Salvar versão": cria um take.
  - Lista de pedidos com os takes de cada um (Ver, Comparar, Usar esta).
  - Desproteger.
  - Brief e beats atuais.
- **Validado no navegador** com um servidor de QA isolado: a aba abriu, o pedido foi registrado, a proteção apareceu na régua e o Desproteger funcionou.

## 6. Exemplo real e generalizável: Short "Roblox + IA" (9:16, voz clonada)

Pedido do usuário: um vídeo vertical de até 60 s, dinâmico e de alta retenção, sobre criar jogos no Roblox com IA, usando a voz clonada (Qwen3-TTS 1.7B-Base).

Produção feita **somente pelas ferramentas MCP de agente** (`.qa/short-roblox/produce.cjs` e `direct.cjs`), num workspace isolado. A instalação desktop do usuário não foi tocada.

1. **Roteiro** (`roteiro.md`) → `voice_narration generate`: 14 segmentos, 36,72 s → insert → alinhamento Whisper.
2. **Transcrição corrigida:** hobby→obby, clips→scripts, local→Luau.
3. **Corte do respiro:** `trimClip` + `shiftClips` de −0,93 s (35,79 s); as legendas acompanharam o ripple.
4. **Direção:** `plan-brief` + 10 beats (gancho, virada, revelação, ideia, scripts, modelos, honestidade, payoff, tese, CTA).
5. **Mundo "obby":**
   - Ilha isométrica em Canvas 2D 1080×1920.
   - 3 objetos persistentes com papéis: `seed-cube`, `lava`, `platform-4`.
   - Todos os tempos vêm das palavras alinhadas, e não de números fixos no código.
   - 8 planos.
6. **Rascunho → folhas de contato → crítica → revisão.** Duas rodadas. Problemas encontrados e corrigidos:
   - legenda sobre a ilha e a lava (ganhou uma placa escura; a câmera subiu a ilha);
   - painel do placar vazando na borda por erro de ponto flutuante (`at()` zera |v| < 1e-4);
   - calendário estourando a largura;
   - avatar pequeno demais;
   - toast de erro sobreposto aos chips;
   - a lava do CTA não inundava, por causa da ordem de desenho;
   - um "2" isolado na legenda (blocos passaram a usar ≤ 19 caracteres);
   - a lava em tela cheia, tentada na segunda rodada, ficou opressiva e foi revertida.
7. **Render final dos 8 planos** → review com evidência (notas descrevem o que foi observado) → attach em `v1`, contínuo de 0 a 35,79 s.
8. **Som:** `sound_library_place` com trilha `bed-drive` (ducking automático) + 40 efeitos com pico alinhado à palavra.
9. **Exportação:** `render_export` 9:16 1080p e `qa_analyze_export`. A 1ª exportação mediu −21,6 LUFS; ativei `audioNormalize` (−14 LUFS de alvo, TP −1,5) e a 2ª mediu **−15,3 LUFS / −0,5 dBTP**, `passed: true`.
10. **Observação do corte completo** (`take-save`):
    - 430 quadros analisados, movimento médio 3,37 (p90 6,97);
    - 0 trechos parados, 0 pretos, 0 flashes, 0 pausas de fala;
    - as "mudanças bruscas" detectadas são movimentos de câmera dentro do mesmo mundo (push-in de "melhor ideia", recuo do CTA, glitch de "erra"), não cortes.
11. **Pacote:** `project_export_package` com 138 arquivos e 0 mídias faltando; a referência privada da voz não foi incluída.

**Por que generaliza.** Nada no motor é específico deste vídeo. O mesmo fluxo (contexto → brief/beats → mundo com objetos → planos → rascunho/folha → revisão → final → som → exportação) serve a um talking head (mundo como camada sobre o vídeo), a um explicador ou a uma demo de software (mundo com captura como asset).

## 7. Evidência visual e temporal

Arquivos em `.qa/short-roblox/`:
- `entrega/contact-sheet.jpg`: 1 quadro a cada 3 s do MP4 final.
- Folhas de rascunho por plano: `workspace/.../compositions/w-obby-*/cache/<evidenceId>/sheet-*.jpg`.
- Observação: `workspace/.../analysis/direction/observations/obs-0fa007cf3ee7.json`, com tiras.
- `evidence.json`: evidência de render por plano.
- `qa-export.json`.

Verificação automatizada: `scripts/verify/verify-creative-direction.js`, com 7 checks PASS:
- **context**
- **plan**
- **protection:** o agente é bloqueado e o ripple move a faixa.
- **takes:** salvar, comparar e restaurar.
- **observation:** 1 corte medido; `WORD_CLIPPED` detectado em 6,8 s.
- **world:** render determinístico. Um patch de plano invalidou 1 plano; uma edição do mundo invalidou 2.
- **workflow:** 8 cenas autorais aceitas.

## 8. Custos de processamento (medidos nesta máquina, NVENC)

| Etapa | Custo |
|---|---|
| Rascunho de um plano 1080×1920 (3,8–5,2 s) | 7–10 s (73–83 ms por quadro); os 8 planos levam ≈ 67 s |
| Final de um plano | 16–20 s (110–115 ms por quadro, incluindo verificação de determinismo); os 8 planos levam ≈ 145 s |
| Revisão de um plano após edição da fonte | Re-render só dos planos desatualizados; patch de parâmetro em 1 plano = 1 plano |
| Folha de contato | menos de 1 s (ffmpeg sobre o webm em cache) |
| Observação do corte inteiro (35,8 s) | 16,2 s de render de prévia + 4,0 s de análise |
| Exportação 9:16 1080p com áudio normalizado | 26 s |
| Pacote importável (231 MB) | 0,8 s |
| APIs pagas | nenhuma (TTS local na GPU, Whisper local, efeitos CC0 locais) |

## 9. Limitações que permanecem

- **Sincronia com a fala no nível do mundo não está implementada.** Os tempos das palavras entram como `parameters` no tempo do mundo. Se a narração mudar, é preciso recalcular e salvar de novo (os planos afetados ficam desatualizados). O `sync` atual é por plano.
- A revisão perceptual **não** mede legibilidade (não tem OCR), estética, emoção ou qualidade do áudio. O `notJudged` declara isso.
- "Cortes" detectados por movimento incluem movimentos rápidos de câmera; a flag é heurística.
- Restaurar um take depois de um ripple gera avisos: os tempos absolutos do take são os de quando ele foi salvo.
- A proteção bloqueia também efeitos sonoros e outras operações dentro da faixa. O usuário precisa conceder um grant temporário.
- O Phanes desktop instalado é anterior a estas mudanças. O instalador não foi reconstruído.
- **Não foi validado com gravação real de apresentador filmado:** não existe material desse tipo autorizado no repositório. O Short usa narração e mundo gerado. A gravação de tela real (`.qa/editorial/inputs/pilot-raw.mp4`) segue disponível para a próxima validação.
- Julgamento estético do Short: **pendente do usuário.** As notas de review registram o que o agente observou, não aprovação de gosto.

## 10. Próximas prioridades

1. **Sincronia de fala no nível do mundo** (`world.sync` → palavras no tempo do mundo, com invalidação automática quando a narração mudar). Remove o passo manual do item 9.
2. **Medida de legibilidade** (contraste e área do texto nos quadros observados, mais OCR local opcional). É o maior ponto cego da revisão.
3. **Validar com um talking head filmado real** (mundo como camada sobre o apresentador, com faixas protegidas nos trechos aprovados).
4. **Takes com âncoras relativas** (ancorados a beats ou palavras), para restaurar depois de ripple sem avisos.
5. **Grant por tipo de operação** (por exemplo, permitir só som dentro de uma faixa protegida).
6. **Reconstruir o desktop** com estas mudanças, depois que o usuário autorizar.

## 11. Revisão de som e leitura (mesmo dia)

Depois do feedback, as correções viraram sistema, não só ajustes do Short:

- mixagem medida, com a voz em primeiro lugar (`audio_balance`);
- nível automático por papel;
- kit moderno de efeitos;
- importador da Sonniss com a licença respeitada;
- QA de mixagem no MP4;
- tempo de leitura medido no render, com `hold`/`readTime` no kit.

Ver [AUDIO_MIX_AND_READABILITY.md](AUDIO_MIX_AND_READABILITY.md). No Short:

- voz −30 → −16 LUFS e nenhum efeito acima da voz;
- textos que sumiam em 0,4–0,8 s agora ficam 0,9–2,4 s;
- o tempo da narração não mudou.

## 12. Intenções verificáveis, loops com orçamento, sincronia e pedidos (16/11/2026)

Relatório completo e prova real: [CREATIVE_STUDIO_AUTONOMOUS_CREATIVE_DIRECTOR.md](../historico/CREATIVE_STUDIO_AUTONOMOUS_CREATIVE_DIRECTOR.md).

Novas ações de `creative_direction`:

- **`beat.intents`:** vocabulário aberto. Os tipos conhecidos têm obrigações checáveis (`intentChecks`), e `INTENT_TREATMENT_LOCK` acusa mapeamento intenção→tratamento.
- **`intents-suggest`:** intenções da estrutura da fala, por citação, sem tratamento; `save` grava como beats `idea`.
- **`language`:** linguagem visual (famílias, duração de plano, entropia, ritmo de inserts). Declarar callback, motif ou `persists` separa repetição intencional de monotonia.
- **`sync-report`:** imagem × início de frase, efeito sonoro × âncora, densidade e repetição de efeitos. Conta a saída de insert opaco e ignora cortes escondidos sob camada opaca.
- **`loop-start` / `loop-step` / `loop-close` / `loops` / `loop-get`:** iteração com hipótese, mudança, crítica, veredito, custo e orçamento. Descartar restaura a melhor versão.
- **Pedidos:**
  - `request-create` salva uma versão "antes do pedido" e um contexto rico.
  - O usuário pode `revise` (reabre com a instrução), `rejected` (restaura a versão de antes) ou `accepted` com `chosenTakeId` (aplica a versão escolhida).
  - O agente não decide por ele (`USER_DECISION_REQUIRED`).
