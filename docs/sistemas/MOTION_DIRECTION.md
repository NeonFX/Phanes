# Direção de movimento e edição guiada por referência

Esta entrega aprofunda a edição autônoma do Phanes a partir de três referências estudadas em movimento:

| Referência | Duração | Planos | Duração média | Mediana | p90 | Máximo |
|---|---|---|---|---|---|---|
| Reveal | 50,85 s | 36 | 1,41 s | 1,27 s | 2,3 s | 3,77 s |
| Raw vs Edited | 43,45 s | 34 | 1,28 s | 1,23 s | 2,2 s | 2,87 s |
| AIS Live Ad | 49,7 s | 26 | 1,91 s | 1,73 s | 3,07 s | 3,83 s |

Também foram estudados o Herk Edit Kit, o `EDITING-PLAYBOOK.md` e o `MOTION_PHILOSOPHY.md`. As referências inspiraram técnicas, não conteúdo: nenhuma marca, cena, asset, fonte proprietária ou música delas foi copiado. O perfil editorial derivado contém só medidas e regras, nunca material das referências.

## O que as referências fazem (gramática observada)

### AIS Live Ad

**Cenário e luz:**
- fundo de papel quente;
- objetos de argila fosca e neutra, com um único acento de cor para "a solução";
- luz-chave suave com sombras longas;
- feixe de janela atravessando a cena.

**Metáforas:**
- uma metáfora por beat;
- objetos que interagem: cadeiras vazias que depois se enchem (callback), um bloco que voa da palavra do título para dentro de um laptop, um hub que reúne cartões.

**Tipografia:** título curto em negrito terminado em ponto ("Título."), com uma linha secundária esmaecida.

**Layouts:**
- split com o gráfico em cima, o apresentador embaixo e a legenda na emenda;
- punch-in no rosto;
- "cartão" de papel com título e imagem real emoldurada.

### Herk

**Mockups literais de interface:**
- terminal digitando;
- transcrição correndo;
- forma de onda encolhendo com contador;
- trilha de legendas.

**Legendas e ritmo:**
- legendas em maiúsculas com uma palavra de destaque em serifa ou cor;
- cortes secos;
- marcadores de lista;
- SFX presos à ação na tela.

### Comum às três

- Primeiro corte na primeira palavra forte.
- Planos de cerca de 1,2 a 2 s.
- Representação alternada conforme o sentido da fala.
- Título que nunca repete literalmente a narração.
- Final que retoma o gancho.

## O que já existia

**Creative Engine** (`creative-composition/1`):
- Chromium isolado sob Job do Windows;
- contrato `__creativeRender(t)` ou timeline GSAP pausada;
- prova de determinismo por tempo embaralhado;
- WebM com alfa;
- revisão vinculada ao hash da fonte e da renderização;
- catálogo Herk/HyperFrames.

**Plano criativo** (`creative-plan-service`):
- estrutura em beats;
- B-roll, legendas karaokê, biblioteca de SFX e música, ducking;
- compilação para operações da timeline canônica;
- ancoragem por palavra para áudio e gráficos.

**Referências e exportação:**
- `creative_reference` inspecionava frames e salvava observações subjetivas;
- compositor em canvas;
- exportação FFmpeg/NVENC;
- `qa_analyze_export`.

## O que foi corrigido

| Problema | Correção |
|---|---|
| Overlays com `filter: blur`, `mix-blend-mode` e `feTurbulence` deixavam a composição **não determinística** (frames diferentes conforme a ordem de captura). | O kit desenha luz, vinheta e grão em canvas, com grão semeado. |
| Vídeo dentro da composição: o evento `seeked` não garante que o novo quadro já foi apresentado, então o último quadro saía diferente. | `creative-render-worker.js` passa a esperar também `requestVideoFrameCallback`, com timeout. |
| Texturas de texto em 3D eram desenhadas antes da fonte carregar e saíam em serifa de fallback. | `textTexture` redesenha após `document.fonts.load`. |
| O cliente MCP caía ("Connection closed") ao receber três PNGs 1080×1920 em base64. | A ferramenta devolve prévias JPEG de até 720 px. A evidência PNG completa continua em disco. |

