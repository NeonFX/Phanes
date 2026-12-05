# Phanes — Direção criativa autônoma e edição profissional (16/11/2026)

Objetivo: aproximar a edição feita por agentes do nível de `references/benchmark-editing.mp4`
(estudo prévio em [CREATIVE_STUDIO_BENCHMARK_EDITING.md](../sistemas/CREATIVE_STUDIO_BENCHMARK_EDITING.md)),
construindo **competência reutilizável**. Nada aqui copia o benchmark nem cria modelos de cena.
A evidência de nível atual foi `.qa/short-roblox/entrega/short-roblox-ia-9x16.mp4`. A prova nova
é uma peça de 72,6 s feita só com material autorizado.

Legenda de estado, usada em todo o documento:

- **implementado:** o código existe.
- **testado:** coberto por verificação automática que passa.
- **demonstrado:** usado numa produção real, com quadros/vídeo como evidência.
- **validado por humano:** alguém além do agente aprovou.

**Nenhum item deste documento está validado por humano.** A aprovação final continua sendo de quem olha os quadros.

---

## 1. Estudo denso do benchmark

Ferramenta reutilizável: `scripts/bench/study-benchmark-segments.js`. Para cada janela ela gera:

- tiras a 4 fps (folhas 6×5 com mm:ss);
- cortes pela mesma métrica de movimento da revisão perceptual (RGB 160×90, ≥ 10 e ≥ 2,2× a vizinhança de ±1 s);
- movimento por 0,5 s;
- ataques de áudio (RMS 100 Hz, subida ≥ 6 dB);
- transcrição local (faster-whisper small).

Saída em `.qa/autodirector/benchmark/study.json`. Janelas estudadas (com margem de 4 s):

| Janela | Duração | Cortes medidos | Movimento médio | Leitura |
|---|---|---|---|---|
| 02:20–03:06 | 46 s | 22 (vários são flashes/glitches) | 4,41 | segmentação explicada palavra a palavra |
| 06:20–06:39 | 19 s | 2 | 1,58 | uma linha do tempo contínua, quase sem cortes |
| 08:50–09:19 | 29 s | 29 | 5,52 | cadeia campanha → condições → métricas |
| 11:42–12:49 | 67 s | 44 | 3,97 | mini-história de retargeting com metáfora |

Limite honesto: os ataques de áudio do benchmark são dominados por sílabas da fala, então **não servem para localizar efeitos sonoros**. O som foi descrito de ouvido/por quadro, não medido.

### As 10 perguntas, por trecho

Perguntas:

1. intenção;
2. tratamento;
3. como começa;
4. como evolui;
5. relação com a fala;
6. relação com o som;
7. câmera;
8. transição;
9. densidade/ritmo;
10. o que exigiria de nós.

**02:20–03:06 (segmentar por uma palavra do título)**

1. Fazer o espectador *ver* que mudar uma expressão cria públicos diferentes.
2. Alterna apresentador com evidência real (painel de anúncios) e tipografia cinética sobre o apresentador escurecido.
3. Apresentador; a ênfase entra como palavras grandes, uma a uma, exatamente na fala (~2:24,5).
4. A frase-objeto persiste: é circulada à mão, a parte variável troca sincronizada com cada variante dita, e um ícone de público acende segmentos.
5. Mudanças de estado caem em 0–0,1 s do início da frase (cortes medidos a 146,417 s contra fala a 146,42; 149,167/149,26; 155,167/155,24).
6. Os acentos sonoros acompanham as trocas, não as palavras fortes.
7. Push lento em evidência; recuo de câmera revelando cópias.
8. Cortes secos; volta ao mesmo objeto circulado (callback).
9. Alta, mas cada troca tem motivo.
10. Âncoras de fala para estados, objeto persistente entre planos, evidência real em vez de interface falsa.

**06:20–06:39 (linha do tempo de formatos)**

1. Mostrar uma sequência de formatos como um caminho.
2. Fundo preto, um nó neon e uma linha que cresce; a câmera acompanha a cabeça da linha.
3. Corte seco do apresentador para o preto com um único nó.
4. Cada rótulo entra quando é dito; os antigos escurecem e saem pela esquerda.
5. Rótulos **parafraseiam** a fala (não transcrevem).
6. O som é discreto; a voz lidera.
7. Pan contínuo.
8. Só 2 cortes em 19 s; termina com respiro curto e corte seco.
9. Baixa: um gesto contínuo.
10. Mundo com estado contínuo e tempo ancorado na fala; câmera que segue um objeto.

