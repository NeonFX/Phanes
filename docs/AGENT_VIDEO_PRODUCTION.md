# Produção de vídeo por agente MCP — Diretor de IA

Este guia explica como um cliente MCP externo usa o Creative Studio para transformar gravações brutas e uma instrução em um vídeo editado e exportado: narrativa, cortes, legendas, B-roll, componentes gráficos, música e efeitos, com tudo editável na timeline. Vale para qualquer cliente que fale MCP (`stdio` ou Streamable HTTP). Nada aqui depende de um agente ou provedor específico.

A divisão de trabalho é fixa:

- **O agente decide**: o que é relevante, a narrativa, o estilo, os cortes, o ritmo, os textos, onde entram gráficos e sons, e se o resultado está bom.
- **O Creative Studio mede, guarda e executa**: analisa as mídias, propõe candidatos mecânicos (hesitações, retomadas), valida o plano contra o material real, aplica regras determinísticas (ancoragem por palavra, mixagem, posicionamento), edita a timeline, renderiza e mede o resultado.

O Creative Studio não tem modelo de IA interno, não executa CLIs de agentes, não chama APIs pagas e não aceita comandos arbitrários. Toda ação passa por uma tool com esquema definido.

**O trabalho só termina quando existe um vídeo exportado e válido.** Um plano em JSON é um passo intermediário.

## Conectar

```bash
npm run mcp:stdio
```

Ou por HTTP, com o servidor no ar (`npm start` ou o app desktop), em `http://127.0.0.1:4177/mcp`. Os dois transportes usam o mesmo armazenamento: a interface mostra o que o agente faz e o agente vê o que foi editado à mão.

Prompts MCP:

- `autonomous-video-production` (argumentos `projectId`, `creativeBrief`, `maxReviewCycles`, `styleProfile`): o roteiro completo das passagens A–E, já preenchido.
- `youtube-narrative-edit`, `cinematic-trailer-cut`, `contextual-selection-edit`: variações editoriais.

`studio_get_capabilities` traz, em `director`, os perfis, componentes, categorias de som, modos de legenda, movimentos de câmera e transições disponíveis, e em `clientMediaSupport` como cada tipo de conteúdo é entregue.

## Prompt reutilizável

```text
Você é o editor e diretor audiovisual deste projeto. Analise as gravações, entenda o objetivo e o público, selecione os melhores trechos e construa uma narrativa coerente. Aplique o perfil visual escolhido, adicione componentes gráficos, legendas, B-roll e áudio conforme o contexto. Revise o resultado, corrija problemas identificados e exporte o vídeo final. Preserve todas as edições na timeline canônica.
```

Basta isso mais o ID do projeto e uma instrução ("vídeo de 1 minuto para iniciantes, estilo explicativo"). O prompt MCP `autonomous-video-production` acrescenta as regras e o roteiro das passagens.

**Padrão de produção (Tier S).** Todo cliente recebe na inicialização as `instructions` do servidor:
- o caminho por tipo de trabalho;
- o som como obrigatório;
- as barras visuais;
- a verificação.

O guia completo fica no recurso `studio://guide/tier-s`, e o prompt `tier-s-production` traz o roteiro (formatos: ad, short, motion, explainer, youtube). Números medidos e decisões estão em [CREATIVE_STUDIO_TIER_S.md](CREATIVE_STUDIO_TIER_S.md).

Fluxo de som:
1. `creative_composition action=events` declara os beats; sem declaração, eles são medidos no render aprovado.
2. `sound_design apply mode=<formato>` coloca SFX nos beats, riser, trilha automática e drop-out.
3. `audio_balance`.
4. `sound_design audit` = `ready`.

## Fluxo em passagens

