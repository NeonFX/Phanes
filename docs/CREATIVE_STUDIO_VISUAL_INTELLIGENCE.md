# Creative Studio — Inteligência visual, direção de arte adaptativa e edição multiestilo (16/11/2026)

Esta etapa dá ao agente uma leitura real do que aparece no material e separa três coisas que antes vinham juntas: a transcrição da fala, as legendas visíveis e a tipografia editorial. O trabalho foi feito sobre o estado atual do projeto e reaproveita o índice de mídia, a timeline canônica, o Creative Engine, o Creative Kit 2 e o ciclo de takes e revisão. Nada foi reescrito.

Cada capacidade é classificada em quatro níveis, separados:

- **Implementado**: o código existe e passa no `npm run check`.
- **Testado**: foi exercitado pelo MCP real (SDK oficial, stdio), em armazenamento isolado, com o resultado registrado.
- **Demonstrado**: há uma saída visível (folha de quadros, timeline, painel) que mostra a capacidade funcionando em material real.
- **Validado por humano**: uma pessoa usou e aprovou. **Nenhum item desta etapa chegou a esse nível.**

## Quadro geral

| Capacidade | Implementado | Testado | Demonstrado | Validado por humano |
|---|---|---|---|---|
| Transcrição ≠ legenda (política, bloqueios, SRT pela transcrição) | Sim | Sim (7 casos × 3 materiais) | Sim (frase seletiva aplicada na timeline) | Não |
| Preferências editoriais (MCP + painel no editor) | Sim | Sim | Sim (salvas pela UI como `user`) | Não |
| Leitura semântica de cenas, provedor `agent` | Sim | Sim (36 cenas em 3 materiais) | Sim (folhas e leituras em `.qa`) | Não |
| Provedores externos (`anthropic`, `openai-compatible`) | Sim | Parcial (só servidor local simulado) | Não | Não |
| Busca semântica e casamento narração → imagem | Sim | Sim | Sim (roteiro documental, 6/7 frases) | Não |
| Relação inserto × fala na evidência de revisão | Sim | Sim | Sim (expôs a montagem antiga) | Não |
| Rastreio de objeto no material + `applyTo` | Sim | Sim (3 materiais) | Sim (folha do take) | Não |
| Creative Engine seguindo o rastreio (`sync.tracks` / `trackAt`) | Sim | Sim (1 composição) | Sim (render → review → attach → take) | Não |
| Direção de arte autoral (`custom`) e sugestão provisória | Sim | Sim (teste direto) | Não | Não |
| Revisão crítica estruturada e diagnóstico sistêmico | Sim | Sim (mecanismo) | Parcial (avaliações sintéticas) | Não |
| Edição em vários gêneros sem templates | Parcial | Verificação cruzada em 3 classes de material | Não (sem vídeos novos, por restrição da task) | Não |

---

## 1. Limitações sistêmicas encontradas

Antes de implementar, o fluxo foi lido de ponta a ponta para achar as causas, não os sintomas.

1. **A transcrição virava legenda por padrão.** A presunção estava em cinco pontos:
   - os perfis de estilo traziam `captions: { mode: 'transcript' }`;
   - o estágio de história da execução de skills sempre gerava legendas;
   - `voice_narration` com alinhamento recriava legendas da narração;
   - os prompts MCP mandavam "gerar legendas" como passo fixo;
   - a evidência de revisão acusava `CAPTIONS_MISSING` sempre que havia fala.

   O resultado era texto na tela em todo vídeo, inclusive onde ele competia com a imagem.
2. **O índice sabia "que tipo" de imagem, não "o que" aparece.** Ele conhece:
   - tela ou câmera;
   - rostos e enquadramento;
   - linhas de texto;
   - qualidade técnica.

   Não conhece objetos, ações, lugares ou eventos. O B-roll era escolhido por qualidade técnica. Medido nesta etapa na montagem de aceitação do narrado, 10 insertos tinham relação lexical com a fala em apenas 1 caso, e esse caso era espúrio ("linha" da fala casou com "linhas de luz" da imagem).
3. **A direção de arte era escolhida por palavra-chave e tratada como decisão.** `art_direction` sem sistema explícito escolhia um preset pelo vocabulário do pedido. Não havia como o agente escrever um sistema próprio para o vídeo.
4. **A revisão não exigia evidência nem causa.** O agente podia aprovar ou reprovar um trecho sem dizer o que viu, nem por que falhou. Também não havia como perceber que o mesmo defeito se repetia em vários trechos, ou seja, uma causa de sistema e não de cena.
5. **Elementos autorais só se prendiam a rostos e linhas de texto medidos** (`regionsAt`/`frameRegions`). Um objeto qualquer se movendo no material filmado não podia ser seguido.
6. **As preferências do usuário não eram um objeto do projeto.** Viviam espalhadas em pedidos de texto livre, sem revisão, sem origem e sem como o agente consultá-las antes de decidir.

