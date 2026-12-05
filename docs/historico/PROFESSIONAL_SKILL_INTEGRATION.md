# Phanes — integração profissional de skills e composição

Entrega de 15/11/2026, no estado de trabalho existente. Foram executadas duas produções completas pelo MCP stdio: uma edição de 54 para 47,2 segundos e um explainer de 22,37 segundos. O ganho implementado combina um planejador Herk real, workflows persistidos com decisões explícitas, o adapter WAAPI original do HyperFrames e uma composição que transforma um objeto ao longo da explicação. A timeline, o compositor, a análise de mídia e a exportação existentes continuam responsáveis pela produção.

Esta entrega demonstra evolução em escala, legibilidade, continuidade visual e rastreabilidade. Não estabelece equivalência à qualidade global do benchmark, autonomia criativa sem supervisão, escuta humana integral ou validação de apresentador filmado. As duas narrações são sintetizadas localmente; A usa uma gravação real da interface do Phanes.

## Entregáveis e evidência

| Resultado | Arquivo no workspace |
|---|---|
| A — edição orientada por skill, 47,2 s | `.qa/professional/a/professional-edit.mp4` |
| B — transformação explicativa, 22,37 s | `.qa/professional/b/narrative-explainer.mp4` |
| Projetos completos para importar/reabrir | `.qa/professional/{a,b}/editable-project.zip` |
| Comparação com piloto anterior e captura de software | `.qa/professional/visual-comparison.jpg` |
| Quatro estados extraídos do MP4 B | `.qa/professional/transformation-progression.jpg` |
| Amostras da referência fornecida, somente comparação | `.qa/professional/benchmark-comparison.jpg` |
| Resumo verificável, hashes, medições e round-trip | `.qa/professional/delivery-summary.json` |
| Decisões e revisão contextual | `.qa/professional/{a,b}/{cut,story,visual,delivery}-review.json` |
| Todas as chamadas MCP, argumentos, resultados e tempos | `.qa/professional/{a,b}/mcp-calls.jsonl` |
| Matriz técnica e decisões sobre as cinco fontes | `docs/historico/PROFESSIONAL_SKILL_INTEGRATION_MATRIX.md` |
| Dependências, versões, licenças, fontes e exclusões | `docs/PROFESSIONAL_SKILL_DEPENDENCIES.json` |
| Código incorporado: originais e saídas com SHA-256 | `src/vendor/professional/manifest.json` |

Os arquivos `.qa/` são evidências locais, ignoradas pelo Git. Não são modelos de teste que substituem os MP4s: contêm os vídeos e os projetos realmente produzidos. Nenhum projeto real do usuário foi alterado. Não houve commit, push, PR, branch, worktree ou reconstrução do instalador nesta entrega. O repositório já continha mudanças extensas; este relatório identifica somente o trabalho desta integração.

## O que foi integrado e como utilizar

