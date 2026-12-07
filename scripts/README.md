# scripts/

| Pasta | O que tem |
|---|---|
| `check.js` | `npm run check`: sintaxe de todo o JavaScript do projeto e os verificadores rápidos, em ordem. `npm run check -- --syntax-only` faz só a sintaxe. |
| [verify/](verify/) | Verificadores (`verify-*.js`) e o teste de aceitação do agente. Os que não estão em `check.js` são longos ou precisam de algo que nem toda máquina tem (modelos de voz, app instalado, mídia de QA) e rodam à mão. |
| [bench/](bench/) | Medições de desempenho (busca no preview, exportação em lote, legendas pt-BR, recuperação de falhas). Rodam à mão e gravam em `.qa/`. |
| [build/](build/) | Empacotamento do desktop: `build-desktop.js`, `stage-runtime.js`, o instalador NSIS, a arte do instalador e da marca, e o carimbo do bundle React (`ui-source-hash.js`). |
| [vendor/](vendor/) | Importação de conteúdo de terceiros para `src/assets` e `src/vendor` (bibliotecas visuais, sons, catálogo criativo) e a auditoria de origem. |
| [tools/](tools/) | Ferramentas de operador: cliente MCP interativo, pilotos e provas de produção, instalação de validação de voz, diagnósticos de clonagem. |
| [archive/](archive/) | Scripts de entregas passadas (montagem de pastas em `dist/`). Mantidos para consulta; não fazem parte do fluxo. |
| [fixtures/](fixtures/) | Páginas e geradores de material usados pelos verificadores. |

Os scripts acham a raiz do repositório subindo da própria pasta (`path.resolve(__dirname, '..', '..')`). Rode a partir da raiz: `node scripts/verify/verify-timeline-trim.js`.

Um verificador novo vai em `verify/`; se for rápido e não depender de nada externo, entra também na lista `STEPS` de `check.js`.

Pasta temporária de verificador: `makeTempDir('cs-nome-')` de `verify/lib/temp-dir.js`, nunca `mkdtemp` direto em `os.tmpdir()`. Ela fica em `%TEMP%\phanes-verify\` e é apagada no fim do processo, mesmo quando o verificador falha; sobras de rodadas mortas à força são recolhidas depois de 3 h. `PHANES_VERIFY_KEEP_TMP=1` guarda as pastas para olhar.
