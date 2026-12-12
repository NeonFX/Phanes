# Gêneros e níveis de edição

O Studio media retenção com três réguas (explicação longa, short, anúncio), todas tiradas de duas peças de referência. Qualquer outro vídeo — podcast, tutorial de tela, documentário, montagem musical — era julgado pela régua da explicação com inserts: "corte todas as pausas", "insert a cada 30 s", "um efeito por beat". Régua errada produz edição errada, e sempre a mesma.

Esta camada dá ao agente duas decisões explícitas antes do primeiro corte: **que vídeo é este** (gênero) e **quanto construir por cima do material** (nível). O resto do Studio passa a obedecer a essa decisão.

Arquivos: `src/core/direction/edit-genres.js` (catálogo, perfis, sugestão, brief), `src/core/direction/montage.js` (montagem na batida), `src/core/direction/retention.js` (auditoria por gênero), `src/core/audio/sound-design-service.js` (exigência de som pelo brief), tools MCP `edit_brief` e `montage`.

## 1. Gêneros

Cada gênero declara por que o espectador fica, o formato-base da auditoria, alvos próprios, as checagens que não se aplicam, a postura de som, a estrutura (roteiro ou montagem), movimentos típicos, o que evitar e **três abordagens diferentes** para o mesmo gênero.

| Gênero | Material | Por que o espectador fica | Checagens próprias |
|---|---|---|---|
| `explainer` | apresentador + inserts | promessa, mapa que volta, explicação vista | (medido na referência) |
| `motion-ad` | composições + locução | prova em < 1 s, uma cena por oração | (medido na referência) |
| `motion-piece` | só composições, sem gravação e sem voz | um objeto desenhado que se transforma, uma mudança por trecho | cartões de interface, trecho parado |
| `short` | apresentador vertical | frase mais forte primeiro, mudança a cada frase | — |
| `tutorial` | gravação de tela | resultado antes do passo 1, cada ação legível | `FOCUS_ZOOM` |
| `course-lesson` | professor, slides | objetivo cedo, uma ideia por bloco, recapitulação | — |
| `podcast` | conversa longa | abertura fria, capítulos, conversa respirando | `SPEAKER_ID` |
| `podcast-clip` | corte vertical de conversa | entra no meio da frase forte, termina na conclusão | `SPEAKER_ID` |
| `testimonial` | pessoa real | resultado primeiro, pessoa identificada, imagem real | `SPEAKER_ID` |
| `vlog` | fala + imagens com música | pergunta no começo, respiro musical, desfecho no fim | `SHOT_LENGTH`, `BEAT_SYNC` (pista) |
| `documentary` | narração sobre imagens | pergunta que fecha no fim, imagem que prova, silêncio | `SHOT_LENGTH`, `SPEAKER_ID` |
| `montage` | planos + música, sem fala | cortes na batida, energia que cresce | `BEAT_SYNC`, `SHOT_LENGTH`, `SHOT_VARIETY` |
| `trailer` | planos + cartões | escalada, silêncio antes do título, data no fim | `BEAT_SYNC`, `SHOT_LENGTH` |
| `product-demo` | produto em ação | funcionando no 1º segundo, benefício demonstrado | — |
| `gameplay` | jogo + comentário | melhor lance prometido, ação sem tempo morto | `FOCUS_ZOOM` |
| `commentary` | análise com fontes | a fonte na tela a cada argumento | — |
| `corporate` | institucional | o que muda dito na primeira frase, sobriedade | `SPEAKER_ID` |
| `lyric-video` | tipografia sobre música | palavra no instante cantado, refrão com motivo | `BEAT_SYNC` (pista) |

Só `explainer` e `motion-ad` têm alvos **medidos** numa peça de referência. Os demais usam **convenções de ofício** — pisos tolerantes, marcados em cada relatório (`targetBasis`). O agente pode substituí-los com `targets` medidos numa referência do usuário (`creative_reference measure` → `retention action=audit targets=…`).

## 2. Níveis

| Nível | O que se faz | O que a auditoria cobra | Som |
|---|---|---|---|
| `clean` (corte limpo) | tirar erros, pausas mortas e ruído; nivelar a voz; exportar | fala, cauda, gancho falado | trilha e efeitos opcionais |
| `polished` (acabado) | + reenquadramento, identificação, frases-chave, trilha discreta | + abertura com imagem, trechos parados (limite 1,7× mais folgado); densidade vira pista | trilha conforme o gênero |
| `produced` (produzido; padrão) | + inserts, B-roll, gráficos, mapa de capítulos, sound design | tudo | trilha e efeitos exigidos |
| `showcase` (autoral) | + composições 2D/3D, mundo visual, transições que carregam objetos | tudo, densidade 15% acima | trilha e efeitos exigidos |