**08:50–09:19 (campanha → segmentação aberta → condições → métricas)**

1. Encadear causa e condição.
2. Cartões que nascem de uma barra, conectores tracejados e ícones que se transformam.
3. Um cartão cresce de um elemento anterior (continuidade espacial).
4. Bandeiras caem uma a uma; push/tilt para o conceito-chave; transição de flash; público cresce pessoa a pessoa; métricas em lista, cada uma acendendo quando dita (vermelho = atual).
5. Cada item entra na palavra.
6. Whooshes e impactos nas transições.
7. Deriva lenta constante.
8. Flash de luz como pontuação de seção.
9. Alta.
10. Revelação progressiva verificável. Risco: o contador de CPA do benchmark é **ilustrativo**; para nós, número só se for dito ou tiver fonte (`NUMBER_NOT_SPOKEN`).

**11:42–12:49 (retargeting como mini-história)**

1. Ensinar uma estratégia como narrativa com personagem.
2. Persona persistente, anúncio antigo riscado, metáfora da chave (produto 1 cinza × produto 2 brilhando), carrossel sincronizado à lista dita, árvore de perguntas que cresce e reenquadra.
3. A persona aparece e permanece.
4. Cada sub-bloco tem sub-paleta própria dentro da mesma linguagem (escuro + brilho + sans pesada).
5. Itens sincronizados à lista falada.
6. Glitch RGB e vazamento de luz marcam viradas de seção.
7. Push lento; reenquadramento conforme a árvore cresce.
8. Glitch/whip/light-leak; corte seco de volta ao apresentador.
9. Média-alta, com descansos de 5 s.
10. Repetição **intencional** de gramática ("itens aparecem quando ditos") com superfícies variadas. Precisamos distinguir isso de monotonia.

### Matriz de capacidades e bloqueios priorizados

Categorias da matriz:

- **pode:** existe e funciona;
- **parcial:** funciona em parte;
- **não pode:** não existe;
- **existe-inacessível:** existe, mas o agente não alcança;
- **qualidade ruim:** existe, com resultado ruim;
- **limitado por desempenho:** existe, mas o custo limita;
- **depende de julgamento:** só o julgamento do agente decide.

| Capacidade (do estudo) | Antes desta etapa | Agora |
|---|---|---|
| Registrar o *porquê* de um trecho de forma verificável | não pode: beats tinham só texto livre | **pode:** intenções com obrigações checáveis |
| Escolher tratamento sem mapa papel→cena | parcial: o diretor mapeava papel retórico → tipo de cena | **pode:** intenção ≠ tratamento, sem mapeamento |
| Estado de mundo ancorado na fala | parcial: só tempos numéricos | **pode:** âncoras `{quote, nth, edge, offset}` |
| Invalidação seletiva de planos | qualidade ruim: qualquer save re-invalidava todos | **pode:** por estado/tempo (fonte compartilhada ainda invalida tudo) |
| Auditar sincronia imagem/fala/som | não pode | **pode:** `sync-report` |
| Distinguir monotonia de repetição intencional | qualidade ruim | **parcial:** heurística + declaração; não vê "superfície variada" |
| Iterar com orçamento e critério de parada | depende de julgamento, sem registro | **pode:** loops registrados |
| Rejeitar/revisar pedido do usuário com volta garantida | não pode | **pode** (testado na UI) |
| Render de autoria | limitado por desempenho: SwiftShader 37–1458 ms/quadro | igual (44–76 ms/quadro nesta prova, cenas 2D simples) |
| Ícones/ilustração de qualidade | depende de julgamento | igual (não resolvido) |
| Localizar regiões de interface numa captura | não pode | igual; coordenadas estimadas à mão a partir de um still |
| OCR / medir legibilidade real de UI gravada | não pode | igual |
| Ouvir o mix (julgar som) | não pode | igual: só medidas (LUFS, picos), sem escuta |
| Reaproveitar chunks entre versões | não pode | igual, por decisão (seção 12) |

Bloqueios atacados, em ordem:

1. Diretor template-first.
2. Beats sem intenção checável.
3. Nenhuma auditoria de sincronia.
4. Monotonia mal detectada.
5. Mundo sem âncora de fala e com invalidação total.
6. Pedidos sem rejeitar/revisar.
7. Nenhum registro de iteração com orçamento.

