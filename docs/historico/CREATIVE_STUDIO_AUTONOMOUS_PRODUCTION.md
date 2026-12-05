# Phanes — Bloco D: produção autônoma, Reference-to-Edit e revisão perceptiva

Data: 2026-11-20. Modelo usado nas provas: `claude-opus-5-5`, conectado por MCP (stdio). O cliente das provas é `scripts/tools/autodirector-proof.js`.

**Legenda de status**

| Status | Significado |
|---|---|
| **Implementado** | O código existe. |
| **Testado** | Executado por `npm run production:verify` ou por uma regressão. |
| **Demonstrado** | Resultado observado em material audiovisual real, em uma das provas A, B ou C. |
| **Validado por humano** | Nenhum item. Ninguém avaliou os resultados. Todas as entregas estão marcadas **"não validado por humano"**. |

Passar nos testes técnicos não significa qualidade profissional, e este documento não afirma isso.

---

## 1. Estado real encontrado antes da implementação

Já existiam:

- **Timeline canônica revisionada** (`timeline-engine`).
- **Gateway MCP** com escopos, agent-context e sandbox.
- **Creative Engine**: composições autorais com revisão por render.
- **`creative_direction`**: beats ancorados por citação, `assess` (keep/adjust/rebuild com causas), takes, comparação e loops de revisão.
- **`creative_review observe`**: tiras e medições de imagem.
- **`creative_reference`** (Bloco C): direção a partir de referência, sem blueprint persistente.
- **Edição e direção:**
  - `editorial_director` (rough-cut, retakes);
  - `speech_edit` (Bloco A: palavras com ID estável, corte por citação);
  - `media_semantics` (observado × hipótese por cena);
  - `visual_pipeline` (câmera, audição de direção).
- **Som e exportação:**
  - biblioteca de sons local, `audio_balance` e `qa_analyze_export`;
  - `editorial_preferences`, definidas só pelo usuário.
- **Interface:** painel Agente com Resumo, Plano, Atividade, Revisão e Vídeos, e um diretor autônomo anterior (`verify-autonomous-director`).

O que faltava:

- estado de uma produção inteira;
- autonomia e orçamento aplicados no gateway;
- decisões com evidência ligadas à execução e à revisão;
- retomada da produção;
- entrega verificada;
- amostras para avaliação humana;
- blueprint de referência editável;
- evidência sonora na revisão;
- uma aba de produção na interface.

## 2. Arquitetura utilizada

Não há um novo motor nem um sistema de agentes obrigatório. O agente externo decide; o Phanes guarda o estado, limita e mede.

```
Agente MCP ──► executeMcpTool ──► prod().guard()  (autonomia, orçamento, idempotência, captura bloqueada)
                     │                  │
                     ▼                  ▼
              ferramentas existentes   autonomous-production.js (estado por projeto:
              (timeline, speech_edit,  analysis/production-runs/<run>.json + .meter.json)
               visual_pipeline, …)          ▲
                     │                      │ prod().after(): mede família/tempo, registra QA por job
                     ▼                      │
              timeline canônica ◄───────────┘  (nunca substituída; decisões apontam para clipes)
```

- **`src/core/production/autonomous-production.js`** (novo): run, plano hierárquico, decisões, fases, medidor, conformidade com preferências, retomada, entrega, amostras, revisão humana, métricas e relatório.
- **`src/core/direction/reference-blueprint.js`** (novo): medição de linguagem, blueprint, adaptação, remoção da influência e comparação.
- **`src/mcp/tools/autonomy.js` e `src/mcp/schemas/autonomy.js`** (novos): uma ferramenta, `creative_production`. As ações de blueprint entram no `creative_reference` que já existia. Isso evita multiplicar ferramentas MCP.
- **`src/core/review/perceptual-review.js`**: `packet` com o render real em MP4 e WAV, a evidência sonora, o contexto editorial e os limites da evidência.
- **`web/editor/js/production-run.js`** (novo): a aba Produção dentro do painel Agente, que já existia.

## 3. Capacidades reaproveitadas

