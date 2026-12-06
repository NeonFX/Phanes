# src/core

O backend do Phanes: o que o servidor HTTP (`src/server`) e o MCP (`src/mcp`) chamam. O core não importa nenhum dos dois; as regras ficam em `scripts/verify/verify-module-graph.js`.

| Pasta | O que tem |
|---|---|
| (raiz) | O centro: `storage.js` (estado dos projetos), `index.js` (o que o resto importa), `tool-dispatch.js` (chamar ferramenta do MCP sem importar o MCP), `dependency-manager.js` e o worker dele, `addons.js` (recursos opcionais), `gpu-lease.js`, `fonts.js`, `phanes-account.js`. |
| `lib/` | Utilitários sem estado. Só usam módulos do Node, a própria `lib` e `tool-locator` (que só usa o Node e arquivos de `lib` que só usam o Node, como `off-thread-spawn`). |
| `timeline/` | O modelo da timeline e as operações dele, sequências, clipes compostos, multicam, presets de clipe e de câmera. |
| `media/` | Biblioteca de mídia, banco de mídia, Lottie, tratamentos que viram mídia nova (ao contrário, limpeza, câmera lenta, estabilização), gravador de tela. |
| `audio/` | Níveis, limpeza, timbre, mixagem, batidas, ajuste de música, separação de voz e música, sons e biblioteca sonora. |
| `voice/` | Vozes e motores de TTS (modelos, provedores, fidelidade, identidade, referência) e overdub. |
| `speech/` | Transcrição, legendas e formatos de legenda, edição pela fala e pelo texto, quem fala, corte pelo roteiro. |
| `vision/` | Entender a imagem: inteligência de mídia, cenas, índice e busca visual, enquadramento, recorte de fundo, máscara de objeto, rostos, rastreamento, reenquadramento. |
| `color/` | LUTs, igualar cor, looks iniciais. |
| `creative/` | Composições autorais: Creative Engine e o worker de render, mundos, catálogos de recursos e técnicas, cenas narrativas, motion, efeitos com apresentador. |
| `direction/` | O que o agente decide antes e durante a edição: direção criativa e editorial, planos, gêneros, estilo, referências, retenção, montagem, refino. |
| `production/` | Produções que geram projetos ou vídeos novos: produção autônoma, Shorts, cortes verticais, outros formatos, execução de receitas. |
| `review/` | Revisão e medição: QA técnica, revisão adaptativa, perceptiva e editorial, evidências, sincronia. |
| `export/` | Exportação: composição dos quadros, workers em paralelo, render, formatos de saída. |
| `publishing/` | Publicação nas redes, cofre de credenciais, teste A/B, miniaturas. |
| `project/` | Pacotes de projeto, modelos, kits de marca, versões automáticas, migração, quadro e roteiros, feed de mudanças. |
| `agent/` | Quem está editando, sessões do agente, foco do editor, atenção do hub. |

Os 12 módulos que também rodam no navegador ficam em `src/engine/`.

Arquivo novo vai na pasta da área; a raiz é só o centro. Os arquivos mantiveram o nome ao entrar nas pastas (`publishing/publishing-youtube.js`), então buscar pelo nome continua achando.
