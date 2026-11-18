# Phanes — Acabamento: áudio, texto, miniaturas, cortes verticais e exportação (18/11/2026)

Esta etapa fechou quatro lacunas apontadas em `CREATIVE_STUDIO_PRODUCT_PARITY.md`. Também acelerou a exportação:

- redução de ruído na voz;
- edição por texto na interface;
- miniatura feita no programa;
- cortes verticais com reenquadramento contínuo.

Tudo roda no computador do usuário, sem provedor pago, e tudo é exposto pelo MCP do próprio programa. A interface chama as mesmas ferramentas por `POST /api/finishing` (`{ tool, action, ... }`), então o que um agente faz aparece na tela e o que a pessoa faz na tela o agente lê. Nada é publicado sem aprovação humana.

| Área | Interface | MCP | Núcleo |
|---|---|---|---|
| Tratamento de áudio | Inspetor › **Tratamento** · A/B no preview | `audio_treatment` | `audio-cleanup.js`, `audio-treatment.js`, `audio-worker.js`, `voice-processing.js` |
| Edição pelo texto | Biblioteca › **Transcrição** | `transcript_edit` | `transcript-editing.js` (`removeTimeRanges` no motor) |
| Miniaturas | **Publicar** › Miniatura › **Criar** | `thumbnail_studio` | `thumbnail-studio.js` |
| Cortes verticais | Editor › **Cortes** · menu do projeto › **Cortes verticais…** | `vertical_cuts` | `vertical-cuts.js`, `vision-worker.js` |
| Exportação | igual (fila de exportação) | igual (`render_*`) | `frame-exporter.js`, `frame-export-worker.js` |

Os schemas ficam em `src/mcp/schemas/finishing.js`, o despacho em `src/mcp/tools/finishing.js` e a descrição para o agente em `src/mcp/guide.js` e `src/mcp/capabilities.js`.

---

## 1. Tratamento de áudio

O tratamento tem duas camadas e não é destrutivo.

**Limpeza** tira o que não é voz. Os filtros rodam nesta ordem:

1. recuperação de saturação;
2. estalos;
3. zumbido de rede, na fundamental de 50/60 Hz e em 2 harmônicos;
4. ruído de fundo, com `afftdn` usando o piso medido num trecho sem fala;
5. redução do fundo entre as frases.

O WebAudio não tem esses filtros. Por isso a limpeza vira um **arquivo derivado** em cache, como um proxy: FLAC, alinhado amostra a amostra com o original. O preview toca esse arquivo e a exportação lê o mesmo, então os dois ouvem o mesmo sinal. Enquanto o arquivo é gerado, o preview segue com o original e troca sozinho quando o arquivo fica pronto.

**Voz** ajusta timbre e dinâmica: passa-altas, lama, compressor, de-esser, presença e ar. Ela roda ao vivo no preview e na exportação, com a cadeia que já existia (`voice-processing.js`).

**Medida.** `analyze` lê a gravação numa passada do FFmpeg, em quadros de 100 ms, em cerca de 1 s. Ela mede:

- o piso de ruído;
- o nível da fala;
- a margem entre os dois;
- o zumbido;
- a saturação.

A partir da medida, ela devolve a limpeza recomendada com o motivo de cada parâmetro. A derivação da voz, que faz dezenas de passadas do FFmpeg, roda num processo filho (`audio-worker.js`) para não travar o servidor.

**Interface.** O painel **Tratamento** do inspetor mostra fundo, fala e margem em dB e acende os avisos de zumbido e saturação. Ele tem:

- **Limpeza:** ruído, fundo entre frases, zumbido (Não, 50 Hz ou 60 Hz) e reparo de estalos e saturação.
- **Voz:** as opções Auto, Natural, Podcast, Locução e Celular, mais um ajuste fino.
- **Aplicar em:** a gravação inteira (todos os clipes dela, numa transação e um `Ctrl+Z`) ou só este clipe.
- **A/B:** troca o preview para o original e volta.

