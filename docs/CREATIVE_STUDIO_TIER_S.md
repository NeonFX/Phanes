# Creative Studio — Avaliação "Tier S" e reformulação do MCP

**Metas estudadas:** `references/benchmark-editing.mp4` (15:27, explicação longa com apresentador e inserts motion) e o anúncio de 32 s do X (motion design publicitário com locução).
**Objetivo:** o MCP deve **guiar** um agente até esse nível de edição — sem cenas, textos, estilos ou assets copiados e sem regras hardcoded por vídeo.
**Gatilho:** o protótipo de motion feito pelo próprio agente saiu **mudo de efeitos e trilha**. Nenhuma ferramenta pediu som, nenhuma checagem avisou e o sound design automático não enxergava os eventos dentro da composição.

## 1. O que as referências medem (números, não estética)

Medições com scripts próprios (`.qa/tier-s/audiostats.js`, `soundmap.js`, `baseline.js`). O canal lateral (L−R) remove a voz centralizada e expõe trilha e efeitos. Para o X, a análise foi feita no navegador interno (`captureStream` + Web Audio, janelas de 20 ms).

| Medida | Benchmark (15 min) | Anúncio X (32 s) | Nosso protótipo |
|---|---|---|---|
| Fala cobrindo a timeline | 99% (208 palavras/min; jump cuts tiram quase toda pausa) | quase contínua | contínua |
| Trilha musical | contínua em seções; some em trechos (min 6–7 e 10–11 caem para −60 dB) | presente em 92% do tempo | **nenhuma** |
| Nível da trilha | ~20–26 dB abaixo da voz (central −21 LUFS, lateral −47) | ~19 dB abaixo da voz | — |
| Eventos sonoros perceptíveis | whooshes terminando no corte (13,9 s; 155,2 s; 157,25 s), stings tonais (~700 Hz), impactos, *drop-out* antes de revelar (3,8 s) | ≈ 1 evento a cada 1–1,5 s (33 transientes laterais, 14 rajadas de agudos, pops nas pausas) | **0** |
| Impactos (pops) nos cortes | 2,3× acima do acaso (30% dos cortes vs 13% em tempos aleatórios) | idem, densidade alta | — |
| Loudness integrada | −18,3 LUFS | — | −16,5 (sem trilha) |

Leituras:

1. **Som é metade da peça.** Os dois exemplos têm cama musical quase sempre e um efeito a cada beat visual relevante. No anúncio, a densidade é de 40–60 eventos/min; no benchmark ela se concentra nos inserts gráficos e as transições importantes recebem whoosh/impacto alinhado ao corte.
2. **A trilha tem estrutura.** Ela entra, cai e some em seções; há *drop-outs* (silêncio de ~0,3 s) imediatamente antes de revelações fortes.
3. **Hierarquia de mixagem.** A voz fica sempre por cima; a trilha fica 15–25 dB abaixo; impactos chegam perto da voz nas pausas, enquanto UI, cliques e whooshes ficam claramente abaixo.
4. **Visual (benchmark):** objetos persistentes que evoluem (card → riscado → setas → novo card), legendas editoriais em etapas, ênfase com traço desenhado à mão que se refaz, retorno ao apresentador entre inserts, sistema visual pequeno e coerente. Esses itens já estão no `CREATIVE_STUDIO_BENCHMARK_EDITING.md`.

## 2. Diagnóstico do MCP antes desta reformulação

| Área | Problema | Efeito no agente |
|---|---|---|
| Orientação | O servidor não envia `instructions`; são 148 tools (~154 KB de catálogo). Os prompts `youtube-narrative-edit` e `cinematic-trailer-cut` citam tools antigas (`motion_create_composition`, template `cinematic-title`). | O agente escolhe um caminho (ex.: só `creative_composition`) e nada o lembra de som, trilha e mixagem. |
| Eventos de composição | `sound_design` via uma composição inteira como **um único `reveal`** no início do clipe. Composições anexadas em vários trechos ignoravam o `inPoint`. | Uma peça motion de 18 s recebia, no máximo, 1 efeito. |
| Densidade | O orçamento era fixo por modo (motion 12/min, dynamic 7/min, natural 3/min), sem distinguir apresentador de insert. | Ficava muito abaixo dos 40–60/min de um anúncio e dos inserts do benchmark. |
| Trilha | Só o plano criativo (`creative_plan` com papel `music`) colocava trilha. O fluxo de composições não tinha cama musical automática. | Composições não recebiam trilha. |
| Gramática | Não havia riser antes de revelar, *drop-out* antes de impacto nem camada pré-hit. | Mesmo com SFX, o resultado soava "plano". |
| QA | Nada avisava "peça sem SFX", "sem trilha" ou "densidade abaixo do formato". | O export passava limpo, mudo. |
| Loudness | O export usava −16 LUFS como padrão e o QA de mixagem assumia −14. | Pílula falsa no protótipo (−14) e alvo ambíguo. |

## 3. Reformulação (implementada nesta etapa)

