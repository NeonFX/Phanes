# Phanes — Auditoria de Capacidades e Endurecimento de Produção

Data: 2026-11-14. Escopo: Desktop (Tauri 2 + Rust), backend Node, timeline canônica, FFmpeg/NVENC, Faster-Whisper, servidor MCP (134 ferramentas), AI Director, Creative Engine e catálogo Herk/HyperFrames (863 registros), projetos, backups e portabilidade.

**Critério:** uma função só é **Operacional** com evidência de execução nesta auditoria ou em verificador automatizado executado nela. `node --check` não conta como evidência funcional.

Todos os testes rodaram em workspace isolado (`CREATIVE_STUDIO_STORAGE=.qa/capability-audit/<a|b>/workspace`). Nenhum projeto real foi aberto em modo de escrita, nenhuma mídia original foi apagada e não houve commit, push ou build de instalador.

**Material de teste:** narração bruta gerada por TTS local (Windows, voz Maria, 39,5 s). Ela contém, de propósito, uma retomada ("não, espera"), uma hesitação ("Ahn"), uma gagueira ("o o") e pausas longas. O vídeo é uma gravação de tela simulada (`tutorial-bruto.mp4`, 25 fps). Nenhuma gravação já editada foi usada como prova de remoção de erros de fala.

## Legenda de estados

| Estado | Significado |
|---|---|
| Operacional | Executado ponta a ponta com evidência nesta auditoria |
| Parcial | Funciona, com limitação relevante documentada |
| Não homologado | Implementado, mas sem execução nesta auditoria (ou só caminho feliz sintético) |
| Quebrado | Executado e falhou |
| Ausente | Não existe |
| Bloqueado | Depende de algo indisponível (licença, crédito pago, hardware) |

---

## 1. Resultado dos cenários de validação

### Cenário A — edição simples a partir de material bruto (Operacional)

| Etapa | Evidência |
|---|---|
| Importação, análise e transcrição (Whisper CPU int8) | projeto `proj-c4f13a3ed52f`, registros em `a/workspace/.../analysis` |
| Candidatos de fala | `speech_find_edit_candidates`: retomada `c002` e "Ahn" `c003` (via `untranscribed_sound`) |
| Plano (`tutorial-a`) | `creative_plan_validate` com 0 avisos; `disfluencyCuts` = 2 (9,08 s removidos), duração final 24,03 s |
| Export NVENC | `job-1e5b3219f577` em 17,6 s → `a/tutorial-final.mp4`; −14,7 LUFS, true peak −1,8 dBTP, sem quadros pretos |
| Fala após o corte | Retranscrição do export: todas as palavras inteiras; retomada, "não, espera" e "Ahn" removidos |
| Fidelidade preview × export | SSIM 0,979 nos dois pontos (`a/preview-vs-export-13.5.png`); tiras de corte limpas (`a/cortes-tutorial.png`) |
| Correção de transcrição | `media_correct_transcript`: só as duas legendas em uso foram atualizadas, a inserção multi-palavra funcionou, IDs de candidatos estáveis, ambiguidade reportada |

Limitação: não foi possível provar a remoção da gagueira "o o". O TTS provavelmente fundiu as duas sílabas, e o Whisper também normaliza disfluências.

### Cenário B — componentes Herk/HyperFrames + composições + reabertura (Operacional)

| Etapa | Evidência |
|---|---|
| Lower third HyperFrames `lt-accent-underline` | `comp-9439e40002e4`, 4,8 s, alpha OK, aprovado |
| Card Herk `vox-explainer.t1.stat.circle` | `comp-e8a1372a4fee`, 5 s; o richtext `<em>` agora renderiza como ênfase, antes aparecia literal |
| QA de sobreposição | O novo `CAPTION_COVERS_OVERLAY` detectou legendas sobre o lower third. Aplicadas as sugestões (`y=230`), QA chegou a 0 avisos |
| Export final | `job-daecf18fecc1` → `b/tutorial-motion-final.mp4`; SSIM preview × export 0,985 e 0,988 (`b/preview-vs-export.png`) |
| Pacote e reabertura | Pacote completo de 5,7 MB (`b/pacote-b.zip`), integridade OK, importado como `proj-d3024fcc942c`, SSIM de quadro 1,0 |
| Reaplicação de plano | Composições sobrevivem ao re-apply sem `clearTimeline` |
| Projeto 3D pesado (584 MB) | Exportado e importado como `proj-0556eb0cf4cb`; usado para medir performance |
| UI no navegador | Home→Editor→Home→Editor em 5 ciclos rápidos (ver §6) |