**MCP `audio_treatment`.** As ações são `analyze`, `voice` (deriva sem aplicar), `apply` (limpeza e/ou voz, por `mediaName` ou `clipIds`) e `status`. O estado do arquivo limpo é `ready`, `rendering`, `queued` ou `failed`.

**Limite.** A limpeza tira o fundo (ventilador, chiado, zumbido). Ela não tira a reverberação da sala.

## 2. Edição pelo texto

O painel mostra o que a timeline **toca**: as palavras de cada clipe de fala, no tempo da timeline e em ordem. Apagar palavras vira `removeTimeRanges`, que corta em todas as faixas (vídeo, voz, trilha e legendas) com ripple sincronizado, numa transação.

As bordas do corte se ajustam à fala:

- na emenda fica a maior das duas pausas, até 0,45 s;
- o corte para 30 ms antes do ataque da próxima palavra;
- trechos encostados viram um só.

**Interface (Biblioteca › Transcrição):**

- clique numa palavra leva o cursor até ela;
- arrastar ou Shift+clique seleciona; a barra mostra a duração, ▷ ouve a partir da seleção e **Cortar** ou `Delete` corta;
- o aviso traz quanto saiu ("Cortado · −2,1 s · Ctrl+Z desfaz");
- a busca no texto anda com `Enter` e `Shift+Enter`;
- hesitações, gaguejos e retomadas ficam marcados, e **Tirar hesitações** corta as recomendadas;
- palavras incertas ficam marcadas, assim como as emendas;
- uma gravação sem transcrição oferece **Transcrever**.

**MCP `transcript_edit`.** `get` devolve palavras, parágrafos, marcas, emendas e o estado da transcrição. `delete` corta por índices, por trechos ou por citação (`fromText`/`toText`), com `dryRun` para só ver. `fillers` tira as hesitações recomendadas. Uma revisão antiga é recusada, e uma faixa bloqueada não é cortada.

## 3. Miniaturas feitas no programa

O fluxo tem três passos:

1. `frames` amostra a gravação da timeline e puxa cada amostra para a pausa mais próxima da fala. Ele mede nitidez, exposição, cor, tela × câmera e rostos, e devolve os melhores quadros, distantes entre si, com uma **folha de contato** para o agente olhar. Expressão e gesto não são medidos.
2. `propose` compõe **2–3 candidatas** 1280×720 (JPG com menos de 2 MB) com o kit gráfico do projeto: o look da direção, a marca do workspace ou o look padrão. Cada candidata usa um layout diferente:
   - **lado a lado**: sujeito de um lado, texto do outro;
   - **quadro cheio**: texto embaixo;
   - **recorte**: plano fechado com painel, ou recorte com contorno quando a segmentação está instalada.
3. A **pessoa escolhe** no diálogo **Publicar**, no campo Miniatura › **Criar**. O campo de texto mostra o texto das candidatas; **Outras** gera um novo conjunto, e clicar numa candidata a marca. Escolher só preenche o rascunho; nada é enviado. Sem conta ligada, a miniatura vai no pacote de envio manual.

Os arquivos ficam em `<projeto>/thumbnails/`. `keep` protege uma candidata da poda dos conjuntos antigos, e `remove` apaga uma.

## 4. Cortes verticais

`propose` lê a fala da timeline e devolve trechos que **fecham sozinhos**: começam numa frase depois de uma pausa e terminam no fim de uma frase. Cada trecho vem com o gancho (a primeira frase), o texto e uma **pontuação declarada**. A pontuação soma sinais de gancho no texto, densidade, fim fechado, pausas e hesitações. Ela não entende o assunto, por isso quem escolhe é quem lê.

`create` faz, para cada trecho, um **projeto 9:16 derivado**:

- a mídia entra por hardlink, sem copiar o arquivo; a análise e a transcrição vão junto;
- os clipes do trecho ficam como estão no longo, com cortes, limpeza e voz;
- o **reenquadramento é contínuo pelo rosto**;
- as legendas verticais vêm palavra a palavra;
- um cartão com data entra no Quadro e aparece no Calendário.