**Status**: diagnóstico. Não se aplica a classificação.

---

## 2. Funcionalidades implementadas

| Área | O que existe agora | Arquivos |
|---|---|---|
| Preferências editoriais | Legendas (`free` padrão, `none`, `selective`, `full`), intensidade, ritmo, estilo em texto livre, objetivo, público, formato, política de texto, restrições, material obrigatório; histórico com origem (`user`/`agent`) e revisão | `src/core/editorial-preferences.js` (novo) |
| Transcrição ≠ legenda | Plano com `captions.mode` `none` / `transcript` / `custom` / `phrases` + `reason`; bloqueios por preferência no compilador e no transporte MCP; SRT exportável pela transcrição sem legenda visível | `creative-plan-service.js`, `caption-service.js`, `mcp/tools/index.js`, `style-profiles.js`, `skill-execution.js`, `voice-service.js` |
| Leitura semântica | Cenas → quadros representativos → folha → leitura (observado / hipótese / incerto, salientes com caixa, eventos com tempo, pontos de inserção, o que manter visível) → cache por hash da mídia, provedor, modelo e parâmetros | `src/core/scene-semantics.js` (novo) |
| Provedores de visão | `agent` (padrão: o modelo conectado lê as folhas), `anthropic` (Messages API), `openai-compatible` (OpenAI, Ollama, LM Studio, vLLM) | `src/core/vision-providers.js` (novo) |
| Busca e casamento | `search` por consulta; `match` frase → cena com candidatos, termos casados, campo de origem, sugestão sem repetir mídia, `noFootage` | `scene-semantics.js` |
| Revisão de insertos | `insertRelation` na evidência: o que se diz × o que se mostra por inserto, vínculo lexical, `INSERTS_UNREAD`, `INSERTS_WITHOUT_LEXICAL_LINK` | `review-evidence.js` |
| Rastreio | Caixa de um saliente (ou retângulo) seguida no material; cache; `applyTo` grava keyframes x/y em um clipe | `src/core/motion-track.js` (novo) |
| Creative Engine | `sync.tracks` → `__creativeContext.tracks`; `trackAt(id, srcTime)` no Creative Kit | `creative-engine.js`, `creative-kit.js` |
| Direção de arte | Sistema `custom` com paleta completa, fontes embarcadas e fundo validados; `chosenBy` e `provisional` | `art-direction.js` |
| Revisão crítica | `creative_direction` `assess`/`assessments`: veredito, 15 critérios editoriais, 12 tipos de causa, evidência obrigatória, origem modelo/humano, diagnóstico sistêmico | `creative-direction.js` |
| MCP | `media_semantics`, `editorial_preferences`; `assess`/`assessments`; descrições de legenda, plano, voz e Creative Engine; prompts sem passo fixo de legenda | `mcp/schemas/*`, `mcp/tools/direction.js`, `mcp/prompts/index.js` |
| Interface | Seção "Preferências da edição" no painel Direção; novos atalhos de pedido ("Essa parte ficou genérica.", "Menos animação.", "Mais demonstração real." …) | `web/editor/js/direction.js`, `web/editor/editor.css` |
| Verificação | Verificador cruzado por fases (`prepare`, `verify`, `provider`, `engine`) | `scripts/verify-visual-intelligence.js` (novo) |

**Status**: Implementado sim, Testado sim. Demonstrado e validado: ver itens abaixo. Validado por humano: não.

---

## 3. Modelos e estratégias de percepção

**Independência de provedor.** A leitura semântica tem um formato só (o `ANNOTATION_GUIDE`), e qualquer provedor que o preencha serve:

| Provedor | Como funciona | Custo / dependência | Exercitado |
|---|---|---|---|
| `agent` (padrão) | `media_semantics action=pending` devolve folhas de quadros e a fala de cada cena; o modelo conectado ao MCP (Claude, GPT ou outro) olha as imagens e devolve `action=record` | Nenhum além da conversa | Sim: as 36 cenas desta verificação foram lidas assim, pelo modelo que conduziu a task |
| `anthropic` | `POST /v1/messages` com blocos de imagem base64; modelo padrão `claude-haiku-5-5`, configurável | Pago, opcional, só com chave | **Não chamado** (nenhum serviço pago foi usado) |
| `openai-compatible` | `POST /chat/completions` com imagens em data URI; serve OpenAI, Ollama, LM Studio, vLLM | Local gratuito ou pago, opcional | Sim, contra um servidor local simulado |