Limitações:

- O pacote não inclui `analysis/intelligence` nem os caches de evidência das composições. Depois de importar, é preciso reanalisar a mídia, e `CAPTION_COVERS_OVERLAY` só volta a funcionar após novo render ou revisão.
- A primeira exportação (`job-5dc8e2a2c4c0`) teve cauda silenciosa porque `fitToVideo` da música usa a duração do plano e ignora overlays que estendem a timeline. Corrigido no projeto estendendo a música; o defeito do produto segue em aberto (P2).

---

## 2. Matriz de capacidades

Prioridade: P0 bloqueia produção · P1 compromete qualidade ou confiança · P2 melhoria relevante · P3 cosmético.

### 2.1 Fundamentos de edição

| Subsistema | Funcionalidade | Implementação | Evidência | Estado | Limitações / problemas | Correção nesta auditoria | Pendência | Prior. |
|---|---|---|---|---|---|---|---|---|
| Cortes | Remoção de silêncios (`trimPauses`) | `creative-plan-service` + pauses da inteligência | Cenário A | Operacional | — | Pausa "acusticamente silenciosa" agora exige ≥80% de silêncio no intervalo | — | — |
| Cortes | Retomadas / false starts | `speech-editing` (retake, restart_marker) | `c002` removido no A | Operacional | Heurística PT/EN | IDs explícitos aplicados mesmo na borda; `DISFLUENCY_NOT_APPLIED` | — | — |
| Cortes | Hesitações não transcritas ("Ahn") | novo `untranscribed_sound` | `c003` removido no A | Parcial | O Whisper com `vad_filter` descarta fillers; detecção acústica fica como `review` | Novo tipo de candidato | Validar em gravações humanas reais | P2 |
| Cortes | Gagueira / repetição | `speech-editing` stutter | Sem prova (TTS fundiu) | Não homologado | — | — | Testar com voz humana | P2 |
| Cortes | J/L cuts (`audioLead`/`audioLag`) | plan items + avisos `JL_*` | Validação de plano apenas | Não homologado | — | — | Export com J/L e escuta | P2 |
| Timeline | Ripple, split, undo/redo | `timeline-engine` | Undo correto no B | Operacional | O resumo do undo aparece como "Desfazer: Desfazer: …" | — | Texto duplicado | P3 |
| Enquadramento | Punch-in / zoom (camera focus `atWord`) | plan `camera` | Cenário A | Parcial | O zoom fica confinado ao trecho do clipe e há punch-out no corte (aceitável) | — | — | P3 |
| Enquadramento | PiP, layouts, keyframes | `layout`, `timeline-ops-ext` | Não exercitado ponta a ponta | Não homologado | — | — | — | P2 |
| Transições, velocidade, cor | `transitions`, speed ramp, grade | `compositor`/`frame-exporter` | Só verificador de cor (`verify-creative-engine`: cadeia de efeitos preservada) | Não homologado | — | — | Export real com speed ramp | P2 |
| FPS | Taxa do projeto | `project_create` | Validado | Parcial | Só 24/30/60; material a 25 e 29,97 fps não casa | — | Suportar 25/29,97/50 | P1 |

### 2.2 Legendas

| Funcionalidade | Evidência | Estado | Observações | Prior. |
|---|---|---|---|---|
| Sincronia por palavra (`captions: transcript, kinetic`) | A e B; retranscrição bate | Operacional | — | — |
| **Correção de palavra mal reconhecida** | `media_correct_transcript` (novo) | Operacional | Atômico, `dryRun`, ambiguidade, preserva tempos, atualiza legendas aplicadas | — |
| Reposicionamento / safe area / contraste | QA `TEXT_NEAR_EDGE`, `TEXT_LOW_CONTRAST`, `CAPTION_CPS_TOO_HIGH` | Operacional | Checagem geométrica, sem OCR | — |
| Evitar overlays | `CAPTION_COVERS_OVERLAY` (novo) | Operacional | Usa as amostras de revisão; ignora composições de tela cheia (>85%) | — |
| Evitar rostos | — | Ausente | Não há detector de rosto no pipeline (SAM2 está só avaliado) | P2 |