| Unidade / estratégia | Origem e licença | Funcionalidade e arquivos principais | Estado / uso pelo agente |
|---|---|---|---|
| Planejamento de silêncio — DIRECT + ADAPTER | Herk Edit Kit 2.0.0, snapshot local; MIT + permissão de pipeline preservada | CLI original sem alterações em `src/vendor/professional/herk-cut-silences.mjs`; `src/core/speech/professional-speech.js` normaliza transcrição, verifica silêncio acústico, conserva mapa de origem e conforma a FPS racional | Executado em A/B pelo estágio `speech-plan`. A CLI somente produz EDL; não executa sua concatenação/encode. Decisões passam por `cut-review` |
| Skill Execution Layer — WORKFLOW | Procedimentos autorizados de `edit-video`, `short-form-edit`, `video-storytelling`, playbook e workflow do Herk; implementação de orquestração própria | `src/core/production/skill-execution.js`, `src/mcp/{schemas,tools}/workflow.js`, registros em `analysis/professional-workflows` | Dois workflows executados até `complete`. Um único novo MCP, `creative_workflow`; 139 → 140 ferramentas |
| Seek de animação — DIRECT | HyperFrames, Apache-2.0, commit `e426ce4eb44517db3f65105f1e05cb7b762cd950` | `hyperframes-waapi.js` incorpora `waapi.ts` e `holdAnimationAt`; preserva descoberta, offsets autorais, animações tardias e seek reverso. Tipos/imports removidos e diagnóstico adaptado | Exercitado nos renders A/B e no runtime empacotado; integrado no worker existente, sem outro editor |
| Geometria SVG — DIRECT adaptado | `offset-path-traveler` do mesmo commit HyperFrames, Apache-2.0 | `hyperframes-path-traveler.js` conserva amostragem de ponto/tangente; setter GSAP substituído por transformação DOM explícita | Executado no percurso que conecta os cortes ao resultado revisado |
| Interface de composição — IMPROVE | Contrato existente do Creative Engine + metadados originais | `composition-adapters.js`, `creative-engine.js`, `creative-source.js`, `creative-render-worker.js`: adapters, duração, FPS racional, resolução, parâmetros, assets, fontes, versão, proveniência, recursos, cache e falhas explícitas | `native`, `hyperframes-waapi`, `three`; motor ausente gera erro. Mesma evidência renderizada chega à timeline canônica |
| Signal → Story — composição original sobre HyperFrames | HTML/SVG/WAAPI próprio, unidades Apache acima; Inter/JetBrains Mono sob OFL 1.1 | `src/assets/creative-runtime/signal-to-story.html`, `professional-components.js`: sinal → palavras → cortes conectados → continuidade revisada | Uma família nova, catálogo 863 → 864. Parâmetros/fonte editáveis; variante B exata homologada, 1920×1080/30 |
| Revisão profissional — IMPROVE | Método operacional Herk, aplicado ao reviewer existente | `editorial-review.js`, `editorial-director.js`, `narrative-scenes.js`: primeiros frames, estados, transições, cortes e inspeção do encoded; problemas perceptivos exigem observação contextual | Executada A/B. A teve dois reparos locais pelo `creative_review` existente; não há nota automática que certifique qualidade profissional |
| Feedback editorial — IMPROVE | Princípio do playbook; armazenamento original | `editorial-learning.js`, schemas/tools de Creative: âmbito, condição, evidência, cena, decisão e correção; revisão/ativação/rejeição/retirada/undo | Contratos exercitados. `creative_preferences` propõe e ativa regras; `get` retorna as aplicáveis ao contexto. Não é aprendizado automático de gosto global |
| Portabilidade e distribuição — IMPROVE | Infraestrutura existente | `project-package-service.js`, `portable-evidence.js`, `scripts/build/stage-runtime.js`, `scripts/verify/verify-packaged-creative.js` | Workflows/EDLs incluídos nos ZIPs; hashes/aprovações preservados após importação. Backend staged e wrapper nativo verificados |
| Uso pelo editor — IMPROVE | UI existente | `web/editor/js/creative.js`, `server.js`: rótulos de slots, estados de qualificação, render até 1920 px e rota para workflow | Parse ES-module verificado; comportamento completo da nova UI no WebView2 não foi testado nesta rodada |

`scripts/vendor/vendor-professional-sources.js` reconstrói as unidades incorporadas a partir dos arquivos locais revisados, sem rede ou execução dos kits. O manifesto diferencia hash do arquivo upstream de hash do resultado adaptado. Os avisos completos MIT, permissão Herk e Apache acompanham o runtime. A atualização deve revisar diff/licenças upstream, regenerar, verificar hashes, exercitar seek e invalidar evidências pelo novo fingerprint. Não atualizar silenciosamente o código pinado.

## Arquitetura preservada

O executor chama as operações MCP existentes, com os respectivos scopes e registros. Não introduz ferramentas separadas para cada etapa, editor concorrente ou arquivo de timeline externo. A EDL é convertida em clipes comuns, preservando `inPoint` e tempo de origem; captions usam a fala retimada. As composições mantêm HTML e parâmetros no projeto e inserem o asset renderizado aprovado como clipe canônico.

A interface comum registra timing, `fpsRate`, dimensões, fontes locais, dependências, assets, parâmetros, versão, proveniência e recursos do adapter. O estado visual continua função do instante por `__creativeRender`, WAAPI e contratos seekable existentes. Os keyframes de enquadramento pertencem à timeline principal. O preview e o encoder consomem o mesmo asset aprovado; a câmera do software usa os keyframes canônicos existentes.

