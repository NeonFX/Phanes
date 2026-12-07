# scripts/

| Pasta | O que tem |
|---|---|
| `check.js` | `npm run check`: sintaxe de todo o JavaScript do projeto e os verificadores rápidos, em ordem. `npm run check -- --syntax-only` faz só a sintaxe. |
| [verify/](verify/) | Verificadores (`verify-*.js`) e o teste de aceitação do agente. Os que não estão em `check.js` são longos ou precisam de algo que nem toda máquina tem (modelos de voz, app instalado, mídia de QA) e rodam à mão. |
| [bench/](bench/) | Medições de desempenho (busca no preview, exportação em lote, legendas pt-BR, recuperação de falhas). Rodam à mão; como os verificadores, gravam numa pasta temporária a não ser com `--keep`/`--out`. |
| [build/](build/) | Empacotamento do desktop: `build-desktop.js`, `stage-runtime.js`, o instalador NSIS, a arte do instalador e da marca, e o carimbo do bundle React (`ui-source-hash.js`). |
| [vendor/](vendor/) | Importação de conteúdo de terceiros para `src/assets` e `src/vendor` (bibliotecas visuais, sons, catálogo criativo) e a auditoria de origem. |
| [tools/](tools/) | Ferramentas de operador: cliente MCP interativo, pilotos e provas de produção, instalação de validação de voz, diagnósticos de clonagem. |
| [archive/](archive/) | Scripts de entregas passadas (montagem de pastas em `dist/`). Mantidos para consulta; não fazem parte do fluxo. |
| [fixtures/](fixtures/) | Páginas e geradores de material usados pelos verificadores, e `qa-fixtures.json`: a lista das entradas de teste que ficam em `.qa/fixtures`. |

Os scripts acham a raiz do repositório subindo da própria pasta (`path.resolve(__dirname, '..', '..')`). Rode a partir da raiz: `node scripts/verify/verify-timeline-trim.js`.

Um verificador novo vai em `verify/`; se for rápido e não depender de nada externo, entra também na lista `STEPS` de `check.js`.

Pasta temporária de verificador: `makeTempDir('cs-nome-')` de `verify/lib/temp-dir.js`, nunca `mkdtemp` direto em `os.tmpdir()`. Ela fica em `%TEMP%\phanes-verify\` e é apagada no fim do processo, mesmo quando o verificador falha; sobras de rodadas mortas à força são recolhidas depois de 3 h. `PHANES_VERIFY_KEEP_TMP=1` guarda as pastas para olhar.

## A pasta .qa

Fica fora do git e nada do repositório pode depender do que sobrou de uma rodada antiga dela. Tem quatro partes:

| Pasta | O que é |
|---|---|
| `.qa/fixtures/` | Entradas de teste (gravações, narrações, footage, corpus de legendas). A lista com origem, licença e hash é `fixtures/qa-fixtures.json`. `npm run qa:fixtures` traz da .qa antiga por hard link (sem ocupar espaço de novo) e gera o que tem receita; `-- --download` baixa da origem o que é de banco de imagens; `-- --check` só confere. Material próprio que não existe mais aqui vem de quem tem a cópia: `PHANES_QA_FIXTURES` aponta para ela. |
| `.qa/addons-cache/` | Modelos dos recursos opcionais (rosto, máscara de objeto, busca visual). Sem eles, os verificadores pulam a parte real e avisam. |
| `.qa/cache/` | Estado caro de refazer que um benchmark recria sozinho quando falta (projeto multicam longo, proxies). Pode apagar. |
| `.qa/runs/` | Evidência guardada: `--keep` grava em `runs/<verificador>/<data>`, e os verificadores em etapas (`verify-editorial-pilot`, `verify-visual-intelligence`) e as provas de `tools/` usam `runs/<nome>`. |

No código, tudo passa por `verify/lib/qa.js`:

- `fixture('speech/narracao-bruta.wav')` devolve o caminho da entrada. Sem ela, o erro diz o comando a rodar. `fixtureOptional()` devolve `null` para a parte que o verificador pode pular.
- `outDir('nome')` devolve a pasta de saída: temporária (apagada no fim), `--out <pasta>`, `--keep` ou `{ persistent: true }` para quem roda em etapas.
- `prepareWith('verify-outro.js', ['--out', pasta])` roda outro verificador para montar o estado de partida, em vez de ler a saída de uma rodada antiga dele. Quem já tem a pasta pronta passa `--from <pasta>`.

A edição tem uma etapa com revisão humana no meio, então a pasta passa de mão em mão: `verify-editing-fundamentals --out <pasta>`, olhar os quadros de `REVIEW_IMAGES`, `verify-editing-portability <pasta> --evidence-id <id> --notes "<o que viu>"`, e depois `verify-editing-contracts <pasta>` e `verify-editing-desktop <pasta>` (este pede o `build-runtime` em dia: `npm run desktop:build`).

`verify-qa-layout` (no `npm run check`) barra caminho montado à mão em `.qa` e entrada pedida que não está no manifesto.

`npm run qa:clean` lista o que pode sair da .qa e quanto libera, sem apagar. Ficam as entradas, os modelos, o cache, as subpastas mexidas nas últimas 48 h, as rodadas guardadas há menos de 14 dias, o que um arquivo versionado cita pelo caminho, as notas pequenas e os vídeos finais de pastas citadas. Sai o estado de app das rodadas antigas (workspace, storage, appdata), as cópias de entradas e as sequências de quadros. `npm run qa:clean -- --apply` apaga, e não dá para desfazer.
