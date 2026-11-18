# Creative Studio — Benchmark editorial de referência

**Fonte analisada:** arquivo MP4 fornecido pelo usuário, *Como EU uso TÉCNICAS IMORAIS pra VENDER R$ 1 MILHÃO por mês* (15:27, 1920×1080, 24000/1001 fps, H.264/AAC).  
**Objetivo:** estudar qualidades gerais da montagem, não copiar o conteúdo, a identidade gráfica, assets, narração nem cenas específicas.

## Resumo executivo

O produto de referência é uma edição longa, predominantemente conduzida por um apresentador em plano estável, com inserções visuais cuidadosamente roteirizadas. As inserções não são efeitos isolados: evoluem em sequências de comunicação (premissa → construção → contraste/comparação → conclusão), frequentemente ocupando a tela inteira. A coesão vem de um sistema visual pequeno e recorrente: fundo escuro, tipografia branca em pesos contrastantes, ênfase vermelha, brilho moderado, linhas curvas, cards arredondados, ícones explicativos e aproximações pontuais. O apresentador permanece em cena quando sua fala basta; longos períodos não possuem efeitos grandes.

O gargalo principal do Creative Studio, segundo os últimos cenários A/B, não é segmentação nem implementação individual de efeitos: é transformar a mensagem em **linguagem visual**, com composições informativas construídas ao longo do tempo e revisão visual genuína.

## Mapa visual observado

| Janela aproximada | Observação concreta | Princípio reutilizável |
|---|---|---|
| 00:00–00:12 | Abertura com número grande em vermelho, apresentador e painel de oito tópicos/hacks | Hook visual rápido + promessa + mapa de conteúdo |
| 00:14–00:24 | Fala com texto forte sobre a imagem; página/artigo apresentado como evidência | Palavras-chave não substituem evidência; escolher asset coerente |
| 00:55–01:12 | Referências a lentidão e processo criativo; imagens de peças publicitárias e exemplos reais | Exemplos visuais no lugar de motion abstrato |
| 02:24–03:02 | Interface de métricas → construção de headline → alterações destacadas em vermelho → esquema de pessoas e segmentação → tela do gerenciador de anúncios | Uma explicação pode ter 4–5 estados visuais conectados |
| 03:50–04:05 | Gráfico de crescimento e transição a explicações de IA | Visualização de causalidade e resultados |
| 04:45–05:25 | Acrônimo CBO; cards de campanha, ilustrações e diagrama de anúncio vencedor | Representar substantivos/ações com objetos visuais legíveis |
| 06:24–06:35 | Timeline roxa se constrói com pontos e rótulos ao longo de vários segundos | Animação progressiva guiada pela explicação |
| 06:45–06:59 | Perfil social e checklist/lista branca de tipos de criador | Uso de evidência + design visual alternativo para contraste |
| 07:45–08:20 | Segmentação aberta, audiência/ícones Meta | Diagrama estruturado, não só um título isolado |
| 08:54–09:15 | Campanha → público → condições → CPA e métricas ramificadas | Composição em múltiplas etapas e hierarquia informacional |
| 09:45–10:45 | Conceitos psicológicos sobre promessa/headline; conjunto de três cards/anúncios; comparação de textos | Narrativa argumentativa visual com comparação |
| 11:46–12:26 | Uma sequência longa sobre retargeting: estado inicial → alternativa → produto → condição → prova social → funil | **Mini-história visual contínua**, dezenas de segundos, com elementos que persistem e evoluem |
| 12:32–12:45 | Ícone de cérebro com ramos/perguntas que se revelam progressivamente | Graph layout, conectores e revelaçoes por etapas |
| 13:45–13:58 | Métricas financeiras listadas, uma após outra, com uma hierarquia estável | Texto animado como interface de raciocínio, não legenda |
| 14:30–14:45 | Ampulheta como metáfora de tempo, seguida de perguntas analíticas | Usar metáforas de forma econômica |
| 14:47–15:27 | Encerramento longo com apresentador relativamente contínuo | Não forçar cortes/efeitos constantes para satisfazer frequência artificial |

Timestamps aproximados segundo quadros extraídos. A análise de movimento compara amostras periódicas e sequências de dois segundos; não é um registro de todos os cortes frame a frame. A avaliação perceptiva de música, locução e SFX não foi homologada por escuta integral neste relatório.

## Gramática visual identificada