O hash de novas composições inclui adapter/proveniência. O fingerprint do runtime profissional integra a chave de render/evidência; o hash de composições legadas foi preservado. Render parcial, fonte alterada, dependências diferentes ou MP4 substituído não equivalem à aprovação anterior. Fallback significa erro explícito com a edição atual preservada, sem placeholder aprovado automaticamente.

O isolamento existente foi mantido: processo Chromium separado, sandbox, origem opaca/CSP, rede bloqueada, assets locais declarados, sem IPC nativo, Windows Job e limites de recursos. O contrato anuncia 1536 MiB, 50% de CPU, até 20 processos e prazo de 600 s; ausência de isolamento bloqueia execução. Não foram adicionadas dependências npm nem runtimes completos de HyperFrames ou Motion Canvas. O adapter WAAPI e a geometria são pequenas unidades no sandbox de composição já existente.

**Editabilidade:** duração, palavras, cues, etapas, paleta e HTML podem ser alterados e renderizados novamente. O clipe da timeline é mídia renderizada: seus objetos internos não viram camadas individuais do inspector. Essa restrição aparece no catálogo, contrato e relatório da composição.

## Workflows executáveis e retomada

`creative_workflow discover` retorna os contratos completos, não apenas referências Markdown. Há três IDs estáveis:

- `professional-talking-head`: fala/apresentador ou tela narrada; preservar intenção e revisar retomadas.
- `narrative-explainer`: fala/narração com conceito que precisa de transformação visual.
- `software-demonstration`: tela narrada, com ação real, região da fonte e tamanho de texto anotados pelo agente.

Todos possuem objetivo, materiais, pré-condições, entradas, dependências, operações, saídas, checkpoints, critérios, erro, retomada e proveniência. Exigem projeto novo com timeline vazia e fonte autorizada já importada; iniciar nunca apaga uma edição. A demonstração exige uma região real. Descobrir esse workflow não significa descobrir automaticamente qual região é relevante.

A execução persistida percorre `inspect → transcribe → speech-plan → cut-review → rough-cut → story → story-review → build → visual-review → assemble → mix → review → export → verify → delivery-review`.

Cada `resume` executa uma etapa e conserva resultados/recibos. A versão do run usa CAS, a revisão da timeline é conferida ao retomar/checkpoint e uma lease de processo impede execução simultânea do mesmo run. Um erro/interrupção conserva o estado e pede reconciliação; mutações ambíguas não são repetidas automaticamente. No teste, vários processos MCP foram encerrados e reabertos entre etapas: rough cut e assemble ocorreram uma única vez por produção.

Os quatro checkpoints exigem decisões concretas:

| Checkpoint | Evidência exigida |
|---|---|
| `cut-review` | IDs explicitamente aceitos ou lista vazia, pausas rejeitadas quando necessário, cortes extras em tempo de origem com justificativa |
| `story-review` | Argumento e função dos visuais; manter o plano do director ou fornecer composições/quotes e região de evidência |
| `visual-review` | Aprovação de cada cena com seu `evidenceId` exato, observações e revisor |
| `delivery-review` | Hash do MP4 atual, observações visuais/narrativas, aprovação e `audioReview: listened` ou `not-listened` |

O agente externo fornece os julgamentos e as decisões ficam gravadas. Aprovação do agente não representa aprovação humana do usuário. O workflow permite preservar um plano estável sem impor efeito, B-roll ou música por frequência fixa. Os serviços pagos e downloads não fazem parte desse contrato.

Uma correção da entrega usa `creative_review begin/correct/render/close`, já existente. `reconcile` só aceita reparo resolvido com preview da revisão atual e vínculo às revisões anterior/atual. Reinicia revisão/export/verify e preserva corte, composição e mix; limite de dois ciclos. Não é uma busca automática ilimitada por defeitos ou uma promessa de reparar qualquer edição interrompida.

### Exemplo MCP reproduzível

Em um cliente com scopes `read`, `edit` e `render`, crie um projeto vazio, importe uma fonte autorizada e utilize o `mediaName` retornado:

```json
{"name":"creative_workflow","arguments":{"action":"discover"}}
```

