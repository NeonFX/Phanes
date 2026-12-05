# Correção da tela preta do editor — 13/11/2026

O editor foi restaurado e validado com cliques reais no executável instalado pelo novo instalador. Nenhum projeto original foi apagado ou editado; os testes de edição usaram um workspace isolado em `.qa/editor-black-screen/appdata`.

## Causa raiz

Em `web/editor/js/home.js`, a expressão `selectedList.includes('backups') ? h(...)` não tinha o ramo falso `: null`. O WebView2 lançou `SyntaxError: Unexpected token ')'` em `home.js:2331` antes de executar os módulos. Como `main.js` e `library.js` importam `home.js`, a falha impedia a inicialização da interface inteira, inclusive quando a rota apontava diretamente para um projeto. O HTML/CSS permanecia com o fundo escuro e sem conteúdo.

A falha foi reproduzida no aplicativo instalado e novamente no runtime empacotado, com captura CDP diretamente do WebView2. Não era uma falha de GPU, CSS, dados do projeto ou incompatibilidade entre o shell Tauri e o backend. O arquivo inválido estava presente tanto no código fonte quanto no runtime distribuído.

Neste ambiente, `node --check home.js` retornava sucesso para o arquivo inválido. A verificação explícita como ES module (`node --input-type=module --check` com o conteúdo em stdin) detecta o erro. O novo bloqueio de build foi testado contra uma cópia contendo exatamente o erro original: a cópia foi rejeitada.

## Arquivos desta correção

- `web/editor/js/home.js`: acrescentado somente o `: null` ausente.
- `scripts/verify/verify-editor-modules.js`: verifica os 14 arquivos JavaScript do editor explicitamente como ES modules.
- `scripts/build/build-desktop.js`: executa a verificação no código fonte e no backend empacotado, inclusive com `--skip-stage`, antes de compilar/empacotar.
- `.gitignore`: ignora `.qa/`, que contém os dados e as capturas locais de validação.
- Este relatório.

As alterações de Project Manager & Portability já presentes no workspace foram preservadas. Não houve reescrita de módulos, commit ou push.

## Validação executada

1. Build completo: staging de Node/Python/FFmpeg, isolamento com PATH mínimo, `cargo build --release` e NSIS.
2. Instalador final aplicado à instalação local; executável instalado e arquivos principais comparados por SHA-256 com o build/código fonte. Todos coincidiram.
3. Cliques reais no executável instalado, usando cópias isoladas de projetos existentes. Abertura de `proj-youtube-doc`: 52 clipes, 8 faixas, vídeo de 2m20s e biblioteca com a mídia original. Scrub na timeline mostrou vídeo e legendas compostos no preview.
4. Navegação Home → Editor → Home, criação pela interface de `QA Editor - descartavel`, abertura inicial vazia, inserção de título gráfico e efeito `whoosh-soft`, reprodução do preview, salvamento e reabertura pela Home. A timeline persistiu com 2 clipes na revisão 3.
5. Gráficos e Sons carregaram seus catálogos e inseriram clipes. Inteligência carregou seletor, filtros e estado da mídia. Agente carregou monitor, revisão, ferramentas MCP e controles. Histórico carregou 13 revisões; o modal de Pacote carregou estimativas completo/leve.
6. `node scripts/verify/verify-project-manager-portability.js`: 9/9 verificações aprovadas, cobrindo projetos, pacotes completo/leve, SHA-256, importação, relink em lote, snapshots/recuperação, armazenamento, segurança ZIP, ferramentas MCP e REST.
7. Captura da sessão instalada: zero exceções JavaScript e zero mensagens de console de nível error. A única resposta HTTP >=400 foi o 404 preexistente de `/favicon.ico`; duas requisições de mídia foram canceladas normalmente ao sair do projeto. Não houve erro nas requisições de inicialização dos módulos ou APIs testadas. Logs do backend confirmaram o runtime instalado e o armazenamento isolado.
8. O SHA-256 da timeline do projeto existente testado permaneceu igual ao original.

Escopo: validação funcional breve dos painéis e da edição. Não foi executada uma nova produção completa por agente, análise/transcrição longa ou revisão auditiva humana dos sons.

## Instalador e evidências

- Instalador: `dist/Phanes Setup.exe` — 332358817 bytes (316,96 MiB).
- SHA-256: `6e21fa3664bb72e6e6e5d0a44f0dafeebc5907b0b02c9d78a3c970625d0d3b8f`.
- Diagnóstico original: `.qa/editor-black-screen/webview-events.jsonl`.
- Captura após instalação: `.qa/editor-black-screen/installed-runtime.jsonl`.
- Resumo: `.qa/editor-black-screen/validation-summary.json`.
- Comparação de arquivos instalados: `.qa/editor-black-screen/installed-hashes.json`.
- Backend: `.qa/editor-black-screen/appdata/logs/backend.log`.
- Imagem principal: `.qa/editor-black-screen/existing-preview.png`.
- Capturas adicionais: `graphics.png`, `sounds.png`, `intelligence.png`, `agent.png`, `history.png`, `portable-package.png`, `home-return.png`, `disposable-project.png`, `disposable-edited.png` e `disposable-reopened.png`, na mesma pasta.

## Adendo — corrida de rota Home↔Projeto (auditoria de capacidades)

Uma terceira causa de tela errada foi reproduzida no editor servido pelo backend em workspace isolado, não no exe empacotado:

- `renderHome` monta a Home de forma assíncrona, depois de buscar projetos e recuperação. Ao ir para Home e abrir um projeto logo em seguida (navegação rápida, voltar/avançar), a montagem tardia da Home cobria o editor já aberto. O título e o hash indicavam o projeto, mas a tela mostrava a Home.
- Durante a troca de projeto, o editor reaproveitado mostrava o projeto anterior e aceitava cliques. Um clique em clipe obsoleto gerava `TypeError` em `timeline.js`.

Correções:

- `route()` ganhou um número de sequência: montagens e finalizações de rotas antigas são descartadas.
- O editor fica `inert` e `aria-busy` (esmaecido) até `openProject` terminar.
- `timeline.js` ignora cliques em clipes que já não existem no estado.

Validação: cinco ciclos Projeto→Home→Projeto com atraso variável terminaram no editor correto (24 e 51 clipes, canvas presente, sem Home residual). O preview renderizou em 0:00 e não houve novos erros de console. O instalador **não** foi reconstruído: o desktop instalado ainda não tem essas correções.


## Adendo — build e homologação dos fundamentos (14/11/2026)

O instalador foi reconstruído novamente, incluindo as correções de navegação e os contratos de FPS, edição e portabilidade. A janela nativa do executável reconstruído foi homologada por cliques em armazenamento isolado: Home↔Editor, projeto antigo de 24 clipes, edição com PiP, propriedades de mixagem, salvar/reabrir, criação em 30000/1001, importação pelo seletor do Windows e exportação MP4. O MP4 de 720p passou no QA codificado (−16,2 LUFS/−1,8 dBTP; sem preto ou silêncio inesperado). Detalhes, runtime, hashes e limites em [PROFESSIONAL_EDITING_FUNDAMENTALS.md](PROFESSIONAL_EDITING_FUNDAMENTALS.md). A instalação existente não foi sobrescrita nesta entrega.
