# Phanes — Modernização da arquitetura desktop e migração para React

Status: **entrega 2 (consolidação)** — inspetor em React, sincronização em tempo real (SSE) com recuperação, layout profissional, foco/atalhos, central de tarefas com ETA medido, startup corrigido e consistência do bundle verificada. A entrega 1 (fundação React/TypeScript/Vite, design system, barra, biblioteca, central de tarefas) segue documentada a partir do §1. Timeline e player permanecem no sistema atual por decisão técnica.

Data: 2026-11-15/16.

---

## Entrega 2 — Inspetor profissional, estado em tempo real e UX desktop

Data: 2026-11-16. Mesmo modelo de integração da entrega 1 (ilhas com dono exclusivo, uma timeline canônica no backend, uma fila de operações, um histórico de undo/redo, um contrato de revisão). Nenhum estado concorrente foi criado: o React lê o `state` do `store.js` e edita pelos mesmos comandos (`commit`, `commitSoon`, operações REST/MCP).

![Inspetor React com uma composição Creative Engine selecionada (1920×1080, janela Tauri)](../images/modernization/p2-1080p-composition.png)

### E2.1 Inspector React implementado

`frontend/editor/panels/inspector/` substitui `inspector.js` como painel principal (ilha `inspector`, `data-react-owned`). O `inspector.js` legado continua no runtime como **fallback** (bundle ausente ⇒ painel antigo completo) e como fornecedor de *slots* (E2.2).

| Arquivo | Papel |
|---|---|
| `Inspector.tsx` | Cabeçalho (tipo, nome, selo “Composição”, bloqueio), escolha das seções por tipo, aviso de alteração externa, foco no texto (duplo clique no canvas), rolagem preservada por clipe |
| `sections.tsx` | Transformação, Enquadramento (crop), Áudio, Cor, Fade, Transição, Animação, Efeitos, Máscara, Chroma key, tabela de keyframes, Texto/tipografia/legenda, Origem e metadados |
| `CompositionSection.tsx` | Parâmetros **dirigidos pelo schema** da composição (número/slider, cor, select/enum, booleano, texto, JSON), versões, estado de sincronização, ressincronizar, rascunho, renderizar e revisar, acompanhar job, abrir código |
| `ProjectPanel.tsx` | Sem seleção: configurações do projeto, direção (slot), mixagem/ducking e histórico com restauração confirmada |
| `controls.tsx` / `edit.ts` | Linhas de propriedade (`NumRow`, `AnimRow`, `SelectRow`, `ToggleRow`, `ColorRow`…) e o protocolo de gesto (temporário × confirmado) |
| `LegacySlot.tsx` | Hospeda uma seção legada num nó folha que o React cria e nunca escreve |

Seções exibidas por tipo: vídeo/imagem (transformação, crop, velocidade, profundidade, áudio quando a mídia tem áudio, cor, fade, transição, animação, efeitos, máscara, chroma, keyframes, tracking, origem); áudio/música (áudio, velocidade, keyframes, origem); texto/legenda (texto e tipografia, transformação, animação, transição, efeitos, máscara, keyframes, tracking, origem); gráfico (parâmetros do gráfico, transformação, efeitos, keyframes, tracking, origem); composição (seção Creative Engine + as de vídeo). Todas recolhíveis com estado persistido (`cs-section:*`).

### E2.2 Controles preservados e aprimorados

- **Componentes do design system** (`ds/components.tsx`): `NumberField` ganhou rascunho que preserva a digitação, `onStart/onCommit`, limites com aviso visual (`is-clamped`), valor inválido, Esc cancela, Alt (fino) / Shift (×10) e *scrub* com `role="slider"`; `Slider` com `onStart/onCommit`; novos `Toggle` (switch) e `ColorField` (amostra + hex); `KeyframeToggle` com estados `on-key`/`animated` e navegação entre keyframes; menu de contexto por linha (redefinir, adicionar/remover keyframe).
- **Unidades e limites reais**: px, %, °, dB, s — os mesmos limites do legado (ex.: escala limitada a 2000 %: digitar 99999 vira 2000 % com aviso).
- **Ainda legados, hospedados em slots** (mesmo comportamento, visual alinhado pelos tokens): velocidade/rampa de velocidade, tracking, parâmetros de gráficos, fonte e camada de profundidade (apresentador), direção do projeto. Motivo: são formulários com fluxos próprios (análise, prévia, trabalhos em segundo plano) sem contrato tipado ainda; migrá-los sem esse contrato perderia comportamento.

### E2.3 Contratos com a timeline