### 2.3 Áudio

| Funcionalidade | Evidência | Estado | Observações | Prior. |
|---|---|---|---|---|
| Loudness alvo e true peak | A: −14,7 LUFS / −1,8 dBTP | Operacional | `audioNormalize` com `loudnessTarget` e `truePeakMax` | — |
| Ducking (`sidechaincompress`) | Grafo FFmpeg gerado; QA `MUSIC_WITHOUT_DUCKING` | Parcial | Não medido acusticamente; `voiceTrackId` não é usado pelo exportador canvas (o roteamento por bus funciona) | P2 |
| Fades / mix por faixa | Exports A/B | Operacional | — | — |
| Música `fitToVideo` | B | Parcial | Usa a duração do plano e ignora overlays que estendem a timeline, gerando cauda silenciosa | P2 |

### 2.4 Inteligência editorial e estilos

| Funcionalidade | Evidência | Estado | Observações | Prior. |
|---|---|---|---|---|
| Talking head / Tutorial | Cenários A e B | Operacional | — | — |
| YouTube long-form | `VISUAL_PACING_GAP` (30/45 s) | Parcial | Sem export long-form nesta auditoria | P2 |
| Shorts verticais | `VISUAL_PACING_GAP` (2,2 s); presets 9:16 | Não homologado | Catálogo todo 16:9; `spec.formatWarning` avisa | P1 |
| Motion design | Creative Engine (§2.5) | Parcial | Ver performance 3D | P2 |
| Validação de plano | `creative_plan_validate` (mais de 70 códigos) | Operacional | — | — |

### 2.5 Creative Engine e catálogo

| Funcionalidade | Evidência | Estado | Observações | Prior. |
|---|---|---|---|---|
| Sandbox (origem opaca, CSP, job, kill de loop infinito) | `verify-creative-engine` 10/10 | Operacional | — | — |
| Render determinístico + WebM alpha | Renders A/B, verificador | Operacional | Tolerância de ruído de raster (Δ≤1 em ≤5% px) registrada em diagnostics | — |
| Catálogo | 863 itens: 406 Herk, 457 HyperFrames (210 blocks, 238 components, 9 examples) | Parcial | Todos `draft`; 743 compatíveis após adaptação, 108 pendentes de dependências (CDN three/d3/lottie, shaders), 12 bloqueados por licença; todos 16:9 | P1 |
| Slots richtext | Card Herk B | Operacional | Allowlist em/strong/b/i/br | — |
| Duração padrão do componente | B | Operacional | Agora usa `duration.min` (antes 4 s fixos truncavam) | — |
| Resolução do render | B | Operacional | Padrão = largura do projeto até 1920 (antes 1280 ampliado 1,5×) | — |

### 2.6 Desktop, persistência e MCP

| Funcionalidade | Evidência | Estado | Observações | Prior. |
|---|---|---|---|---|
| Home→Editor→Home | 5 ciclos no navegador (backend isolado) | Operacional (web) / Não homologado (exe) | Corrida de rota corrigida; instalador não reconstruído | P1 |
| Cliques reais na janela Tauri | — | Não homologado | O runtime empacotado não contém as correções; validação no exe pendente após rebuild | P1 |
| Pacote / backup / portabilidade | `verify-project-manager-portability` (7 cenários) e round-trip B | Operacional | Pacote não leva inteligência nem evidências | P2 |
| MCP — validação de argumentos | `INVALID_ARGUMENTS`/`UNKNOWN_TOOL` | Operacional | Antes, enums inválidos eram silenciosamente coagidos | — |
| MCP — respostas compactas | 22 KB → 0,5 KB por mutação | Operacional | `includeTimeline: true` para a timeline completa | — |
| MCP — partida a frio | 8,8 s → 2 ms (cache em disco, TTL 12 h, invalidado por mtime e instalação) | Operacional | — | — |
| QA `passed` | — | Parcial | `passed:true` mesmo com avisos (por contrato só erros reprovam); `SOURCE_FROZEN_FRAMES` gera ruído em gravação de tela | P3 |

---

## 3. Skills do Herk Edit Kit (15) — comparação individual

Licença: MIT + "Pipeline Use Permission". Nenhuma skill foi "incorporada integralmente"; abaixo está o que foi de fato reaproveitado.