| Capacidade reaproveitada | Uso no Bloco D |
|---|---|
| `timeline_apply_operations` | Toda mutação passa por ele; idempotência por `idempotencyKey`. |
| `speech_edit cut` (por citação) e `media_get_transcript_range` | Corte pela fala. |
| `media_semantics` pending/record | Leitura de cenas. |
| `creative_direction` assess, take-save, take-compare | Revisão, versões e comparação. |
| `render_frame`, `render_export` | Imagens para revisão e o arquivo final. |
| `qa_analyze_export` | QA técnico, anexado à entrega pelo gateway. |
| `audio_balance` | Mixagem com ducking híbrido. |
| `editorial_preferences` | Lidas na conformidade; só o usuário as define. |
| Rota de mídia com Range | Amostras servidas por `streamFileWithRange`. |
| Kit `.pn-*`, `moreButton`, `configureModal` | Interface. |

## 4. Alterações implementadas

| Área | Arquivos |
|---|---|
| Núcleo | `autonomous-production.js` (novo), `reference-blueprint.js` (novo), `perceptual-review.js`, `creative-direction.js`, `reference-direction.js`, `timeline-ops-ext.js` |
| MCP | `tools/autonomy.js`, `schemas/autonomy.js`, `tools/index.js` (guard/after), `tools/creative.js`, `schemas/creative.js`, `schemas/index.js`, `security.js`, `guide.js` (TIER_S_GUIDE §11) |
| Servidor | `server.js`: `GET /api/production/sample` (só amostras registradas do run; projectId validado) |
| Interface | `production-run.js`, `intelligence.js` (aba Produção), `realtime.js` (SSE `creative` repassa `kind`/`runId`), `editor.css` (`.prod-*` com tokens) |
| Verificação | `scripts/verify/verify-autonomous-production.js`, `npm run production:verify`; `package.json` (`node --check` dos novos arquivos) |

O `SERVER_INSTRUCTIONS` estava acima do limite antes deste bloco; foi reduzido para 4449 caracteres (limite 4500). O passo a passo novo fica no `TIER_S_GUIDE`.

## 5. Orquestração do agente — Implementado · Testado · Demonstrado

Uma produção (`creative_production start`) registra:

- o pedido, com instrução, duração, formato e público;
- a autonomia escolhida;
- o orçamento: chamadas, ciclos de revisão, segundos de render, exports e minutos;
- o modelo;
- uma chave de idempotência.

Os quatro níveis de autonomia são aplicados no gateway, em toda chamada MCP do projeto:

| Nível | O agente pode | O agente não pode |
|---|---|---|
| propose | Ler, analisar, planejar e decidir. | Mudar a timeline ou renderizar vídeo. |
| first-cut | Fazer cortes, ordem, B-roll e áudio básico, com prévias. | Fazer tratamento visual ou sonoro autoral (`AUTONOMY_LIMIT`). |
| direct-review | Fazer tratamento visual e sonoro e revisar. | Exportar. |
| produce-export | Exportar. Exige `userApproval` com a frase do usuário. | — |

Regras que valem em todos os níveis:

- **Captura de tela e microfone:** sempre bloqueada para automações.
- **Quem muda os limites:** o agente só reduz autonomia e orçamento; aumentar é decisão do usuário, pela interface.
- **Idempotência:** qualquer chamada pode levar `idempotencyKey`. Repetir a chamada devolve o resultado guardado. Uma chave reusada com argumentos diferentes falha.
- **Tratamento visual em operações em lote:** a classificação inspeciona cada operação de `timeline_apply_operations`, porque o tratamento visual não pode passar escondido num lote de corte. Contam como visuais `setCamera`, `setEffects`, `setColor`, `addText`, máscaras, transições, keyframes que não sejam de volume, e `setClip`/`addClip` com campos visuais.
- **Proteções e edições manuais:** edições manuais do usuário aparecem na retomada e não são desfeitas. Uma decisão aprovada pelo usuário não é substituída pelo agente. O desfazer é o da timeline.

**Prova A.** O usuário iniciou a produção pela interface em first-cut. O agente tentou o fundo desfocado e recebeu `AUTONOMY_LIMIT`. O usuário subiu a autonomia para direct-review em Autonomia e orçamento, e a mesma operação passou.

