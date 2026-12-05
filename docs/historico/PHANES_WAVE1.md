# Phanes — Onda 1 (acabamento de referência)

A primeira onda do relatório de concorrentes: o que faz uma edição parecer de quem lidera o mercado, entregue como **ferramentas** para o agente decidir (via MCP) e como controles no editor. Nada aqui impõe estilo: as ferramentas medem, aplicam e mostram; a escolha é do agente ou da pessoa.

Em todas as partes, o preview e a exportação usam o mesmo código ou o mesmo arquivo derivado — o que se vê é o que sai.

## 1. Keyframes profissionais

- **Curvas** (`src/engine/motion.js`, compartilhado entre navegador e Node): `linear`, `hold`, `ease`; famílias `sine`, `quad`, `cubic`, `quart`, `quint`, `expo`, `circ`, `back`, `elastic`, `bounce` em `-in`, `-out` e `-in-out`; `back-out(1.7)` com intensidade; `spring(0.3)` (mola amortecida); `cubic-bezier(x1,y1,x2,y2)` com y fora de 0–1 para antecipação e overshoot; `steps(n)`.
- **Motion blur** por obturador (graus e amostras), aplicado só onde a camada se move.
- **Caminho suave**: com keyframes de x e y nos mesmos instantes, a posição segue uma spline pelos pontos (`motionPath mode=smooth`, tensão); `orient` gira a camada na direção do movimento.
- **Editor**: inspetor → Keyframes abre o editor de curva (curva desenhada, alças Bézier arrastáveis, atalhos, direção, grade de famílias com mini-curvas, parâmetros de back/spring/steps). Inspetor → Movimento liga o blur e o caminho, e avisa quando x e y não compartilham os instantes.
- **MCP**: `timeline_set_motion` (blur e caminho) e o campo `e` de cada keyframe.

## 2. Cor: LUT `.cube` e igualar cor

- `color_grade` (`src/core/color/color-grade.js`, `src/engine/color-lut.js`): `luts`, `import`, `apply` (intensidade 0–1), `remove`, `measure`, `match`, `delete`.
- **Looks iniciais originais** (`src/core/color/starter-looks.js`): seis LUTs geradas por fórmula entram uma vez na biblioteca do workspace — Quente suave, Teal e laranja, Filme desbotado, PB contraste, Noite fria, Vivo limpo (prefixo "Phanes - "). Quem apaga um look não o vê voltar, e um arquivo do usuário com o mesmo nome não é tocado.
- **Igualar cor** mede os quadros do plano e da referência (luminância, cor no Lab, neutros) e grava uma LUT que leva um ao outro, com a distância de look antes e depois.
- **Preview** em WebGL2 com textura 3D (`web/editor/js/lut-gl.js`), igual ao `lut3d` trilinear da exportação; sem WebGL2, a mesma tabela em CPU.
- A LUT usada vai junto na duplicação e no pacote do projeto.
- **Editor**: inspetor → Look (escolher, intensidade, importar `.cube`, igualar a outro clipe).

## 3. Estabilização

- `stabilize` (`src/core/media/stabilize.js`): `analyze` mede a tremida (% da largura) e a panorâmica intencional e recomenda ou não; `apply` gera o derivado com vid.stab em duas passadas (deshake como reserva); `status`; `remove`.
- Modos `smooth` (mantém o movimento intencional) e `tripod` (trava o quadro); bordas `static` (zoom único), `adaptive` ou `none`.
- O derivado cobre só o trecho que o clipe usa (com folga, em passos de 2 s), então um ajuste fino de corte não refaz tudo.
- **Editor**: inspetor → Estabilização (medir tremida, ligar, modo, força, zoom, progresso). O preview troca para o derivado quando ele fica pronto (`web/editor/js/stabilize.js`).

## 4. Ênfase na fala (zoom guiado pela fala)

- `retention action=emphasis` (`src/core/speech/speech-emphasis.js`): por palavra, no tempo da timeline, mede volume e altura contra as palavras vizinhas, alongamento e pausas, e soma o peso da palavra (número, contraste, negação forte, superlativo, curiosidade, fala direta).
- Devolve as palavras candidatas, o melhor ponto de cada frase, a cobertura da medida e a densidade por minuto. Score ≥ 0,55 é ênfase clara.
- É evidência, não decisão: o agente escolhe pelo sentido onde aproximar (keyframe de escala), pôr texto ou cortar.

## 5. Gancho de abertura

- `retention action=hook`: estado da abertura atual (as checagens da auditoria de retenção), frases do corpo que abrem frio sozinhas (ênfase + afirmação concreta, sem apontar para trás; CTA e saudação ficam de fora) e o histórico das aberturas já publicadas, com a retenção no fim da introdução por tipo de abertura.

## 6. Teste A/B na Publicação