O reenquadramento usa o detector de rostos do worker de visão. Ele amostra 4 vezes por segundo, ou 2 vezes em trechos longos, e lê cada trecho em sequência num processo FFmpeg. A câmera segue o rosto principal por continuidade e corta picos isolados pela mediana. Uma zona morta segura o tremor, e quando o rosto sai do miolo a câmera faz um movimento suave, gravado como keyframes de `x`. Sem detector instalado, o enquadramento sai pelo tom de pele, e o resultado diz qual método foi usado.

**Diálogo (Editor › Cortes**, para vídeos horizontais com 30 s ou mais):

- abas **Curtos** (15–32 s), **Médios** (20–60 s) e **Longos** (45–90 s);
- os três trechos de maior pontuação vêm marcados;
- cada trecho tem prévia 9:16, título editável, posição no vídeo e data;
- **primeiro dia** e **frequência** (todo dia, dia sim dia não, a cada 3 dias, toda semana, sem data), com **Legendas** e **Cartão no Quadro**;
- a série começa **depois do último corte já agendado**, sem empilhar no mesmo dia;
- os trechos já cortados aparecem como **Feito**, e **Já feitos** lista os outros;
- ao terminar, os botões são **Ver no Calendário** e **Abrir** (abre cada corte).

**Tempo.** O reenquadramento caiu de ~60 s para ~3 s por corte. No exe empacotado, dois cortes de 25 s e 17 s ficaram prontos em 13 s, com detecção, projeto, legendas e cartões.

## 5. Velocidade de exportação

**Caminho sequencial.** A composição continua num processo só. Duas mudanças tiraram custo dela:

- o buffer do quadro decodificado é reaproveitado;
- a leitura dos pixels usa `canvas.data()`, que pula a cópia do `getImageData`. O resultado é igual porque os quadros de exportação são opacos, e uma checagem RGBA roda uma vez por processo.

**Janela visível no corte vertical.** Num corte 9:16 tirado de um vídeo 16:9, só um terço da largura aparece, ampliado 1,78×. Antes, o quadro inteiro era decodificado e o Skia reamostrava a ampliação a cada quadro, a cerca de 26 ms por quadro. Agora, para cada clipe da exportação, `FrameSource.regionSpec` percorre os quadros em que ele aparece, inclusive a cauda das transições, e calcula a união das janelas da mídia que chegam à tela, com folga para desfoque e arredondamento. O FFmpeg recorta essa janela e já a entrega no tamanho de tela:

- o recorte usa posição e medida pares, na grade do croma 4:2:0, e a ampliação é feita numa passada só para RGBA com a cúbica de Mitchell, a mesma do `'high'` do Skia;
- o compositor copia a janela 1:1, sem reamostrar (`frame.region`). Com posição e escala paradas, a cópia cai no pixel inteiro (desloca menos de 0,5 px). Em movimento, fica na posição fracionária, para um movimento lento não andar em degraus;
- quadros em que a escala muda, como o meio de uma transição de zoom, reamostram a janela como antes.

O resultado fica a 41–45 dB do caminho antigo em gravações reais, com a mesma nitidez; a diferença é o croma interpolado em vez de repetido. Converter para RGB planar antes de ampliar chegaria a ~50 dB, mas custa 2,5× a CPU do decodificador, porque sai do caminho SIMD do FFmpeg, e anulava o ganho dos trechos em paralelo.

Ficam no caminho de quadro inteiro:

- o que não mapeia 1:1: giro, inclinação, `fill`, chroma key, sujeito recortado e escala que muda o tempo todo;
- a mídia que pode ter alfa: composições, mattes e codecs como ProRes e QuickTime RLE;
- a mídia com pixel não quadrado (o probe registra `sar`).

A mesma regra vale para um picture-in-picture reduzido e para uma mídia 720p ampliada numa timeline 1080p.

**Celular gravado em pé.** O arquivo guarda o quadro deitado (1920×1080) e o giro de ±90° nos metadados; o FFmpeg e o navegador giram antes de tudo. O probe grava em `width`/`height` as dimensões de exibição (1080×1920) e em `codedWidth`/`codedHeight` as do arquivo. Assim a exportação, o quadro avulso, a janela visível, os cortes verticais, as miniaturas, o detector de rosto e o layout medem a mídia em pé, como o preview (`videoWidth`).