| Passagem | Objetivo | Tools principais |
|---|---|---|
| — Conhecer | Fase atual, o que existe | `production_get_status`, `project_get`, `media_list` |
| **A. Análise** | Entender o material progressivamente | `media_analyze_project`, `media_get_overview`, `speech_find_edit_candidates`, `media_get_storyboard`, `media_get_transcript_range`, `media_get_clip`, `media_tag_segments` |
| — Direção e plano | Estilo, narrativa, justificativas | `style_list_profiles`, `style_save_profile`, `graphics_list_components`, `sound_library_list`, `creative_plan_create`, `creative_plan_validate`, `creative_plan_update` |
| **B. Montagem** | Cortes, ordem, transições, J/L | `creative_plan_apply` com `passes: ["assembly"]` |
| **C. Visual** | Gráficos, câmera, legendas, cor | `creative_plan_apply` com `passes: ["visual"]`, `graphics_add`, `style_apply_profile` |
| **D. Áudio** | Música, efeitos, ambiente, ducking | `creative_plan_apply` com `passes: ["audio"]`, `sound_library_place` |
| **E. Revisão** | Medir, olhar, corrigir localmente | `review_get_evidence`, `qa_analyze_project`, `render_frame`, `render_preview`, `media_get_clip` |
| — Exportar | Arquivo final validado | `render_export`, `render_get_status`, `qa_analyze_export`, `production_get_status` |

`creative_plan_apply` sem `passes` aplica as três de uma vez. Cada passagem é registrada no plano (`appliedPasses`) e em `production_get_status` (`passes` A–E com data). Reaplicar uma passagem substitui só os clipes dela: corrigir um gráfico não refaz os cortes.

### Conhecer o projeto

`production_get_status` é o ponto de entrada e de retomada. Devolve a fase (`empty`, `needs_analysis`, `analyzing`, `needs_plan`, `needs_apply`, `needs_pass`, `needs_review`, `rendering`, `needs_export`, `exported`), o próximo passo sugerido, as passagens feitas, a revisão atual da timeline, renders, ciclos de revisão e exports.

Para criar um projeto e trazer gravações: `project_create` e `media_import`. O arquivo é copiado para o projeto e o original nunca é alterado.

### A. Análise progressiva

O agente não precisa ver tudo de uma vez. A ordem recomendada vai do barato ao caro:

1. `media_analyze_project`: job assíncrono com cache por arquivo. Mede cenas, quadros pretos/congelados, silêncios e pausas, loudness, picos, batidas e, com Faster-Whisper instalado, transcrição com tempo por palavra.
2. `media_get_overview`: **todas as gravações em uma chamada**. Traz duração, início e fim do que foi dito, palavras por minuto, loudness, cenas, hesitações e retomadas detectadas e problemas técnicos, mais uma folha de contato (`images: false` para clientes sem visão).
3. `speech_find_edit_candidates`: candidatos de corte na fala, em português e inglês:
   - hesitações ("é…", "hum", "tipo" isolado);
   - gaguejos e palavras recomeçadas;
   - marcadores de correção ("quer dizer", "ou melhor", "vou repetir");
   - **retomadas**: a frase dita de novo, mantendo a última tomada.

   Cada candidato traz o intervalo exato já no silêncio, contexto, confiança e recomendação (`cut` | `review`). Com `phrases: true`, devolve também as frases com pontos de corte seguros.
4. Aprofunde só onde houver dúvida:
   - `media_get_transcript_range` e `media_search_transcript` para a fala;
   - `media_get_storyboard` e `media_get_frame` para imagens;
   - `media_get_clip`, que devolve um MP4 local de até 20 s, o áudio como conteúdo de áudio MCP (`includeAudio`) e uma tira de quadros.
5. Registre conclusões com `media_tag_segments` (tags, descrição, papel narrativo, nota). As anotações sobrevivem a reanálises.

**Clientes sem visão** trabalham pela transcrição, pelos eventos de áudio e visuais e pelas medições de `review_get_evidence`. Clientes com visão ou áudio usam as folhas de quadros, `media_get_clip` e `render_frame` onde a dúvida for visual. O servidor não descreve imagens semanticamente.

### Direção: perfis de estilo

`style_list_profiles` lista quatro perfis embutidos e os perfis próprios do workspace:

| Perfil | Uso | Características |
|---|---|---|
| `youtube-dynamic` | YouTube com retenção | Planos curtos, punch-ins motivados, legendas palavra a palavra, gráficos de dados, efeitos discretos |
| `explainer-premium` | Explicações e tutoriais | Tipografia refinada, cards e diagramas, ritmo médio, poucos efeitos |
| `documentary-cinematic` | Documentário | Planos longos, serifada, poucas legendas, movimentos lentos, música presente |
| `shorts-vertical` | Shorts, Reels e TikTok | 9:16, ritmo alto, legendas grandes no centro baixo, ganchos rápidos |

Cada perfil é um manifesto editável com estas seções: ritmo, câmera, legendas, tipografia, paleta, gráficos, transições, B-roll, áudio (alvos de LUFS, música abaixo da voz, ducking, densidade de efeitos), cor, revisão (limites medidos na passagem E) e regras.