## O que foi aprimorado

### 1. Palco 3D reutilizável: `creative/stage`

Arquivo: `src/assets/creative-runtime/stage-kit.js`, original, cerca de 330 linhas.

É servido pelo próprio worker e entra no import map e na chave de cache das composições. Não é um renderizador novo: é uma biblioteca para as composições em código que já existiam.

**Palco e acabamento:**
- `createStage`: renderer com tone mapping ACES, sombras suaves, piso infinito com névoa, luz-chave, preenchimento e contraluz, e paletas `paper` e `night`;
- `paperOverlay`: feixe de janela, sombra de caixilho, vinheta e grão, todos deterministas.

**Materiais e objetos:**
- materiais `clay`, `gloss` e `metal`;
- geometria arredondada;
- objetos básicos: caixa, cartão com rótulo, cadeira, figura, laptop, disco e prédio com janelas que acendem;
- `connector`: tubo que se desenha com um pulso de energia.

**Movimento:**
- entradas `drop`, `rise`, `pop`, `fly` e `tilt`, com assentamento elástico;
- `cameraRig`: keyframes de câmera com deriva;
- `headline`: título "Título." com palavra de acento cronometrada na fala;
- `typeText` e `ticker` para mockups literais.

### 2. Perfil editorial: `reel-reference-v1`

Arquivo: `src/assets/creative-direction/reel-reference-v1.json`.

O perfil contém:
- ritmo medido nas três referências;
- layouts;
- modos visuais com a regra de quando usar cada um;
- 8 regras de decisão;
- gramática de legenda, movimento e som;
- antipadrões.

O `creative_reference` ganhou duas ações:
- `profiles`: lista os perfis embutidos e os do projeto;
- `measure`: calcula o ritmo de cortes de uma referência importada. O resultado também é gravado no `save`.

### 3. Auditoria de direção que influencia o plano

Arquivo: `src/core/direction/motion-direction.js`.

Com `direction.referenceProfile` no plano, o `creative_plan_validate` reconstrói a sequência real de planos visíveis (composições acima do B-roll, que fica acima do clipe principal) e aponta:

| Código | O que aponta |
|---|---|
| `DIRECTION_SLOW_RHYTHM` / `FRANTIC_RHYTHM` | ritmo lento ou frenético |
| `SHOT_TOO_LONG` | plano longo demais (exceto com `hold`) |
| `LATE_FIRST_CUT` | primeiro corte tardio |
| `MODE_REPEATED` | o mesmo modo visual três vezes seguidas |
| `METAPHOR_REUSED` | metáfora reutilizada (exceto com `callback`) |
| `SPEAKER_ABSENT` | apresentador ausente por tempo demais |
| `TITLE_REPEATS_NARRATION` | título que repete a fala |
| `UNANCHORED_VISUAL` | visual não ancorado na fala |
| `NO_CALLBACK` | final sem callback |

As estatísticas entram em `estimate.direction`.

### 4. Layouts verticais com enquadramento calculado

`layoutFraming` converte `split-top`, `split-bottom`, `punch-in`, `card` e `full-visual` em escala, deslocamento e corte no lugar. Os campos são os mesmos da transformação canônica, sem tipo de clipe novo.

Na prática:
- o rosto ou assunto fica no foco pedido;
- a legenda fica na emenda ou na área segura;
- `zoom` e `focus` também servem para tirar do quadro legendas queimadas do material de origem.

### 5. Composições ancoradas na palavra

Itens, B-roll e composições do plano aceitam:
- `layout` e `mode`;
- `atItem` + `atWord` (com `lead` e `offset`);
- `hold` e `callback`.

A mesma composição pode aparecer mais de uma vez. O ID de clipe recebe sufixo, e a timeline canônica continua igual.

### 6. Orientação do agente