```json
{"name":"creative_workflow","arguments":{"action":"start","projectId":"PROJECT_ID","workflowId":"narrative-explainer","inputs":{"mediaName":"fonte.mp4","materialType":"narration","language":"pt","mode":"natural","audioProfile":{"lufs":-16,"truePeak":-1.5}}}}
```

Leia `next` e use a versão retornada; não fixe uma versão antiga:

```json
{"name":"creative_workflow","arguments":{"action":"resume","projectId":"PROJECT_ID","runId":"RUN_ID","expectedVersion":1}}
```

Ao chegar ao primeiro gate, revise a transcrição/EDL antes de enviar:

```json
{"name":"creative_workflow","arguments":{"action":"checkpoint","projectId":"PROJECT_ID","runId":"RUN_ID","expectedVersion":7,"gate":"cut-review","decisions":{"acceptedCutIds":[],"reviewer":"Nome do revisor","notes":"Observações sobre as pausas e frases desta fonte."}}}
```

Os números de versão acima são ilustrativos. `status` informa a operação seguinte; `discover` documenta o contrato. Os JSONs A/B mostram os outros gates com decisões reais. Não reproduza uma aprovação sem inspecionar as evidências da nova produção. Mudanças no conteúdo exigem adaptar quotes, duração e layout; a waveform da cena é ilustrativa.

Para a família auditada, `creative_composition create` aceita `mode: library`, `componentId: studio.signal-to-story`, duração de 15–30 s e parâmetros. A revisão e inserção seguem o fluxo existente. `creative_catalog search` aceita `projectId` e retorna `qualificationState`/`qualifiedVariants`; `creative_catalog qualify` registra a variante exata após render/revisão. A promoção a `production-ready` exige workflow completo, MP4 inalterado e observações de sequência/legibilidade/preview-export. Não promove automaticamente todos os parâmetros ou proporções.

## Produção A — fala editada e evidência de software

Projeto isolado `proj-5631f1600302`, run `wf-e7884dd4b145`, `professional-talking-head`, concluído na revisão canônica 8. O material de 54 s deriva da gravação de interface já usada no QA anterior, com narração Windows TTS. Contém footage Pexels anteriormente autorizado dentro da interface capturada; nenhuma mídia do benchmark ou MAX foi incluída. Não é captura de um apresentador pronunciando esta fala.

O planejador Herk produziu sete remoções de silêncio aceitas após a guarda acústica. Um intervalo em 22,86–23,32 s da fonte foi preservado por falta de confirmação acústica suficiente. O detector de retomadas retornou zero candidatos; o agente leu a transcrição inteira e adicionou explicitamente 16,60–18,75 s para remover o falso começo “Depois usa essa.” antes da frase completa. O mapa final conserva 120 palavras, nove clipes principais e 47,2 s: 6,8 s removidos, sem acelerar a fala.

A composição `wf-e7884dd4b145-process` ocupa 9,033–28,307 s, com 19,274 s. As transformações se ancoram às expressões reais “ele transcreve”, “cortar pausas” e “revise o resultado”. O objeto permanece enquanto sinal, texto, cortes e conclusão mudam de função. Foram inspecionados início, estados, final e tira contígua da transformação.

No trecho de software, o agente anotou a linha/horário na fonte de 35,5–43 s: região normalizada `[0.035, 0.28, 0.13, 0.145]`. O enquadramento gera zoom canônico 3,2727×, estimando texto de 11 para 36 px. O frame codificado foi conferido: frase e horário ficam legíveis. A medida é estimativa anotada pelo agente, não OCR certificado ou descoberta autônoma da ação.

O primeiro MP4 passou na verificação técnica, mas a revisão contextual encontrou um preview preto **dentro da interface gravada** no encerramento. O detector de preto de quadro inteiro não detectava esse caso. O reparo local preservou o áudio, ocultou o último vídeo e a legenda redundante e criou a tese “Clareza antes de efeito.” com callback “A intenção guia o corte.”. A primeira correção colocou duas linhas na mesma track e revelou `CLIP_OVERLAP`; o segundo reparo moveu o callback para outra track. Ambos tiveram preview renderizado e revisão registrada. Corte e montagem não foram repetidos.