| Skill | O que faz (scripts) | Equivalente no Phanes | Situação |
|---|---|---|---|
| edit-video | Orquestra transcrição → silêncios → erros → storytelling → motion → render | `production_*` + `creative_plan_*` + prompts MCP | Coberto por arquitetura própria; heurísticas do EDITING-PLAYBOOK refletidas nos avisos de plano |
| cut-silences | `cut-silences.mjs`: corta pausas por transcrição com margens | `trimPauses` + `snapToPhrases` | Equivalente; adicionado critério de ≥80% de silêncio |
| cut-mistakes | `find-cut-candidates.mjs`, `apply-cuts.mjs`: stutters, repetições, retakes | `speech-editing` (`filler`, `stutter`, `retake`, `restart_marker`) + `untranscribed_sound` | Equivalente e estendido (sons sem texto); a revisão humana continua necessária |
| short-form-edit | `validate-plan.mjs` (legendas = palavras retidas, mapeamento fonte, cenas alinhadas a quadro, gap de evento visual > 2,2 s), `validate-footage.mjs` | `creative_plan_validate` (`WORD_CUT_OUT`, `CUT_INSIDE_WORD`, …) + **novo `VISUAL_PACING_GAP`** | Heurística de ritmo reaproveitada; "B-roll em movimento obrigatório" e gancho de 3 s não são checados |
| short-form-video | Mantém exemplos legados (karaoke, face-mode) | — | Não aplicável (legado do kit) |
| video-storytelling | "Mundo persistente", câmera como edição; gates qa-tokens, no-crossfade, legibility, seamjump, deadframe, presence | QA de texto/contraste; `CAMERA_DENSITY_HIGH` | Parcial: sem gates de seam-jump, quadro morto contíguo ou presença do apresentador |
| hyperframes-video-beats | Beats para long-form: lower third de vidro, takeovers; ritmo 20–30 s no início e 30–45 s no corpo; beat 0,2–0,6 s antes da âncora | Âncora `atWord`; **`VISUAL_PACING_GAP` long-form 30/45 s** | Heurística de ritmo reaproveitada; regra "card vive o tópico inteiro" não checada |
| motion-showreel | `analyze-reference`, `beatgrid`, `music-grid`, `mix`, `sfx`, `splice-music`, `kie` (geração paga) | `reference-direction`, biblioteca sonora sintetizada, `RHYTHM_UNAVAILABLE` / `BEAT_NOT_FOUND` | Parcial; `kie.mjs` **bloqueado** (crédito externo pago, não usado) |
| style-library | Seleção e extensão de cards e estilos | `style_list_profiles` / `style_save_profile` + catálogo Herk (406) | Equivalente; catálogo importado como `draft` |
| website-to-hyperframes | Captura de site → DESIGN.md → roteiro → VO → composições | — | Ausente (fora do escopo; exigiria captura web + TTS) |
| make-a-video | Fluxo guiado com gates de intenção, roteiro e estilo | AI Director + prompts MCP | Parcial (sem gates de briefing explícitos para iniciantes) |
| hyperframes | Contrato de composição HTML, `animation-map`, `contrast-report` | Contrato `creative-composition/1`, QA de contraste | Equivalente para composições; os scripts não foram copiados |
| hyperframes-cli | CLI init, lint, preview, render | `creative_composition` (create/render/review/attach) | Equivalente via MCP; sem `lint` dedicado |
| hyperframes-registry | `hyperframes add`, wiring | Catálogo importado (`import-creative-catalog.js`) | Equivalente (modo biblioteca) |
| gsap | Referência GSAP, `extract-audio-data.py` | GSAP local no worker | Equivalente (runtime); script de áudio não usado |

## 4. Reavaliação seletiva de projetos externos