Regras que não mudam com o nível: corte em palavra inteira, voz nivelada, QA técnico. Gêneros feitos de composições (`motion-ad`, `motion-piece`, `product-demo`, `lyric-video`) começam em `produced`: não há gravação para "só limpar". Gêneros em que a música conduz (`montage`, `trailer`, `vlog`, `documentary`, `lyric-video`) exigem trilha em qualquer nível. Conversa, aula e institucional nunca são cobrados por efeito a cada beat, nem no nível máximo.

## 3. Como o agente usa

1. `edit_brief action=suggest` com `request` = o pedido do usuário. Devolve candidatos com o motivo (palavras do pedido, proporção de fala, número de arquivos, vertical, gravação de tela, material sem áudio) e a profundidade quando o pedido a indica ("simples", "rápido" → `clean`; "premium", "3D" → `showcase`).
2. `edit_brief action=set genre=… level=… approach=… look=…` grava o brief e devolve o perfil: caminho de ferramentas até aquele nível, movimentos, o que evitar, estrutura.
3. `retention action=blueprint` devolve a estrutura do gênero (beats com orçamento de palavras ou de planos).
4. Edição. Para material sem fala: `montage action=build`. Para conversa com duas ou mais pessoas: `speakers action=detect` → `action=frame`.
5. Havendo uma peça que o usuário quer como modelo: `edit_brief action=calibrate` troca a régua de convenção pela régua medida nela.
6. `retention action=audit` e `sound_design action=audit` usam a régua do brief. Itens fora de escopo saem como `na` com o motivo; itens que são só pista deixam de reprovar.

Sem brief nada muda: a auditoria infere o formato como antes e avisa que a régua é inferida.

## 4. Montagem na batida, melhor trecho, quem fala e régua de referência

### 4.1 Montagem (`montage`)

- `grid`: andamento da trilha — BPM conhecido (camas da biblioteca), informado, ou **medido no áudio** (`src/core/audio/beat-track.js`: fluxo espectral em três bandas → autocorrelação com preferência por 70–180 BPM → fase por soma em pente → refino por regressão sobre os ataques). Devolve `bpm`, `offset` (primeira batida) e `confidence`; quando o andamento varia mais do que uma grade fixa aceita, grava a lista de tempos (`times`). Trilha sem ataque claro devolve "sem batida" em vez de inventar. Grava `timeline.settings.beatGrid`.
- `scout`: o olheiro de planos (`src/core/vision/shot-scout.js`) lê cada fonte a 128×72 e até 4 quadros/s e mede nitidez, movimento, exposição, cortes internos, tela preta e trecho parado; devolve as melhores janelas, as fracas e se o material parece captura de tela.
- `build`: planos distribuídos na grade. Cada plano dura um número inteiro de tempos, segundo `pattern`: `crescendo` (4 → 2 → 1 e um plano longo), `steady`, `impact`, `breathe` ou uma lista (`[4,4,2,2,1,1,1,1]`). `select=best` (padrão) usa as janelas do olheiro, não repete trecho, evita janela com corte interno e troca o plano quando dois vizinhos ficariam quase iguais (o corte pareceria salto); `select=spread` só espalha os trechos pelo material. O som das fontes entra mudo; planos de 2+ tempos ganham um avanço lento.
- `snap`: move para a batida mais próxima os cortes de uma montagem feita à mão (roll edit: a duração total não muda). Funciona também em grade de andamento variável.
- O editor mostra a grade na régua da timeline (traços âmbar) e arrastar/aparar encaixam na batida.

A nota do olheiro é **técnica**: tira o que é ruim, não sabe qual momento importa. A ordem, o plano do auge e o que não pode faltar continuam sendo decisão de quem edita — `media_get_storyboard` antes, `sources[].in/out` para fixar, `render_frame` depois.

### 4.2 Quem fala (`speakers`)

- `detect`: `src/core/speech/speaker-turns.js` descreve a fala em janelas de 1,6 s (MFCC + altura da voz), agrupa sem rótulo prévio e escolhe o número de pessoas pelo melhor agrupamento em que **cada** voz sustenta ao menos ~3,6 s seguidos (janelas de transição não viram uma "terceira pessoa"). Com rostos visíveis (`faces`), associa cada voz ao lado do quadro que ela ocupa. Devolve turnos, `confidence` e o que foi tentado (`tried`).
- `set`: grava turnos, nomes e regiões informados pelo agente (quando a detecção não basta).
- `frame`: cria o plano de quem fala — corte na troca de turno, plano aberto em fala cruzada, permanência mínima. Fonte sem pixels para o recorte no formato do projeto é pulada com o motivo, em vez de ampliar e borrar.
- `retention audit` confere com `SPEAKER_FRAMING` (e `SPEAKER_ID`).

### 4.3 Régua da referência (`edit_brief action=calibrate`)