- Itens do índice sondados antes disso (sem `codedWidth`) ganham uma sondagem leve, só da geometria, uma vez: ao listar a mídia (abertura do projeto) ou antes de exportar, renderizar um quadro, tirar miniaturas ou detectar rostos. Nunca por quadro.
- Clipes inseridos antes guardam as dimensões do arquivo. O `getTimeline` os corrige na leitura, sem revisão nova.
- A decisão de gerar proxy continua pelas dimensões do arquivo: um celular 1080p em pé não passa a pedir proxy só por ter virado.

**Trechos em paralelo.** Com trabalho suficiente, a timeline é dividida em trechos contíguos de quadros. Cada trecho roda num processo próprio (`frame-export-worker.js`), com o mesmo compositor, os próprios decodificadores e o próprio codificador, e codifica só vídeo. O áudio é renderizado em outro processo FFmpeg. No fim, tudo é juntado sem recodificar (concat `-c copy`).

- Nas emendas, os quadros batem com os da exportação sequencial: nada é duplicado nem perdido.
- O progresso soma os trechos. Cancelar para todos os processos e não deixa arquivo.
- Se o caminho paralelo falhar, o log avisa e a exportação é refeita em sequência.

**Quando dividir.** Cada trecho paga a partida do Node e de dois FFmpeg (cerca de 1 s cada no Windows), e a junção custa cerca de 1 s. Por isso a exportação só divide com cerca de 300 quadros-1080p por trecho, medidos pela área do quadro. O limite é 3 trechos em 8 ou mais núcleos e 2 trechos em 4 ou mais. Com 4 trechos, já perdeu na medição: memória e cópias de 8 MB por quadro disputadas, e o NVENC também limita sessões.

| Caso (Ryzen 5 5600X, 6 núcleos/12 threads, NVENC) | Em sequência | Em trechos |
|---|---|---|
| Corte 9:16 1080×1920, 31,7 s (951 quadros), com a janela visível | **18,1 s** | **15,1–17,0 s** (3 trechos) |
| O mesmo corte com o quadro inteiro (`CREATIVE_STUDIO_EXPORT_REGION=0`) | 39,9 s | 22,7 s (3 trechos) |
| Corte 9:16, 22,4 s (673 quadros): com × sem a janela | — | **12,2 s** × 20,5 s (2 trechos) |
| 16:9 1080p, 30 s (900 quadros) | 17,0 s | **14,1 s** (3 trechos) |
| Corte 9:16 no exe empacotado, pela fila de exportação, 31,7 s (951 quadros) | — | 16,8 s (3 trechos; vídeo 31,70 s, áudio 31,69 s) |
| 16:9 1080p, 15 s (450 quadros) | 8,6 s | não divide (8,9 s com a política automática) |

O job de exportação registra `workers` e `timings`, em segundos desde o início: `firstFrame`, `segments`, `audio` e `merge`. O log mostra "Trechos prontos em … · áudio em … · junção em …".

**Variáveis de ambiente:**

- `CREATIVE_STUDIO_EXPORT_WORKERS` fixa o número de trechos; `1` desliga a divisão;
- `CREATIVE_STUDIO_EXPORT_READBACK=imagedata` volta a ler os pixels pelo `getImageData`;
- `CREATIVE_STUDIO_EXPORT_DECODE_THREADS` limita as threads de cada decodificador;
- `CREATIVE_STUDIO_EXPORT_REGION=0` volta a decodificar o quadro inteiro.

**O que ainda pesa:**

- Num 16:9 simples e no corte vertical com a janela, a decodificação e as cópias de cerca de 8 MB por quadro entre processos dominam.
- Uma exportação curta em trechos leva cerca de 2 s até o primeiro quadro.

## 6. Verificação

`npm run finishing:verify` roda os sete verificadores, com 56 verificações, em armazenamento temporário. Todos entram no `npm run check`.