Ficaram fora, com motivo: desempenho de render, qualidade de ilustração e percepção de UI/OCR/escuta. Exigem outra frente (GPU no sandbox, biblioteca de ilustração licenciada, modelos de visão), não ajustes de contrato.

## 2. O Diretor registra intenções, não componentes

Arquivo: `src/core/direction/editorial-intent.js`.

`INTENTS` é um vocabulário **aberto**: qualquer `kind` é aceito, e os conhecidos carregam obrigações verificáveis. Exemplos:

- `reveal-progressively{cues}`;
- `compare{sides}`;
- `build-tension{payoff}`;
- `show-evidence{evidence}`;
- `explain-process{steps}`;
- `enumerate{items}`;
- `quantify{value}`;
- `callback{refersTo}`;
- `motif`, `metaphor`, `hold-on-speaker`, `breathe`, entre outros.

`checkBeat` devolve códigos estruturais:

- `CUE_NOT_IN_SPEECH` (±1,5 s do beat);
- `CUES_OUT_OF_ORDER`;
- `CALLBACK_NOT_EARLIER`;
- `TENSION_WITHOUT_PAYOFF`;
- `EVIDENCE_NOT_REAL` (inexistente, gerada, ou composição apresentada como evidência);
- `NUMBER_NOT_SPOKEN`;
- `INTENT_INCOMPLETE`.

`mappingLocks` acusa `INTENT_TREATMENT_LOCK` quando a mesma intenção aparece ≥ 3× sempre com o mesmo tratamento: o sinal de que o agente virou um template.

`intents-suggest` infere intenções da estrutura argumentativa da fala editada, ancoradas por citação, **sempre com `treatment: null`**.

Estado: implementado · testado (`verify-autonomous-director`: 2 verificações) · demonstrado na prova (7 beats).

Na prova, a sugestão errou o lado "depois" de uma comparação: citou "A diferença está na", e não "Agora, cada cena". O erro foi corrigido (o lado novo é o estado posterior, não a frase que anuncia o contraste) e conferido no projeto real.

## 3. Liberdade de autoria dentro do sandbox

Arquivo: `src/core/creative/creative-world.js`.

Nada novo de composição: a autoria continua sendo HTML/Canvas/JS livre no sandbox (Chromium em Job do Windows, iframe opaco, CSP). O que mudou foi o mundo:

- **Âncoras de fala.** Qualquer keyframe de estado ou papel de objeto aceita `at: { quote, nth, edge, offset, after }`. A âncora é resolvida em tempo de mundo a cada `status`/`sync-shots`. Âncora sem correspondência é **descartada e listada**, nunca inventada (`creative_world action=anchors`).
- **`nth` agora começa em 0**, como `cue()` do kit. A prova expôs que o mundo usava base 1 e o kit base 0: `nth: 1` apontava para o primeiro "14".

Estado: implementado · testado · demonstrado (24 âncoras no mundo da prova, 0 não resolvidas na versão final).

## 4. Continuidade visual entre planos, integrada à timeline canônica

- Cada plano recebe só os keyframes que podem afetá-lo (`i === 0 || at < shot.to`).
- O hash compartilhado cobre fonte, esquema, assets, objetos, dimensões e sync, **não o estado inteiro**.

Consequência: mudar um keyframe tardio invalida só os planos posteriores.

Na prova, mudar o fechamento (`statePatch.end`) deixou os planos a e b frescos (`status` em `09-loop2-try-A-03`). Mudar a contagem invalidou d e e. A linha do processo é o mesmo objeto no plano a (9,4 s), no b (19,3 s, já com os nós 1–2) e no fechamento (67,3 s, callback). Os planos são clipes comuns da timeline canônica (`attach`/`refresh`), com revisão por `sourceHash` + evidência.

Estado: implementado · testado · demonstrado.

## 5. Competência convencional de edição

Antes de qualquer cena, a prova fez o corte natural (`editorial_director rough-cut`):

- 80,35 s → 71,64 s, 16 peças;
- 8,71 s removidos, incluindo o falso começo "Depois, usa essa.".

O que mais entrou no corte:

- **Punch-ins guiados na captura real:** timeline do editor no "cortar"; lista de frases no clique; linha de reprodução em "a linha acompanha"; painel de revisão; abertura para o quadro inteiro em "quem olha os quadros".
- **Respiro final:** +1,0 s do ambiente real da própria gravação.
- **Mix com a voz primeiro:** `audio_balance youtube`, −24,3 → −14,5 LUFS integrados, true peak −1,7 dBTP.

Nenhuma evidência foi fabricada: a interface mostrada é a gravação real, e o único número exibido (14 de 14) é dito na narração.

Estado: implementado (componentes já existentes) · demonstrado.

Fraquezas vistas no resultado (não corrigidas):

- O pan da lista de frases para a linha de reprodução passa pelo rosto da apresentadora gravada.
- O punch-in do revisor enquadra metade rosto, metade painel.

As coordenadas foram estimadas à mão a partir de um still de 1280 px. Localizar regiões de UI automaticamente continua impossível.

## 6. Variedade visual: monotonia × repetição intencional

`creative_direction action=language` produz:

- unidades visuais (amostra 0,1 s, sem legendas/áudio);
- famílias (`world:<id>`, `comp:<componente>`, `text-overlay`, `still`, `base|broll:wide|punch-in|punch-in-tight(+move)`);
- distribuição de duração de plano, entropia de famílias e ritmo de inserts;
- flags `MONOTONOUS_RUN`, `COMPOSITION_REUSED`, `FORMULAIC_RHYTHM`, `UNIFORM_SHOT_LENGTH` e `LONG_STATIC_UNIT`.

A repetição declarada (callback, motif, `repeatIntent` ou `persists` de um beat) vai para `intentionalRepetition`, não vira flag.

A prova expôs um defeito da heurística: ela ignorava **todo** trecho de base entre inserts, e 5 planos do mesmo mundo separados por 4–11 s de tela real viraram "série monótona". Agora uma base com mais de 6 s quebra a série, e `persists` conta como continuidade declarada.

Resultado final da prova: 0 flags, entropia 1,98 bits, plano mediano 3,8 s (p10 1,8 / p90 7,6). A série a–b foi registrada como intencional.

Estado: implementado · testado · demonstrado.

Limite: a heurística não percebe "mesma gramática, superfície variada" (o que o benchmark faz bem). Isso continua sendo julgamento.

## 7. Julgamento de som com as bibliotecas existentes

`sync-report` mede cada efeito sonoro contra a âncora mais próxima (corte/inserto/movimento ≤ 0,15 s, palavra ≤ 0,12 s). Flags:

- `SFX_UNANCHORED`;
- `SFX_DENSE` (> 6 por 10 s);
- `SFX_REPEATED` (> 3 iguais em 20 s).

O instante do impacto segue o clipe (`start − inPoint + hitOffset`).

Licenças e mix continuam os do sistema existente (`sound_library_place`, `audio_balance`). Nenhuma biblioteca nova, nenhum asset sem licença.

Na prova, **a decisão foi não pôr efeitos**: a peça é sobre "menos efeito por efeito", e a narração TTS carrega o ritmo. Por isso o som está demonstrado só como mix (LUFS/true peak), não como design sonoro.

Estado: implementado · testado (SFX ancorado × solto) · não demonstrado como design sonoro nesta prova.

## 8. Ciclo de revisão perceptual com orçamento e critério de parada

Um loop é aberto com:

```
loop-start {start, end, intent, stopCriteria[], budget{maxIterations ≤ 8, maxSeconds}}
```

Ele salva uma linha de base **observada**. Cada passo é:

```
loop-step {hypothesis, change, critique, verdict: better|worse|same|inconclusive, keep, criteriaMet[], renderMs}
```

- O passo exige crítica (`CRITIQUE_REQUIRED`).
- Salva uma versão observada e debita o custo (render + observação).
- `keep=false` restaura a melhor versão.
- Estourar o orçamento bloqueia (`BUDGET_EXHAUSTED`).

`loop-close` restaura a escolhida se alguém mexeu depois e grava um resumo. Os critérios atendidos são a **união das iterações mantidas**; as descartadas não contam. Esse detalhe foi corrigido depois de a prova mostrar o resumo do loop 2 marcando um critério já atendido como aberto. O resumo gravado daquele loop é anterior à correção e foi mantido como estava.

A observação mede em janelas ≤ 60 s:

- curva de movimento, cortes, picos, flashes;
- trechos parados, quadros pretos;
- palavra cortada, texto rápido demais;
- tiras de quadros, e `notJudged` declarado.