- `publishing` ganhou `variants` (até 3 versões de título + miniatura; a principal é a que vai no envio), `test-start`, `test-result` e `test-history` (`src/core/publishing/publishing-variants.js`).
- O "Testar e comparar" do YouTube não tem API. Depois do envio, `test-start` devolve os passos, os títulos e os arquivos; a pessoa inicia o teste no Studio; `test-result` registra a vencedora e as fatias de tempo de exibição e **propõe** uma preferência editorial (nada fica ativo sem aprovação).
- `test-history` compara o que as vencedoras tinham contra as perdedoras (tamanho, número, pergunta, fala direta, caixa alta, dois-pontos, negação, colchetes).
- **Editor**: Publicar → Teste A/B (versões, miniatura por versão, trocar a principal, iniciar, registrar o resultado).

## 7. Receitas

- `recipes` (`src/mcp/recipes.js`): o programa anota, por projeto, as chamadas que mudam a timeline (com os clipes criados por cada passo). `capture` transforma passos escolhidos numa receita portátil: referências viram seletores (`{{clips:video}}`, `{{clip:first:audio}}`, `{{clips:track:v1}}`) ou o resultado de um passo anterior (`{{step:N.created}}`); `{{param:nome}}` deixa a receita ajustável.
- `run` aplica em outro projeto (`dryRun`, para no primeiro erro, retoma com `startAt`); passos sem seletor ficam marcados como não portáveis e são pulados.
- `export`/`import` em `.recipe.json` (formato `phanes-recipe`).
- **Editor**: barra superior → Receitas (biblioteca, salvar deste projeto, simular, aplicar, retomar, duplicar, exportar, apagar).

## 8. O nome Phanes

O programa passou a se chamar **Phanes** em todas as telas, no instalador (`Phanes Setup.exe`, `Phanes.exe`, atalhos "Phanes"), nas mensagens do servidor e do MCP (`serverInfo.name = phanes`; a chave sugerida nas configurações de cliente MCP é `phanes`) e na documentação.

Mantidos com o nome antigo, de propósito, para não quebrar instalações e projetos existentes:

- pasta de dados `%LOCALAPPDATA%\CreativeStudio` e variáveis `CREATIVE_STUDIO_*`;
- chave de desinstalação `CreativeStudio` — atualizar sobre uma instalação antiga continua na mesma pasta; instalações novas vão para `%LOCALAPPDATA%\Programs\Phanes`. O instalador remove o executável, o desinstalador e os atalhos com o nome antigo;
- `creative-studio-mcp.exe` e `creative-studio-sandbox.exe` (as configurações MCP dos clientes apontam para eles), identificador do Tauri, nome do binário de build;
- URIs `studio://`, formato do pacote de projeto e metadados OTIO.

A busca formal de marca (INPI, USPTO, EUIPO) para "Phanes" ainda precisa ser feita pelo titular.

## 9. Verificação

- `npm run check` inclui os verificadores novos: `verify-motion-pro`, `verify-color-grade` (com os looks iniciais), `verify-stabilize`, `verify-emphasis-hook`, `verify-ab-variants`, `verify-recipes` (com a presença das seções no guia do agente). Cada um usa storage temporário isolado.
- Interface conferida no navegador sobre um workspace isolado (`.qa/wave1`): medir tremida e estabilizar um clipe tremido sintético (o preview passa a tocar o derivado), aplicar e tirar LUT (o quadro do preview muda), editor de curva salvando `elastic-out`, salvar uma receita a partir do diário e aplicá-la, guardar duas versões A/B num rascunho.
- Executável e instalador recompilados (`npm run desktop:installer` → `dist/Phanes Setup.exe`, 351 MB) e instalados em modo isolado (`/S /QA /D=…`, sem atalhos nem registro), tanto numa pasta vazia quanto por cima de uma instalação do Creative Studio anterior: a atualização remove `Creative Studio.exe` e o desinstalador antigo e deixa o mesmo runtime da instalação limpa (12 213 arquivos). No executável instalado: janela e propriedades do arquivo "Phanes" (ProductName, FileDescription e CompanyName — este vem de `bundle.publisher`), assistente de primeiros passos com a chave MCP `phanes`, editor com Look/Estabilização/Movimento/Keyframes e Receitas, LUT no preview via WebGL2 do WebView2 (todos os pixels mudam com "PB contraste"), estabilização com o vid.stab do FFmpeg empacotado (medida, derivado gerado e `ready`). `creative-studio-mcp.exe` instalado: `serverInfo.name = phanes`, 157 tools, ações novas de `retention` e `publishing`, seis looks iniciais num workspace novo, guia com a seção Receitas, importação e inserção de clipe com o FFprobe empacotado.
- Não verificado ainda: o fluxo A/B depois de um envio real ao YouTube; a ênfase medida em gravações reais de pessoas (os testes usam fala sintetizada); a atualização sobre a instalação real (atalhos do nome antigo trocados pelos novos) — o modo isolado não cria atalhos.