## 6. Planejamento audiovisual — Implementado · Testado · Demonstrado

O planejamento é hierárquico:

- **Vídeo** (`plan level=video`): objetivo, público, narrativa, linguagem, ritmo, continuidade, identidade sonora e visual, duração e justificativa.
- **Sequência** (`level=sequence`): função de cada bloco, ancorada por citação ou por tempo.
- **Cena:** beats do `creative_direction` com `sequenceId`.
- **Detalhe:** keyframes e sincronia, na timeline.

Cada decisão (`decide`) guarda:

- objetivo narrativo;
- evidências tipadas (transcrição, quadro, semântica, observação, áudio, referência, usuário, medida, take);
- intenção visual;
- técnica e capacidades;
- justificativa e alternativas com o motivo de descarte;
- relação com a fala;
- resultado esperado e restrições.

Os estados de execução são `planned`, `in-progress`, `applied` e `superseded`. A revisão de cada decisão é derivada das avaliações.

**Demonstrado:**

| Prova | Decisões | Exemplo de decisão de detalhe |
|---|---|---|
| A | 4 | — |
| B | 13 | — |
| C | 9, incluindo uma de detalhe | Automação de volume em "mas não dorme", motivada por `EXPORT_MIX_SPIKE` (+5,5 dB medido). |

**Limitação.** Uma sequência ancorada só por `startQuote` falha (`INVALID_SEQUENCE`), e uma citação procurada com a timeline vazia dá `QUOTE_NOT_FOUND`. A ordem correta é cortar primeiro e ancorar depois, ou ancorar por tempo.

## 7. Semântica e seleção de cenas — Implementado · Demonstrado

O inventário (`inventory`) lista as lacunas de cada mídia e a ferramenta que fecha cada uma: transcrição, cenas e semântica, com a cobertura "n/total". Esta leitura de cobertura era um bug encontrado na prova B, e foi corrigida.

As seleções nas provas vieram da leitura dos quadros:

- **Prova A:**
  - "Veja o app" foi cortado porque nenhum quadro mostra o app.
  - "São três passos" foi cortado porque os passos não existem no material.
- **Prova C:**
  - o plano 40634 mostra o sol tocando o horizonte em 18,8 s; o salto de tempo foi feito no mesmo quadro;
  - não há plano de alguém limpando, então o carro segura a frase, em vez de forçar uma imagem falsa.

## 8. Aplicação de direção artística — Implementado · Demonstrado

As três provas usam linguagens distintas:

| Prova | Linguagem |
|---|---|
| **A — apresentador, contido** | Nenhum tratamento em A. A tomada B é vertical (1080×1920): fundo do próprio clipe ampliado sobre a faixa de ambiente, desfocado e escurecido, numa faixa de fundo abaixo da v1. |
| **B — software, explicativo** | Câmera virtual com caminho contínuo, cartões recortados do painel real, lista de etapas em faixas próprias, inserto limpo e trilha `bed-calm`. |
| **C — documentário, observacional** | Planos fixos, salto de tempo no mesmo enquadramento, plano vertical de arquitetura recortado em cover sobre as janelas, a hora em Consolas 36 px (18:20, 19:45, 00:40), "Valley Sunset" com ducking e fade para preto. |

O mesmo problema (um plano vertical num 16:9) recebeu soluções diferentes:

- **Com pessoa:** manter a pessoa inteira e trocar o rosto ampliado do fundo pelo ambiente.
- **Sem pessoa:** usar cover sobre a região que a frase cita.

Essa regra está no guia; não há um template.

## 9. Integração com os Blocos A, B e C — Implementado · Demonstrado

- **Bloco A:** `speech_edit cut` por citação com ripple e ajuste ao silêncio. Na prova C, três trechos da narração foram removidos e os respiros foram refeitos.
- **Bloco B:** `media_semantics` e `editorial_preferences`. As preferências só o usuário define: na prova A, o agente recebeu `USER_INSTRUCTION_REQUIRED` e o usuário definiu "sem legendas, contido". A conformidade aparece no status.
- **Bloco C:**
  - `creative_direction` (assess, takes, comparação);
  - `visual_pipeline camera-apply`, na prova B;
  - `creative_reference`, estendido com blueprint;
  - a revisão por render.