`sync-report` ganhou, a partir da prova:

- a **saída** de um insert opaco de tela cheia agora é mudança de imagem (antes era ignorada);
- um corte **escondido** sob uma camada opaca não conta como corte visível (`coveredBy`);
- a exceção "caiu numa palavra" não absolve uma saída tardia.

Sem essas correções, a tentativa B do loop 2 (seção 13) teria passado.

Estado: implementado · testado · demonstrado (3 loops, 5 iterações, 1 descartada).

## 9. Descartar e refazer: versões, render parcial, invalidação, desfazer, proteção

- **Versões:** `take-save`/`take-restore`/`take-compare` (quadros alinhados + deltas + diff de clipes).
- **Render parcial:** `sync-shots shotIds` + render só dos planos afetados.
- **Desfazer:** a restauração é uma transação canônica; `undo` desfaz a restauração (testado).
- **Proteção do usuário:** trechos protegidos continuam intocáveis para o agente (`PROTECTED_RANGE`). Revisar ou aceitar um pedido é decisão do usuário (`USER_DECISION_REQUIRED`).

Na prova:

- **Descarte real:** a tentativa B foi medida como pior e o loop restaurou a A.
- **Refazer:** um erro meu (salvei a fonte v2 sem `sync-shots`, re-revisei renders v1 em cache com notas da v2) foi exposto pelo `status: stale` e pelo render de 0,1 s, e foi refeito em `07b`. A nota de correção ficou na revisão.

Estado: implementado · testado · demonstrado.

## 10. Direção em linguagem natural pelo editor

Arquivo: `web/editor/js/direction.js`, aba **Direção**.

O usuário marca o trecho e escreve o pedido. Ao criar o pedido, o sistema:

- salva automaticamente uma **versão de antes** ("Antes do pedido");
- monta o contexto do trecho: fala, clipes, mídias, composições com parâmetros, beats com intenções, proteções e pedidos anteriores.

O agente (via MCP, qualquer modelo) muda a timeline de verdade, salva uma versão ligada ao pedido e propõe. O cartão mostra a proposta, a nota "Rejeitar volta a ele" e os botões:

- **Aceitar:** aplica a versão escolhida.
- **Revisar:** reabre com a nova instrução no histórico.
- **Rejeitar:** restaura a versão de antes.
- **Cancelar.**

Não há chat decorativo nem segunda timeline.

Verificado no app real (servidor isolado na porta 4191, cópia do projeto da prova), com cliques reais:

1. Pedido "O 14 de 14 está pequeno e frio; quero mais peso no número." gravado com `baselineTakeId`.
2. O agente aplicou um push-in lento no plano do número e propôs, e o cartão atualizou em tempo real.
3. **Revisar** gravou a revisão.
4. **Rejeitar** removeu os keyframes (timeline de volta ao estado de antes) e mostrou o toast "Trecho voltou ao estado de antes do pedido."

Evidência: `docs/images/autodirector-ui-request-rejected.jpg`.

Estado: implementado · testado · demonstrado na UI.

## 11. Workflows generalizados com papéis lógicos

Arquivo: `src/core/production/skill-execution.js`.

Os contratos `professional-talking-head`, `narrative-explainer` e `software-demonstration` agora declaram:

- `roles`: director / editor / author / reviewer, cada papel com etapas, decisões e ferramentas;
- `materialGuidance`: princípios por material, por exemplo "na demo de software, aproxime onde a ação acontece e volte ao aberto; nunca recrie a interface".

Os papéis são lógicos: um modelo pode cumprir todos ou cada um pode ser outro modelo. O MCP é agnóstico de modelo (a prova usou um cliente stdio puro).

Estado: implementado · testado (o contrato expõe papéis e orientação) · a prova seguiu a orientação de demo de software à mão (sem `creative_workflow start`).

## 12. Eficiência em vídeos longos

Medido na prova (máquina local, NVENC, render de autoria em CPU/SwiftShader):

| Operação | Custo |
|---|---|
| Transcrição (faster-whisper small, CPU int8, 81 s) | 24,9 s |
| Rascunho dos 5 planos (meia largura, metade dos quadros) | 39,9 s (44–66 ms/quadro) |
| Render final dos 5 planos (1080p30, 30 s de autoria) | ~70 s por rodada completa |
| Observação de janela ≤ 60 s | 20–29 s |
| Comparação de versões | ~16 s |
| Export 72,6 s 1080p | ~74 s |
| Total de MCP na produção (164 chamadas) | 880,9 s, sendo 222,7 s em 3 exports |