O mix usa voz e dois SFX sintetizados pelo sistema; música foi dispensada por não acrescentar clareza neste caso. Perfil escolhido: −16 LUFS / teto −1,5 dBTP. O resultado medido é −16,1 LUFS e −1,8 dBTP. Isso verifica nível do sinal; não comprova naturalidade dos joins, ausência perceptiva de clicks, equilíbrio de timbres ou qualidade da voz por escuta.

## Produção B — transformação explicativa

Projeto isolado `proj-6782433168fe`, run `wf-108d185f113e`, `narrative-explainer`, concluído na revisão canônica 6. Texto original em português, Microsoft Maria Desktop local e fonte de cor sólida de 28 s. Após conformação de fala, 22,3667 s e seis clipes principais.

Título: “O ritmo muda. A intenção permanece.” A cena `wf-108d185f113e-transformation` ocupa toda a duração. Cues locais `[0, 6.487, 10.407, 16.2]`, derivados de “A transcrição”, “Agora o corte” e “a revisão”. Quatro estados persistentes:

1. O sinal estabelece o material desde o frame zero, com título e objeto em escala útil.
2. A frase aparece sobre o mesmo sinal, relacionando palavras à intenção.
3. O corte separa o objeto em dois trechos; um percurso SVG conecta as ideias.
4. O foco recua, a revisão aparece e a conclusão retoma a continuidade preservada.

A waveform é gerada como ilustração determinística. Não corresponde à amplitude da narração e não serve como dado acústico. A frase da cena sintetiza o conceito; não é uma transcrição literal de cada palavra narrada.

O director heurístico interpretou “duas ideias” como métrica. O agente substituiu esse plano por transformação conceitual no `story-review`, registrando a razão. O primeiro ensaio local também revelou pronúncia corrompida por um script PowerShell UTF-8 sem BOM; a preparação foi corrigida e a narração regenerada. A transcrição seguinte confirmou o português esperado. O ensaio anterior foi preservado separadamente e não é o vídeo entregue.

O resultado usa o mesmo sistema tipográfico/paleta e hierarquia de A. Estados codificados e tira de 10–12 s foram inspecionados; o preview a 960 px conserva título e conclusão legíveis. O áudio medido ficou em −16,0 LUFS / −1,7 dBTP. Nenhum ciclo de reparo após o MP4 final de B foi necessário.

## Revisão e comparação

O quadro do piloto anterior mostra um card de aproximadamente 360 px em uma tela de 1920 px. A nova cena usa uma fita que ocupa aproximadamente 88% da largura útil, transforma o mesmo objeto e mantém uma conclusão visível. A comparação `.qa/professional/visual-comparison.jpg` expõe a diferença de escala e o reenquadramento real da interface. É uma comparação editorial de conteúdo relacionado; não é experimento controlado ou medição de preferência.

O benchmark de 15:27 foi usado como referência de linguagem visual, com o mapa já documentado em `CREATIVE_STUDIO_BENCHMARK_EDITING.md` e novas amostras locais em 11:46, 11:55 e 12:04. Nessas amostras, objetos grandes representam alternativas e consequências, mantendo direção e identidade entre estados. A entrega incorpora essa exigência de clareza/continuidade, sem copiar personagens, identidade ou assets. O benchmark continua mais rico em relações semânticas, variação de enquadramento e exemplos concretos. Esta rodada não reconstitui nem certifica seus quinze minutos por visão/escuta integral.

Os exemplos públicos HyperFrames `offset-path-traveler`, `flowchart`, `ui-focus-zoom` e line-draw foram confrontados com as necessidades do piloto. A geometria do traveler foi efetivamente reaproveitada; o fluxograma com labels pequenos não foi promovido apenas por renderizar. A amostragem de estados/continuidade também acompanha o processo de storytelling do Herk. Os exemplos foram lidos/revisados como fontes técnicas; não houve uma competição perceptiva padronizada com todos os templates.

O reviewer existente passou a coletar primeiros frames (0, 0,2, 0,6 e 1,2 s), revelações, estados e transições, com limite de 40 amostras por rodada. A enumeração informa quantas foram escolhidas: A 33/61 e B 23/42. Coleta não equivale a ter inspecionado cada frame do vídeo. As decisões aprovam as cenas e sequências observadas e registram `audioReview: not-listened`.