`style_save_profile` cria um derivado (`extends`) mudando só o que precisar. Os perfis embutidos não são alterados. `style_apply_profile` troca o visual de uma edição pronta (legendas, tema dos gráficos e cor) numa transação, sem mexer em cortes nem áudio.

### Plano

O plano descreve o vídeo usando só material real. Campos novos do diretor:

```json
{
  "projectId": "meu-projeto",
  "planId": "corte-1",
  "objective": "ensinar 3 passos",
  "audience": "criadores iniciantes",
  "direction": {
    "styleProfile": "explainer-premium",
    "goal": "ensinar 3 passos", "audience": "criadores iniciantes", "pace": "médio",
    "narrative": "problema → 3 passos → resultado", "hook": "o número de 40%",
    "effectsIntensity": "low", "captionStrategy": "palavra a palavra nos trechos densos",
    "music": "calma, abaixo da voz", "broll": "ilustrar cada passo", "explainerMoments": ["passo 2"]
  },
  "structure": [
    { "id": "gancho", "role": "hook", "items": [
      { "id": "g1", "mediaName": "gravacao-a.mp4",
        "fromText": "você pode reduzir", "toText": "em até 40%",
        "snapToPhrases": true, "removeDisfluencies": "recommended",
        "camera": { "preset": "punch-in", "atWord": "40%" },
        "graphics": [{ "component": "counter", "atWord": "40", "params": { "to": 40, "suffix": "%", "label": "menos tempo editando" }, "duration": 3 }],
        "rationale": "a frase mais forte do material abre o vídeo" }
    ]},
    { "id": "passos", "role": "development", "items": [
      { "id": "p1", "mediaName": "gravacao-b.mp4", "fromText": "o primeiro passo", "toText": "organizar o material",
        "audioLead": 0.4, "transition": { "type": "dissolve", "duration": 0.3 },
        "broll": [{ "mediaName": "broll-padroes.mp4", "atWord": "organizar", "duration": 2.5 }],
        "rationale": "J-cut: a voz entra antes da imagem" }
    ]}
  ],
  "audio": [
    { "id": "trilha", "role": "music", "library": "bed-calm" },
    { "id": "w1", "role": "sfx", "library": "whoosh-soft", "atItem": "p1", "syncPeak": true }
  ],
  "captions": { "mode": "transcript", "kinetic": "karaoke", "maxWords": 4, "useProfileStyle": true }
}
```

- **Fala por texto, não por tempo**: `fromText`/`toText` localiza a citação na transcrição (`QUOTE_NOT_FOUND` se não existir). `atWord` ancora gráficos, câmera, B-roll e sons no instante em que a palavra é dita **na timeline editada**, respeitando os cortes internos.
- **Cortes de fala**:
  - `removeDisfluencies` aceita `"recommended"`, `"high"`, `"all"` ou uma lista de IDs de candidatos;
  - `removeRanges` para cortes manuais;
  - `trimPauses` (sem valor no item, vale o perfil: `pacing.trimPauses`);
  - `snapToPhrases` leva as bordas para o silêncio mais próximo.
- **J/L cuts**: `audioLead` (o áudio entra antes) e `audioLag` (o áudio continua depois). Sem material antes da entrada (J) ou depois da saída (L), a validação avisa com `JL_NO_HANDLE` e o corte fica seco; com pouco material, o deslocamento é reduzido (`JL_SHORTENED`).
- **Câmera**: `push-in`, `pull-out`, `punch-in`, `focus`, `pan-left`, `pan-right`, `ken-burns` e `drift`, com `at`/`atWord`, `duration`, `intensity` e `point`. O perfil limita a densidade (`CAMERA_DENSITY_HIGH`).
- **Gráficos**: por item ou no plano, com `component`, `params`, `atWord` ou `start`, e `duration`. Gráficos posicionados que cairiam sobre as legendas sobem automaticamente.
- **Áudio da biblioteca**: `library` com o id do som. A música recebe volume automático a partir do loudness da voz e do alvo do perfil; efeitos com `syncPeak` alinham o pico ao corte ou à palavra.
- **Legendas palavra a palavra**: `kinetic` (`karaoke`, `pop`, `highlight`, `reveal`), `maxWords`, `maxChars`, quebra em pausas e ênfase em números e palavras-chave. Com `useProfileStyle`, a fonte, o tamanho e as cores vêm do perfil.