- **Sem segundo motor de animação**: keyframes usam os helpers existentes (`kfValue`, `setKeyframe`, `removeKeyframe`, `pasteKeyframeAtPlayhead`) e o compositor atual.
- **Gesto contínuo = 1 undo**: `begin()` marca `state.busy`, cada movimento aplica um valor local e pede render (`livechange`), `finish()` envia **uma** operação coalescida (`commitSoon`, 40 ms no fim). Medido: arrastar escala com 30 movimentos ⇒ **1** entrada de undo, nada pendente ao final.
- **Seleção preservada** em toda edição; undo/redo e reabertura do projeto devolvem os mesmos valores (verificado em X, escala e keyframe).
- **Digitação nunca é sobrescrita**: se uma revisão externa chega enquanto o campo está em edição, o campo mantém o rascunho e mostra o estado de conflito (`is-conflict`, tooltip com o valor externo); no texto, a nota “Atualizado externamente — Usar versão externa”. A composição usa o mesmo princípio (`dirtyRef`) para parâmetros não salvos.
- Composições: salvar parâmetros muda o `sourceHash`, o selo vai de “revisada” para “a revisar”; renderizar/revisar usam os jobs do Creative Engine (`compositionApi` em `creative.js`, sem lógica duplicada).

### E2.4 Atualização em tempo real

O polling fixo de 2,5 s foi substituído por **Server-Sent Events** em `GET /api/projects/:id/events`:

```
src/core/project/change-feed.js   barramento único (bootId, seq monotônico) + fs.watch ref-contado por projeto
   ├─ timeline-engine.saveTimelineToDisk → publishTimeline (gravações deste processo)
   └─ watchers (só com assinantes): timeline.json, raw/, media-index.json, compositions-index.json
      → captura gravações de OUTROS processos (MCP stdio é outro processo Node)
server.js  serveProjectEvents: hello{bootId,seq,revisionNumber} · timeline|medias|creative|jobs{seq} · heartbeat 15 s
web/editor/js/realtime.js  cliente: deduplicação por seq, reconciliação por revisionNumber, backoff, watchdog
```

- O evento só diz “mudou”; o editor relê pelo REST existente (`reloadTimeline`, `refreshMedias`). O **playhead nunca passa pelo canal**.
- Edições locais pendentes (fila, debounce, gesto em curso) **adiam** a releitura; o eco da própria gravação tem a revisão já aplicada e é ignorado (sem laço UI↔backend).
- Jobs: o servidor publica `jobs` quando a impressão digital dos jobs ativos muda (verificada a cada 1 s **só** com assinantes); a central de tarefas invalida o cache por evento e só consulta periodicamente enquanto há job ativo.
- Medido (agente MCP real via stdio, outro processo): `timeline_apply_operations` refletido no inspetor **≈120–130 ms** após o retorno da chamada; `media_import` na biblioteca em ≈0,4 s; 0 duplicatas; **2 GETs de timeline em ~15 s** (antes: um a cada 2,5 s).

### E2.5 Reconexão e recuperação de estado

| Situação | Mecanismo | Verificado |
|---|---|---|
| Queda de rede/stream | `onerror` → backoff exponencial com jitter (1 s → 30 s); status `degraded`; **fallback de polling 2,5 s só enquanto o canal não está `live`** | `simulateDrop(300)` com revisão local defasada ⇒ `recoveredOnReconnect: 1`, 1 releitura |
| Evento perdido | `hello` da reconexão traz a revisão atual ⇒ reconcilia | idem |
| Evento perdido sem queda | `heartbeat` (15 s) traz a revisão real do disco | revisão defasada recuperada pelo heartbeat em 13 s (`recoveredByHeartbeat: 1`) |
| Backend reiniciado | `bootId` novo zera a sequência; reconcilia | Servidor parado, edição via MCP stdio (revisão 24), servidor reiniciado ⇒ editor `live`, revisão 24, x=333 em < 1 s |
| Evento duplicado | `seq <= último` descartado | `duplicates` contados, 0 aplicações duplicadas |
| Canal mudo | watchdog: sem eventos por 40 s ⇒ reconecta; também em `visibilitychange`/`online` | — |

O estado do canal aparece na barra superior (“Ao vivo”, “Conectando”, “Reconectando — consultando a cada 2,5 s”, “Offline”).

### E2.6 Design system consolidado

Um único design system (tokens de `web/editor/tokens.css` + `frontend/editor/ds`). Novos estilos do inspetor (`cs-numrow`, `cs-row`, `cs-seg`, `cs-toggle`, `cs-color`, `cs-kftable`, `cs-jobcard`, `cs-history`, `cs-note`) usam só tokens. As seções legadas em slot usam o mesmo cabeçalho `cs-section` (chevron, estado persistido), então legado e React têm a mesma aparência no inspetor. Os modais legados ganharam o mesmo comportamento de foco dos React (E2.8).

### E2.7 Melhorias de layout

- Divisores (biblioteca, inspetor, timeline) com `role="separator"`, `aria-valuenow/min/max`, **arrastar, setas (12 px), Shift+setas (48 px), Home/Enter/duplo clique restauram**; limites mín./máx. (biblioteca ≥ 220 px, inspetor 260–560 px, timeline 150–640 px) também reaplicados ao redimensionar a janela.
- Painéis laterais **recolhíveis** pela barra superior (botões com `aria-pressed`), preferência persistida (`cs-editor-layout`) junto dos tamanhos (`cs-editor-panels`). **Verificado após reiniciar o exe**: biblioteca recolhida e inspetor com 400 px restaurados.
- Biblioteca no tamanho mínimo: título com reticências e “Importar” vira botão só com ícone (container query) — antes o título quebrava em três linhas e o botão era cortado.
- Validado em 1366×768, 1440×900 e 1920×1080 sem rolagem horizontal.