A configuração fica em variáveis de ambiente (`CREATIVE_STUDIO_VISION_PROVIDER`, `_MODEL`, `_BASE_URL`, `_API_KEY`, ou `ANTHROPIC_API_KEY`/`OPENAI_API_KEY`) ou nas configurações do desktop (`visionProvider`, `visionModel`, `visionBaseUrl`). Nada é baixado automaticamente e nenhum checkpoint pesado é obrigatório. `status` informa se o provedor é local, quando os quadros saem da máquina e para onde.

**Fluxo hierárquico**:

1. **Cenas**: os trechos que o índice já produz (cortes visuais e fala). Pausas e trechos só de áudio ficam de fora.
2. **Quadros representativos**: 3 por cena (início, meio, fim úteis), ou 6 no modo temporal.
3. **Leitura semântica** pela folha de quadros, com a fala da cena junto. O guia exige separar:
   - `observed`: o que se vê;
   - `hypotheses`: interpretação;
   - `uncertain`: o que não dá para afirmar.

   Também pede salientes com caixa normalizada e tempo, eventos com tempo, `keepVisible`, `insertPoints` e termos em PT/EN.
4. **Detalhe temporal só onde precisa**. `needsTemporal` vem do leitor, ou é automático em cenas com mais de 8 s ou com 2 ou mais mudanças visuais medidas. `pending temporal=true` devolve a folha densa só dessas cenas.
5. **Contexto de fala e técnico** entram como campos próprios (peso menor na busca), sem se misturar ao que foi visto.
6. **Registro com evidência**: cada leitura guarda `by {provider, model, client}`, `paramsHash`, `fingerprint` da mídia, `temporal` e histórico. Se a mídia muda, a leitura fica obsoleta (`stale`) e volta para `pending`.
7. **Consultas** (`get`, `search`, `match`) usam o cache. Nada é relido sem necessidade.

**Percepção sem modelo** (local, determinística):

- **Rastreio**: correlação cruzada normalizada (NCC) de template em quadros cinza de 320 px extraídos pelo FFmpeg, busca grossa → fina, atualização do template com confiança > 0,75, perda após 3 quadros fracos, ida e volta a partir do instante do saliente, suavização de 3 amostras.
- **Busca**: pré-filtro lexical sobre as leituras (acentos dobrados, stopwords PT/EN e de metavocabulário como "cena", "trecho", "quadro", casamento por prefixo de 5 letras) com pesos por campo:

  | Campo | Peso |
  |---|---|
  | observado | 3 |
  | saliente | 2,5 |
  | editorial | 2,5 |
  | hipótese | 1,5 |
  | fala | 1,2 |
  | incerto | 0,5 |
  | técnico | 0,4 |

  A busca **propõe** candidatos com os termos e o campo que casaram. A escolha final continua sendo do modelo.

**Status**:

- `agent`: Implementado, Testado e Demonstrado.
- `openai-compatible`: Implementado, Testado (simulado).
- `anthropic`: só Implementado.
- Validado por humano: não.

---

## 4. Entendimento de cena

Cada cena lida passa a ter, em `analysis/intelligence/semantics.json`:

- resumo e ambiente;
- sujeitos, objetos, ações, eventos com tempo;
- interface (para gravações de tela) e texto na tela;
- salientes com caixa;
- o que manter visível e pontos de inserção;
- hipóteses, incertezas, termos e notas visuais.

A leitura aparece também em:

- `media_list_segments`, campo `sees` (e entra na busca por consulta);
- `review_get_evidence`, em `insertRelation`.

O `creative_direction context` traz as preferências editoriais, mas não as leituras: o agente as pede com `media_semantics get`.

Leituras desta verificação que mostram o tipo de entendimento que uma edição precisa:

- **Apresentador**, cena 6,44–9,34 s. A fala diz "abra o menu de configurações". A leitura registra como incerteza que **nenhuma interface do software aparece: a ação existe só na fala**. É exatamente o que um editor precisa saber para decidir entre gravar a tela, ilustrar ou deixar o rosto.
- **Demo de software**, cena 50,69–57,65 s. O preview do editor gravado fica **preto por cerca de 5 s** (playhead além do último clipe). Fica anotado como material ruim, coisa que o índice técnico não acusava porque a interface ao redor continua com conteúdo.
- **Narrado**, plano de baixo para cima de 9 s. Evento em 4,5 s (a rua sai do quadro e o céu domina), ponto de inserção no meio do tilt e `needsTemporal`. Duas cenas do mesmo drone aéreo são marcadas como redundantes.