1. **Apresentador como eixo**: estabiliza a narrativa, mantém confiança e reduz custo visual.
2. **Cena explicativa ocupa a tela**: textos, números, ícones e interfaces têm escala suficiente para serem vistos.
3. **Sistemas gráficos coerentes**: mesma lógica de cores, fontes, glow, linhas, cards e transições em cenas diferentes.
4. **Informação em etapas**: cada elemento aparece quando necessário, participa da explicação e sai ao concluir seu papel.
5. **Hierarquia e contraste**: números e conclusões recebem peso; informação secundária é discreta.
6. **Motion direcional**: zoom, pan, reveal, escala e conectores criam relações sem exigir 3D pesado.
7. **Material concreto**: capturas e anúncios reais fazem a função de evidência, não placeholders.
8. **Ritmo contextual**: inserts animados são densos, mas blocos estáveis de talking head são permitidos.
9. **Sem legendas obrigatórias em tudo**: títulos e diagramas informativos substituem subtítulos visuais quando melhor.

## Vocabulário de efeitos × mecanismo (segunda passada, 17/11/2026)

Revisão quadro a quadro (folha de contato a cada 4 s + tiras de movimento dos momentos característicos). Para cada coisa que o vídeo faz, o mecanismo que hoje a produz no Studio. A coluna da direita é mecanismo: cor, fonte, texto e forma são decisão de cada peça.

| Onde (referência) | O que se vê | Mecanismo no Studio |
|---|---|---|
| 0:24, 2:04, 3:40, 5:52, 7:44, 9:28, 11:12, 13:12 | Mapa dos capítulos como painel inclinado; a câmera viaja até o item atual, que acende; o resto sai de foco | `plane3d` + `tiltQuad` (anchor no item) + `focusBand` + `neon`; cena pronta `roadmap` como piso |
| 0:55, 5:20, 7:12, 13:28 | Frase curta no terço inferior, sobre o apresentador, palavra a palavra, com punch-in no corte | `presenter_fx effect=keyword` (sem `dim`) |
| 1:50–1:54, 2:24 | Apresentador escurece e desfoca; frase grande no centro; a frase troca no lugar (três tempos) | `presenter_fx effect=keyword` com `dim` e `text "a\|b\|c"`; `backdrop` em qualquer clipe |
| em quase todo texto | A palavra entra na cor de ênfase e esfria até o branco, com halo | `drawText` `hot`/`glow`; texto nativo `kinetic.mode=heat` |
| 2:28–2:46 | Frase digitada; câmera aproxima; o trecho variável é circulado à mão e trocado três vezes | `typed` + `scribble('ellipse')` + `strokePartial` + câmera |
| 2:48 | Fileira de pessoas, algumas acesas, ligadas por linhas a rótulos que se alternam | ícones + `strokePartial` + `neon` |
| 1:36, 3:00, 4:44–4:56 | Um cartão vira uma fileira; cartões acendem com brilhos; reagrupam sobre um arco | `stagger`/`springTrack` + `neon` + `sparkles` + `arcPoints` |
| 4:48–4:56, 10:16 | Letreiro, anel segmentado e funil em néon | `neon` (texto com `core` = cor) + `arcPoints` |
| 6:24–6:35 | Linha do tempo que cresce com pontos e rótulos; câmera acompanha | `strokePartial` + `followCamera` + `neon` |
| 7:28, 8:20 | Centro com satélites ligados por curvas | `branchPoints`/`cubicPoints` + `strokePartial` |
| 9:08–9:14, 12:32–12:45 | Ramos que saem de um nó e chegam retos a cada métrica/pergunta, um por vez | `branchPoints` + `drawText hot` |
| 4:16, 13:44–13:58, 14:36–14:45 | Lista que corre; item da vez nítido, vizinhos esmaecidos | `wheel` + `track` |
| 0:20, 0:40, 2:56, 3:08 | Artigo com trecho marcado e bordas suaves; linha da tabela destacada; medidor circulado | `highlight`, `spotlight`, `focusBand radial`, `scribble` |
| 0:28, 0:48, 1:12, 4:36 | Anúncio real em vertical sobre fundo escuro com brilho | `deviceFrame` + `drawCover` + `softShadow`/`glow` |
| entre estados | Sai desfocando, entra focando; sem corte seco | troca por foco (camada + `ctx.filter`) — técnica `transition.rack-focus` |
| fundo dos inserts | Preto com grade tênue, poeira e luz colorida vindo de baixo | `gridBackdrop`, `dust`, `lightPool`, `vignette` |