![Inspetor de vídeo animado a 1366×768](../images/modernization/p2-1366-video.png)

### E2.8 Melhorias de UX

- **Atalhos não disparam durante digitação** (já era a regra) e, agora, setas/Home/End também não disparam com foco em slider, divisor, aba ou item de menu. Verificado com teclas reais (CDP `Input.dispatchKeyEvent`) no campo de texto do inspetor: `s`, Espaço, `x`, Delete, setas, Backspace e Ctrl+Z ficaram no campo — sem split, sem play, sem remoção, playhead parado, Ctrl+Z nativo do campo.
- **Modais legados controlam o foco** (`ui.js › openModal`): `role="dialog"`, `aria-modal`, foco inicial no primeiro controle, Tab/Shift+Tab presos, Esc fecha o modal do topo, foco devolvido ao botão que abriu. No editor de atalhos, a gravação de uma nova combinação mantém o foco no item (antes caía para fora do modal) e Esc cancela a gravação antes de fechar.
- **Central de tarefas** com início, etapa real, progresso real, tempo decorrido, **ETA medido** (só após amostras suficientes; nunca inventado), barra indeterminada quando o serviço não informa porcentagem, cancelamento só onde o serviço suporta, duração ao concluir e toast ao terminar jobs longos (> 10 s). Novos tipos: **composição** (fases do Creative Engine, cancelável) e **proxy**. Exemplo real (exportação de 6 s): `Renderizando quadro 124 de 180 (69%) · 0:11 · restante ~0:04` → “Concluída em 0:16”.
- Aviso discreto no inspetor quando a revisão veio de um agente (“Atualizado por agente MCP · resumo”).

### E2.9 Medições de startup

Causa encontrada: com o cache de capacidades válido, `getToolCapabilitiesAsync()` resolve imediatamente e o `verifyAll({quick:true})` disparado logo após o `listen` executava **~2,3–2,6 s de `spawnSync`** (versões de ffprobe, Python, faster-whisper, canvas, MCP, Blender, OBS) **na thread principal**, bloqueando o primeiro `/api/health` (que o Tauri aguarda). Sem cache, o mesmo bloqueio acontecia mais tarde (≈12 s após o boot), congelando o servidor por 2,3 s no meio do uso.

Correção (Node, sem Rust): a verificação rápida roda numa **worker thread** (`src/core/dependency-check-worker.js`) com as capacidades e o cache de SHA da thread principal; o manifesto resultante é idêntico ao da execução em linha (13 componentes, mesmo status/versão/caminho).

| Fase (máquina de desenvolvimento) | Antes | Depois |
|---|---|---|
| Node: spawn → 1º `/api/health`, cache válido | 2,90 / 3,02 s | **0,57 / 0,57 / 0,59 s** |
| Node: spawn → 1º `/api/health`, cache frio | 0,57 s | 0,57 s |
| Maior bloqueio do event loop nos primeiros 20 s | 2.323 ms | **< 100 ms** (nenhuma amostra acima) |
| Exe → backend pronto (`/api/health`) | — | 2,31 s |
| Exe → navegação da janela / DOMContentLoaded | 4,7 s (entrega 1, cache válido) | **2,31 s / 2,46 s** |

Decomposição do exe (logs com resolução de 1 s + sondas): Tauri + criação do WebView2 + preflight ≈ 1–1,5 s (o preflight só verifica arquivos e registro, sem processos), Node até pronto ≈ 0,6 s, página até DOMContentLoaded 0,15 s, recursos da página (Home) até 0,48 s. Catálogos e diagnóstico completo continuam em segundo plano. **Rust não foi alterado**: não há gargalo medido no lado nativo.

### E2.10 Performance e consumo de memória

Exe real, projeto de QA com 116 clipes / 8 faixas, `scripts/bench/ui-perf-probe.js`:

| Métrica | Entrega 1 | Entrega 2 |
|---|---|---|
| Abrir projeto | 59–84 ms | 75–98 ms |
| Seek — mediana / p90 | 8,5–12,2 / 14–16 ms | 11,5 / 16,1 ms (uma execução com p90 de 43 ms no primeiro seek frio) |
| Zoom da timeline — mediana | 23,7–25,0 ms | 27,1–27,4 ms |
| Playback (cadência rAF) | no limite do monitor, 0 frames > 50 ms | **163–165 fps, 0 frames > 50 ms** |
| Mutações no inspetor durante 3 s de playback (clipe animado selecionado) | — | **0** (atualiza uma vez ao pausar) |
| Nós DOM | 1275 | 1358 (inspetor React mais rico) |
| Heap JS | 8,6–10,0 MB | 7,0–7,7 MB |
| Bundle React | 308,5 KB JS + 20,7 KB CSS | 365,9 KB JS + 32,8 KB CSS |

### E2.11 Build e instalador