Política mantida: **reuso entre versões só onde a independência é provável**.

Os chunks são chaveados por fonte + contexto. Por isso, mudar a fonte compartilhada do mundo re-renderiza todos os planos. No loop 3, os hashes das amostras dos planos a e e saíram **idênticos** entre v2 e v3, e só a amostra do meio de d mudou. Cerca de 57 s de 70 s foram, em retrospecto, desnecessários. Mas não havia como provar isso antes de renderizar.

O rastreamento de quais partes do estado a fonte lê (Proxy) foi avaliado e adiado: quebraria `structuredClone` do contexto e pode dar falsos "independente".

Lição de autoria registrada: corrigir por **estado** (`statePatch`) custa 1–2 planos; corrigir por **fonte** custa todos.

Observar em janelas ≤ 60 s é limite e política ao mesmo tempo: em vídeo longo, observa-se o trecho alterado, não o vídeo inteiro.

## 13. Prova real: 72,6 s a partir de material autorizado

**Material:** `.qa/editorial/inputs/pilot-raw.mp4`, uma captura de 81 s do próprio editor com narração TTS local do Windows.

- Não há apresentador filmado: a apresentadora visível é stock já autorizado dentro da interface gravada.
- Nenhum download novo, nenhuma mídia do benchmark.
- Proveniência em `.qa/autodirector/proof/inputs/provenance.json`.

**Como foi feita:** `scripts/tools/autodirector-proof.js`, um cliente MCP stdio real, sem imports do core e sem aprovação automática. Cada etapa é um JSON revisado em `.qa/autodirector/proof/steps/`, escrito depois de inspecionar a evidência da etapa anterior. O registro completo está em `mcp-calls.jsonl` e os custos em `cost.jsonl` / `cost-summary.json`. O workspace é isolado (`.qa/autodirector/proof/workspace`).

**Intenção:** explicar como o app transforma gravação em vídeo e por que a direção decide antes do efeito.

Mensagem do brief: "Efeito sem motivo é ruído; cada imagem precisa explicar algo ou ficar limpa." Os 7 beats têm intenções e tratamentos escolhidos com justificativa e alternativas rejeitadas:

| Trecho | Intenção | Tratamento escolhido |
|---|---|---|
| Gancho, 0–9,4 s | establish | tela real aberta, sem efeito |
| Processo, 9,4–27,7 s | explain-process + reveal-progressively + evidência | mundo autoral: uma linha cresce com cada etapa dita; o "cortar" vai à timeline real e volta |
| Evidência, 27,7–37,2 s | show-evidence + spatial-relation | punch-ins guiados na captura |
| Comparação, 37,2–50,9 s | compare | o "antes" imita o efeito-por-palavra; o "agora" corta seco para a tela limpa |
| Número, 50,9–56,9 s | quantify (14 de 14, dito) | contagem no mundo |
| Revisor, 56,9–67,3 s | show-evidence + enumerate | painel real, abre no "quadros" |
| Fechamento, 67,3–72,6 s | callback ×2 + release | a mesma linha volta; "efeito" sai, "motivo" entra |

**Primeira solução (v1)**, em `docs/images/autodirector-v1-drafts.jpg`. Problemas vistos nos quadros e nas medidas:

- **P1:** a câmera que segue a linha deixava um fragmento "e" de rótulo na borda (planos b, e).
- **P2:** o "14 de 14" sobre as casas.
- **P3:** a palavra que explode cobria as vizinhas.
- **P4:** o plano a abria vazio.
- **P5:** o "14 de 14" ficava 1,37 s na tela contra 1,51 s exigidos (medida de leitura do render).
- **P6:** "motivo" ficava 0,4 s antes do fim.

Antes de qualquer render, o relatório de âncoras pegou `"Antes,"` casando com "antes de exportar" (25,86 s), o que invadiria o plano b. A citação foi corrigida.

**Mudanças e porquê (loops registrados):**