`src/mcp/prompts/index.js` passa a orientar o agente a:
- usar o perfil;
- escolher o modo visual pelo sentido da fala;
- ancorar na palavra;
- importar `creative/stage` antes de reinventar cena;
- manter um mundo contínuo com callback.

## Demonstração

**Peça:** "Energia é um sistema", 9:16, 1080×1920, 30 fps, 20,07 s.

**Arquivos:**
- vídeo final: `.qa/motion-direction/energia-sistema-final.mp4`;
- fontes das composições: `.qa/motion-direction/comps/`;
- folhas de quadros revisadas: `.qa/motion-direction/revisao-3d.png` e `.qa/motion-direction/revisao-cortes.png`.

**Narração:** voz local do Windows (SAPI pt-BR), transcrita com Faster-Whisper local. Não houve geração paga nem créditos usados.

### Sequência e técnicas

| Tempo | Plano | Técnica (inspiração) |
|---|---|---|
| 0–1,36 s | Chaminés reais em tela cheia, push-in | B-roll literal na primeira palavra (playbook) |
| 1,36 s, em "não" | Corte para o mundo 3D: cidade de argila dependente de uma usina | Metáfora 3D de objetos em papel e argila com luz de janela (AIS); corte ancorado na palavra |
| 3,07 s | Pôr do sol real | Representação alternada |
| 4,43 s | Cartão de papel "Energia que oscila." com a turbina real, que desacelera até parar exatamente em "para"; o chip muda para "parado" | Cartão com imagem real (AIS) + ação literal (Herk) |
| 5,5 s | "Um ponto só.": a usina falha, as janelas da cidade apagam | Virada narrativa com consequência visível |
| 8,8–13,8 s | O sistema se monta: hub, depois Geração, Armazenamento e Rede pousam cada um na sua palavra; conectores se desenham com pulsos; a câmera recua no mesmo mundo | Sistema que se monta, câmera cinematográfica, continuidade de mundo (AIS) |
| 13,8 s | Split: diagrama de compensação em cima, geração solar real embaixo. O sol cai e fica vermelho em "falha", a lacuna é nomeada, a bateria preenche em "outra" e o check aparece em "assume" | Split com gráfico em cima (AIS) + gráfico literal sincronizado (Herk) |
| 16,67 s | A mesma cidade do gancho volta acesa ao entardecer: "Sempre acesa." | Callback e plano-herói com `hold` |

### Acabamento

**Legendas:**
- karaokê com no máximo 3 palavras;
- Inter bold sobre caixa escura;
- palavra ativa no ciano da identidade.

**Som:**
- SFX presos às ações: whoosh na transição real → 3D; taps alternados (`soft`, `wood`, `glass`) quando cada peça pousa; `stop-dry` na falha e na turbina; `confirm-tone` em "assume"; `chime-warm` na cidade acesa;
- cama musical com ducking;
- loudness final de **−14,6 LUFS integrado**.

**Identidade:** papel quente, argila neutra, ciano só para o sistema e a solução, âmbar só para luz e energia, vermelho só para falha.

### Revisão do MP4 final

A revisão foi feita sobre os quadros do arquivo exportado, em torno de cada corte, e não só por testes. A primeira exportação revelou três defeitos, corrigidos na segunda:

| Defeito | Causa | Correção |
|---|---|---|
| Legendas queimadas do material de estoque apareciam no cartão e no split | Material de origem já legendado | Corte via CSS no cartão; `zoom`/`focus` no layout `split-bottom` |
| 0,33 s finais pretos | Música e sino passavam do fim da imagem | Durações ajustadas |
| Loudness em −21,7 LUFS | Mix sem normalização | Normalização de exportação em −14 LUFS |

Restam dois avisos de direção, deixados conscientemente:
- **`MODE_REPEATED`:** 8,3 s de 3D seguidos (5,5–13,8 s). São três planos do mesmo mundo com câmeras diferentes. A AIS faz o mesmo, mas a auditoria ainda não distingue "continuação de mundo" de repetição.
- **`LATE_FIRST_CUT`:** o primeiro corte cai em 1,37 s, contra o alvo de 1,2 s, porque segue a palavra "não".