- **Consistência fonte ↔ bundle**: o build grava `web/editor/app/build-stamp.json` (SHA-256 das fontes de `frontend/` com fim de linha normalizado e do bundle). `verify-editor-modules` (parte de `npm run check` e do staging) falha se o bundle estiver **desatualizado** em relação às fontes ou **editado à mão**; no runtime empacotado (sem `frontend/`) verifica só o bundle. Testado nos quatro casos (fonte alterada, bundle alterado, consistente, runtime).
- `desktop:build` compila TypeScript + Vite antes do staging; o staging exclui pacotes só de desenvolvimento (Vite, TypeScript, React fonte etc.).
- Modelos opcionais (Whisper, Qwen3-TTS) continuam fora do instalador, em `%LOCALAPPDATA%`.
- Instalador NSIS reconstruído (`npm run desktop:installer`): **342,5 MB** (entrega 1: 359 MB), 954 MB instalado; o staging excluiu **97 pacotes só de desenvolvimento** (vite, typescript, react etc. ausentes no runtime instalado); sem modelos no payload.

### E2.12 Testes realizados

Todos com dados isolados (`.qa/modernization`: appdata, storage, perfil WebView2), sem tocar projetos reais nem a instalação principal; processos encerrados apenas pelo PID iniciado no teste.

- **A — Inspetor**: scrub (1 undo), digitação com limites, undo/redo, keyframe (adicionar, estado animado, interpolado), troca de clipes, parâmetros de composição pelo schema, salvar parâmetros (hash/selo), reabrir projeto.
- **B — MCP em tempo real**: agente MCP real via stdio (outro processo) movendo clipe e importando mídia; queda simulada, revisão defasada recuperada por `hello` e por `heartbeat`; backend reiniciado com edição feita enquanto estava fora.
- **C — UX desktop (exe Tauri, entrada real via CDP)**: arrastar divisores com mouse, teclado nos divisores, recolher pela barra, persistência após reiniciar, modais (foco, Tab, Esc, retorno de foco), atalhos durante digitação, central de tarefas durante exportação real, capturas 1366×768/1440×900/1920×1080.
- **D — Regressão**: playback (áudio tocando, elementos de mídia avançando), seek, split, trim, undo de ambos, composição presente na timeline, exportação MP4 curta (6,000 s, H.264 1920×1080 30 fps + AAC, verificada com ffprobe), reabertura com mesma revisão, sonda de performance.
- **E — Instalador isolado**: `"Phanes Setup.exe" /S /QA /D=.qa\install-iso\…` (modo QA: sem atalhos, sem registro em Programas e Recursos, sem encerrar instâncias) instalou em 24 s; chave HKCU, atalhos e exe da instalação principal **inalterados** (comparação antes/depois). App instalado aberto com perfil novo: Studio carregou, projeto criado, editor com 4 ilhas React (topbar, biblioteca, inspetor), canal `live`, nenhum job ativo, appdata com 119 KB (**nenhum download opcional automático**). Fallback: bundle removido da cópia instalada ⇒ barra e inspetor legados completos, canal `live`; bundle restaurado ⇒ React de volta.
- `npm run check` completo (sintaxe, módulos ES do editor, carimbo do bundle, verificações de mix/legibilidade e `tsc`).

Bugs encontrados e corrigidos na validação: laço de `resize` no clamp dos divisores; `setPointerCapture` lançando com ponteiros sintéticos; NumRow sem valor temporário durante o arraste; `setState` dentro de updater na seção de composição; cabeçalho da biblioteca quebrando no tamanho mínimo; modais legados sem controle de foco; foco perdido ao gravar atalho.

### E2.13 Limitações ainda presentes

- **Ainda no frontend legado**: seções de velocidade/rampa, tracking, gráficos, profundidade (fonte e camada) e direção (em slots no inspetor React); `inspector.js` completo como fallback; timeline, player/compositor, Vozes IA, Exportação, Creative Engine (painel), Direção, Inteligência, Home/Configurações e o Studio. A timeline não foi migrada por decisão (desempenho já no limite do monitor; risco em arraste/trim).
- O canal SSE depende de `fs.watch` para gravações de outros processos (Windows: confiável em NTFS local; em pastas de rede o heartbeat de 15 s é o limite de atraso).
- A central de tarefas mostra ETA apenas para jobs com progresso numérico; jobs sem porcentagem (análises, parte das fases do Creative Engine) mostram barra indeterminada.
- `direction_storyboard {action:'get'}` continua respondendo 500 em projeto sem storyboard (pré-existente, tratado silenciosamente).
- Tempo do lado nativo (WebView2 + janela ≈ 1–1,5 s) não foi otimizado: sem medição que justifique mudança em Rust.

---


## 1. Arquitetura anterior (auditoria)

