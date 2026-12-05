# PHANES · Excelência criativa, benchmark de qualidade e primeira experiência

Data: 2026-11-21. Escopo: fazer as capacidades existentes trabalharem juntas para transformar ideia + material num vídeo dirigido, com pouca intervenção manual, e provar melhoria com evidência real (não com mais ferramentas).

**Legenda de status:** **[I]** implementado · **[T]** testado por verificador automático · **[V]** demonstrado em vídeo real (render/export de produção com o agente MCP) · **[M]** avaliado por modelo (julgamento do agente com evidência; não é aprovação) · **[H]** validado por humano.

> Nada neste documento foi validado por humano. As amostras A/B estão prontas para isso (seção 16). Onde aparece "o agente julgou", é o modelo que editou julgando o próprio trabalho, com a evidência citada.

---

## 1. Estado inicial do PHANES

- Editor desktop (Tauri 2 + WebView2), editor legado em ES modules (`web/editor/js`), camada React (`frontend/` → `web/editor/app`) e o servidor MCP `creative-studio-mcp` (160 ferramentas).
- Blocos A–D já entregues: fala/overdub/Studio Sound (A), direção criativa e takes (B/C), produção autônoma `creative_production` com fases, plano hierárquico, decisões com evidência, orçamento, retomada e avaliação humana pela interface (D).
- A aba **Agente → Produção** mostrava fases, plano, decisões, referência, revisão e resultado. Não havia jornada visível nem forma de pedir ajuste em palavras, e não mostrava se o resultado cumpria o pedido.
- Não existia medida de qualidade de ponta a ponta: as provas anteriores eram por bloco, não "pedido → vídeo publicado".

## 2. Resumo da infraestrutura existente (reaproveitada, nada substituído)

| Peça | Papel nesta etapa |
|---|---|
| `creative_production` (autonomous-production.js) | estado da produção; ganhou contrato, fidelidade, refino, par às cegas |
| `creative_direction` (pedidos, takes, assess) | base do refino por linguagem natural; rejeitar agora volta à revisão exata |
| `range-protection` | mesma imposição de trechos protegidos passou a travar o escopo de pedidos locais |
| `speech_edit` (text-editing-service) | corte por fala; o ajuste ao silêncio passou a consultar o som medido |
| `creative_review packet` (perceptual-review) | o crítico passou a distinguir silêncio de fala não transcrita |
| `sound_design audit` | passou a respeitar a postura sonora do pedido/plano |
| `change-feed` + SSE | a aba Produção passou a se atualizar com escritas do MCP stdio (outro processo) |
| Timeline, Creative Engine, gateway de autonomia, sandbox | intocados no comportamento |

Nenhum editor, timeline, agente obrigatório ou motor novo. O contrato criativo é **derivado** (não é uma segunda fonte de verdade).

## 3. Materiais e briefings utilizados

Todo o trabalho em armazenamento isolado (`.qa/excellence/*`); nenhum projeto real foi tocado.

| Produção | Material | Pedido (palavras do usuário) |
|---|---|---|
| **A · gameplay** | gravação de jogo 1920×1080 com trilha e efeitos do próprio jogo | short vertical de ~20 s com as quedas engraçadas, "som do próprio jogo" |
| **B · tutorial** | gravação de tela real do PHANES (servidor QA local) + narração com erro e correção | tutorial de ~45 s de como aplicar uma LUT, para iniciante |
| **C · documentário** | narração de 84 s de "motorista do último ônibus" (com gagueira e retomada) + 9 planos Mixkit da cidade + trilha Mixkit | "curta de uns 40 segundos, tipo documentário, que dê vontade de assistir até o fim" |

Material em `.qa/excellence/material/`; passos do agente (JSON revisado por etapa) em `.qa/excellence/prod-*/steps/`; registro completo de cada chamada MCP em `prod-*/mcp-calls.jsonl`.

## 4. Baseline audiovisual (E1) — **[V] [M]**