**Status**: Implementado sim, Testado sim (36 cenas: 11 apresentador, 18 demo, 7 narrado), Demonstrado sim, Validado por humano não. As leituras foram feitas pelo próprio modelo que conduziu a task, olhando as folhas.

---

## 5. Seleção semântica

**Busca pela fala** (`search`):

| Material | Consulta | Cena no topo | Score |
|---|---|---|---|
| Apresentador | "Depois procure a aba atalhos e clique em." | 12,08–15,16 s | 0,85 |
| Apresentador | "Primeiro, abra o menu de configurações." | 6,44–9,34 s | 0,575 |
| Demo | "O difícil é transformar uma gravação bruta em um vídeo que prende atenção." | 2,75–6,83 s (título "CRIATIVIDADE") | 0,657 |
| Demo | "Gravar é a parte fácil." | 0,21–1,99 s | 0,55 |

Essas consultas localizam o trecho, mas parte do acerto vem da fala da própria cena, que também entra no índice. Elas provam **localização**, não entendimento visual.

O teste que isola a visão é o narrado. As imagens não têm fala, então só o que foi visto pode casar.

**Narração real × footage do projeto narrado** (`match`): cobertura **0**; as 11 frases saíram como `noFootage`. A narração fala de editar pela transcrição e o footage é de cidade. Não há imagem que mostre o que é dito, e o sistema diz isso em vez de forçar um casamento.

**Roteiro documental hipotético sobre o mesmo footage**. São frases escritas como um usuário escreveria, sem derivar de nomes de arquivo:

| Frase | Cena sugerida | Score | Termos casados |
|---|---|---|---|
| A cidade parece infinita vista de cima, até as montanhas. | aérea da metrópole com montanhas | 0,50 | cidade, vista, montanhas (observado) |
| Quando a noite chega, as luzes não se apagam. | aérea noturna iluminada | 0,50 | noite, luzes (observado) |
| Nas ruas do centro antigo, as pessoas seguem caminhando. | rua de centro histórico com pedestres | 0,583 | centro, pessoas, caminhando (observado) |
| Onde havia casas, sobem prédios novos e guindastes. | fachadas modernas com guindaste | 0,283 | prédios, guindastes (observado) |
| O passado e o presente dividem o mesmo céu ao pôr do sol. | tilt: prédio de vidro e torre de igreja | 0,64 | céu, sol (observado), presente (hipótese) + ruído de prefixo |
| Nos escritórios, o trabalho continua depois do expediente. | escritórios na hora azul com janelas acesas | 0,667 | escritórios, trabalho (observado) |
| Uma nova lei de impostos foi aprovada ontem. | — (`noFootage`) | — | — |

Cobertura de 6/7 (0,857), sem repetir mídia. A frase sem imagem possível foi recusada.

![Cenas sugeridas para o roteiro documental](images/visual-intel-script-match.jpg)

**Revisão da montagem antiga**. A evidência agora mostra, por inserto, o que se diz e o que se mostra. Na aceitação anterior do narrado, os 10 insertos foram todos lidos e só 1 tinha vínculo lexical (espúrio). `INSERTS_WITHOUT_LEXICAL_LINK` aparece como `info`, com a ressalva de que pode ser metáfora intencional. O julgamento final fica com o modelo.

**Status**: Implementado sim, Testado sim, Demonstrado sim, Validado por humano não.

**Limites**:

- O pré-filtro é lexical: sinônimo ou metáfora só casa se a leitura trouxer o termo.
- O prefixo de 5 letras gera ruído ocasional ("passado" ~ "passam", de "carros passam").
- A escolha final depende do modelo ler os candidatos.

---

## 6. Direção sem regras fixas

Nenhuma regra nova do tipo palavra-chave → técnica foi criada. As mudanças tiram decisões de regras fixas e as devolvem ao modelo e ao usuário:

- **Preferências do usuário como estado do projeto**:
  - intensidade (`minimal` … `bold`);
  - ritmo;
  - estilo em texto livre;
  - objetivo e público;
  - política de texto na tela;
  - restrições;
  - material obrigatório.

  O agente consulta antes de decidir. Alterações feitas pelo agente exigem `userInstruction` (o pedido do usuário que as justifica); a interface grava como `user`. O histórico guarda quem mudou o quê.
