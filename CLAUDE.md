# Phanes

Editor de vídeo desktop (Tauri + WebView2) com backend Node e servidor MCP. O agente conectado pelo MCP decide; o Phanes mede, executa e mostra. Textos, comentários e documentação em português do Brasil.

## Mapa

| Caminho | O que é |
|---|---|
| `server.js` | Partida do servidor (listen, endpoint de runtime, encerramento). Fica na raiz porque o Tauri, o `stage-runtime` e os verificadores apontam para ele. |
| `src/server/` | O servidor HTTP: `http.js` monta (cabeçalhos, `/mcp`, Host/Origin, erros) e chama `routes/` em ordem; cada rota devolve `NEXT` quando o pedido não é dela. Auxiliares: `respond.js` (JSON, erros, arquivos com Range), `jobs.js` (jobs ativos e canal de eventos), `desktop-shell.js` (Windows: abrir, copiar, diálogo nativo), `mcp-info.js`, `config.js`. |
| `src/core/` | O backend, em pastas por área: `timeline/`, `media/`, `audio/`, `voice/`, `speech/`, `vision/`, `color/`, `creative/`, `direction/`, `production/`, `review/`, `export/`, `publishing/`, `project/`, `agent/` (o que tem em cada uma: `src/core/README.md`). Na raiz fica só o centro: `storage.js` (estado dos projetos), `index.js`, `tool-dispatch.js`, `dependency-manager.js`. Centro da edição: `timeline/timeline-engine.js` + `timeline/timeline-ops-ext.js`, `media/media-service.js`. |
| `src/core/lib/` | Utilitários sem estado: `ids`, `atomic-fs` (escrita atômica), `storage-paths` (onde fica o workspace), `desktop-settings`, `signal-scan` (sinal lido pelo FFmpeg). Não dependem do resto do projeto; `storage.js` reexporta os quatro primeiros por compatibilidade. |
| `src/engine/` | Os 12 módulos que também rodam no editor por `<script>` (lista em `web/editor/index.html`, rota `/engine/*` em `src/server/routes/static.js`): graphics, timebase, color-pipeline, optical-fx, director-camera, motion, color-lut, motion-graph, motion-components, motion-render, compositor, script-markup. O compositor é o centro da imagem. Neles, nada de módulo Node no topo do arquivo: `verify-module-graph` barra require de topo para fora de `src/engine`. |
| `src/mcp/` | `tools/` e `schemas/` por área; `surface.js` é a superfície pública (ferramenta nova entra lá); `guide.js` e `prompts/` são o texto que o agente lê; `recipes.js` grava e repete chamadas de ferramentas. |
| `src/integrations/` | Localizador de ferramentas externas (FFmpeg, Python…), adaptador de publicação, ponte OTIO. |
| `src/tts/`, `src/addons/` | Workers Python dos motores de voz e dos add-ons opcionais. `transcribe_json.py` (raiz) é o worker do Whisper. |
| `src/assets/` | Catálogos, bibliotecas visuais, sons e fontes (48 MB, conteúdo, não código). |
| `web/editor/` | Editor: `js/` (módulos ES carregados direto), `editor.css`, `tokens.css`. `app/` é o bundle React gerado: não editar à mão. |
| `frontend/editor/` | Fonte React (ilhas montadas dentro do editor). `npm run ui:build` gera `web/editor/app/` e o carimbo `build-stamp.json`. |
| `src-tauri/` | Shell desktop em Rust; os binários do MCP e do sandbox ficam em `src/bin/`. |
| `scripts/` | `check.js`, `verify/`, `bench/`, `build/`, `vendor/`, `tools/`, `archive/`, `fixtures/` (ver `scripts/README.md`). |
| `docs/` | `guias/`, `sistemas/`, `historico/` (ver `docs/README.md`). |

Fora do git: `workspace/` (dados de desenvolvimento), `.qa/` (entradas de teste em `fixtures/`, modelos em `addons-cache/`, provas guardadas em `runs/`), `dist/`, `build-runtime/`, `references/`, `reposreferences/`, `.agents/` (cópia das skills para outras ferramentas; a versionada é `.claude/skills`).

## Comandos

```powershell
npm start                          # servidor em http://127.0.0.1:4177
npm run check                      # sintaxe de todo o JS + verificadores rápidos
npm run check -- --syntax-only     # só a sintaxe (~7 s)
npm run ui:build                   # depois de mudar qualquer arquivo em frontend/
npm run mcp:verify                 # superfície e texto do MCP
npm run desktop:build              # runtime + binários Tauri; --installer gera dist/Phanes Setup.exe
```

## Convenções

- Mudou algo em `frontend/` (inclusive `vite.config.mts`)? Rode `npm run ui:build`: `verify-editor-modules` falha com o bundle desatualizado.
- Verificador novo vai em `scripts/verify/`; se for rápido e não depender de nada externo, entra em `STEPS` de `scripts/check.js`. A sintaxe de arquivos novos já é checada sem editar nada. Pasta temporária só com `makeTempDir` de `scripts/verify/lib/temp-dir.js` (apaga no fim, mesmo com falha), nunca `mkdtemp` em `os.tmpdir()`.
- Verificador não monta caminho em `.qa` (`verify-qa-layout` barra): entrada de teste vem de `fixture()` de `scripts/verify/lib/qa.js` e fica listada em `scripts/fixtures/qa-fixtures.json` (`npm run qa:fixtures` traz ou gera); saída vem de `outDir()`, temporária, a não ser com `--keep`/`--out`. Nenhum verificador lê a saída de outro: roda o outro dentro da própria pasta (`prepareWith`). `npm run qa:clean` lista o que pode sair da `.qa`; `-- --apply` apaga.
- A marca é Phanes, mas identificadores internos continuam `CreativeStudio`/`creative-studio` de propósito: pasta de dados do app, variáveis `CREATIVE_STUDIO_*`, chave de desinstalação, `creative-studio-mcp.exe`. Não renomear.
- Arquivo novo do core vai na pasta da área (`src/core/README.md`); a raiz de `src/core` é só o centro. Os arquivos mantiveram o nome ao entrar nas pastas, então buscar pelo nome acha.
- `src/core` tem muitos `require` dentro de funções para evitar import circular. Utilitário sem estado vai em `src/core/lib`, e quem só precisa dele importa de lá, não de `storage.js`.
- Rota nova vai no arquivo de `src/server/routes/` da área e devolve `NEXT` quando o pedido não é dela; a ordem das rotas fica em `src/server/http.js`.
- O core não importa `src/mcp`: para chamar uma ferramenta, use `src/core/tool-dispatch.js` (o MCP se registra ao carregar). `verify-module-graph` barra isso, ciclo entre requires de topo, `lib/` dependendo do projeto e o ciclo de requires preguiçosos crescer.