Três produções completas por um agente MCP real (cliente stdio, mesmas ferramentas de qualquer modelo), antes de qualquer mudança de código.

| | A · gameplay | B · tutorial | C · documentário |
|---|---|---|---|
| Chamadas MCP | 50 (2 erros de contrato) | 37 | 55 |
| Tempo total | 417 s | 358 s | 649 s |
| Entrega | 21,4 s (alvo ~20) | 52,6 s (alvo ~45) | 42,4 s (alvo ~40) |
| QA técnico | passou | passou | passou (NO_SFX, clipping da fonte) |
| Edições manuais do usuário | 0 | 0 | 0 |
| Reparos do agente sobre falha da ferramenta | 3 (reframe, ordem de faixas, tipografia) | 2 (silêncio inicial, referência pendurada) | 1 grave (repor a melhor frase apagada pelo corte) |
| Amostras | bruto · 1ª edição · revisada (grupo a) | (grupo b) | (grupo c) |

Cada produção tem: brief, material, plano, decisões, primeiro render, problemas, mudanças, render refinado, métricas e log de intervenções (`.qa/excellence/prod-*/`).

## 5. Problemas encontrados

Lista completa com evidência em `.qa/excellence/baseline-findings.md` (A1–A10, B1–B8, C1–C8). Os mais graves:

- **C1/C2 (crítico):** o Whisper omitiu a retomada limpa "Às quatro e meia, a cidade inteira cabe no retrovisor" (62,8–68,3 s). O `speech_edit cut 46,2–62,75` com `snapToSilence` estendeu o corte até a próxima palavra **transcrita** e apagou 5,5 s de fala real. O corte removeu 25,8 s quando foram pedidos 16,6 s, sem nenhum aviso.
- **C3:** um "filler" de 7,8 s proposto em cima da mesma frase; a gagueira real não virou candidata.
- **C4:** o packet acusou `LONG_SPEECH_GAP` exatamente onde está a fala reposta.
- **A5/B6/C5:** o QA usou alvo de 600 s nos três (pedidos de 20, 45 e 40 s); audit/QA exigiram SFX contra o plano ("sem efeitos") e contra "som do próprio jogo".
- **A4:** `audio_balance` tratou o áudio do jogo como voz (+3,3 dB antes do limitador).
- **A8/C8:** `compare` devolve números, não diz qual versão ficou melhor.
- **C6:** neon que pisca invisível na folha semântica (3 quadros por cena).
- **B1/B2:** termos de UI mal transcritos; folha de cenas de tela ilegível.

## 6. Classificação dos gargalos

| Classe | Gargalo | Evidência | Tratado aqui? |
|---|---|---|---|
| **T2 · crítico e corte confiam no texto, não no som** | corte apaga fala não transcrita; crítico acusa lacuna falsa; candidato engole a frase | C1–C4 | **Sim — correção sistêmica + re-execução (seção 13)** |
| **T1 · intenção espalhada e ignorada** | alvo de duração e postura sonora não chegam a QA/audit | A3, A5, B6, C5 | **Sim — contrato derivado** |
| **T3 · ninguém pergunta "entregou o pedido?"** | entrega sem checagem contra o pedido | A5, B6, C5 | **Sim — fidelidade antes de entregar** |
| Percepção visual fina | piscar, texto de UI, quedas no gameplay | A1, B2, C6 | Não (limitação, seção 17) |
| Áudio do material | balanço trata jogo como voz | A4 | Não (seção 17) |
| Veredito comparativo | compare sem "qual é melhor" | A8, C8 | Parcial: critério humano às cegas (seção 16); o modelo continua sem veredito automático |
| Contrato de ferramentas | `at` vs `time`, fade em props.audio | A9 | Não |

O gargalo escolhido para E7 é **T2**: foi o único que destruiu conteúdo (a melhor frase do vídeo) sem aviso e enganou o crítico.

## 7. Melhorias implementadas