| Medida da entrega | A | B |
|---|---:|---:|
| MP4 | 47,200 s | 22,367 s |
| Resolução / FPS | 1920×1080 / 30 | 1920×1080 / 30 |
| Áudio | AAC, estéreo, 48 kHz | AAC, estéreo, 48 kHz |
| Loudness entregue | −16,1 LUFS | −16,0 LUFS |
| True peak medido | −1,8 dBTP | −1,7 dBTP |
| Intervalos pretos / silêncio detectados no encoded | nenhum / nenhum | nenhum / nenhum |
| QA final: erros / avisos / informações | 0 / 0 / 8 | 0 / 6 / 6 |
| Reparos locais da entrega | 2 | 0 |
| SSIM preview/MP4, um instante | 0,986817 em 15 s | 0,986858 em 8 s |
| PNG preview/reabertura portátil | hash idêntico | hash idêntico |
| Tempo da etapa de composição, sem cache | 62,728 s | 70,072 s |
| Tempo de export final | 48,3 s | 25,5 s |

Os seis avisos B identificam a fonte de cor sólida sob a composição opaca; o MP4 final não apresentou intervalo preto. As informações A incluem fonte estática e ritmo, inclusive trechos cobertos pela composição. Não foram apagadas para fabricar um relatório sem ocorrências. O alvo genérico de duração 600 s herdado no QA não é meta destes pilotos; suas durações pretendidas são as acima.

SSIM em um instante e hashes de PNG não demonstram igualdade perceptiva de todo o vídeo. O teste determinístico do renderer reamostra instantes, não todas as GPUs/máquinas. Os tempos são observações desta máquina, não benchmark comparativo de performance ou garantia de render em tempo real.

Hashes SHA-256 dos MP4s entregues:

```text
A 6fc122ebe0b980d928b214e96b5a4f8c5c731ccbce6ede185acc43e50327bac5
B 1d91e2a9877cdb4d812ce12c927c1b9ffbf780273f13b7ae817ad12886053810
```

## Qualificação e feedback editorial

O catálogo agora distingue draft, compatível, validado, pronto para produção, bloqueado por direitos e experimental. Apenas uma nova família foi adicionada. `Signal → Story` permanece compatível em geral; o projeto B contém uma variante `production-ready` com `sourceHash`, hash de parâmetros, versão do adapter, runtime, dimensões/FPS, dependências, render de exemplo, revisão e MP4 de um workflow completo. A qualificação não certifica outras frases, palettes, aspect ratios ou áudio subjetivo. Alterar os parâmetros exige nova revisão.

Feedback fica separado entre `project` (padrão), `style`, `user` (dentro do workspace), `technical` com evidência marcada como verificada e `general-proposal` que não pode ser ativada globalmente. Condições podem restringir material/componente/projeto/perfil. O registro associa comentário, cena, decisão, origem e reparo; retirar/undo preservam histórico. Não reescreve uma timeline ao ativar uma preferência.

As preferências aplicáveis são disponibilizadas ao workflow/reviewer. Começo vazio e legibilidade de UI têm limiares implementados no reviewer. `targetLufs` pode ser registrado no feedback, mas o perfil de áudio executado vem da entrada explícita do workflow: cabe ao agente converter a preferência em uma decisão; o encoded é então medido contra esse perfil. Texto livre não se converte sozinho em verificador. Uma proposta geral precisa ser revista e reenquadrada em âmbito explícito. Nesta rodada, os testes provaram isolamento de projeto/material e retirada de regra; não houve avaliação longitudinal com feedback humano recorrente. Nada foi escrito na memória pessoal do Codex.

## Licenças, exclusões e decisões sobre motores

O manifesto novo é restrito a esta integração e diferencia dependências já existentes de arquivos incorporados. As três unidades novas usam built-ins Node/APIs do navegador; não introduzem árvore npm transitiva. Fontes são locais com OFL 1.1; SFX são síntese original. Runtime anterior mantém avisos próprios de Canvas, FFmpeg, Python, Whisper, SDK e demais bibliotecas. Os hashes das fontes/licenças e versões locais constam no manifesto; não é uma nova auditoria jurídica de todo o aplicativo.