| Projeto | Licença | Avaliação | Decisão |
|---|---|---|---|
| HyperFrames | Apache-2.0 | Fonte dos 457 itens do catálogo; o contrato de render já é compatível | Manter; homologar subconjunto 9:16 |
| Herk Edit Kit | MIT + Pipeline Use | Heurísticas reaproveitadas (§3) | Manter como referência |
| Auto-Editor | Domínio público | Corte por limiar de áudio; nosso corte usa transcrição + acústica, mais preciso para fala | Não integrar; útil só como fallback sem Whisper |
| WhisperX | BSD-2 | Alinhamento forçado (wav2vec2) daria tempos de palavra melhores e ajudaria disfluências; exige modelo pesado e GPU/CUDA funcional | Não instalar agora (restrição de modelos pesados); candidato P2 |
| MakeMyClip | MIT | Skill de clipes curtos; heurísticas de gancho já cobertas por `direction.hook` | Nada a incorporar |
| Motion Canvas | MIT | Motor próprio (TS); duplicaria o Creative Engine | Não integrar |
| motion3js | **Sem licença** no repositório | Não pode ser copiado | Bloqueado |
| OpenTimelineIO | Apache-2.0 | `otio-adapter.js` já existe | Manter; ampliar round-trip (P3) |
| Remotion | Licença própria (empresa paga acima de certo porte) | Dependência paga condicional | Não integrar |
| SAM2 | Apache-2.0 | Segmentação habilitaria "legenda evita rosto" e recortes | Candidato P2 (modelo pesado: só sob demanda) |

## 5. Gargalos de performance

| Medição | Antes | Depois | Causa / correção |
|---|---|---|---|
| Partida a frio do MCP (descoberta de FFmpeg/Python) | ~9 s por processo | 2 ms (cache em disco) | `spawnSync` de probes; cache invalidado por mtime e instalação |
| `media_import` | 10–13 s | ~descoberta em cache | Mesma causa |
| Lower third 144 quadros | 29–31 s | 8,6 s | Encoder VP9 `realtime/cpu-used 8` (lossless mantido), `optimizeForSpeed` no screenshot |
| Card com `<video>` 33 quadros | 65 s | 9,4 s | Servidor de assets sem HTTP Range: cada seek rebaixava o arquivo. Range 206 implementado |
| Composição 3D (17,5 s) | ~8 min (histórico) → 85 s | 37,5 s | O restante é WebGL em rasterização de software no Chromium headless |
| Payload de mutação MCP | ~22 KB | 0,5 KB | Resumo compacto |

## 6. Correções aplicadas (todas sem commit)

| Arquivo | Correção |
|---|---|
| `src/mcp/tools/index.js`, `src/mcp/schemas/index.js` | Validação Ajv (`INVALID_ARGUMENTS`, `UNKNOWN_TOOL`), `ignoredArguments`, resposta compacta + `includeTimeline`, aquecimento de capacidades |
| `src/mcp/stdio.js`, `src/integrations/tool-locator.js` | Descoberta assíncrona na partida + cache em disco |
| `src/core/vision/media-intelligence-service.js` | `correctTranscript`; pausas com critério de 80% de silêncio; `untranscribedSound` |
| `src/mcp/tools/production.js`, `src/mcp/schemas/production.js` | Ferramenta `media_correct_transcript` com atualização de legendas |
| `src/core/speech/speech-editing.js` | Candidato `untranscribed_sound` |
| `src/core/direction/creative-plan-service.js` | IDs explícitos de disfluência aplicados na borda; `DISFLUENCY_NOT_APPLIED` |
| `src/core/creative/creative-engine.js` | Duração padrão do componente, `formatWarning`, largura de render padrão |
| `src/core/creative/creative-render-worker.js` | Tolerância de ruído de raster, encoder rápido lossless, screenshot otimizado, **HTTP Range** |
| `src/core/creative/creative-source.js` | Richtext seguro em slots |
| `src/core/review/qa-service.js` | `CAPTION_COVERS_OVERLAY`, `VISUAL_PACING_GAP` |
| `web/editor/js/main.js`, `web/editor/js/timeline.js`, `web/editor/editor.css` | Corrida de rota Home↔Projeto, editor inerte durante a troca, guardas de clipe nulo |
| `src/mcp/prompts/index.js`, `docs/guias/AGENT_VIDEO_PRODUCTION.md`, `docs/sistemas/OPEN_CREATIVE_ENGINE.md`, `docs/historico/EDITOR_BLACK_SCREEN_FIX.md` | Contratos atualizados |

**Verificações finais:**

- `npm run check`: exit 0 (15 módulos do editor).
- `node scripts/verify/verify-creative-engine.js`: 10/10.
- `node scripts/verify/verify-project-manager-portability.js`: 7 cenários aprovados (executado após a validação MCP; as mudanças posteriores não tocam esse caminho).

## 7. Riscos