`creative_plan_validate` confere cada referência. Erros bloqueiam a aplicação, por exemplo:

- `MEDIA_NOT_FOUND`, `SEGMENT_NOT_FOUND`, `TIMECODE_OUT_OF_RANGE`;
- `QUOTE_NOT_FOUND`, `WORD_CUT_OUT`.

Avisos orientam a direção:

- tempo e corte: `CUT_INSIDE_WORD`, `DURATION_OFF_TARGET`;
- B-roll: `BROLL_TOO_SHORT`, `BROLL_REUSED`;
- gráficos: `COMPONENT_UNKNOWN`, `COMPONENT_PARAM_UNKNOWN`, `COMPONENT_OFF_STYLE`, `GRAPHICS_OVERLAP`, `GRAPHICS_DENSITY_HIGH`;
- câmera: `CAMERA_DENSITY_HIGH`;
- efeitos sonoros: `SFX_REPEATED_FILE`, `SFX_DENSITY_HIGH`;
- J/L cuts: `JL_WITHOUT_PREVIOUS`, `JL_NO_HANDLE`.

Informações (`GRAPHIC_MOVED_ABOVE_CAPTIONS`, `GRAPHICS_SIMULTANEOUS`, `GRAPHICS_TOO_CLOSE`) mostram decisões automáticas e pontos a conferir.

`creative_plan_update` aceita `patch` ou `operations` (`upsertBeat`, `removeBeat`, `moveBeat`, `upsertItem`, `removeItem`), com `expectedPlanRevision`.

### Componentes gráficos

`graphics_list_components` lista os componentes nativos. Eles são desenhados pelo mesmo compositor do preview e da exportação, e cada pixel é função do tempo e dos parâmetros, sem aleatoriedade solta:

| Grupo | Componentes |
|---|---|
| Títulos | `title-cinematic`, `lower-third`, `chapter-card`, `kinetic-text` |
| Anotação | `callout` (com tracking de alvo), `arrow`, `highlight-box` |
| Dados | `bar-chart`, `line-chart`, `counter` |
| Explicação | `comparison` (antes/depois), `info-card`, `diagram`, `ui-mock` |

Cada parâmetro traz tipo, padrão e limites. `preview: true` devolve uma folha com os componentes renderizados no tema do perfil.

`graphics_add` adiciona ou atualiza em lote, ancorando por palavra. Parâmetros desconhecidos geram aviso em vez de serem ignorados em silêncio.

O tema (tinta, painel, acento, raio e fontes Inter, EB Garamond e JetBrains Mono, embutidas) vem do perfil. A paleta padrão é neutra e quente, para evitar o "azul ficção científica" genérico.

### Biblioteca sonora

`sound_library_list` traz 21 sons **gerados localmente por síntese**, sem arquivos de terceiros e sem licença a verificar:

- trilhas com BPM e clima (duração ajustável);
- whooshes, taps, cliques, pops e impactos;
- risers, chimes, papel, interface e ambientes.

Cada som traz categoria, intensidade, duração, uso recomendado e loudness medido.

`sound_library_place` gera o arquivo, importa como mídia do projeto (`lib-*.wav`) e cria os clipes numa transação:

- `atClip` ou `atWord` ancoram o som;
- `syncPeak` alinha o pico do efeito ao instante;
- efeitos simultâneos vão para faixas separadas;
- a música entra na faixa de música com volume automático e ducking sob a voz.

### B–D. Aplicar

`creative_plan_apply` compila o plano e aplica numa transação por chamada:

- A revisão anterior da timeline vira snapshot (`timeline_restore_revision` volta a ela).
- Os clipes recebem IDs determinísticos `<planId>.<itemId>…`, marcados com a passagem que os criou.
- `passes` aplica só parte do plano. `visual` e `audio` exigem `assembly` (`PASS_ORDER`).
- Reaplicar sem mudanças não faz nada (`alreadyApplied`). `dryRun: true` mostra o que seria feito.
- Cada passagem guarda uma assinatura do que compilou. Mudar só gráficos e reaplicar `visual` mantém `assembly` e `audio` em dia, sem refazer cortes.
- **Ajustes manuais são preservados.** Os ajustes podem vir da interface ou de `timeline_apply_operations`, por exemplo corrigir o texto de uma legenda. Ao reaplicar a passagem, os clipes do plano ajustados depois da última aplicação ficam como estão e aparecem em `preservedEdits`. Para voltar ao que o plano diz, use `discardManualEdits: true`.
- A passagem de montagem leva o loudness final do perfil para a timeline (`audioNormalize`, `loudnessTarget`, `truePeakMax`). Os perfis embutidos miram −14 LUFS, com pico real até −1,5 dBTP.
- A resposta traz `pendingPasses` e `next`.
- O resultado é a timeline normal do editor, editável à mão.