- **Herk:** código original MIT, avisos e permissão de pipeline preservados. Marcas AIS, bibliotecas de áudio e mídias de exemplo não foram incorporadas. As 15 skills foram cobertas por famílias na matriz; scripts auxiliares, workflow/playbook, filosofia, style library e QA orientaram decisões concretas.
- **HyperFrames:** Apache-2.0 no commit pinado; unidades e alterações identificadas. O editor/CLI completo, nuvem e assets de exemplo não acompanham a integração. Templates com GSAP não herdam autorização comercial irrestrita da licença Apache.
- **Motion Canvas 3.17.2:** MIT; `Player`, `Stage`, `PlaybackManager.seek`, signals/generators e dependências de core/2d foram avaliados. Um adapter de produção precisaria compilação auditada de TS/JSX/decorators/shaders e tratamento de reset/replay no seek reverso. O caso selecionado já é atendido por HTML/SVG/WAAPI sem ganho concreto demonstrado que justifique esse custo. **Avaliado, não integrado ou instalado como capacidade de produção.**
- **motion3js:** snapshot sem licença identificável. Referência de arquitetura/câmera/materialidade; nenhum código, cena ou asset copiado. Three.js já existente não depende de autorização desse projeto.
- **Motion Graphics MAX 1.0.3:** licença proprietária consultada, uso local separado e vídeos sujeitos aos termos próprios. Nenhum script, documentação, preset, cena, som ou asset redistribuído. Não foi criado adapter que execute scripts arbitrários da cópia local; o isolamento adicional e a vantagem concreta não foram estabelecidos. Nenhuma reimplementação próxima de conteúdo protegido é reivindicada como autorizada.
- **GSAP 3.15.1:** dependência anterior, não MIT/Apache. A [licença padrão](https://gsap.com/community/standard-license/) contém restrições materiais para ferramentas visuais concorrentes do Webflow e exige consentimento escrito nos usos proibidos. Autorização específica do Phanes não foi estabelecida. Novas cenas profissionais e eases narrativas originais usam WAAPI/matemática própria, mas a dependência anterior permanece: esta entrega **não libera juridicamente a distribuição comercial do aplicativo inteiro**.
- **Mídia:** gravação de software e narrações locais autorizadas para QA; footage Pexels já presente na gravação anterior continua sob sua [licença de mídia](https://www.pexels.com/license/). Licenças de código não concedem direitos sobre rostos, marcas ou mídia independente. Benchmark é comparação local e não integra os MP4s/pacotes.

## Validação e reprodução local

Foram executadas verificações direcionadas, sem reauditar centenas de cards:

1. `npm run professional:verify`: **14 contratos passaram** — descoberta/scopes; feedback com âmbito e retirada; FPS racional/palavras completas; hash legado; URL pública/redação privada/portabilidade; motor indisponível; cues/default mínimo; controle negativo de introdução vazia; offsets/animação tardia/seek reverso upstream; hashes incorporados. Relatório em `.qa/professional/contracts/report.json`.
2. `npm run check`: passou, incluindo **16 módulos ES do editor**.
3. `node scripts/tools/professional-production-pilot.js ...`: cliente SDK real conecta um servidor stdio separado; produções A/B completas com checkpoints preenchidos após inspeção. O script não importa serviços core para simular chamadas nem aprova gates automaticamente.
4. `verify a` / `verify b`: export full ZIP, import `new_project`, compara campos canônicos, renderiza frame reaberto, compara hash e exige preservação de aprovação/source hash. Confere recibos de corte/montagem únicos. O ZIP B final também conserva integralmente sua qualificação.
5. `node scripts/build/stage-runtime.js --backend-only`: atualizou backend, arquivos vendor/licenças e hashes do manifest, preservando os binários existentes. Probe em PATH isolado passou.
6. `node scripts/verify/verify-packaged-creative.js`: wrapper nativo `build-runtime/creative-studio-mcp.exe`, PATH sem ferramentas globais, 140 ferramentas, composição WAAPI-only real de 12 frames, aprovação/inserção e export/import portátil com proveniência/aprovação preservadas. Relatório `.qa/open-engine/packaged/report.json`.

O round-trip real encontrou e corrigiu um bug preexistente de saneamento: o final `s:/` de `https://` era interpretado como unidade Windows. Isso alterava proveniência/hash de um adapter e invalidava sua aprovação ao reabrir. `portable-evidence.js` agora exige fronteira de token para caminho de drive e preserva a URL pública, mantendo redação de caminhos/segredos. O pacote B anterior que reproduziu o erro foi preservado; o final reabre com a verificação de evidência completa, sem dispensá-la.

Para inspecionar as produções já executadas:

```powershell
node scripts/tools/professional-production-pilot.js status a
node scripts/tools/professional-production-pilot.js status b
```

O runner utiliza `.qa/professional/workspace` e appdata separado. `prepare a` requer a fonte QA anterior `.qa/editorial/inputs/pilot-raw.mp4`; para outro workspace, forneça sua gravação autorizada de 30–60 s. `prepare b` usa Microsoft Maria Desktop instalada e FFmpeg disponível. Transcrição exige o modelo local existente; esta entrega não o baixa. O helper de preparação não é requisito de runtime do editor.

Para uma nova rodada, use novo diretório isolado/novos projetos, `start`, `advance` e `checkpoint <a|b> <arquivo.json>`, adaptando as decisões ao material. O runner recusa sobrescrever um estado já iniciado. Não remova a proteção para substituir um projeto real. `tool` permite chamar operações existentes para revisões locais registradas; `verify` só aceita workflow concluído. Não execute dois clientes simultâneos sobre a mesma storage de QA.

O staging testado não substitui uma instalação nova: o instalador e o aplicativo instalado anteriormente não foram reconstruídos ou atualizados. Não foi repetida uma sessão de UI nativa longa nesta rodada. Isso permanece distinto da validação do wrapper/backend empacotado.

## Limites e próximos passos justificados

| Capacidade | Estado real |
|---|---|
| Herk EDL + executor + A/B completos | Integração concluída e exercitada por MCP |
| HyperFrames WAAPI/traveler + cena persistente | Integração concluída, fonte/params editáveis; variante B homologada em 16:9 |
| Software demonstration | Contrato e reenquadramento implementados; reenquadramento exercitado em A. Não houve terceiro workflow completo separado |
| Direção e retomadas | Parcial: heurísticas continuam; agente corrigiu falso começo e escolha de visual |
| Revisão e reparos | Técnica + revisão contextual de frames/strips, dois reparos locais reais; sem escuta integral ou aprovação humana final |
| Feedback | Âmbitos e aplicação contextual testados; aprendizado longitudinal não demonstrado |
| Motion Canvas | Avaliado; adapter de produção não recomendado para este caso sem ganho comparativo demonstrado |
| MAX / motion3js | Referência apenas; redistribuição não autorizada/estabelecida |
| GSAP no produto anterior | Dependente de análise/autorização de licença para autoria visual |
| Vertical, fala filmada, VFR, produção longa | Não homologados pelos dois pilotos desta rodada |

Os próximos passos úteis são validar com fala humana bruta e escuta integral dos joins/mix; avaliar a peça com um editor humano; melhorar a classificação semântica e as retomadas com os casos concretos registrados; tornar a inspeção de falhas internas à captura de software menos dependente do agente; e testar a nova UI nativa/instalação quando houver entrega de um novo instalador. Um adapter Motion Canvas deve começar com uma cena que demonstre vantagem sobre o runtime atual. Não há evidência nesta rodada que justifique importar mais centenas de presets ou adicionar outro editor.

## Papéis lógicos e orientação por material (16/11/2026)

Os contratos `professional-talking-head`, `narrative-explainer` e `software-demonstration` (`src/core/production/skill-execution.js`) declaram:

- **`roles`:** os papéis lógicos `director`, `editor`, `author` e `reviewer`, cada um com etapas, decisões e ferramentas. Um único modelo pode cumprir todos, ou cada papel pode ser outro modelo: o MCP é agnóstico.
- **`materialGuidance`:** princípios por tipo de material, por exemplo:
  - fala: ficar no apresentador é uma decisão;
  - explicação: espacializar ordem e causa;
  - demo de software: aproximar onde a ação acontece e nunca recriar a interface.

A prova de 72,6 s seguiu a orientação de demo de software via `creative_direction`/`creative_world` ([CREATIVE_STUDIO_AUTONOMOUS_CREATIVE_DIRECTOR.md](CREATIVE_STUDIO_AUTONOMOUS_CREATIVE_DIRECTOR.md) §13), não via `creative_workflow start`.