| Script | Verificações | O que prova |
|---|---|---|
| `verify-audio-cleanup.js` | 11 | medida, recomendação e transação na gravação inteira; arquivo limpo alinhado amostra a amostra, fundo −10 dB ou mais, fala preservada; a exportação ouve o arquivo limpo; voz por predefinição; desfazer; poda do cache |
| `verify-transcript-edit.js` | 10 | palavras no tempo da timeline; bordas na fala; corte em todas as faixas numa transação; revisão antiga recusada; hesitações; corte por citação; faixa bloqueada; desfazer |
| `verify-thumbnail-studio.js` | 8 | quadros longe do borrado e do escuro, com folha; 3 candidatas 1280×720 < 2 MB em layouts distintos com o kit; escopos; uso no rascunho; poda e remoção |
| `verify-vertical-cuts.js` | 8 | trechos que fecham sozinhos; caminho da câmera (parado, tremor, pico, troca de lado); projeto 9:16 por hardlink com limpeza, keyframes, legendas e cartões datados; já feitos; fallback pela pele; prévia; sem transcrição |
| `verify-parallel-export.js` | 6 | mesmos quadros e emendas alinhadas; mesmo áudio; pasta temporária removida; cancelar no meio; trecho que falha → sequência; política de divisão |
| `verify-export-region.js` | 5 | giro e pixel não quadrado no probe; janela por clipe, na grade do croma, também na mídia girada, e o que fica de fora (giro, "fill", mídia com alfa); mesmos quadros do caminho antigo em clipe parado, reenquadramento andando, transições, zoom, desfoque, recorte, punch-in e PiP (deslocamento ≤ 0,5 px); cópia 1:1 de fato; exportação com e sem janela, em sequência e em trechos |
| `verify-rotated-media.js` | 8 | celular em pé (giro só nos metadados, 90° e −90°): dimensões de exibição no probe; item antigo sondado uma vez e clipe antigo corrigido na leitura; janela e quadros iguais aos de um arquivo girado de verdade (~60 dB, deslocamento 0); exportação em pé em sequência e em trechos; quadro avulso 16:9 com faixas laterais; corte vertical medido e enquadrado em pé; preview no navegador com as mesmas dimensões e o mesmo quadro, do original e do proxy |

**Validação no executável.** A interface foi conferida no `Creative Studio.exe` em perfil isolado (`.qa/desktop-iso/`), com eventos reais de entrada pelo CDP e capturas de tela:

- transcrição: arrastar para selecionar, `Delete` corta 2,1 s e `Ctrl+Z` volta;
- tratamento: a predefinição Podcast aplicada e desfeita, com o áudio limpo tocando no preview;
- miniaturas: candidatas geradas e uma escolhida no Publicar;
- cortes: dois cortes criados no Calendário (21 e 22/11, depois dos já agendados), um deles aberto em 9:16 e exportado pela fila (2 trechos);
- exportação com a janela visível: o corte de 31,7 s aberto no editor e exportado pela fila em 16,8 s, com o mesmo enquadramento do preview.

Correções que saíram dessa passada:

- o `Esc` não fechava um diálogo que perdia o foco ao se redesenhar; agora um `Esc` fecha só o menu aberto, e o seguinte fecha o diálogo;
- o campo de texto da miniatura mostrava o título em vez do texto das candidatas;
- a série de cortes empilhava no mesmo dia dos cortes anteriores;
- o rótulo do enquadramento dizia "0 movimentos"; agora diz "câmera parada".

**Limites conhecidos:**

- A limpeza não remove reverberação.
- A pontuação dos cortes não entende o assunto.
- O reenquadramento segue um rosto. Duas pessoas em cena ficam com o rosto principal, sem divisão de tela.
- As miniaturas não medem expressão: quem julga é quem olha.
- O ganho da exportação em paralelo depende dos núcleos livres e é menor em exportações leves.
- Vídeo com pixel não quadrado (anamórfico, `sar` no probe) ainda é dimensionado pelos pixels gravados, sem esticar, e fica no caminho de quadro inteiro.
