# Editorial Director, cenas narrativas e revisão criativa

Esta camada decide **o que** mostrar e **quando**, a partir do sentido da fala. A meta é que o Phanes monte sozinho um vídeo explicativo com cenas progressivas, identidade visual consistente e revisão crítica.

O nível de qualidade buscado é o do vídeo de referência analisado em `docs/sistemas/CREATIVE_STUDIO_BENCHMARK_EDITING.md`. Ele não foi copiado e não entra no Git nem no instalador.

Ela reaproveita o que já existe:
- timeline, compositor e Creative Engine (sandbox Chromium, evidência determinística, aprovação);
- transcrição e legendas;
- sound design.

Nada foi duplicado.

## Módulos

| Arquivo | Papel |
|---|---|
| `src/core/direction/art-direction.js` | Direção de arte por projeto: 4 sistemas originais (`night-lab`, `studio-paper`, `signal`, `clean-light`) com paleta, fontes embarcadas, escala tipográfica relativa ao quadro, margens/grade, fundo, brilho, movimento e transição. O sistema é escolhido pelo tom do conteúdo (preto/vermelho não é padrão). Um hash dos tokens permite detectar deriva de estilo. |
| `src/core/creative/narrative-scenes.js` | Layouts de cenas com **estados persistentes**: `flow`, `comparison`, `list`, `timeline`, `data`, `statement`, `evidence` e `concept`. Ícones de linha são originais. O texto é medido e ajustado (quebra e redução até o mínimo legível). O runtime é uma função pura de `t`, determinística no worker do Creative Engine. Cada cena gera um relatório: menor texto, overflow, elementos visíveis, ocupação, estados e instantes de revelação. |
| `src/core/direction/editorial-director.js` | `analyze`: frases → papéis → blocos com importância, assunto, objetivo e estrutura. `plan`: decisão cena/plano base com justificativa e alternativas rejeitadas, janela pela fala e orçamento de cobertura por modo. Também `edit`, `build`, `approve`, `apply` e `rough-cut` (pausas e falsos começos). |
| `src/core/review/editorial-review.js` | Revisor criativo: checagens por cena e globais, folha de quadros (cenas + timeline nas bordas), 12 critérios com nota, veredito e `autofix` local com limite de ciclos. |
| MCP `editorial_director` | Ações `analyze`, `plan`, `get`, `edit`, `art`, `set-art`, `build`, `approve`, `apply`, `review`, `autofix` e `rough-cut`. São 139 ferramentas no total. `build` e `autofix` exigem o escopo de render. |

### Como o diretor decide

As decisões vêm do papel da frase no argumento, não de palavras soltas.

**Mapeamento de papel para cena:**

| Papel na fala | Cena gerada | Regra |
|---|---|---|
| Processo ("o processo tem quatro etapas", "primeiro… depois… em seguida… por fim") | `flow` | Precisa de 3 ou mais etapas. Cada nó é revelado no instante em que a etapa é dita. |
| Contraste antes/agora | `comparison` | Precisa dos dois lados. |
| Número dito | `data` | Só entram valores que aparecem na transcrição, e a fonte é declarada. |
| Pedido para olhar a tela ("veja na tela…") | `evidence` | Só com gravação real. Sem material real, a fala fica no plano base, com o motivo registrado. |
| Enumeração paralela | `list` | — |
| Abertura | `statement` | Usa a frase que formula o problema. |
| Conclusão | Callback do `flow` | Retoma o fluxo anterior quando ele existe. |
| Exemplo, CTA, fala corrente | Plano base | Nenhuma cena. |

**Orçamento de cobertura por modo** (natural 35%, dinâmico 50%, motion 60%, mais 15% quando o plano base é captura de tela):
- descarta primeiro as cenas opcionais de menor importância;
- cenas estruturais (processo, evidência, comparação, dado) não são descartadas.

**Janela de cada cena:**
- segue a frase-fonte;
- sobreposições são divididas;
- respiros menores que 0,6 s são unidos, para não piscar o plano base.

### O que o revisor verifica

| Critério | Códigos |
|---|---|
| Comunica a ideia | `SCENE_OFF_TOPIC`, `ITEM_OFF_SPEECH` (callbacks são reconhecidos) |
| Hierarquia | `TEXT_DUPLICATES_SPEECH` (cena que só legenda a fala), `LABEL_VERBOSE` |
| Legibilidade | `TEXT_TOO_SMALL`, `TEXT_OVERFLOW`, `TEXT_READ_TIME` |
| Escala e ocupação | `SCENE_UNDERFILLED`, `OUT_OF_FRAME` |
| Densidade | `CLUTTER` |
| Animação a serviço da narrativa | `STATIC_SCENE`, `NO_EVOLUTION` (luma dos quadros), `REVEAL_OFF_SPEECH`, `CONCLUSION_RUSHED` |
| Continuidade e transições | `FLASH_OF_BASE`, `SCENES_OVERLAP`, `RETURN_MID_SENTENCE` |
| Estilo | `STYLE_DRIFT` |
| Legendas competindo com a cena | `CAPTIONS_OVER_SCENE` |
| Som e movimento | `SFX_BUSY` |
| Honestidade | `INVENTED_DATA`, `FICTIONAL_EVIDENCE` |
| Ritmo | `OVER_DIRECTED`, `LONG_BASE_STRETCH` |