- **Direção de arte autoral**. `art_direction set system=custom` aceita um sistema escrito para o vídeo. A validação exige:
  - paleta completa em `#rrggbb`;
  - fontes embarcadas (Inter, EB Garamond, JetBrains Mono);
  - fundo conhecido.

  A paleta autoral não é sobrescrita pela paleta derivada do material. Esse defeito foi achado e corrigido durante esta verificação.
- **Sugestão por vocabulário marcada como provisória**. Sem sistema explícito, o preset sugerido sai com `chosenBy: keyword-suggestion` e `provisional: true`. É ponto de partida, não decisão.
- **Prompts**: os passos fixos de legenda saíram. Os prompts pedem que o agente consulte `editorial_preferences` e leia o material (`media_semantics`) antes de escolher tratamento.

Teste direto, registrado em `.qa/visual-intelligence/art-direction.json`:

- paleta inválida e fonte não embarcada → `INVALID_ART`;
- sistema `custom` → `chosenBy: agent-authored`, `provisional: false`, `paletteSource: system`, cor de destaque preservada;
- texto "documentário elegante sobre a cidade" sem sistema → `nocturne`, `provisional: true`.

**Status**: Implementado sim, Testado sim, Demonstrado **não** (nenhuma peça foi produzida com um sistema autoral nesta etapa), Validado por humano não.

---

## 7. Uso do Creative Engine

Não foi criado um segundo motor. O Creative Engine ganhou uma forma de prender autoria a algo que se move no material filmado:

- `media_semantics action=track` com `label` (um saliente da leitura) ou `rect` + `at`.
  - Devolve amostras normalizadas e um resumo: cobertura, `validFrom`/`validTo`, perda à frente e atrás, confiança média, deslocamento e amostras fracas.
  - `applyTo: { clipId, anchor, offset }` grava keyframes x/y no clipe alvo, já projetados pelo clipe hospedeiro: encaixe, câmera e keyframes dele, e o tempo local de fonte.
- `creative_composition` com `sync.tracks: [trackId]`.
  - O contexto recebe as amostras.
  - O Creative Kit expõe `trackAt(id, srcTime)` → `{x, y, w, h, cx, cy, conf}`, ou `null` fora do trecho válido. O rastreio não inventa trajetória.

É uma primitiva nova, justificada por um limite real de autoria: `regionsAt`/`frameRegions` medem rostos, texto e conteúdo em instantes amostrados, mas não seguem um objeto arbitrário.

**Prova de ponta a ponta** (fase `engine`, apresentador):

1. Rastreio do saliente "rosto da apresentadora" (0,72–4,99 s): cobertura 1, confiança média 0,918, sem perda.
2. `applyTo` em um texto → 65 keyframes, hospedeiro identificado sozinho.
3. Composição 1920×1080 a 25 fps com `trackAt` desenhando um contorno que segue o rosto:
   - render final: 108 quadros, **determinístico**;
   - review aprovado com `sourceHash` + `evidenceId`;
   - `attach` na faixa de sobreposição.
4. Take observado pelo compositor de exportação. O contorno e o texto acompanham o rosto de um lado ao outro do quadro.

![Texto e composição seguindo o rosto rastreado](images/visual-intel-track-engine.jpg)

Rastreio nos três materiais:

| Material | Alvo | Cobertura | Confiança média | Observação |
|---|---|---|---|---|
| Apresentador | rosto | 1,0 | 0,917 | deslocamento 0,17 do quadro; ~1,2 s de cálculo para 4,3 s |
| Demo | rosto dentro do preview gravado | 1,0 | 1,0 | caso trivial: o preview não se move na gravação |
| Narrado | poste durante o tilt | 0,344 | 0,867 | perdido para trás: o poste só entra no quadro em ~3,9 s; o rastreio para em vez de inventar |

Um defeito foi achado e corrigido nesta prova. O filtro de IDs de `sync.tracks` havia perdido a barra invertida (`/[^w-]/`) e descartava qualquer ID real. Antes da fase `engine`, o caminho nunca tinha sido exercitado.

**Status**: Implementado sim, Testado sim, Demonstrado sim, Validado por humano não.

---

## 8. Revisão perceptiva

O ciclo existente (takes, observação temporal, comparação, rollback, proteções, render parcial) foi mantido. Sobre ele, `creative_direction action=assess` registra uma crítica estruturada:

- **Veredito**: `keep`, `adjust` ou `rebuild`. `rebuild` devolve como próximo passo construir **outra abordagem**, não só ajustar coordenadas ou cores.
- **Evidência obrigatória** quando a origem é o modelo: `observationId`, `takeId`, quadros ou folha. Sem isso: `EVIDENCE_REQUIRED`.
- **Causas obrigatórias** fora de `keep`, cada uma com orientação de correção. São 12 tipos:
  - `semantic-understanding`;
  - `treatment-choice`;
  - `framing`;
  - `timing`;
  - `missing-material`;
  - `composition-limit`;
  - `typography`;
  - `pacing`;
  - `continuity`;
  - `sound`;
  - `review-evidence`;
  - `other`.
- **15 critérios editoriais** em forma de pergunta (relação com a narração, o que o espectador entende, se o tratamento é genérico…). São respondidos em texto, **sem notas estéticas numéricas**.
- **Origens separadas**: `model` (agente) e `human` (interface, transporte web). As medições técnicas (`observe`: cortes, palavra cortada, rosto perdido) continuam em campo próprio. Nenhuma das três se mistura com as outras.
- **Diagnóstico sistêmico**: uma causa que aparece 2 ou mais vezes e em pelo menos 30% dos trechos avaliados vira problema de sistema, com a correção sugerida no nível do vídeo e não da cena.

Resultado nos três materiais:

- avaliação sem evidência → `EVIDENCE_REQUIRED`;
- `adjust` e `rebuild` com causa registrados, com o trecho marcado para revisão;
- diagnóstico sistêmico `semantic-understanding` (2/2);
- contagem por origem `model: 2, human: 0`.

**Status**: Implementado sim, Testado sim (mecanismo), Demonstrado **parcial**, Validado por humano não. As avaliações da verificação são sintéticas: provam que o fluxo exige evidência e causa, não a qualidade de uma crítica de verdade. A interface ainda não tem botão para o usuário registrar uma avaliação; a origem `human` existe no backend.

---

## 9. Separação entre transcrição e legendas

Regras agora:

- **Transcrever não cria legenda.** O alinhamento de narração sempre transcreve. Ele só gera legendas com `captions: true` explícito ou com preferência `full`.
- **O plano declara a decisão.** Os modos são:
  - `none`;
  - `transcript`, que exige `reason` quando a preferência é `free`;
  - `custom`;
  - `phrases`: só as frases citadas, nos tempos reais da fala editada, com animação por frase. Uma frase não encontrada gera `PHRASE_NOT_FOUND`.
- **A preferência manda**:
  - `none` bloqueia (`CAPTIONS_DISABLED`);
  - `selective` só aceita `phrases`/`custom` (`CAPTIONS_SELECTIVE_ONLY`);
  - `free` exige motivo para transcrição completa (`CAPTIONS_NEED_DECISION`);
  - `full` avisa quando o plano não tem legenda (`CAPTIONS_PREFERENCE_FULL`).
- **O transporte MCP aplica os mesmos bloqueios** a `captions_generate`, `timeline_add_captions` e operações `addCaptions`, com status 409. A interface (transporte web, o próprio usuário) não é bloqueada.
- **Perfis de estilo** descrevem como a legenda fica, nunca se ela existe.
- **A revisão** só acusa falta de legenda com preferência `full`, e acusa legenda contra a preferência (`CAPTIONS_AGAINST_PREFERENCE`).
- **SRT**: `captions_export_srt source=transcript` exporta a fala editada (mapeada pela timeline) sem nenhuma legenda visível. As legendas manuais existentes continuam valendo no modo `auto`.

Resultado idêntico nos três materiais:

| Preferência | Plano | Resultado |
|---|---|---|
| free (padrão) | sem legenda | válido |
| free | transcript sem motivo | bloqueado `CAPTIONS_NEED_DECISION` |
| free | transcript com motivo | válido |
| none | transcript | bloqueado `CAPTIONS_DISABLED` |
| selective | transcript | bloqueado `CAPTIONS_SELECTIVE_ONLY` |
| selective | phrases | válido; só a frase escolhida entra na timeline (ex.: "eu vou te mostrar" em 1,4 s, 4 palavras) |
| full | sem legenda | válido com aviso `CAPTIONS_PREFERENCE_FULL` |

SRT pela transcrição, sem legenda na timeline: 12 cues (apresentador), 35 (demo) e 12 (narrado).

**Status**: Implementado sim, Testado sim, Demonstrado sim (frase seletiva aplicada; preferência salva pela UI), Validado por humano não.