`src/core/direction/genre-calibration.js` mede uma peça apontada pelo usuário — duração dos planos, mudanças por minuto, proporção de fala, palavras por minuto, respiros, presença de trilha — e grava esses alvos no brief. A auditoria passa a declarar `basis: alvos calibrados pela referência do projeto`. Mede forma, não qualidade; trecho que não começa no início do arquivo não calibra os alvos de abertura; a referência não entra na edição.

## 5. Variedade

"Sempre o mesmo vídeo" tem três causas, tratadas separadamente:

- **Mesma régua para tudo** → gêneros e níveis (acima).
- **Mesma receita dentro do gênero** → cada gênero traz três abordagens; o brief registra a escolhida.
- **Mesmo look** → o brief registra `look`; `edit_brief action=get/set` compara com as últimas peças do workspace e avisa (`SAME_AS_RECENT`) quando gênero + abordagem + look se repetem duas vezes. Série com identidade fixa pedida pelo usuário ignora o aviso. O guia do MCP passou a tratar o vocabulário de fundo escuro com néon como **um** vocabulário, não o padrão.

## 6. Validação

| Verificação | O que cobre |
|---|---|
| `npm run retention:verify` (27 testes, dados sintéticos) | catálogo íntegro (18 gêneros × 4 níveis: mecanismo, caminho, estrutura, checagens conhecidas, enum do MCP em sincronia); a mesma timeline auditada por réguas diferentes; `BEAT_SYNC` com grade, com fase deslocada, com marcadores e sem grade; `SHOT_LENGTH`/`SHOT_VARIETY`; `FOCUS_ZOOM`; `SPEAKER_ID`; brief persistido e aplicado em `retention` e `sound_design`; aviso de repetição; `snap`; **batida medida em PCM sintético** (128 BPM fixo, com contratempo, acelerando 96 → 132 como grade variável, ruído sem batida); **olheiro** (tela preta, plano parado, corte dentro da janela, planos vizinhos quase iguais); **falantes** (agrupamento, turnos, plano por pessoa em 16:9 e 9:16, fonte sem pixels); **calibração** (alvos medidos, régua aplicada, gênero diferente recusado, limpeza) |
| `npm run retention:verify-render` (12 verificações, ffmpeg e render reais) | montagem de ponta a ponta pelo MCP sobre arquivos sintéticos; **andamento medido num arquivo de áudio** (110 BPM), olheiro apontando 12 s de tela preta, `select=best` evitando-a e `select=spread` não; **duas vozes sintéticas alternadas** separadas com os turnos a até 1 s do gabarito, plano por pessoa e `SPEAKER_FRAMING`; fonte de baixa resolução pulada com o motivo; corte de apresentador auditado em `produced` × `clean` |
| Material real (local, fora do repositório) | montagem de 24 s com trechos do vídeo de referência e trilha da biblioteca, exportada: 18/18 cortes encontrados no arquivo por detecção de cena, batida medida no áudio exportado igual à grade (99,98 BPM), nenhum plano preto com `best` (um com `spread`); fala real transcrita (488 palavras, 195 palavras/min), um falante com rosto, calibração com alvos de fala |
| Desktop empacotado | o exe real com perfil isolado, dirigido por um cliente MCP via HTTP: 152 ferramentas, `edit_brief` → `montage grid` (124 BPM medido: 123,99) → `scout` → `build` (16 planos, todos os cortes exatamente na grade) → `retention audit` pronto; editor mostrando a montagem e a grade na régua |

## 7. O que ainda falta

- **Peças completas por gênero.** Há prova com material real para montagem e para fala de uma pessoa. Nenhum podcast, tutorial ou documentário real foi editado de ponta a ponta e assistido; as provas com duas pessoas usam vozes sintéticas.
- **Quem fala.** A separação usa timbre e altura: vozes muito parecidas, fala sobreposta longa e quem fala menos de ~4 s seguidos podem não ser separados (o resultado diz a confiança; `speakers: N` e `action=set` são a saída). A associação voz ↔ rosto vem da posição no quadro, não de leitura labial. Os limiares foram ajustados em poucas amostras.
- **Escolha de trechos.** O olheiro julga técnica (nitidez, movimento, exposição, cortes), não significado: não sabe qual é o momento que conta a história. A 4 quadros/s, mudanças muito rápidas dentro de animações podem passar.
- **Batida.** A medição pode cair em tempo dobrado ou metade e não detecta compasso (qual batida é a "1"). Trilha ambiente sem ataque não tem grade.
- **Alvos.** A calibração mede forma, não qualidade, e depende de o usuário apontar uma boa referência; sem ela, 15 dos 17 gêneros seguem com pisos de convenção.
- **Gravação de tela** agora é reconhecida também pela imagem (olheiro), mas com um limiar simples: interface escura com vídeo dentro pode ser lida como câmera.