**Veredito:**
- Um vídeo tecnicamente correto **nunca** sai `approved` sem aprovação visual de cada cena: o veredito fica `needs-visual-review`.
- `autofix` só aplica correções locais: `condense`, `retime`, `extend`, `join`, `hide-captions` e `rebuild`.
- O limite é de 2 ciclos por cena e 3 revisões; acima disso, a correção é recusada.

## Piloto autônomo

O script é `scripts/verify/verify-editorial-pilot.js`, com as fases `build` e depois `finish`. O armazenamento fica isolado em `.qa/runs/editorial-pilot/workspace` (fora do git), que a fase seguinte relê.

### Material

Uma gravação de tela **real** de 81,4 s do editor do Phanes, com narração em português.

- Narração: TTS local do Windows (Microsoft Maria), com pausas reais, uma pausa longa e uma retomada ("Depois, usa essa." seguido da frase completa).
- Roteiro: 11 frases, todas verdadeiras sobre o produto. O "14 de 14 verificações" corresponde ao cenário de apresentador verificado no repositório.
- Gravação: feita pelo agente com puppeteer-core sobre o servidor local, com ações agendadas (tocar, abrir Inteligência e transcrição, clicar num horário, abrir Mídia e Revisar).

**Limitação declarada:** não há apresentador filmado. O plano base é a captura de tela, e a narração sintética **não** serve como prova de sincronia labial.

### Passo a passo

| Etapa | Quem | Resultado |
|---|---|---|
| Importar e transcrever (Whisper local) | Autônomo | 80,35 s de fonte |
| `rough-cut` | Autônomo | 16 trechos; −8,71 s de pausas e o falso começo "Depois, usa essa." → **71,64 s** |
| Legendas, `analyze` e `plan` (modo motion) | Autônomo | Assunto "transcrição, fala, vídeo"; objetivo "explicar como algo funciona"; 7 blocos. Direção de arte `night-lab`, escolhida pelo tom (5 termos de tecnologia). |
| `build`: 5 cenas no Creative Engine | Autônomo | 5/5 renderizadas, determinísticas, ~170 s |
| Revisão 1, `autofix` e revisão 2 | Autônomo | Veja abaixo |
| Anotar regiões da tela (transcrição, preview, painel de direção) | **Agente** (entrada do `plan`) | Usadas para o foco do zoom na evidência |
| Inspeção visual dos quadros, 4 edições e aprovação de 6 cenas | **Agente** (`agent-review.json`) | Veja abaixo |
| `apply`, sound design, revisão final, export e QA do export | Autônomo | MP4 1080p30, **72,04 s**, 9 SFX pontuais, 0 erros técnicos |

### Decisões editoriais (cena a cena)

| Cena | Trecho | Tipo | Por quê | Alternativa rejeitada |
|---|---|---|---|---|
| s1 | 0–6,5 s | `statement` "Da gravação bruta a um vídeo que **prende**" | A abertura formula o problema e dá o eixo do vídeo. | Plano base: o início sem tese demora a prender. |
| — | 6,5–9,1 s | Plano base | "É isso que o Phanes tenta resolver" se sustenta sozinha. | — |
| s2 | 9,1–28,0 s | `flow` Transcrição → Cortes → Planejamento → Revisão | A fala descreve 4 etapas encadeadas. Cada nó entra quando a etapa é dita e o conjunto recentraliza. | Lista (não mostra dependência) e statement (só resumiria). |
| s3 | 29,6–37,0 s | `evidence` | "Veja na tela do editor": gravação real do editor em janela, com zoom 2x na transcrição citada. | Diagrama abstrato onde existe material real. |
| s4 | 37,0–50,9 s | `comparison` Antes/Agora | Contraste explícito na fala. O lado "Antes" esmaece; o segundo ponto ("fala forte, imagem limpa") entra quando é dito. | Statement perderia um lado. |
| s5 | 50,9–56,9 s | `data` 14/14 | Número dito na narração, com anel e contador. A fonte é declarada. | Texto puro não dá proporção. |
| s6 | 56,9–67,4 s | Plano base | A enumeração do revisor virou `list`, mas foi descartada pelo orçamento (menor importância). A fala se sustenta e dá um respiro antes do fechamento. | — |
| s7 | 67,4–72,0 s | `flow` callback "Em resumo" + "menos efeito por efeito" | Retoma o fluxo da s2 com tudo aceso e fecha o argumento. Foi **reativada pelo agente** contra o orçamento. | Statement repetiria o formato da abertura. |

### Problemas encontrados pela revisão e correções