### 7.1 Corte e crítico ouvem o som — **[I] [T] [V]**
`src/core/speech/text-editing-service.js`, `src/core/review/perceptual-review.js`
- `acousticQuiet()` lê os silêncios medidos (media intelligence, tempo da fonte via `compositor.sourceTime`). O ajuste ao silêncio só estende uma borda **enquanto o áudio medido estiver silencioso**. Ele para 0,1 s antes do primeiro som: na prova C, o ataque da sílaba começa a −45 dB em 62,91 s, e o detector só marca o som em 62,96 s.
- Toda extensão ≥ 0,3 s volta em `adjustments` + `warnings` (no `dryRun` e no aplicado).
- O documento de fala devolve `untranscribed[]` (lacunas com som medido). Candidatos de remoção que cobrem essas lacunas viram `recommend: keep`, com a nota "fora da transcrição". Pausas com razão acústica < 0,6 ganham `possibleSpeech`.
- O packet troca `LONG_SPEECH_GAP` por `UNTRANSCRIBED_SPEECH` (medida, info) quando ≥ 40% da lacuna tem som.

### 7.2 Contrato de intenção criativa (E2) — **[I] [T]**
`src/core/direction/creative-contract.js` (novo, derivado):
- Separa **restrições duras**, **preferências**, **intenções abertas**, **decisões aprovadas** e **critérios de satisfação**.
- Fontes: o pedido (`goal.instruction`), as preferências, o plano (`soundIdentity`) e o que o usuário aprovou.
- Postura sonora lida do texto ("sem efeitos", "sem música", "som do próprio jogo"). Faixa de duração de plano lida de "planos de 3–6 s".
- Um item duro registrado pelo agente precisa de `quote` presente nas palavras do usuário (`HARD_NEEDS_USER_WORDS`).
- `start` grava `targetDurationSeconds` no projeto: o QA deixa de usar 600 s.
- `sound_design audit` segue a postura: sem SFX pedido → `NO_SFX` vira info; trilha presente contra "sem música" → `CONTRACT_MUSIC_PRESENT`.

### 7.3 Fidelidade ao pedido antes de entregar (E2/T3) — **[I] [T]**
- `creative_production action=fidelity` → `pass | attention | fail`, com checks (duração, plano, mídia exigida, legendas, formato, som, texto, decisões aprovadas) e `notMeasured` declarado.
- `deliver final` falha com `BRIEF_FIDELITY_FAILED` quando uma restrição dura é violada, salvo `final:false` ou `acceptFidelityGap` com explicação. Avisos viram limitações da entrega.
- Decisão aprovada cujo clipe **o próprio usuário** removeu à mão é aviso, não violação. Isso respeita a edição manual, e o verificador de produção pegou esse caso.

### 7.4 Refino por linguagem natural (E5) — **[I] [T] [V]**
`src/core/direction/refinement.js` (novo, camada fina sobre os pedidos de direção):
- **Localiza** o trecho em ordem: seleção, frase citada, "de X a Y s", tempo, sequência do plano, "vídeo todo", começo/meio/final, cursor. O método e a confiança são declarados. Sem pista, pergunta "Em que parte?".
- **Intenção:** manter, mais ágil, mais calmo, som, imagem, remover, ênfase. Nenhum parâmetro técnico é inventado.
- **"Não mexa"** cria um trecho protegido. Um ajuste **local** trava o agente fora do trecho (`OUT_OF_REQUEST_SCOPE`, a mesma imposição de `range-protection`; o ripple depois do trecho é permitido).
- **Antes** renderizado em segundo plano. **Depois** é a take do agente com observação do mesmo intervalo.
- **Aceitar / Desfazer / Outra versão / Cancelar** são só do usuário. **Desfazer volta exatamente à revisão anterior** quando não houve edição manual no meio (senão restaura a take).
- MCP: `creative_production action=refine` (o agente precisa repassar `userInstruction`, as palavras do usuário) e `refinements`.