### Ressalva de direitos

Os trechos reais vêm de `stock-recursos.mp4`, um material já presente no projeto de teste do usuário. Os direitos de uso comercial dele não foram auditados. As composições, o kit e o perfil são originais.

## Verificação

| Verificação | Resultado |
|---|---|
| `npm run check` | Passa. Agora também inclui `motion-direction.js` e `stage-kit.js`. |
| `node scripts/verify/verify-creative-engine.js` | 10/10 PASS: isolamento, determinismo, gate de aprovação, alfa no MP4 canônico, cache, invalidação por mudança de fonte. |
| Composições da demo | 7 renderizadas em resolução completa pelo MCP, todas determinísticas, revisadas e aprovadas com `sourceHash` e `evidenceId`. |
| Plano | Validado (0 erros), aplicado (54 operações) e exportado com NVENC. |
| `qa_analyze_export` | Passa: sem quadros pretos, sem silêncios, vídeo válido. |

O app desktop (Tauri) não foi reaberto nesta entrega. As mudanças estão no núcleo Node, no worker e no MCP, que foram exercitados via MCP stdio e pelo verificador.

## Limitações: o que ainda não reproduz as referências

1. **Alternância apresentador/visual não demonstrada.** Não havia gravação bruta de apresentador. O único material com pessoas era vídeo já editado e legendado, que não serve de prova de corte sobre material bruto. Os layouts `split-*` e `punch-in` e o aviso `SPEAKER_ABSENT` existem, mas foram exercitados com B-roll, não com um rosto real. A webcam nova permitirá isso.
2. **Três alternativas de gancho:** o perfil recomenda, mas o plano ainda não gera nem compara variantes automaticamente.
3. **Demo de software real** (captura de tela com cursor e zoom): não há gravação de tela no projeto. Os mockups literais (`typeText`, `ticker`) existem no kit, mas não entraram na peça.
4. **Transições de câmera entre mundos** (whip pan com motion blur, match cut de objeto entre plano real e 3D): não há desfoque de movimento determinístico no motor. As transições da demo são cortes secos na palavra e movimentos de câmera dentro do mundo.
5. **Personagens e objetos complexos:** o kit monta objetos a partir de primitivas arredondadas. Personagens animados, mãos e peças modeladas como na AIS exigiriam assets 3D (glTF) com licença ou modelagem dedicada.
6. **Voz:** a voz sintética do Windows soa robótica e limita o ritmo e a entonação. Uma voz real ou um TTS melhor (com autorização de custo) mudaria muito a percepção.
7. **Tempo de render:** composições 3D em 1080×1920 com determinismo levam cerca de 1 min por segundo de vídeo nesta máquina (7 composições somando 17,5 s levaram 8 min). A exportação final leva cerca de 30 s.
8. **Correção de transcrição:** não existe ferramenta MCP para corrigir uma palavra mal reconhecida ("acessa" no lugar de "acesa"). A correção foi feita na legenda via `setClip`, e a âncora de SFX usou o token reconhecido.
9. **Auditoria de direção heurística:** ela mede ritmo e repetição, mas não "entende" se a metáfora é boa. A qualidade criativa continua dependendo da inspeção dos quadros renderizados.


## Atualização dos fundamentos (14/11/2026)

As limitações históricas acima sobre correção de transcrição e desktop foram superadas nos fluxos descritos em [PROFESSIONAL_EDITING_FUNDAMENTALS.md](../historico/PROFESSIONAL_EDITING_FUNDAMENTALS.md): correção atômica pelo MCP/UI, âncoras de origem em legendas, taxas racionais, layouts PiP/split no compositor compartilhado, música até o fim efetivo da produção e novo build com cliques nativos. A demo original não foi refeita nem seus benchmarks 3D foram medidos novamente.