1. **Instruções do servidor MCP** (`src/mcp/guide.js`): o padrão de produção chega a todo cliente na inicialização. Cobre o caminho por tipo de trabalho, a regra de que som é obrigatório, as barras de qualidade e o ciclo de verificação. Recurso `studio://guide/tier-s` com o padrão completo e os números medidos. Prompt novo `tier-s-production` e prompts antigos atualizados para as tools atuais.
2. **Canal de eventos da composição** (`src/core/composition-events.js`):
   - **Declarados:** o agente marca os beats da cena com `creative_composition action=events` ou `soundEvents` no `create`. Isso fica fora do hash, então não exige novo render.
   - **Medidos:** a energia de movimento do render final aprovado é medida quadro a quadro, a 96×54 em cinza. Ela vira eventos `land`, `pass`, `reveal` ou `swap`, com cache pelo hash do arquivo.
   - O `sound_design` usa os declarados e, na falta deles, os medidos, respeitando `start`/`inPoint`/`speed` de cada trecho anexado.
3. **Gramática sonora por formato** (`sound_design`):
   - Modos novos: `ad` (anúncio/motion, cama + 40/min), `explainer` (apresentador calmo + inserts densos) e `short`.
   - Orçamento separado para **inserts** (composições, gráficos, títulos, efeitos) e para **base** (apresentador).
   - **Riser** antes dos beats fortes; **cama musical automática** (biblioteca local `music` ou cama sintetizada) com nível relativo à voz e ducking.
   - **Drop-out** da trilha (~0,3 s) antes das revelações mais fortes.
   - Ação `audit` com o relatório de prontidão sonora.
4. **Gate de prontidão:** `qa_analyze_project` inclui a auditoria sonora e `render_export` devolve `soundReadiness` (não bloqueia) quando faltam SFX, trilha ou cobertura de inserts, ou quando a densidade fica abaixo do formato. Cada aviso traz a correção (`sound_design apply`).
   - As checagens de densidade (`mix-check` e `review_get_evidence`) agora seguem o formato. Antes, o perfil de talking head emitia *warning* acima de ~7,5 SFX/min e empurrava o agente a tirar som de peças motion.
5. **Loudness:** há um alvo padrão único, `DEFAULT_MASTER_LUFS = −14` (YouTube/Shorts), usado no export, no render legado e no QA. Os presets de `audio_balance` continuam definindo o alvo por projeto.

### Detalhes do detector de beats
Grade 6×3 sobre o render a 96×54 px (cinza, 30 qps). Um beat é um *onset* local: a mudança numa região sobe a partir de ~0,33 s de quietude relativa. Regiões que disparam juntas (±0,1 s) formam um beat:
- **Força:** intensidade + área.
- **Tipo:** pico curto em área pequena = `card-in` (pop); em área grande = `land` (impacto); movimento sustentado = `pass` (whoosh), ou `reveal` quando sai de quietude; troca de quase toda a tela = `swap`; movimento grande que para de repente = `land` no quadro do assentamento.
- **Limite:** 1,5 beat/s. O `sound_design` escolhe pelo orçamento do formato.

## 3b. Validação (cópia isolada do protótipo, sem tocar no original)

Pacote leve do protótipo importado em `.qa/tier-s`; as ferramentas rodaram pelo MCP, como um agente faria (`.qa/tier-s/validate.js`).

| Etapa | Resultado |
|---|---|
| `sound_design audit` (antes) | `needs-sound`: NO_SFX, NO_MUSIC_BED, INSERT_SILENT |
| `creative_composition events` | 26–27 beats medidos no render aprovado (pops, whooshes, entradas, assentamentos) |
| `sound_design apply` (formato inferido: `ad`) | 14 SFX nos beats (46,7/min), 2 risers, cama `bed-drive` com ducking, 1 drop-out antes do beat mais forte |
| `sync-report` | 0 órfãos, desvio máximo 0 ms entre impacto e beat |
| `audio_balance shorts` → `audit` (depois) | `ready`, sem avisos |
| Export 1080p | −14,2 LUFS (antes: −16,5, só voz); trilha presente em 92% do tempo (anúncio do X: 92%) |

Chamadas internas (`presenter_fx`, `editorial_director`, `direction_storyboard`) ressincronizam só os SFX (`music: 'keep'`); apenas um `sound_design` explícito cria ou troca a trilha. O tempo de pico dos ~340 sons gravados passou a ter cache em disco: o primeiro `sound_design` de um processo caiu de 361 s para 11 s.

O que **não** foi validado: escuta humana. A cama sintetizada é simples. Densidade e posição batem com as referências, mas o timbre de uma trilha licenciada e de uma biblioteca profissional de SFX (Sonniss, já suportada) é o que separa "correto" de "Tier S".

## 4. O que ainda falta para o Tier S (próximas etapas)

- **Música licenciada de verdade:** as camas sintetizadas são funcionais, mas simples. Para soar como as referências, é preciso importar uma biblioteca de música autorizada (mesmo fluxo de `register-library` com `confirmRights`) e selecionar por clima, BPM e seção.
- **Corte no beat:** usar `audio_detect_beats` da trilha escolhida para expor os beats no `__creativeContext` e ajustar cortes e entradas do motion ao pulso.
- **EQ dinâmico na trilha:** hoje há ducking de banda larga; as referências mostram a trilha "cavada" só na faixa da voz.
- **Revisão perceptiva de som:** escutar trechos (o MCP já envia `_audio`) com critérios explícitos — whoosh termina no corte? impacto em cima de palavra?
- **Sistema visual:** primitivas para traço à mão que se redesenha, objetos persistentes entre estados e legendas editoriais em etapas (já descritas no documento do benchmark), expostas como componentes do kit.

**Critério:** o agente, sem ajuda humana, deve entregar uma peça que **soe** e **pareça** profissional. A verificação técnica é necessária; a escuta e a inspeção visual continuam obrigatórias.