- **Loop 1 (processo).** Hipótese: parar a câmera quando as 4 etapas cabem. Fonte v2 com câmera ≤ 300 px (era 640) e ponto de origem desde o 1º quadro. Melhor: ao fim de "Por fim" o processo inteiro aparece, sem fragmentos. P4 só melhorou em parte (0,12 s quase vazio). Custo: 73,7 s.
- **Loop 2 (número e fim), 3 iterações:**
  - **A:** antecipar "motivo". Leitura passou com 0,81 s contra 0,8 s; mantida.
  - **B:** segurar o plano do número 0,56 s sobre "Também existe". O `sync-report` corrigido acusou a imagem do revisor 0,44 s atrasada. **Pior, descartada** e restaurada.
  - **C:** número no primeiro "14" + 1 s de respiro real. Leitura sem flags, sincronia sem flags; mantida.
  - Custo: 142,5 s.
- **Loop 3 (regressão).** O `take-compare` do loop 2 mostrou que as casas da contagem tinham **perdido o contorno** na v2: um comentário `//` inserido no meio da linha apagou o `strokeRect`. A inspeção do agente tinha lido aquilo como "intro vazia"; a comparação lado a lado pegou. A fonte v3 corrigiu. Custo: 93,6 s, quase todo re-render desnecessário (seção 12).

**Por que ficou melhor**, em termos verificáveis:

- 6 problemas visíveis resolvidos (P4 em parte);
- leitura: o render final não acusa texto rápido nos planos do número e do fim;
- sincronia: 18 de 24 edições a ≤ 0,25 s do início da frase, mediana −0,12 s (a imagem antecipa levemente);
- linguagem: 0 flags;
- análise estrutural: 0 flags, depois de vincular os artefatos aos beats;
- mix: −14,5 LUFS.

Não há nota estética: nenhum score foi inventado.

**Entregas:**

- `.qa/autodirector/proof/final.mp4` (72,64 s, 1080p30, H.264 NVENC + AAC);
- `final-contact.jpg` (1 quadro a cada 2 s);
- `before-after-loop{1,2,3}-*.jpg`;
- telas da UI;
- cópias em `docs/images/autodirector-*.jpg`.

![Antes/depois — loop 2](../images/autodirector-loop2-ending.jpg)

**QA do export (`qa_analyze_export`): `passed: false`. Não está escondido:**

- **5 × `EXPORT_BLACK_FRAMES` (erro).** Atingem as cenas autorais escuras (#0b0f14 com elementos pequenos). Os quadros têm conteúdo, e a mensagem "não há clipe na faixa principal" é falsa (há base v1 por baixo). É um falso positivo do detector para design escuro, e ainda precisa ser tratado no QA: considerar composição aprovada por cima.
- **`TEXT_TOO_FAST` na cena "antes".** É a frase que treme de propósito. Os planos de mundo não recebem as palavras da fala, então o medidor não sabe que o texto repete a fala. É uma lacuna real.
- **`VOICE_LOW`** foi corrigido com `audio_balance`.

**Capacidades reutilizáveis que a prova exercitou:**

- intenções verificáveis e sugestão sem tratamento;
- mundo com âncoras de fala e invalidação seletiva;
- loops com orçamento, descarte e comparação;
- `sync-report` com saída de insert e corte escondido;
- `language` com quebra por base longa;
- o cliente de prova por etapas revisadas (serve para qualquer produção auditável).

## 14. Estado consolidado e limites honestos

| Frente | Implementado | Testado | Demonstrado | Validado por humano |
|---|---|---|---|---|
| A — estudo, intenções, diretor sem template | sim | sim | sim | não |
| B — autoria/mundo com âncoras, continuidade, invalidação | sim | sim | sim | não |
| C — loops, versões, descarte, sincronia, linguagem (produção real) | sim | sim | sim | não |
| D — pedidos em linguagem natural na UI, papéis nos workflows | sim | sim | UI sim; workflow só por orientação | não |

**Testes:**

- `node scripts/verify/verify-autonomous-director.js`: 8 verificações, PASS;
- `node scripts/verify/verify-creative-direction.js`: 7, PASS (regressão do mundo);
- `npm run check`: exit 0.

**O que continua fora do alcance (não é falha escondida):**

- não há escuta do mix;
- não há OCR da interface gravada;
- regiões de UI são escolhidas à mão;
- ícones e ilustração continuam por julgamento;
- render de autoria em CPU;
- `BLACK_FRAMES` / `EXPORT_BLACK_FRAMES` não distinguem design escuro de tela preta;
- leitura de texto em planos de mundo não sabe o que é fala;
- a heurística de monotonia não vê "mesma gramática, superfície variada".

**Nada foi commitado.**