- A transcrição nunca cria legendas. Em nenhuma prova houve legenda; a conformidade acusa `PREFERENCE_CAPTIONS_VIOLATED`, como mostra o teste.

## 10. Análise de referências — Implementado · Testado · Demonstrado

`creative_reference blueprint-measure` mede sem opinião:

- planos e cortes por minuto, por janela e na abertura;
- duração dos planos;
- movimento dentro do plano;
- luma, contraste, saturação, temperatura e famílias de cor em grade grossa;
- densidade visual;
- LUFS, faixa dinâmica e silêncios;
- ataques sonoros, pulso musical e cortes na batida;
- fala.

O resultado inclui uma folha com um quadro por plano.

**Direitos.** Só mídia já importada no projeto, com a autorização declarada: own, licensed, permission, public-domain ou study-only. Não há download de plataformas.

**Demonstrado na prova C.** A referência foi a peça própria do QA "Depois que o sol se põe" (65,5 s, planos Mixkit licenciados e roteiro original). A medição deu:

- 13 planos;
- 8,3 cortes/min no corpo;
- plano final de 19 s;
- −15,6 LUFS;
- nenhum pulso musical.

## 11. Blueprint e adaptação criativa — Implementado · Testado · Demonstrado

O blueprint é editável (`blueprint-update` com versão e motivo) e fica no projeto. Ele separa:

- **Observações verificáveis:** um intervalo ou uma medida.
- **Interpretações:** precisam de `basedOn` e de `confidence` entre 0 e 1.
- **Técnicas:** princípio, propósito, `transferableWhen` e `notFor`.
- **Restrições e `doNotCopy`.**

Dez ou mais palavras seguidas da fala da referência são recusadas.

`adapt` traduz as características que o usuário escolhe (ritmo, câmera, cor, tipografia, …) em metas com tolerância, conforme o modo (follow-language, adapt ou free), e em princípios a reinterpretar. `detach` remove a influência. `compare` mede o resultado com o mesmo medidor; isso compara forma, não semelhança.

**Prova C:**

1. O agente salvou o blueprint com observações e interpretações (confiança de 0,5 a 0,6).
2. Aplicou `adapt` com ritmo, cor e tipografia.
3. Comparou com a v2 exportada:
   - o corpo da v2 corta a **20,1/min**, contra 8,3 da referência — fora da tolerância (4,2–12,5);
   - a cor (luma, contraste e saturação) está dentro da família da referência.
4. Registrou uma **proposta** (autonomia propose, nada aplicado) de menos cortes no corpo e um plano final maior.
5. Recusou copiar a frase tipográfica, que tem `notFor` "pedido sem legenda", e recusou repetir o tríptico, que é uma restrição do blueprint.
6. Aplicou `detach`.

A comparação expôs que o "observacional" da v2 estava mais rápido do que a linguagem que ela dizia seguir.

## 12. Revisão perceptiva — Implementado · Testado · Demonstrado

`creative_review packet` renderiza o trecho real e devolve:

- MP4 e WAV;
- tiras e folha de movimentos;
- medições de imagem: cortes, flashes, pretos, paradas e paradas bruscas de movimento;
- medições de som: LUFS, pico verdadeiro, silêncios e saltos de nível nas bordas de clipe;
- palavras cortadas;
- o contexto editorial do trecho;
- o que a evidência **não** prova: naturalidade do movimento, inteligibilidade, aprovação humana.

As três fontes de avaliação ficam separadas:

| Fonte | O que é |
|---|---|
| Técnica | `qa_analyze_export` anexado à entrega |
| Modelo | `creative_direction assess` |
| Humana | Só pela interface |

Os vereditos são keep, adjust ou rebuild, com causas. Uma causa que se repete em vários trechos é marcada como sistêmica. O relatório liga cada avaliação à decisão que estava em vigor quando ela foi feita (corrigido nesta rodada).