---

## 10. Gêneros

A task pedia muitos gêneros sem templates. O que existe agora para isso não é uma biblioteca de estilos, e sim as peças que deixam o modelo decidir por vídeo:

- leitura do que o material mostra;
- preferências do usuário;
- direção de arte autoral;
- autoria no Creative Engine presa ao material;
- crítica com causa.

Nenhum preset novo foi criado.

A verificação cruzou três classes de material com o mesmo código, sem heurística por nome de arquivo (as consultas vêm da fala transcrita e o roteiro hipotético foi escrito como um usuário):

- apresentador (tutorial falado);
- demo de software (gravação de tela);
- documentário narrado com footage.

**Status**: Implementado parcial (as peças existem; "gênero" não é um objeto do sistema), Testado em 3 classes, Demonstrado **não**. A task proíbe produzir vídeos completos só para demonstrar, então não há peças acabadas em gêneros diferentes. Validado por humano não.

---

## 11. Acesso por MCP e pela interface

**MCP**:

- `media_semantics`, ações:
  - `status`, `pending`, `record`, `run` (provedor configurado, orçamento `maxScenes`/`perCall`);
  - `get` (com folha opcional), `search`, `match`, `track` (com `applyTo`).

  `pending`, `get` e `match` devolvem as folhas como imagens na resposta.
- `editorial_preferences` `get`/`set`, com `expectedRevision` e `userInstruction` obrigatória para agentes.
- `creative_direction` `assess` e `assessments`.
- `creative_plan_create`: `captions` com `phrases` e `reason`.
- `captions_export_srt`: `source`.
- `captions_generate`: `reason`.
- `voice_narration`: `captions`.
- `creative_composition`: `sync.tracks`.
- `art_direction`: `system=custom`.
- As ações de escrita estão na lista de edição: preferências, `record`/`run`/`track`, `assess`.

**Interface**: o painel Direção ganhou "Preferências da edição":

- legendas: livre, sem legendas, só destaques, completas;
- intensidade, objetivo, estilo, ritmo e texto na tela;
- restrições, uma por linha;
- "Salvar preferências".

O painel chama a mesma ferramenta MCP pelo transporte web, que grava como `user`. Verificado no navegador do app com armazenamento isolado: legendas `none`, intensidade `restrained` e estilo "documental e elegante" persistidos com origem `user` (revisão 9).

**Status**: Implementado sim, Testado sim, Demonstrado sim (UI), Validado por humano não.

**Limite**: os controles ficam no painel Direção existente (módulo do editor atual), não em uma ilha React nova. O editor não foi reconstruído.

---

## 12. Evidência de uso real

Os três projetos vêm da suíte de aceitação de produto. É material real: talking head 1080p, gravação de tela e footage 1080p de banco com narração. O armazenamento é isolado (`.qa/product-parity/acceptance/workspace`) e nenhum projeto real do usuário foi tocado.

| Arquivo (em `.qa/visual-intelligence/`) | Conteúdo |
|---|---|
| `<caso>/pending-*.jpg`, `pending.json` | Folhas e cenas entregues ao leitor |
| `<caso>/annotations.json` | Leituras registradas (36 cenas) |
| `report.json` | Política de legendas, SRT, `get`, `search`, `match`, roteiro hipotético, rastreio, revisão, tempos de cada chamada |
| `provider.json` | Caminho de provedor: 1 requisição com JPEG, 2 cenas temporais gravadas com `by: openai-compatible / mock-vision` |
| `engine.json`, `presenter/engine-*.png`, `presenter/engine-take-strip.jpg` | Rastreio → texto → composição → take |
| `narrated/script-match.jpg` | Cenas escolhidas para o roteiro hipotético |
| `art-direction.json` | Sistema autoral e sugestão provisória |

**Custos medidos**:

| Operação | Tempo |
|---|---|
| `record` de 7 cenas | 94 ms |
| `search` | 46–57 ms |
| `match` (11 frases, catálogo) | 314–542 ms |
| `get` com folha | 281 ms |
| Rastreio de 4–6 s a 15 fps | 1,1–1,5 s (cache: 17–19 ms) |
| `take-save` com observação | ~19 s (custo já existente) |

O verificador pode ser repetido por fases:

```bash
node scripts/verify-visual-intelligence.js --phase prepare
```

```bash
node scripts/verify-visual-intelligence.js --phase verify
```

```bash
node scripts/verify-visual-intelligence.js --phase provider --cases narrated
```