**Autônomo** (revisão 1 e `autofix`):
- `TEXT_DUPLICATES_SPEECH` em s4: rótulos condensados.
- `REVEAL_OFF_SPEECH` em s5: o valor entrava 1,8 s depois de dito e foi re-sincronizado.
- `TEXT_DUPLICATES_SPEECH` em s1: o `autofix` não resolveu e o caso ficou para o agente.

**Agente, após inspecionar `scenes-before-approval.jpg`:**
- **s1:** o texto ainda repetia a fala. Reformulado como tese curta, com ênfase em "prende".
- **s3:** havia dois problemas.
  - O segundo foco (Preview) caía num trecho em que o preview gravado fica **preto**.
  - O zoom de 1,7x deixava a transcrição pequena.

  Ficou um único foco na transcrição, a 2x.
- **s4:** o rótulo estava truncado ("…explicar alguma") e havia um rótulo agramatical. Os dois foram reescritos e o segundo ponto da fala foi incluído no seu instante.
- **s7:** reativado. Sem ele, o fluxo nunca é retomado.

**Revisão final:** `approved-with-notes`, com notas 1,0 em comunica, hierarquia, legibilidade, escala, densidade, continuidade, estilo, legendas, som e honestidade.
- `OVER_DIRECTED`: as cenas cobrem 80% contra o orçamento de 75%. É consequência da reativação da s7, aceita conscientemente.
- `RETURN_MID_SENTENCE` (info) na s2.

**Bugs do próprio sistema revelados pelo piloto e corrigidos:**
- **Seleção da tese:** a regex chegou ao disco com caracteres de backspace no lugar de `\b`, então a abertura mostrava "Gravar é a parte fácil" em vez da frase do problema.
- **Não determinismo da evidência:** no worker do Creative Engine, o primeiro seek após carregar o vídeo podia apresentar um quadro ~1 s antigo. Agora o seek confere o `mediaTime` apresentado via `requestVideoFrameCallback` e repete até bater. O `verify-creative-engine` passa.
- **Reativar uma cena descartada:** ela perdia o tipo e mantinha tempos absolutos. Agora os tempos são relativizados para todas as cenas e o tipo é restaurado.
- **Callback de recap:** o revisor o acusava como "fora da fala" e "excesso de texto". Agora reconhece os itens retomados.

### Resultado visual

Evidências em `.qa/editorial/pilot/evidence/` (gitignored):
- `pilot-final.mp4`
- `export-progression.jpg` (24 quadros ao longo do vídeo)
- `editorial-review-sheet.jpg`
- `scenes-before-approval.jpg`
- `evidence.json` (log completo)

O vídeo alterna plano base (captura de tela com legenda) e cenas em tela cheia de identidade única: fundo escuro em grade, Inter, acento teal. As cenas crescem por estados (o fluxo ganha nós, a comparação ganha o segundo lado, o dado conta até 14/14) e o fechamento retoma o fluxo da explicação.

## Limitações honestas em relação à referência

Isto **não** atinge a qualidade do vídeo de referência.

1. **Não há apresentador real.** O eixo da referência é um apresentador carismático. Aqui o plano base é uma captura de tela, visualmente mais fraca, e a narração é TTS: não prova lip sync nem entrega a energia de uma pessoa.
2. **Escala e riqueza das cenas.** A referência usa elementos grandes, ilustrações e ícones expressivos, brilho e profundidade. Aqui os nós do fluxo e os painéis ocupam uma faixa central modesta. O visual é limpo, mas sóbrio, com menos "momentos-assinatura".
3. **Abertura das cenas.** A comparação e o dado passam ~2 s mostrando só o sobretítulo enquanto a frase introdutória é dita. O revisor ainda não detecta esse "início vazio".
4. **Evidência limitada pelo material.** A UI gravada em 1080p continua pequena mesmo com zoom 2x. O enquadramento corta o rosto do vídeo dentro do editor, e o fim do trecho mostra o preview preto do projeto gravado. Só regravando em resolução maior e com foco planejado.
5. **Heurísticas de linguagem PT/EN por regras.** Funcionam para falas explicativas bem estruturadas. Falas soltas, ironia ou argumentos implícitos não são entendidos, e o agente precisa editar o plano via `edit`.
6. **Regiões da tela anotadas pelo agente.** O diretor ainda não localiza sozinho onde está o elemento citado numa gravação de tela.
7. **Loudness.** O export mediu −24,2 LUFS integrados, abaixo do usual para web (−14 a −16). A normalização final não faz parte desta camada.
8. **Uma única execução-piloto.** O formato vertical, os outros sistemas de arte e outros tipos de cena (`timeline`, `concept`) foram renderizados só em testes de layout, não num piloto completo.

## Como reproduzir

```bash
node scripts/verify/verify-editorial-pilot.js build
```

Depois de inspecionar os quadros, escreva `.qa/runs/editorial-pilot/agent-review.json` com `edits` e `approvals` e rode:

```bash
node scripts/verify/verify-editorial-pilot.js finish
```

A gravação de entrada é a fixture `editorial/pilot-raw.mp4` (`npm run qa:fixtures`, ver `scripts/README.md`) e não é distribuída.