```
Tauri 2 (Rust)                         Node.js (server.js, porta local)              WebView2
──────────────                         ──────────────────────────────                ────────
lib.rs   janela, comandos nativos  ─►  REST /api/*  (projetos, timeline, mídia,  ◄── /editor/  (ES modules, sem build)
backend.rs Job Object, spawn,          jobs, voz, sistema)                            main.js · store.js · 17 módulos
         health, restart, reuso        /mcp (Streamable HTTP) + stdio launcher       /  (Studio: index.html + studio-ui.js)
deps.rs  preflight de runtime          services em src/core/* (timeline-engine,
paths.rs diretórios / LOCALAPPDATA     render, caption, voice, creative engine…)
bin/ mcp + sandbox
```

- **Duas interfaces web**: o *Studio* (`index.html` + `studio-ui.js`, 124 KB, re-render total via `innerHTML`) e o *Editor* (`web/editor`, 13 k linhas em 19 ES modules servidos sem build). O Tauri abre `/` e o editor vive em `/editor/#/project/<id>`.
- **Estado do editor**: `store.js` concentra `state` (objeto mutável) + barramento `EventTarget` (`on/emit`) com ~15 eventos (`project`, `timeline`, `medias`, `selection`, `playhead`, `save`, `livechange`…). Toda edição vira **operações canônicas** enviadas em fila serial com `expectedRevision` (409 → recarrega). Undo/redo é do backend. Mudanças externas (MCP) chegam por *polling* de 2,5 s da revisão.
- **Renderização dos painéis**: cada módulo monta DOM com `h()` e re-renderiza substituindo filhos (`replaceChildren`). Player = canvas + compositor; timeline = DOM posicionado + canvas (régua, waveforms, filmstrips) com atualizações por rAF.
- **Backend**: Node concentra a lógica (timeline, render FFmpeg, legendas Whisper, Qwen3-TTS, Creative Engine, MCP). Os controles manuais e o MCP chamam as mesmas operações (`/api/creative/*` despacha para `executeMcpTool`).
- **Rust**: já faz o que é nativo de fato — ciclo de vida do backend com *Windows Job Object* (`KILL_ON_JOB_CLOSE`), instância única, preflight de dependências, diálogos (`rfd`), abrir/revelar arquivos, reinício do backend, binários `creative-studio-mcp`/`sandbox`.
- **Empacotamento**: `scripts/build/stage-runtime.js` copia `server.js`, `src/`, `web/` e **todo** `node_modules/` para `build-runtime/runtime/backend`; NSIS empacota.

### Acoplamentos perigosos encontrados

| Onde | Problema | Tratamento |
|---|---|---|
| `store.js › ensureEditorTopbarSettingsButton` | Injetava um botão por `querySelector('#app .topbar')` dentro da barra de outro módulo | Ignora árvores com `data-react-owned`; a barra React renderiza o botão |
| `shortcuts.js` | Suspende atalhos globais apenas se existir `.shade` (modal legado) | Também reconhece `[data-cs-modal]` (modais React) |
| `library.js › render()` | `replaceChildren` a cada `medias/timeline/selection` — re-anexar um nó tira o foco | Se o hospedeiro da ilha já está no corpo, não re-anexa |
| `intelligence.js` | Alterna `.library.expanded` de fora do módulo | Mantido (não toca DOM React) |
| `director.js` | `querySelectorAll('.gfx-card…')` global | Mantido (escopo de aba legada) |
| `store.toast` | Escrevia direto em `#toasts` | `setToastSink` entrega ao Toaster React; fallback legado preservado |

## 2. Arquitetura proposta

```
frontend/ (TypeScript + React 19, Vite 8)  ──build──►  web/editor/app/editor-app.{js,css}  (nomes fixos)
   editor/main.tsx       registra ilhas + Toaster
   editor/bridge/*       adaptadores: useEditorState (store), useResource (cache de servidor)
   editor/ds/*           design system (componentes, overlays, ícones, ds.css)
   editor/panels/*       Topbar, ActivityCenter, MediaLibrary
   editor/legacy.d.ts    contratos tipados dos módulos legados

web/editor/tokens.css     tokens visuais (fonte única para legado e React)
web/editor/js/islands.js  fronteira legado ↔ React (registro de ilhas)
web/editor/js/main.js     composição: `await import('/editor/app/editor-app.js')` com fallback
```

Princípios:

1. **Uma instância de estado.** O bundle React não empacota os módulos legados: `import … from 'legacy:store'` é resolvido por um plugin do Vite para `/editor/js/store.js` (externo). React e legado compartilham o mesmo `state`, o mesmo barramento e a mesma fila de operações.
2. **Ilhas com dono exclusivo.** `islandHost(nome, props)` devolve um elemento persistente com `data-react-owned`. O legado pode posicioná-lo, nunca escrever dentro dele. As props são o contrato (ex.: `onImport`, `onRelinkAll`, `importMessage`).
3. **Fallback garantido.** Se o bundle não existir ou falhar, `hasIsland()` é falso e o painel legado original é usado. Verificado removendo o bundle do runtime: barra e biblioteca legadas voltam, inclusive o botão de configurações injetado.
4. **Sem Next.js/SSR, sem roteador novo, sem segundo backend.** Vite gera um ES module para o WebView2 (target ES2022).

## 3. Módulos migrados