Ajustes pontuais: `timeline_apply_operations`, que também aceita `addGraphic`, `updateGraphic`, `applyCameraMove`, `jlCut` e legendas com palavras e `kinetic`. Sempre informe `expectedRevision`: se a timeline mudou, a resposta é `REVISION_CONFLICT` e nada é alterado.

### E. Revisão

`review_get_evidence` mede a edição atual sem renderizar.

**Editorial**:

- a transcrição como ficou após os cortes;
- cada corte com as palavras dos dois lados;
- cortes dentro de palavras;
- trechos repetidos;
- silêncios sem cobertura visual;
- hesitações que sobraram;
- duração dos planos contra o perfil.

**Visual**:

- componentes e densidade por minuto;
- gráficos simultâneos;
- câmera e transições;
- legendas (velocidade de leitura, cobertura da fala);
- correção de cor.

**Áudio**:

- LUFS da voz;
- música em dB abaixo da voz enquanto há fala (considerando o ducking);
- efeitos comparados ao evento visual mais próximo;
- densidade de efeitos.

Cada problema traz código, tempo e, quando há, a operação sugerida (por exemplo, `MUSIC_TOO_LOUD` com o `setVolume` que leva ao alvo). Com `frames: true`, a ferramenta anexa quadros logo antes e logo depois dos cortes.

Complementos:

- `qa_analyze_project` cobre problemas técnicos da timeline: lacunas, texto fora do quadro, contraste, corte no meio da palavra, clipping.
- `render_frame` (`times`) e `render_preview` (`range`) servem para olhar trechos.
- `media_get_clip` com `source: "timeline"` serve para ouvir ou assistir um trecho editado.

Não há nota de qualidade nem "score". As medições apontam problemas objetivos; o julgamento é do agente.

Corrija de forma localizada: `creative_plan_update` e depois `creative_plan_apply` só da passagem afetada, ou `graphics_add` / `sound_library_place` / `timeline_apply_operations`.

**Ciclos de revisão (impostos pelo servidor).** `qa_analyze_project` com `reviewCycle: true`, ou `qa_analyze_export` (que consome um ciclo por padrão), gasta um ciclo. O padrão são dois ciclos por rodada; `maxReviewCycles` muda o teto. Acima do limite, o servidor recusa com `REVIEW_CYCLE_LIMIT_REACHED` (HTTP 409). A inspeção final do export usa `reviewCycle: false`.

### Exportar

1. `render_export` enfileira o job. Com `waitSeconds`, a chamada espera; se não terminar, acompanhe com `render_get_status`.
2. Confirme com `qa_analyze_export` (`reviewCycle: false`).
3. Feche com `production_get_status`: a fase passa a `exported` e `finalVideo.matchesCurrentTimeline` confirma que o arquivo é da timeline atual.

Editar depois faz a fase voltar a `needs_export`.

## Retomar depois de uma queda

Tudo está em disco: análise, anotações, planos, passagens aplicadas, revisões da timeline, ciclos, evidências e registro de operações. Uma sessão nova chama `production_get_status` e continua da fase indicada (`needs_pass` diz qual passagem falta).

- `media_analyze_project` reaproveita o cache.
- `creative_plan_create` com o mesmo `planId` e `creative_plan_apply` do mesmo plano não duplicam nada.
- Jobs de render deixados por um processo encerrado são marcados `interrupted` na inicialização; basta pedir o render de novo.

## O que é decisão do modelo e o que é regra

| Decisão do agente (modelo) | Regra determinística do Creative Studio |
|---|---|
| Quais trechos entram e em que ordem | Localizar a citação na transcrição e converter em tempos |
| Quais hesitações e retomadas cortar | Detectar candidatos e pôr as bordas no silêncio |
| Estilo, intensidade, onde entra câmera | Limites de densidade do perfil; avisos |
| Qual gráfico, com que texto e dados | Ancorar na palavra; mover acima das legendas; tema do perfil |
| Qual música e efeito, e por quê | Volume da música pelo LUFS da voz; pico do efeito no corte; ducking |
| Se a edição está boa | Medições objetivas da revisão; QA técnico do arquivo |