Durante a prova A entrou um sinal novo, **`SPEECH_OFF_BASE`**. Ele avisa quando há fala audível numa faixa de vídeo que não é a v1: a exportação toca essa fala, mas a edição pelo texto não a vê. Foi detectado no projeto real, corrigido pelo agente e coberto por teste.

**Limitação.** O modelo não ouve o áudio. O som é avaliado por medição, e isso é declarado em toda entrega.

## 13. Reconstrução de cenas — Implementado · Testado · Demonstrado

Uma reconstrução troca a abordagem: `supersedes`, `change: rebuild` e `whyRebuild`. Repetir a mesma técnica com outros números é recusado (`REBUILD_SAME_APPROACH`) e deve ser registrado como `adjust`.

**Prova B**, com 3 reconstruções reais:

| Trecho | Causa (do render) | Antes | Depois |
|---|---|---|---|
| s2 | O zoom de tela inteira mostrava o ombro da apresentadora; o painel estava na borda. Keyframes com tempo absoluto. | Câmera na evidência | Cartão recortado do painel real, com a interface escurecida atrás |
| s3 | A mesma causa sistêmica (framing). | Câmera em duas regiões | Cartão recortado e tela inteira para a linha do tempo |
| s6 | O push-in ampliava uma legenda duplicada gravada na captura. | Push-in | Recuo para a interface inteira e fade |

A comparação de takes v1 × v3 mostra a melhora.

**Ajustes:**

- **Prova A** (1): o fundo mostrava um rosto gigante desfocado; passou para a faixa de ambiente, e a fala voltou para a v1.
- **Prova C** (2): os cortes caíam dentro de palavras ("o", "uma") e a hora 19:45 aparecia no plano errado.

## 14. UI — Implementado · Demonstrado (inspeção pelo agente no navegador, não por pessoa)

Agente → **Produção** é uma aba dentro do painel que já existe; não há chat embutido nem um app paralelo. Ela mostra:

- **Pedido:** formulário de início com pedido, autonomia, duração e frase de aprovação quando a autonomia é produce-export.
- **Status:** cabeçalho com status, ajuda "?" e menu com Pausar, Retomar, Relatório, Métricas, Encerrar e Nova.
- **Orçamento:** medidores e o modal Autonomia e orçamento.
- **Fases:** a faixa de fases da produção.
- **Plano e Decisões:** cada decisão abre um modal com Aprovar e Rejeitar.
- **Referência:** blueprints, Ver, Adaptar com modo e características, Remover influência e Analisar com a folha.
- **Revisão:** contagens de modelo, humano e veredito, loops abertos e avisos de conformidade.
- **Resultado:**
  - entregas e amostras com players (bruto, primeira edição, revisada, final);
  - o chip "não validado por humano";
  - Avaliar: 9 critérios de 1 a 5, intervenção manual e aprovação.

Verificado na prova A, com 1440×900: os três players de amostra carregam (readyState 4) e o console não tem erro do Bloco D.

**Pendências:**

- O 404 de `/api/creative/direction_storyboard`, chamado por `depth.js`, é anterior a este bloco e não foi tocado.
- O formulário de avaliação humana existe, mas não foi preenchido: nenhuma pessoa avaliou.

## 15. Contratos MCP — Implementado · Testado

- **`creative_production`:** start, status, list, inventory, plan, decide, decision, link, phase, resume, pause, configure, deliver, close, sample, human-review*, user-decision*, metrics e report.
  - \* human-review e user-decision só pela interface; o modelo nunca se registra como humano.
- **Códigos de erro:** `AUTONOMY_LIMIT`, `PRODUCTION_BUDGET_EXHAUSTED`, `USER_DECISION_REQUIRED`, `QA_FAILED`, `DELIVERY_NOTES_REQUIRED`, `REBUILD_SAME_APPROACH`, `INVALID_SEQUENCE`, `QUOTE_NOT_FOUND` e `EXPORT_PATH_NOT_ALLOWED`.
- **`creative_reference`:** + blueprint-measure, -save, -get, -update, -delete, blueprints, adapt, detach e compare.
- **`creative_review`:** + packet, framing e regions; observe passa a medir o som.
- **`timeline_apply_operations setClip`:** aceita `patch` como `props`. Um `setClip` com campo não reconhecido agora falha; antes virava um no-op silencioso (encontrado na prova A). O "colar propriedades" da interface, que manda só o `clipId`, continua aceito.