O que continua fora: os ícones de linha desenhados para a peça (megafone, cérebro, funil, pessoas em contorno), o mascote do capítulo 7 e a ampulheta do fim são ilustração própria da referência — o Studio dá o traço e a luz, não o desenho.

## Lacunas atuais no Creative Studio — com base nos relatórios fornecidos

| Dimensão | Situação relatada | Gap a priorizar |
|---|---|---|
| Timeline/corte/FPS/áudio/MCP | Funcional e validado tecnicamente | Manter; não reescrever |
| Depth presenter e 7 efeitos | Funcional; restrições de composição simultânea | Útil, mas não representa a maior parte do estilo de referência |
| Motion engine/HTML/Canvas/GSAP/Three.js | Infraestrutura ampla | Entregar **cenas originais informativas**, não cards genéricos |
| Storyboard por frase | Heurísticas PT/EN por intenção/palavra | Raciocínio por argumento, evidência, estrutura visual e contexto |
| Sound design | Eventos e impactos sincronizados | Associar à intenção da cena e avaliar perceptivamente |
| QA | Contratos, SSIM, warnings, densidade | Detectar visual mal planejado, hierarquia ruim e B-roll sem sentido |
| Vertical/talking head | Funcional, mas UI pequena em 9:16 | Composições focadas no elemento mais importante |
| Produção 5–15 minutos | Infraestrutura e otimizações | Planejamento multiescala, renderização seletiva e consistência global |

## Prioridades de engenharia e direção

**P0 — Planejamento editorial por beats/ideias:** o agente identifica tese, exemplos, dados, comparação, prova e conclusão; escolhe se precisa câmera, gravação de tela, B-roll, mapa, gráfico ou cena motion. Não aplicar um efeito por palavra apenas porque a palavra é saliente.

**P0 — Storyboard com estados visuais:** uma cena explicativa possui objetos persistentes, estados sequenciais, relações, transformações e gatilhos temporais. Produzir diagramas de causa/efeito, cronologias, antes/depois, funis, árvores, listas e demonstrações reais a partir de dados concretos.

**P0 — Direção de arte programática:** tokens de fonte, grid, margens, escala, cor, glow, tempo de animação, easing, profundidade e tipografia compartilhados por toda a produção. A estética não deve ser sempre vermelho/preto; é o grau de coesão que deve ser reproduzido.

**P0 — QA editorial perceptivo:** coletar frames de começo/meio/fim de cada cena; avaliar individualmente legibilidade, significado, consistência, foco e ancoragem. Checar também a transição entre cenas e entre apresentador e gráfica. Não aprovar usando apenas SSIM e ausência de frames pretos.

**P1 — Biblioteca de primitives gráficas reutilizáveis:** cartões, grid, callouts, stroke paths, gráficos de linha/área, contadores, conexões, fluxogramas, ícones, UI mockups fiéis e animação de revelação. Aproveitar Canvas/GSAP/HTML/HyperFrames existentes sem criar outro compositor.

**P1 — Seleção fundamentada de assets:** preferir material do projeto e capturas reais autorizadas; buscar B-roll quando necessário; registrar direitos. Nunca criar números, evidências ou interfaces fictícias como se fossem reais.

**P1 — Edição multiescala:** plano global de 5–15 min, grupos temáticos, cenas e beats; cache, revisão e re-render apenas de partes alteradas. Evitar regra de mudança visual a cada N segundos.

## Marcos sugeridos de homologação

1. **Piloto simples de 60–90 segundos** a partir de fala real bruta: cortes naturais, uma evidência, uma composição animada progressiva, ótima tipografia e fechamento. Sem efeitos 3D obrigatórios.
2. **Explainer de 2–3 minutos:** no mínimo duas cenas narrativas com começo-meio-fim, diagramas com conectores, captura real quando aplicável e identidade visual coesa. Revisão de todos os beats.
3. **Vídeo completo de 8–15 minutos:** tratamento global, distribuição seletiva de cenas sofisticadas e performance sustentável. Exigir avaliação humana da peça antes de alegar qualidade comparável à referência.

**Critério norteador:** "A cena comunica melhor a mensagem? Ela pareceria natural em um vídeo profissional real?" Aprovação técnica continua necessária, mas não suficiente.

**Restrições:** usar a referência como inspiração de linguagem editorial, não replicar trechos, identidade gráfica específica, textos, assets, locução ou imagens da obra. Não incorporar o arquivo de referência ao instalador nem ao repositório.