## Na interface

O editor não tem chat de IA. A edição manual continua igual. Os acréscimos:

- **Gráficos** (biblioteca): galeria dos componentes com prévia animada e "+ No playhead". Ao selecionar um gráfico na timeline, o inspetor mostra os parâmetros do componente, as cores do tema e a fonte.
- **Sons** (biblioteca): a biblioteca sonora com prévia de áudio e inserção no playhead.
- **Agente**: além da fase, ciclos e renders, mostra:
  - a direção do plano ativo;
  - as passagens A–E com data;
  - o seletor de perfil com "Aplicar";
  - "Evidência da revisão" com as medições e problemas (clicar leva ao instante).
- Na timeline, clipes de gráfico têm cor própria, e etiquetas mostram movimento de câmera, J/L cut e legenda palavra a palavra.

## Respostas compactas

- Pagine (`offset`, `limit`) e filtre por intervalo (`start`, `end`).
- `media_get_overview` substitui várias chamadas por mídia.
- Imagens chegam como conteúdo `image` e trechos de áudio como conteúdo `audio`. Folhas de quadros custam menos que quadros avulsos.
- Ferramentas que alteram a timeline (`timeline_*`, `audio_*`, `motion_*`, `captions_*`, `graphics_*`, `sound_*`, `style_*`, `tracking_*`) devolvem um resumo: `{revision, duration, clipCount, tracks, createdClipIds, removedClipIds}`. Para receber a timeline inteira, passe `includeTimeline: true` ou chame `timeline_get`.
- Argumentos são validados contra o schema: tipo, enum ou campo obrigatório errado devolve `INVALID_ARGUMENTS` com a lista de erros, e ferramenta inexistente devolve `UNKNOWN_TOOL`. Campos desconhecidos no nível superior não bloqueiam a chamada, mas aparecem em `ignoredArguments`.

## Correção de transcrição

`media_correct_transcript` corrige palavras mal reconhecidas sem retranscrever:

- Use `{find, replace, near?, all?}` ou `{start, end, replace}`. A busca ignora acento, caixa e pontuação.
- Uma ocorrência ambígua devolve `AMBIGUOUS` com a lista de tempos; desambigue com `near`.
- O lote é atômico: um erro e nada é aplicado. `dryRun: true` mostra o resultado sem gravar.
- Mesma quantidade de palavras preserva os tempos 1:1; quantidade diferente redistribui os tempos no trecho.
- As legendas já aplicadas que cobrem o trecho são atualizadas (`updateCaptions: false` desliga), com revisão e auditoria.
- A correção vale enquanto a análise reaproveitar o mesmo arquivo de transcrição (mesmo modelo e idioma).

## Candidatos de fala e QA

- `untranscribed_sound` é um som curto (0,15–1,5 s) entre silêncios dentro de uma lacuna de palavras. Em geral é uma hesitação que o VAD do Whisper omitiu. Vem como `review`: ouça antes de cortar.
- Com `removeDisfluencies` em lista explícita de IDs, os candidatos são aplicados mesmo na borda do item. IDs não aplicados geram `DISFLUENCY_NOT_APPLIED`.
- `CAPTION_COVERS_OVERLAY` (aviso): a legenda cobre a área opaca de uma composição aprovada, medida nas amostras de revisão. A sugestão traz um `setClip` com novo `transform.y`.
- `VISUAL_PACING_GAP` (info): tempo demais sem evento visual. A referência é cerca de 2,2 s em short vertical, cerca de 5,5 s em vídeo curto horizontal e 30–45 s em long-form.

Recursos MCP: `studio://projects/{projectId}/production`, `/segments`, `/plans`, `/timeline`, `/media`, `/revisions`, `/qa`.

## Limitações