### 7.5 Benchmark humano às cegas (E6) — **[I] [T]**
- `blind-pair` (só pela interface) sorteia primeira edição × revisada como A/B (`crypto.randomInt`); a pessoa nunca vê qual é qual.
- `human-review` com `pairId` grava notas 1–5 por versão nos critérios E6, mais preferência, principal problema, principal qualidade, trecho a corrigir, "publicaria?" e trabalho manual.
- O relatório revela médias por versão real e preferência. Um modelo não consegue registrar (`HUMAN_ONLY`).

### 7.6 Produção se atualiza ao vivo — **[I] [V]**
- `change-feed` observa `production-runs/` e `direction/requests.json` (escritas do MCP stdio).
- Correção de um defeito anterior: o subtipo (`kind: 'production'`) sobrescrevia o nome do evento SSE, então o cliente, que escuta `creative`, nunca recebia. Agora o canal fica em `channel`.

## 8. Integrações MCP

- `creative_production`: novas ações `contract`, `fidelity`, `refine`, `refinements`, `blind-pair`; `human-review` com campos E6. Esquema em `src/mcp/schemas/autonomy.js`, casos em `src/mcp/tools/autonomy.js`.
- `speech_edit cut/remove-pauses`: devolvem `adjustments`/`warnings`; o `document` devolve `untranscribed`.
- `creative_review packet`: flag `UNTRANSCRIBED_SPEECH`.
- `sound_design audit`: devolve `contract` (postura) e respeita-a.
- Guia do agente (`TIER_S_GUIDE` §11): três tópicos novos (contrato/fidelidade, refino, fala fora da transcrição). `SERVER_INSTRUCTIONS` inalterado (4449 < 4500 caracteres).
- Servidor: `GET /api/production/sample?obs=<id>` serve o vídeo de uma observação (antes/depois).
- **[V]** Todas as chamadas das provas passaram pelo cliente MCP stdio real (`scripts/tools/autodirector-proof.js`).

## 9. Alterações de interface

Na aba existente **Agente → Produção** (`web/editor/js/production-run.js`, `editor.css`), com identidade Phanes preservada:
- **Jornada Conceber → Produzir → Refinar** derivada do estado real: etapas feitas, decisões aplicadas, entrega, pedidos abertos. Sem porcentagem estimada. Mostra a última atividade real do agente ("agora" só se houve atividade nos últimos 5 min). O detalhe das 19 etapas fica recolhido.
- **Cartão Refinar:** campo de texto e "Pedir ajuste". Um chip mostra o trecho padrão (seleção ou cursor) e acompanha o cursor sem redesenhar o painel. Cada pedido mostra estado, trecho clicável, intenção, "só este trecho", como foi localizado, resposta do agente, **Antes/Depois** em vídeo e as ações: Aceitar / Desfazer / Outra versão, Responder (quando o agente pergunta) ou Cancelar. "Não mexa" aparece como **protegido**.
- **Revisão → "Fiel ao pedido?"** com cada critério (ok / atenção / fora do pedido / não medido) e marca de restrição.
- **Resultado → "Comparar às cegas"** (modal A/B com os 7 critérios E6). O histórico mostra a preferência por versão real.
- **Primeiros passos:** quarto passo, **Vídeo**. Antes, o assistente terminava na configuração do MCP sem dizer o que fazer depois. Agora mostra a jornada, um pedido de exemplo para copiar e onde acompanhar.
- **[V]** Validado na build desktop isolada (`build-runtime/Phanes.exe`, appdata/WebView2 em `.qa/excellence/ui-iso`) via CDP com cliques e digitação reais. Capturas em `.qa/excellence/ui-iso/*.png`.

## 10. Evoluções de direção artística

- A direção artística continua do modelo (decisões com objetivo narrativo, evidência e técnica). O que mudou é a **base sobre a qual ela decide**:
  - a postura sonora do pedido/plano vale para audit e fidelidade (o documentário "voz na frente, sem efeitos" não é mais empurrado para SFX);
  - a duração alvo vale para o QA;
  - a faixa de duração de plano ("planos de 3–6 s"), quando dita, vira critério medido.