## 16. Persistência e recuperação — Implementado · Testado

O estado fica em `analysis/production-runs/<run>.json`, com um medidor `.meter.json` gravado de forma atômica.

`resume` relata:

- decisões que derivaram do que foi aplicado;
- artefatos perdidos;
- renders que falharam;
- mídia ausente;
- composições velhas;
- loops abertos;
- edições manuais feitas desde o início, que não são desfeitas.

Uma produção ativa por projeto; `replaceActive` substitui a anterior, o que a interface faz ao criar uma nova.

**Testado:** retomada com edição manual e artefato perdido.

**Não demonstrado:** reinício do servidor no meio de uma prova real.

## 17. Controle de orçamento — Implementado · Testado · Demonstrado

O orçamento cobre:

- chamadas MCP;
- ciclos de revisão do modelo;
- segmentos inspecionados;
- segundos de render, medidos pelos jobs;
- exports;
- minutos de relógio.

Quando o orçamento acaba, as mutações são bloqueadas e as leituras continuam liberadas. Só o usuário amplia (Testado).

As métricas são operacionais e não medem qualidade:

- chamadas por família e por ferramenta;
- falhas e bloqueios;
- segundos por etapa;
- jobs de render;
- intervenções manuais;
- reconstruções, ajustes e recuperações;
- pico de RSS do servidor;
- custo externo (sempre 0: nenhum serviço pago).

## 18. Testes executados

| Comando | Resultado |
|---|---|
| `npm run production:verify` | **15/15 PASS**. Contratos acrescentados depois das provas: first-cut bloqueia efeito e câmera dentro de `timeline_apply_operations`, setClip estrito, `SPEECH_OFF_BASE`, `QA_FAILED` e `DELIVERY_NOTES_REQUIRED`. |
| `npm run check` | Exit 0. |
| `node scripts/verify/verify-autonomous-director.js` | 8/8 PASS. |
| `node scripts/verify/verify-creative-direction.js` | 7/7 PASS. |

Os testes verificam contratos; não provam direção artística.

## 19. Evidências audiovisuais

Todas em armazenamento de QA isolado (`.qa/block-d/proof-*`, com workspace e appdata próprios). Nenhum projeto real foi tocado.

| Prova | Categoria e material | Pedido | Autonomia | Resultado | Revisão | Operação |
|---|---|---|---|---|---|---|
| **A** | Apresentador. Pexels 8048249/8048443 com TTS pt-BR. | "Junte os dois takes… sem legendas", 22 s | first-cut → direct-review (usuário) | 14,15 s, editável, sem export (autonomia sem export) | 2 do modelo (adjust → keep) | 59 chamadas, 6 erros do agente, 1 bloqueio, 15,3 min, 0 edições manuais, 2 ações na UI |
| **B** | Software. Captura do editor com TTS. | Explicar a iniciantes, 50 s | produce-export | 64,0 s; QA aprovado (0 erros, 4 avisos), −14,5 LUFS, −1,7 dBTP | 8 do modelo (3 rebuild, 5 keep) | 79 chamadas, 0 falhas, 22,8 min, 0 intervenções |
| **C** | Documentário. 11 planos Mixkit, trilha Mixkit e narração local. | Minidoc de ~30 s, observacional, sem legendas | produce-export | 31,6 s; QA aprovado (0 erros, 1 aviso), −13,8 LUFS, −1,8 dBTP | 4 do modelo (2 adjust, 2 keep) + fluxo de referência | 60 chamadas, 0 falhas, 11,3 min, 2 exports, 0 intervenções |

Na prova A, os 6 erros do agente foram: citação sem timeline, sequência inválida, ferramenta inexistente, argumento errado de take-compare, a sonda de setClip vazio e o bloqueio esperado.

**Amostras** (registradas no run e visíveis em Produção → Resultado):

- **A:** bruto da tomada B, primeira edição, revisada.
- **B:** bruto ×2, primeira edição, revisada, final.
- **C:** bruto, primeira edição, revisada, final.