- **A qualidade editorial depende do agente.** O Creative Studio garante que o plano usa material real, que a timeline é válida e que o arquivo exporta. Escolher a melhor narrativa é trabalho do modelo conectado.
- **A transcrição depende do Faster-Whisper local** (opcional). Sem ele não há citação por texto, candidatos de fala, legendas nem âncora por palavra. Transcrever não cria legenda: o texto na tela é decisão editorial (`editorial_preferences`, `captions.mode`/`reason` no plano).
- **A detecção de hesitações e retomadas é heurística** e foi calibrada para português e inglês. "é", "e" e "um" são ambíguos: só viram candidatos com pausa ao redor, e com confiança baixa. Revise o que vier como `review`.
- **A descrição semântica das imagens vem de um modelo de visão** (`media_semantics`: o agente conectado ou um provedor configurado). A busca sobre as leituras é lexical; ver `CREATIVE_STUDIO_VISUAL_INTELLIGENCE.md`.
- **A biblioteca sonora é sintetizada.** É limpa e livre de licença, mas não substitui trilhas compostas. Para usar música própria, importe o arquivo com `media_import` e verifique a licença.
- **Checagens de texto usam a geometria calculada**, não OCR do quadro renderizado.
- **O ducking do preview usa ganho no navegador**; a exportação FFmpeg é a referência de loudness.
- **Um render por vez.** Renders interrompidos não retomam do meio.

## Aceite

`scripts/agent-production-acceptance.js` é um cliente MCP real (SDK oficial, `stdio`) com três cenários em armazenamento isolado: produção completa, recuperação depois de queda e sincronia com a interface.

```bash
npm run acceptance -- --media <pasta-com-gravações>
```

Último resultado, depois das mudanças do Diretor: 41 de 41 verificações, 47 chamadas MCP, export 1280×720 de 44,4 s (NVENC).

Esse script prova a integridade técnica (protocolo, persistência, concorrência, limite de ciclos, render e inspeção do MP4) com decisões editoriais fixas. **Ele não avalia julgamento criativo.**