- **[M]** Na produção C, as decisões de ordem da noite, dissolves e planos verticais por preenchimento foram do agente, com evidência das folhas de cena.
- Não foi criado sistema de templates nem estética padrão.

## 11. Evoluções de revisão multimodal (crítico)

- **O que o crítico agora distingue:** silêncio × fala não transcrita, com o som medido como árbitro (e não o texto).
- **O que ele declara não julgar** (`notMeasured`/`notJudged`): se a peça cumpre o objetivo narrativo, qualidade visual e sonora, aprovação humana. A fidelidade mede só o mensurável.
- **Manter / Ajustar / Reconstruir:** mantido (assess). Validar comparando versões: o "antes/depois" de cada pedido usa o mesmo intervalo renderizado. **Desfazer** devolve a versão anterior quando o usuário não vê melhoria.
- **Limite:** `compare` ainda não dá veredito "qual é melhor" (A8/C8). Esse veredito ficou com o humano às cegas.

## 12. Evoluções de refinamento por feedback

Demonstrado de ponta a ponta na build desktop isolada, sobre uma cópia da produção C **[V]**:
1. O usuário digita "de 10 a 16 s está lenta, quero mais ágil". Localizado "pelos tempos" (10–16 s, confiança alta), escopo local, cursor movido, "antes" renderizado (9 s, 8,5–17,5).
2. O agente (MCP real) tenta mudar o amanhecer em 29 s → **recusado** `OUT_OF_REQUEST_SCOPE`.
3. Dentro do trecho, troca 2 planos longos (4,5 e 3,2 s) por 4 de 1,5–2,4 s. Salva a take com observação e marca "proposto". O painel mostra **Antes/Depois**.
4. O usuário clica **Desfazer** → timeline volta exatamente aos clipes anteriores (rev 11 = conteúdo da rev 9), inclusive no editor aberto.
5. "não mexa no final, o pôr do sol está perfeito" → final 34,8–42,44 s **protegido**. Uma troca do agente no pôr do sol foi **recusada** (`PROTECTED_RANGE`).
6. "o começo está devagar" → localizado "começo" (0–8,9 s). O agente pergunta (needs-user) e o painel atualiza **sozinho** (evento ao vivo). O usuário responde pelo botão **Responder**, e o pedido volta a "aguardando agente".

## 13. Comparação antes/depois (E7) — mesmo pedido, mesmo material, mesmas decisões do agente

Re-execução da produção C em workspace limpo (`.qa/excellence/prod-c2`), com o mesmo material, o mesmo pedido e a mesma transcrição (idêntica byte a byte: o Whisper omite a retomada outra vez), as mesmas cenas e as **mesmas chamadas de corte do agente** (`speech_edit cut 46,2–62,75` com `snapToSilence`). A montagem visual é a mesma da linha de base; os ajustes visuais finais (letreiro aceso, um só amanhecer) foram copiados da linha de base e não redescobertos, porque o que se mede aqui é fala, crítico e contrato. **[V]**