- **O desktop instalado está desatualizado.** Nenhuma correção desta auditoria está no exe até rodar `npm run desktop:installer`. A validação com cliques reais na janela Tauri continua pendente.
- **Catálogo todo `draft` e 16:9.** O formato vertical depende de adaptação manual.
- **Inteligência de fala depende do Whisper com VAD.** Hesitações dependem da detecção acústica (`review`).
- **Pacote sem inteligência nem evidências.** O import exige reanálise (custo de CPU), e o QA de sobreposição fica cego até re-render.

## 8. Próximos passos priorizados

1. **P1** — Reconstruir o instalador e validar no exe: Home→Editor→Home com cliques reais, abrir B e o projeto 3D, export. Conferir hashes do runtime instalado (procedimento de `EDITOR_BLACK_SCREEN_FIX.md`).
2. **P1** — FPS 25/29,97/50 no projeto, para casar com câmeras PAL e celulares.
3. **P1** — Homologar um subconjunto vertical (9:16) do catálogo: lower thirds, legendas e cards. Render, revisão e marcação `approved`.
4. **P2** — `fitToVideo` da música considerar a duração real da timeline (overlays).
5. **P2** — Incluir `analysis/intelligence` (opcional) e evidências de revisão no pacote completo.
6. **P2** — Medição acústica do ducking (LUFS de música sob fala) e export real com J/L, speed ramp e PiP.
7. **P2** — Gates do video-storytelling: tira contígua em janelas de transição (seam-jump, quadro morto).
8. **P2** — Avaliar WhisperX (alinhamento forçado) e SAM2 (legenda evita rosto), sob demanda e com instalação opcional.
9. **P3** — Texto "Desfazer: Desfazer:", ruído `SOURCE_FROZEN_FRAMES` em gravação de tela, `voiceTrackId` não usado.
10. **P3** — WebGL 3D: avaliar `--use-angle=swiftshader` vs GPU no worker (37,5 s para 17,5 s de composição).

## Evidências

`.qa/capability-audit/`:

- `a/`: projeto, export, comparações e tiras de corte.
- `b/`: composições, exports, comparações, pacotes, renders do catálogo e `mismatch.png`.
- `media/`: geração do material bruto.
- `run.sh`: wrapper do cliente MCP externo (`scripts/tools/mcp-agent-session.js`); os recibos estão em `agent-calls.json` de cada pasta.
- `verify-creative.log` e `check.log`.


## Adendo — implementação dos fundamentos profissionais (14/11/2026)

Os problemas de FPS, J/L-cuts, PiP/rampas, música `fitToVideo` e portabilidade de inteligência/evidências foram tratados na implementação descrita em [PROFESSIONAL_EDITING_FUNDAMENTALS.md](PROFESSIONAL_EDITING_FUNDAMENTALS.md). As classificações acima registram o estado da auditoria anterior; este adendo substitui as pendências específicas abaixo.

- **FPS:** oito taxas racionais, corte por frame e persistência; MP4 25 e 30000/1001 exercitados, este último com 300 frames exatos.
- **J/L-cuts:** export com ambos no mesmo clipe, preservação dos handles e retranscrição das três frases completas no MP4.
- **PiP/velocidade:** presets de enquadramento, borda/cantos/sombra e animação no compositor compartilhado; integral comum de rampa, split/trim, geração e acompanhamento de legendas.
- **Áudio:** trilha curta em loop até o fim do overlay, roteamento por faixas e ganho mínimo no ducking; medição no AAC final de −10,29 dB de redução. Export narrado: −16,2 LUFS/−1,8 dBTP, sem silêncio ou preto inesperado.
- **Pacotes:** manifesto v2 transporta inteligência, planos e evidências ativas; round-trip em outro armazenamento preservou transcrição sem reanálise e aprovação válida. Alterações no HTML ou render invalidaram a aprovação. Leve sem mídia exige nova revisão.
- **Correção de transcrição:** revisão/bloqueios/ambiguidade validados antes da escrita, rollback em falha de I/O e controle na UI.
- **Regressões:** portabilidade 9/9 e Creative Engine 10/10. Limitações de voz sintética, extremos de playback e reverse estão no relatório; não equivalem a homologação humana prolongada.

O instalador foi reconstruído e o executável novo passou no smoke test com PATH mínimo. Cliques nativos cobriram projeto antigo, criação em 29,97, importação, PiP, áudio, reabertura e exportação; o MP4 exportado pela UI passou no QA final. A resolução do QA para destinos personalizados também foi corrigida. Consulte a seção Desktop do relatório de implementação para evidências e limites.