```bash
node scripts/verify-visual-intelligence.js --phase engine --cases presenter
```

Entre `prepare` e `verify`, o modelo conectado olha as folhas e escreve `annotations.json`. Esse é o fluxo do provedor `agent`.

---

## 13. Limites que permanecem

- **Ninguém validou por humano.** As leituras, as escolhas de cena e as avaliações foram feitas e conferidas pelo modelo que conduziu a task.
- **A qualidade semântica depende do modelo que lê.** Com o provedor `agent`, ler 1 hora de material (centenas de cenas) consome a conversa. O caminho em lote (`run`) existe, mas só foi exercitado contra um servidor simulado. A API da Anthropic não foi chamada.
- **A busca é lexical.** Não há embeddings: sinônimos e metáforas dependem de a leitura trazer os termos. Há ruído de prefixo.
- **O detalhe temporal ainda é por quadros.** Uma ação rápida entre dois quadros representativos pode passar despercebida.
- **O rastreio é só translação.** Não estima escala nem rotação, não readquire o alvo depois de oclusão ou saída do quadro, e parte de uma caixa desenhada na resolução da folha.
- **A crítica estruturada ainda não tem entrada humana na UI**, e a verificação usou avaliações sintéticas.
- **A direção de arte autoral não foi usada em uma peça real** nesta etapa.
- **As preferências não são vinculantes para tudo.** Intensidade, ritmo e estilo são consultados pelo agente, mas só a preferência de legenda tem bloqueio técnico. As demais dependem de o modelo respeitar, e a revisão ainda não as confronta.
- **As preferências ficam no painel Direção existente**, não em componente React próprio.

---

## 14. Próximos gargalos

1. **Validação humana**. Pôr uma pessoa para:
   - comparar sugestões de `match` com as escolhas dela em material novo;
   - avaliar trechos pela UI (origem `human`).

   Sem isso não há como medir se a leitura melhora a edição.
2. **Recuperação semântica além do léxico**. Embeddings multimodais locais opcionais, instalados pelo usuário e sem download automático, ou reordenação dos candidatos pelo provedor configurado. A forma das leituras não precisa mudar.
3. **Leitura em lote com orçamento real**. Exercitar `run` contra um provedor real (local via Ollama/LM Studio, ou pago com autorização), medir custo por minuto de material e priorizar cenas que entram na timeline.
4. **Revisão contra preferências**. Confrontar intensidade, ritmo e restrições na evidência, como já é feito com legendas.
5. **Rastreio mais robusto**: escala, reaquisição pela leitura do modelo nos pontos `needsTemporal`, e caixa refinada em quadro de resolução cheia.
6. **Avaliação humana na interface**: botão de avaliar trecho no painel Direção, gravando como `human`, e exibição do diagnóstico sistêmico.
7. **Peças reais em gêneros diferentes**, quando a produção de vídeos for autorizada, usando direção de arte autoral e autoria presa ao material.

---

### Arquivos tocados nesta etapa

Novos:

- `src/core/editorial-preferences.js`
- `src/core/scene-semantics.js`
- `src/core/vision-providers.js`
- `src/core/motion-track.js`
- `scripts/verify-visual-intelligence.js`
- `docs/CREATIVE_STUDIO_VISUAL_INTELLIGENCE.md`
- `docs/images/visual-intel-*.jpg`

Alterados (vários já tinham mudanças não commitadas de etapas anteriores, que foram preservadas):

- **Core**: `creative-plan-service.js`, `style-profiles.js`, `review-evidence.js`, `caption-service.js`, `skill-execution.js`, `voice-service.js`, `media-intelligence-service.js`, `creative-engine.js`, `creative-direction.js`, `art-direction.js`.
- **Runtime do Creative Engine**: `src/assets/creative-runtime/creative-kit.js`.
- **MCP**: `src/mcp/tools/{index,direction,editor}.js`, `src/mcp/schemas/{direction,editor,index,voice,creative,depth,production}.js`, `src/mcp/prompts/index.js`.
- **Interface**: `web/editor/js/direction.js`, `web/editor/editor.css`.
- **Scripts**: `scripts/verify-product-parity.js`, `verify-editorial-pilot.js`, `verify-presenter-depth.js`, `agent-production-acceptance.js`. As chamadas de legenda passam motivo explícito.
- **Configuração**: `package.json` (`check` inclui os módulos novos) e `.claude/launch.json` (configuração de QA isolada).

O Qwen3-TTS não foi alterado. Em `voice-service.js`, só o alinhamento deixou de criar legendas por conta própria.