| Medida | Linha de base (prod-c) | Re-execução (prod-c2) |
|---|---|---|
| Corte pedido → aplicado | 46,2–62,75 → **42,44–68,28** | 46,2–62,75 → **42,60–62,84** |
| Removido / aviso | 25,8 s, **sem aviso** | 20,2 s, **aviso**: "+3,69 s só por áudio silencioso medido" |
| Retomada "Às quatro e meia, a cidade inteira cabe no retrovisor" | **apagada** | **preservada**; o documento a lista em `untranscribed` (fonte 62,84–68,34, som 82%) |
| Borda do corte × início da fala (fonte) | — | corte em 62,84 s; ataque da sílaba em 62,91 s (−45 dB), limiar em 62,96 s |
| Reparo manual do agente | 2 operações (`shiftClips` +6 s e reinserir a frase pela fonte) | **0** |
| Voz depois dos cortes | 36,44 s (faltando a frase) → 42,44 s após o reparo | **42,16 s** direto |
| Packet do crítico na retomada | `LONG_SPEECH_GAP` falso em 3 de 4 packets | `UNTRANSCRIBED_SPEECH` (medida) em 2 de 2; **nenhuma lacuna falsa** |
| `sound_design audit` / QA para "voz na frente, sem efeitos" | `NO_SFX` **warning** nos dois | `NO_SFX` **info** (postura do plano respeitada) |
| Alvo de duração no QA | **600 s** | **40 s** |
| Fidelidade ao pedido antes de entregar | não existia | `pass`: duração 42,16 s para ~40 s (±6 s), planos mediana 3,5 s, 16:9, postura sonora |
| QA técnico final | passou | passou (após corrigir uma sobreposição c7/c8 que **eu** criei ao alinhar os planos; o QA a acusou como erro) |
| Chamadas MCP do agente | 55 (0 erros) | 55 (1 erro: chamei uma ferramenta inexistente) |

Lidos com honestidade:
- O ganho é a **ausência de dano e de alarme falso** no gargalo escolhido, sem intervenção, e não "um vídeo mais bonito". A qualidade percebida só pode ser afirmada pela avaliação humana às cegas (seção 16).
- O ajuste ao silêncio ainda estende o começo do corte em 3,69 s (42,60 em vez de 46,2). Isso acontece por silêncio medido e vem com aviso; o agente pode usar `dryRun` ou `snapToSilence:false`.
- O tempo total da re-execução (893 s contra 649 s) **não é comparável**: inclui dois exports, um erro de referência meu ao montar a etapa e a correção da sobreposição.
- Uma primeira entrega da re-execução saiu antes do QA, por ordem errada nas etapas que montei. Ela fica no histórico; a entrega válida é a última, com o relatório de QA anexado.

## 14. Exemplos concretos de decisões criativas

- **C · fala:** "cortar a gagueira e frases sem imagem correspondente ('a rua quieta', 'o rio': não há rua vazia nem rio no material); manter a retomada limpa do retrovisor". Evidência: documento de fala (razão acústica 0,33 numa lacuna sem palavras).
- **C · imagem:** a noite avança (avenida → letreiros → gente → torres → aérea → amanhecer). Dissolves só nas mudanças de bloco. Planos verticais por preenchimento ("fundo desfocado lembraria vídeo de celular").
- **C · revisão:** o neon do HOTEL piscava; um storyboard a 0,5 s mostrou aceso em 2,6–4,1 s → entrada em 1,2 s, para acender junto de "sobram os letreiros".
- **A · gameplay:** quedas achadas por picos de áudio + storyboards densos. Payoff 'FASE CONCLUÍDA' reenquadrado à mão após o preenchimento central cortá-lo.
- **B · tutorial:** cortar o erro e corrigir o "O certo é…" que ficou apontando para nada. Zoom nos controles da LUT.

## 15. Medições técnicas

Medições do sistema, não julgamento:

| | A | B | C | C2 (re-execução) |
|---|---|---|---|---|
| Duração entregue / pedida | 21,4 / ~20 s | 52,6 / ~45 s | 42,44 / ~40 s | 42,16 / ~40 s |
| QA técnico | passou | passou | passou | passou |
| Alvo usado pelo QA | 600 s | 600 s | 600 s | **40 s** |
| Avisos relevantes de QA | — | UNPLANNED_SILENCE | NO_SFX (warning), clipping da fonte, VOICE_PEAK_LIMITED | NO_SFX (info), clipping da fonte, VOICE_PEAK_LIMITED |
| Chamadas MCP / erros | 50 / 2 | 37 / 0 | 55 / 0 | 55 / 1 |
| Edições manuais do usuário | 0 | 0 | 0 | 0 |