| Módulo | Antes | Agora | Observações |
|---|---|---|---|
| Barra superior / navegação | `main.js` (DOM imperativo) | `panels/Topbar.tsx` | Breadcrumb Projetos/Studio, título editável (Enter/Esc), formato, estado de salvamento com tooltip, undo/redo com estado, central de tarefas, atalhos, configurações, Histórico, Pacote, Exportar. Ações legadas entram como props. Responsiva < 1280 px |
| Central de tarefas (novo) | inexistente na UI do editor | `panels/ActivityCenter.tsx` | Render/exportação, legendas, análise, download Whisper, **narração IA e instalação TTS** (novos no endpoint), progresso, etapa, cancelamento e desfecho real (concluída/falhou/cancelada) |
| Toasts | `store.toast` → `#toasts` | `Toaster` (React) via `setToastSink` | Ícone por tom, botão dispensar, `role=alert` para erros, deduplicação de repetidos |
| Biblioteca › Mídia | `library.js › mediaTab` | `panels/MediaLibrary.tsx` (`variant="visual"`) | Busca, ordenação, grade/lista persistentes, miniaturas com *lazy load* e skeleton, menu de contexto Radix, Enter adiciona, arrastar para timeline (mesmo `setDragItem`), proxy com barra de progresso, selos, relink, banner de ausentes |
| Biblioteca › Áudio | `library.js › audioTab` | `MediaLibrary` (`variant="audio"`) | Lista densa, ações sobrepostas no hover, “Separar áudio” reage à seleção |
| Confirmações | `window.confirm` | `confirmDialog()` (Radix Dialog) | Remoção de mídia agora pede confirmação (antes removia direto) e explica que o arquivo em disco é preservado |

## 4. Módulos preservados (legado) e por quê

- **Timeline** (`timeline.js`): DOM posicionado + canvas com rAF; baseline mostra seek ≈ 11 ms e playback no limite do monitor sem frames longos. Migrar agora não traria ganho e arriscaria arraste/trim. Os contratos que a tornariam migrável (modelo, seleção, comandos, histórico) já estão no store/back-end; a renderização deve continuar imperativa/canvas mesmo numa futura casca React.
- **Player/compositor** (`player.js`, `/core/compositor.js`): sistema programável de composição; o React não deve substituí-lo.
- **Inspetor**: migrado na entrega 2 (E2.1); `inspector.js` permanece como fallback e fornecedor das seções em slot (E2.2).
- **Vozes IA** (`voices.js`): ~30 operações (instalação, modelos, perfis, avaliação, comparação, limpeza com plano, regeneração de segmentos). Recebeu o restyle por tokens; a migração exige primeiro um modelo de formulário tipado para não perder comportamento.
- **Exportação, Creative Engine, Direção, Inteligência, Home/Configurações**: legados, com aparência alinhada pelos tokens.
- **Studio** (`index.html`/`studio-ui.js`): não alterado.

## 5. Justificativa para React e Rust

**React/TypeScript** foi adotado onde há ganho real: painéis com muitos estados de interface (busca, ordenação, foco, menus, carregamento/erro, confirmações) e componentes reutilizáveis acessíveis (Radix: foco preso, Esc, ARIA). TypeScript dá contrato explícito aos módulos legados (`legacy.d.ts`) e verificação em `npm run check`.

**Rust — nenhuma responsabilidade nova nesta entrega**, de forma deliberada. Critério do plano: migrar só com gargalo medido, contrato definido e benefício demonstrável. Resultado da revisão:

| Candidato | Diagnóstico | Decisão |
|---|---|---|
| Gerenciamento de processos | Já em Rust (Job Object, health, restart, instância única) | Manter |
| Diálogos/permissões nativas | Já em Rust (`rfd`, ACL de capabilities) | Manter |
| Inicialização do backend | Medido: 0,6 s com cache frio vs **2,6 s com cache de capacidades válido**. Causa (entrega 2): verificação rápida de dependências com `spawnSync` na thread principal | Corrigido no Node com worker thread (E2.9); Rust não necessário |
| Hash/metadados de mídia | Sem medição de gargalo nesta rodada | Medir antes de mover |
| Monitoramento de recursos | Sem requisito concreto na UI ainda | Avaliar junto da central de tarefas |

## 6. Design system

**Tokens** (`web/editor/tokens.css`), carregados antes de `editor.css` e usados pelos dois mundos:

- Escala neutra grafite (`--cs-gray-0…12`) e superfícies por elevação (`--cs-bg`, `--cs-surface-1/2/3`, `--cs-surface-input`, `--cs-overlay`, `--cs-scrim`).
- Um único acento de marca (ouro `#eeb879`) com `hover/press/strong/subtle/border`; semânticas `info/ok/warn/danger` (+ `*-subtle`); cores de clipe da timeline.
- Tipografia Inter (UI) e JetBrains Mono (timecode/números tabulares), escala 10–20 px.
- Espaçamento base 4 (`--cs-space-1…8`), controles 24/28/32 px, raios 4/6/10, sombras de popover/modal, anel de foco, durações 110/170/260 ms com `prefers-reduced-motion`.
- As variáveis legadas (`--bg`, `--panel`, `--accent`…) viraram **aliases** dos tokens; `editor.css` recebeu estados de foco visível, hover e transições consistentes, e um bloco final alinha menus, modais, toasts, seções do inspetor, timeline e Vozes IA.