O fluxo do Diretor de IA foi validado separadamente, com mídias sintéticas: narração em português com hesitações, uma retomada e uma correção, mais B-roll. Um cliente MCP real (SDK, `stdio`) foi conduzido por um agente que tomou as decisões editoriais. O resultado está em [Validação do Diretor](#validação-do-diretor).

### Validação do Diretor

**Material**: duas narrações sintéticas em português, gravadas por TTS local, com 40 s e 22 s, transcritas com Faster-Whisper `small`, mais dois B-rolls gerados. Os defeitos foram postos de propósito:

- um "1." solto;
- uma frase começada e abandonada ("O primeiro passo é, tipo, separar as.") e depois refeita;
- uma correção ("em 40%. Quer dizer, em até 40%");
- uma muleta ("Então é isso").

O transcritor ainda trouxe dois erros reais: "revise" virou "rivaz", e "O segundo" não foi transcrito.

**Cliente**: SDK MCP oficial, `stdio`, um processo novo por chamada; cada chamada era, portanto, uma sessão retomada. O agente que conduziu a edição só via o que as tools devolviam.

| Etapa | Decisão do agente (modelo) | O que o Creative Studio fez (regra) |
|---|---|---|
| A | Leu a visão geral sem imagens e os candidatos; notou que o silêncio termina em 32,02 s e a primeira palavra transcrita só começa em 32,68 s, logo há fala não transcrita ("O segundo") | Visão geral de 4 mídias em 1 chamada; 4 candidatos: retomada c004 (mantém a última tomada), correção c003, "1.", "tipo" |
| Plano | Perfil `explainer-premium`; abriu na promessa (cortou "Olá!"); usou a 2ª tomada; cortou só c003; começou o passo 2 em 31,95 s; pulou "Então é isso"; 4 gráficos com motivo; 2 efeitos; legenda karaokê | Citações localizadas por texto; âncoras por palavra; avisos `GRAPHICS_TOO_CLOSE`, `JL_NO_HANDLE` (J-cut pedido onde a gravação começa falando em 0 s), `GRAPHIC_MOVED_ABOVE_CAPTIONS` |
| Correções do plano | Encurtou o contador; trocou o J-cut por dissolve; explicitou `trimPauses` | Revalidação sem avisos bloqueantes |
| B | — | 9 clipes principais, 1 B-roll, 5 marcadores; duração 35,4 s (meta 35 s) |
| E (parcial) | Leu a transcrição editada: retomada, "tipo", "1." e "em 40%. Quer dizer," saíram | Evidência: pausa morta de 2,28 s apontada, removida com `trimPauses` |
| C | Ajustou o cartão (3,7 s) e moveu "Passo 3" para "revisar" depois de `GRAPHICS_SIMULTANEOUS` | Gráficos ancorados; lower-third levantado acima das legendas |
| D | — | Música 12,4 dB abaixo da voz (meta 13); picos dos efeitos a 0,01 s e 0,13 s do evento visual |
| E | Viu os quadros antes/depois dos cortes e os gráficos; corrigiu "rivaz" → "revise" e inseriu "O segundo" na legenda, com tempos dentro do trecho de fala não transcrita | QA técnico sem erros; o único aviso vem do material (imagem estática na origem) |
| Export | — | MP4 H.264 1280×720 30 fps + AAC 48 kHz, 35,37 s, −14,4 LUFS, pico real −1,3 dBTP; `qa_analyze_export` aprovado; `production_get_status` = `exported` e `matchesCurrentTimeline: true` |

Reabrir a timeline no editor mostrou os mesmos clipes, todos editáveis. Uma mudança só visual no plano, reaplicada só em `visual`, manteve as legendas corrigidas à mão (`preservedEdits`) e as outras passagens em dia.

**Defeitos encontrados pela validação e corrigidos**:

- IDs de candidato numerados por trecho (`removeDisfluencies` com ID não cortava nada);
- J-cut sem material só falhava dentro da transação;
- `trimPauses` do perfil ignorado;
- densidade acusada em vídeos curtos ("1 movimento = 1,7/min");
- sobreposição de gráficos não avisada na validação;
- passagens marcadas como pendentes sem mudança real;
- reaplicação descartando ajustes manuais;
- texto de legenda editado sem realinhar as palavras do karaokê;
- loudness do perfil não aplicado, sempre −16 LUFS;
- limitador do FFmpeg com ganho automático (`alimiter` com `level` ligado), que deixava o export ~1,3 dB mais alto e com pico em 0 dBFS.

**O que esta validação não prova.** As decisões editoriais foram tomadas por um único agente, sobre material sintético curto, feito para ter defeitos conhecidos. Isso mostra que as ferramentas sustentam um fluxo completo e que as regras fazem o que prometem. **Não mostra a qualidade editorial com gravações reais e longas, nem com outros modelos ou clientes**: isso continua não comprovado até um teste com gravações reais.


## Fundamentos de edição — contratos de 14/11/2026

`project_create.fps` e as opções de render aceitam número ou razão, por exemplo `"30000/1001"`. Consulte `timeline_get.settings.fpsRate` e `durationInfo`; FPS da mídia e FPS do projeto são independentes. Tempos antigos continuam em segundos. Em `timeline_apply_operations`, `startFrame`, `durationFrames`, `atFrame` e `inPointFrame` são conversões explícitas, sem reinterpretação de `start`, `at` ou `inPoint`.

Use as operações existentes em lote:

```json
{ "operations": [
  { "type": "jlCut", "clipId": "plano-que-entra", "mode": "J", "offset": 0.4, "fade": 0.02 },
  { "type": "applyLayout", "clipId": "video-secundario", "layout": "pip-bottom-right", "size": 0.28, "radius": 20, "borderWidth": 3 },
  { "type": "setSpeedRamp", "clipId": "processo-sem-fala", "points": [{"t":0,"speed":1,"e":"linear"},{"t":0.5,"speed":3,"e":"ease"},{"t":1,"speed":0.5}], "ripple": true },
  { "type": "setAudio", "clipId": "trilha", "fitToVideo": true, "loop": true },
  { "type": "configureDucking", "enabled": true, "voiceTrackId": "a1", "musicTrackId": "a2", "thresholdDb": -24, "reductionDb": -15, "minGainDb": -15, "attackMs": 80, "releaseMs": 500 }
] }
```

Os IDs são exemplos; consulte a timeline e envie `projectId`/`expectedRevision` reais. J/L requer handles de origem e retorna o offset aplicado. Não acelere fala sem decisão editorial. O fim da produção exclui `audio.fitToVideo` e `extendsProduction:false`; `setSettings.finalDuration` pode fixá-lo explicitamente. Correção de transcrição conflitante retorna erro sem escrita parcial; veja `CAPTION_CORRECTION_AMBIGUOUS`. Valide sempre o MP4 codificado. Contratos, provas e limites: [PROFESSIONAL_EDITING_FUNDAMENTALS.md](PROFESSIONAL_EDITING_FUNDAMENTALS.md).