Medições acústicas da prova C, na narração-fonte (RMS em janelas de 40 ms):
- 62,40–62,88 s: −62 a −64 dB (silêncio);
- 62,91 s: −45 dB (ataque);
- 62,95 s: −20 dB.

Na entrega da C2, o trecho da retomada (23,6–29,2 s) tem volume médio de −17,2 dB, com a trilha baixa por baixo.

Refino na build desktop: o "antes" e o "depois" renderizados têm 9,0 s cada, no mesmo intervalo (8,5–17,5 s). Desfazer restaurou a lista exata de clipes (rev 11 = conteúdo da rev 9).

## 16. Avaliações humanas, quando realizadas

**Nenhuma avaliação humana foi realizada.** Não há nota humana inventada nem opinião do agente contada como aprovação.

Pronto para avaliação (abrir o projeto da prova na build isolada → Agente → Produção → Resultado → **Comparar às cegas**):

| Grupo | Bruto | Primeira edição | Revisada |
|---|---|---|---|
| a (gameplay) | smp-8867a127d12f (17 s) | smp-5af881e1da39 (21,4 s) | smp-04c0553bb116 (21,4 s) |
| b (tutorial) | smp-d7e2e5ed101c (40 s) | smp-97b451ab1273 (50,0 s) | smp-648bb4e5f498 (52,6 s) |
| c (documentário) | smp-e3749c1bb5d9 | smp-7380e9b62fa5 (42,4 s) | smp-a9e2f45b9151 (42,4 s) |
| c2 (re-execução, `prod-c2`) | — | smp-61cda31d2638 (42,2 s) | smp-2b6de335e0ba (42,2 s) |

Comparação útil para E7: a revisada da **c** (com a frase reposta à mão) contra a revisada da **c2** (frase preservada pelo sistema). As duas estão em projetos diferentes; para comparar às cegas, ouça as duas sem saber de qual prova veio cada uma.

Critérios (1–5, por versão): fidelidade ao pedido, narrativa, qualidade visual, movimento, áudio, originalidade, satisfação geral. Também: preferência, principal problema, principal qualidade, trecho a corrigir, publicaria?, trabalho manual. O relatório (`creative_production report → benchmark`) revela as médias por versão real só depois das notas.

## 17. Limitações restantes

- **Sem validação humana.** Qualquer afirmação de qualidade aqui é medição ou julgamento do modelo.
- O Whisper continua omitindo/errando fala (C1, B1). Agora isso é **detectado e protegido**, não corrigido: a frase fora da transcrição não vira texto editável.
- A extensão do corte depende do detector de silêncio da análise de mídia. Sem esse dado, o comportamento antigo (até a palavra) continua, com aviso só quando crescer ≥ 0,3 s.
- `audio_balance` ainda trata áudio de jogo como voz (A4) e usa preset por gênero, não por formato.
- Percepção visual fina continua fraca: piscar de luz (C6), texto de UI em gravação de tela (B2), momentos de gameplay (A1). O agente compensou com storyboards densos.
- `compare` não dá veredito; o crítico não julga estética.
- O refino local trava o agente fora do trecho só enquanto o pedido está aberto, e a trava considera clipes **inteiramente** fora (um clipe que atravessa a borda pode ser alterado).
- A atualização ao vivo depende de `fs.watch` (Windows/NTFS ok; rede/volumes remotos podem não notificar). O painel recarrega ao reabrir.
- A re-execução E7 refaz só a produção C. A e B não foram re-executadas depois das mudanças: a postura sonora e o alvo de duração valem para elas por construção e estão cobertos por teste, não por vídeo.
- Durante a validação da UI, uma cópia de workspace manteve caminhos absolutos da prova C, e as primeiras ações de refino gravaram na prova C original. O projeto C foi restaurado ao estado anterior aos testes (troca da pasta do projeto pela cópia intacta) e o histórico dos testes ficou na cópia `ui-iso`.