**Componentes** (`frontend/editor/ds`): `Button` (default/primary/ghost/subtle/danger, loading, kbd), `IconButton` (tooltip, badge, ativo), `AsyncButton` (estado “em andamento” automático), `Tooltip`, `Input` (com ícone), `Select`, `Slider` (preenchimento), `NumberField` (scrub por arraste, setas, Shift ×10), `SegmentedTabs` (setas do teclado), `Spinner`, `ProgressBar` (determinada/indeterminada), `StatusDot`, `Badge`, `Kbd`, `EmptyState`, `Thumbnail` (lazy + skeleton + fallback), `Section` (colapsável persistente), `PropertyRow`, `KeyframeToggle`, `Modal`, `confirmDialog`, `ContextMenu`, `Popover`, `Toaster/pushToast`, `Icon` (reaproveita o conjunto linear do editor + ícones novos).

Dependências: `react`, `react-dom`, `@radix-ui/react-{dialog,popover,context-menu,tooltip}` (só primitivas de comportamento/a11y; estilos próprios). Não foram adotados shadcn/ui (exigiria Tailwind), bibliotecas de estado ou de dados.

## 7. Integração de estado

Regras aplicadas:

- **Timeline canônica no backend**; o React nunca guarda cópia própria. `useEditorState(eventos, seletor)` (sobre `useSyncExternalStore`) lê fatias do `state` e só re-renderiza quando o evento dispara **e** o valor selecionado muda (igualdade rasa).
- **Seleção e estado transitório** continuam no store (`state.selection`, `libraryTab`); preferências de UI (ordenação, visualização, seções) em `localStorage` com `try/catch`.
- **Mutação** só pelos caminhos existentes (`commit`, `addMedia`, `undo/redo`, endpoints REST/MCP) — mesma fila serial, `expectedRevision` e tratamento de 409.
- **Estado de servidor auxiliar** (jobs) em `bridge/resource.ts`: cache central por chave, deduplicação, invalidação por evento do store e polling adaptativo pausado com a janela oculta.
- **Playhead**: nenhum componente React assina `playhead`. Medido: **0 mutações de DOM** em árvores React durante 3 s de playback.
- **MCP e editor observam as mesmas alterações**: uma operação externa (`client: mcp-sim`, `setSettings 9:16`) apareceu na barra React (“9:16 · 30 fps”) pelo sincronismo existente, e o undo voltou a “16:9”.

## 8. Contratos MCP/frontend

- **Novo no endpoint existente** `GET /api/desktop/active-jobs`: inclui `tts` (narração ativa do `voiceService`, com `title`) e `tts-install`; cada job traz `cancellable`.
- **Novo** `POST /api/desktop/active-jobs/:id/cancel`: cancelamento unificado que **delega** ao serviço dono (`renderService.cancelJob`, `captionService.cancelJob`, `voiceService.cancel`, `tts-model-manager.cancelInstall`). Erros estruturados: `409 {code: JOB_NOT_ACTIVE | JOB_NOT_CANCELLABLE}`.
- Nenhuma ferramenta MCP foi alterada; nenhuma lógica de execução foi duplicada.
- `store.js` ganhou `subscribe()` (com cancelamento) e `setToastSink()`; APIs anteriores intactas.
- `legacy.d.ts` documenta os tipos de `state`, `MediaItem`, `Timeline`, `api` e eventos.

## 9. Performance medida

Aplicativo desktop real (WebView2 via CDP), dados isolados em `.qa/modernization`, projeto com **114 clipes / 8 faixas**, sonda `scripts/bench/ui-perf-probe.js` (3 execuções cada).

| Métrica | Antes | Depois | Leitura |
|---|---|---|---|
| Abrir projeto (recarregar bundle + painéis) | 371 / 135 / 97 ms | 59 / 84 / 80 ms | Sem regressão (variação de cache; não atribuir ao React) |
| Seek — mediana | 11,0 / 11,1 / 11,9 ms | 8,5 / 12,2 / 8,6 ms | Equivalente |
| Seek — p90 | 31,4 / 18,5 / 16,5 ms | 15,6 / 15,9 / 14,2 ms | Equivalente |
| Zoom da timeline — mediana | 27,4–28,3 ms | 23,7–25,0 ms | Equivalente |
| Playback (cadência rAF) | 162–164 fps, 0 frames > 50 ms | 128–130 fps, 0 frames > 50 ms | **No limite do monitor nos dois casos**: depois, rAF ocioso = 130,5 fps e durante playback = 130,7 fps (a taxa do compositor da máquina mudou entre as sessões) |
| Mutações React durante playback | — | 0 | React fora do caminho por quadro |
| Nós DOM | 1180 | 1275 | +95 (barra e biblioteca mais ricas) |
| Heap JS | 3,9–4,7 MB | 8,6–10,0 MB | +~5 MB (runtime React + Radix) |
| Bundle React | — | 308,5 KB JS + 20,7 KB CSS (sem compressão, servidos localmente) | |
| Boot do backend (Node, `/api/health`) | 0,61–0,66 s | 0,61 s | Igual |
| Janela pronta (exe, 1ª execução / execuções seguintes) | 2,0 s / — | — / 4,7 s | Diferença causada pelo cache de capacidades de ferramentas (pré-existente, reproduzido com o `server.js` original: 2,58 s vs 2,57 s) |
| Instalador | 359 MB | não reconstruído | O staging agora **exclui 66 pacotes dev-only (69 MB)**; sem esse filtro o runtime cresceria 69 MB |