**Arquivos finais:**

- **B:** `.qa/block-d/proof-b/workspace/projects/proj-8631395ee6c5/exports/proj-8631395ee6c5-export-job-08783a0fd091.mp4`
- **C:** `.qa/block-d/proof-c/workspace/projects/proj-36ef5be1c501/exports/proj-36ef5be1c501-export-job-2911d0d62b50.mp4`

**Registro de cada prova:** em `steps/` (o porquê de cada passo e as chamadas), `results/` (resposta e imagens de cada chamada) e `mcp-calls.jsonl`.

## 20. Limitações identificadas

- **Áudio:**
  - as vozes são TTS (sem sincronia labial na prova A; ênfase artificial na C, corrigida num ponto medido);
  - o modelo não ouve: o áudio é julgado por medição.
- **Material:**
  - a prova A não atinge os 22 s pedidos (14,15 s), por decisão registrada: o resto do material prometia coisas que ele não mostra;
  - as tomadas A e B são de pessoas diferentes.
- **Prova B:**
  - a legenda gravada dentro da captura continua visível, pequena;
  - planejar e revisar não têm imagem real, só tipografia declarada como ilustração;
  - ficaram 3 lascas `FLASH_CUT` escondidas;
  - a primeira entrega aceitou um QA reprovado; isso motivou o `QA_FAILED`;
  - os passos 22 a 25, feitos depois da entrega, não foram medidos.
- **Prova C:**
  - o corpo está mais rápido que a linguagem declarada, o que a comparação com a referência expôs; a v3 ficou só proposta;
  - não há plano para "alguém limpa".
- **QA:**
  - os avisos de retenção do QA (gancho, densidade) não se aplicam ao tom observacional: o agente os registrou e não os seguiu;
  - nenhuma prova tem efeitos sonoros (NO_SFX), por decisão.
- **Métricas:** os passos de setup feitos antes do `start` (import e análise) não entram nelas.
- **Validação humana:** não houve.

## 21. Resultados da avaliação humana

**Nenhuma.** Nenhuma pessoa avaliou as provas. O formulário existe, com 9 critérios, intervenção manual e aprovação, mas não foi usado. As entregas e o relatório dizem "não validado por humano". Nenhuma nota foi inventada.

## 22. Estado de D1, D2, D3 e D4

| Item | Implementado | Testado | Demonstrado | Validado por humano |
|---|---|---|---|---|
| D1 produção autônoma (autonomia, orçamento, plano, decisões, idempotência, retomada, entrega) | ✔ | ✔ | ✔ (A, B, C) | ✘ |
| D2 Reference-to-Edit (medição, blueprint, adaptação, remoção, comparação) | ✔ | ✔ | ✔ (C, MCP; UI inspecionada pelo agente) | ✘ |
| D3 revisão perceptiva (packet com áudio, assess, sistêmico, rebuild, takes) | ✔ | ✔ | ✔ (rebuild real em B; adjust em A e C) | ✘ |
| D4 validação de qualidade (3 categorias, agente real, amostras, métricas, fluxo humano) | ✔ | — | ✔ (3 provas) | ✘ (nenhuma avaliação humana) |

## 23. Próximos gargalos de maior impacto

1. **Avaliação humana real** das amostras de A, B e C, pelo formulário. Sem ela, nenhuma afirmação de qualidade.
2. **Escuta:** o agente julga o som por medição. É preciso um cliente que escute o WAV do packet, ou um avaliador de áudio local.
3. **Convenção de faixas:** a fala só é editável na v1. O `SPEECH_OFF_BASE` avisa, mas é uma regra frágil para camadas mais ricas. A edição pelo texto deveria acompanhar a fala audível em qualquer faixa, ou o editor deveria impedir que ela saia da base.
4. **Ritmo versus intenção:** as provas mostram o agente afirmando um ritmo e medindo outro. Uma checagem de ritmo contra o `plan.video.globalRhythm` antes do export pegaria isso cedo.
5. **Material insuficiente:** nas três provas faltaram imagens (passos, app, "alguém limpa"). Pedir material ao usuário de forma estruturada, como uma lista de necessidades da decisão, ainda é texto livre.