## 18. Próximas prioridades

1. **Avaliação humana às cegas** dos grupos a/b/c (seção 16): é o que falta para afirmar qualidade.
2. Veredito comparativo do crítico (A8/C8): explicar *por que* B é melhor que A com evidência de quadro e som, mantendo o humano como árbitro.
3. Percepção temporal densa sob demanda (piscar, payoff de gameplay, texto de UI legível por recorte) no lugar de 3 quadros por cena.
4. `audio_balance` por papel do áudio (voz × som do material × trilha) e por formato.
5. Transcrição com vocabulário do projeto (termos de UI) e reconhecimento de retomadas.
6. Re-executar A e B com o contrato ativo e medir.

## 19. Arquivos modificados

Novos:
- `src/core/direction/creative-contract.js`: contrato derivado + fidelidade
- `src/core/direction/refinement.js`: refino em linguagem natural
- `scripts/verify/verify-creative-excellence.js`: 7 verificações; `npm run excellence:verify`
- `docs/historico/PHANES_CREATIVE_EXCELLENCE.md`

Alterados:
- `src/core/speech/text-editing-service.js`: corte ouve o som, folga antes da voz, `untranscribed`, candidatos protegidos
- `src/core/review/perceptual-review.js`: `UNTRANSCRIBED_SPEECH`
- `src/core/production/autonomous-production.js`: contrato, fidelidade no deliver/status/report, refine, refinements, blind-pair, human-review E6
- `src/core/direction/creative-direction.js`: escopo/locator no pedido, `patchRequest`, rejeitar volta à revisão exata
- `src/core/timeline/range-protection.js` e `src/core/timeline/timeline-engine.js`: escopo de pedido local como trava virtual
- `src/core/audio/sound-design-service.js`: audit segue a postura do contrato
- `src/core/project/change-feed.js` e `server.js`: watcher de produção/pedidos, canal SSE correto, rota `/api/production/sample?obs=`
- `src/mcp/schemas/autonomy.js`, `src/mcp/tools/autonomy.js`, `src/mcp/guide.js`
- `web/editor/js/production-run.js`, `web/editor/js/shell.js`, `web/editor/editor.css`
- `package.json`: check + `excellence:verify`
- `.claude/launch.json`: servidor QA da gravação do tutorial (porta 4211)

Mudanças de outra sessão presentes na árvore, não feitas aqui: `.ghost` → `.tl-ghost` em `web/editor/js/timeline.js`/`editor.css`.

## 20. Verificações executadas

Rodadas finais, depois de todas as mudanças. Logs em `.qa/excellence/regress/`.

| Verificação | Resultado |
|---|---|
| `npm run check` (sintaxe de todos os módulos + verificadores rápidos do pacote) | exit 0 |
| `npm run excellence:verify` (novo) | 7/7: fala fora da transcrição; packet `UNTRANSCRIBED_SPEECH`; contrato derivado; portão de fidelidade + audit pela postura; localização/intenção do refino; "não mexa" + trava de escopo + desfazer exato; benchmark às cegas só pela interface |
| `verify-autonomous-production` (Bloco D) | 15/15 (pegou e ajudou a corrigir o caso "decisão aprovada removida pelo próprio usuário") |
| `verify-creative-direction` | 7/7 |
| `verify-block-a-speech` (fala, overdub, export) | 49 PASS, 0 FAIL |
| `verify-transcript-edit` | 10/10 |
| Produções reais pelo MCP | A, B, C (linha de base) e C2 (re-execução), todas exportadas e com QA |
| Build desktop isolada (CDP, cliques/digitação reais) | primeiros passos (4 etapas numa linha), jornada, pedido por palavras, antes/depois, Desfazer, "não mexa", Responder, atualização ao vivo vinda do MCP, modal às cegas (sem registrar nota) |

Não executado de propósito: `npm run desktop:verify` completo (mexe na instalação real do usuário) e as suítes pesadas fora do escopo.