Nenhuma melhoria de performance é atribuída ao React ou ao Rust; o objetivo foi não regredir.

## 10. Verificações realizadas

No exe desktop isolado (`CREATIVE_STUDIO_APPDATA_DIR`, `CREATIVE_STUDIO_STORAGE`, `WEBVIEW2_USER_DATA_FOLDER` em `.qa/`), sem tocar a instalação principal nem projetos reais:

- Barra React montada; botão de configurações não duplicado; título, formato, “Salvo”.
- Enter em cartão de mídia adiciona no playhead (+1 clipe) e o **foco permanece** após o re-render do legado; Desfazer pela barra restaura.
- Toast do store aparece no Toaster React; `#toasts` legado vazio.
- Menu de contexto Radix com as ações da mídia; busca filtra; abas Mídia ↔ Áudio alternam ilhas sem remontar.
- Renomear pela barra persiste no servidor (`PATCH /projects/:id`).
- Exportação real iniciada → aparece na central (“Exportação · 5% · Renderizando quadro 82 de 3630”) com badge → **Cancelar** → serviço confirma `cancelled` → item “Cancelada” em Recentes.
- Confirmação de remoção abre como diálogo; **Espaço não inicia playback** com o diálogo aberto; Cancelar preserva a mídia.
- Operação externa (como um agente MCP) reflete na barra; undo consistente.
- Fallback: bundle removido → editor legado completo funciona.
- `npm run check` completo (inclui `tsc` do frontend e verificação do bundle como ES module).
- Capturas: `.qa/modernization/before-*.png`, `after-*.png` (1600×900 e 1366×768).

Não executado: build completo do instalador NSIS e `desktop:verify` completo (o verificador instala/desinstala e afetaria a instalação real do usuário; ver memória do projeto). A validação usou o runtime já preparado em `build-runtime/` com os arquivos web e `server.js` atualizados.

Bugs encontrados e corrigidos durante a validação: diálogo de confirmação sem `TooltipProvider` (não abria), grade de mídia com uma coluna na largura padrão, rótulo do Exportar desalinhado, autofoco do popover exibindo tooltip, nomes de áudio cortados sem reticências.

## 11. Riscos e limitações

- **Bundle versionado**: `web/editor/app/` é gerado e deve ser commitado (o servidor serve arquivos estáticos sem etapa de build). `desktop:build` recompila (`tsc` + `vite build`) antes de empacotar; `verify-editor-modules` falha se o bundle faltar.
- **Coexistência**: barra e bibliotecas React convivem com painéis legados; a fronteira é `islands.js`. Não escrever em `[data-react-owned]` a partir do legado.
- ~~Sincronismo externo por polling (2,5 s)~~ — substituído por SSE na entrega 2 (E2.4); o polling ficou só como fallback com o canal fora do ar.
- Renomear o projeto não emite evento; o cabeçalho do inspetor (legado) só atualiza no próximo `project`/`timeline` (comportamento anterior).
- `direction_storyboard {action:'get'}` responde 500 em projeto sem storyboard (pré-existente, tratado silenciosamente em `depth.js`).
- ~~Inicialização ~2 s mais lenta com o cache de capacidades válido~~ — corrigido na entrega 2 (E2.9).
- Heap +5 MB pelo runtime React.

## 12. Próximas etapas

Concluídos na entrega 2: inspetor em React (1), SSE de revisões (3), investigação do boot (4). Restante, por prioridade:

1. **Qualidade e autonomia criativa da edição por IA** volta a ser a prioridade do projeto; a migração de frameworks deixa de ser o foco.
2. Seções em slot do inspetor (velocidade, tracking, gráficos, profundidade, direção) só quando houver contrato tipado de cada fluxo.
3. Vozes IA em React, depois de um modelo tipado do formulário e das ~30 ações.
4. Exportação e painel do Creative Engine sobre o design system; Home/Configurações por último.
5. Timeline: só por componentes periféricos (cabeçalhos de faixa, barra de ferramentas), mantendo a área de clipes imperativa/canvas.

### Comandos

```bash
npm run ui:build        # frontend/ → web/editor/app
npm run ui:typecheck    # tsc --noEmit
npm run ui:watch        # rebuild contínuo durante o desenvolvimento
npm run check           # verificações existentes + carimbo do bundle + typecheck da UI
npm run desktop:installer   # tsc + vite + staging (sem pacotes dev) + Tauri + NSIS
```
