# Profundidade com apresentador, direção por cena e sound design

Este documento descreve as capacidades adicionadas ao Phanes:

- composição em profundidade com o apresentador (elementos atrás ou na frente da pessoa);
- sete famílias de efeitos;
- sound design guiado por eventos visuais;
- direção adaptativa por cena (storyboard);
- looks visuais;
- revisão audiovisual adaptativa.

Tudo roda sobre a **timeline canônica**. Não há segundo editor nem pipeline paralelo. Preview, export, salvamento, pacote portátil e MCP usam o mesmo dado.

> Motion Graphics MAX (pacote de referência) é proprietário. Nenhum script, som, cena, documento, receita ou exemplo dele foi copiado, empacotado ou referenciado no código. As ferramentas abaixo são implementações próprias. Sons licenciados de terceiros só entram por **biblioteca local autorizada** (veja *Sound design*). Os arquivos ficam na pasta original e nunca vão para Git, instalador ou pacote redistribuível.

## Arquitetura

| Camada | Arquivo | Papel |
| --- | --- | --- |
| Modelos | `src/core/vision/vision-models.js` | Catálogo, instalação explícita (`confirm`), verificação sha256 e status. |
| Worker | `src/core/vision/vision-worker.js` | Processo filho isolado. Roda o Chrome/Edge headless (puppeteer-core) com MediaPipe Tasks Vision, servidor local com token aleatório que só serve runtime, modelos e quadros. Faz segmentação, rosto e mãos, refino de bordas (estabilização temporal, guided filter pela luminância, choke), preenche quadros sem detecção e codifica a matte VP9 com alpha. |
| Segmentos | `src/core/vision/presenter-depth-service.js` | Detecção leve de apresentador. Processa só a janela pedida, com handles de 0,4 s e quadros alinhados ao fps do projeto. Cache por (impressão da mídia, intervalo, fps, qualidade, modelo, mãos). Também cuida de: fila serial, timeout, GPU com fallback CPU, âncoras corporais (cabeça, rosto, peito, corpo), tracking de mãos (One Euro + retenção de lacunas) e folha de revisão da máscara. |
| Efeitos | `src/core/creative/presenter-fx.js` | Sete famílias, um pipeline. Cada aplicação vira um **grupo** de clipes comuns (texto, imagem, vídeo) mais o clipe-recorte do apresentador na faixa `dp1`. O grupo inclui keyframes de `depth`, `tiltX`/`tiltY`, `scale`, `x`/`y` e `opacity`, e também eventos visuais para o som. |
| Compositor | `src/engine/compositor.js` (UMD) | `depth` < 0 desenha atrás do recorte; `depth` ≥ 0 desenha na frente. O recorte desenha o quadro atual do clipe base e aplica a matte com `destination-in`, então os pixels do apresentador são os do vídeo base por construção. É o mesmo código no navegador e no export (Node/@napi-rs/canvas). |
| Vínculo | `src/core/timeline/timeline-links.js` (`syncDepthGroups`) | Grupos seguem o clipe base em moves, trims e splits pela âncora de origem. Se o clipe base some, o grupo é removido. |
| Som | `src/core/audio/sound-design-service.js` | Eventos visuais viram SFX alinhados pelo **impacto** do som. |
| Direção | `src/core/direction/direction-storyboard.js` | Storyboard executável por cena. |
| Looks | `src/core/direction/style-profiles.js` (`LOOKS`, `resolveLook`, `saveLook`) | Sete looks originais. |
| Revisão | `src/core/review/adaptive-qa.js` | Checagens específicas e reaproveitamento de `qaService` e `reviewEvidence`. |
| MCP | `src/mcp/schemas/depth.js`, `src/mcp/tools/depth.js` | Quatro tools com `action`. |
| UI | `web/editor/js/depth.js` (+ ganchos em `inspector.js`) | Seções do inspetor. |

### Fluxo de um efeito

1. `presenter_fx apply` resolve a janela. Ela pode vir de `start`/`duration` ou de `atWord`, que pega a palavra falada na edição atual.
2. `ensure` procura o segmento em cache. Se não existe, processa **só aquele intervalo**.
3. A matte entra como mídia derivada `matte_<hash>.webm`, sem proxy, com alpha preservado no decoder do export.
4. O builder da família cria os clipes e os keyframes. As âncoras corporais vêm da análise; quando a análise não é confiável, entra o layout padrão (fallback).
5. A timeline recebe uma transação única, que gera uma revisão. O sound design usa os eventos registrados.

Limites de segurança:

- uma janela por chamada, de no máximo 120 s;
- um recorte do apresentador por instante. Sobreposição de até 0,6 s encosta no efeito vizinho; sobreposição maior é recusada com `FX_WINDOW_OVERLAP`;
- rampas de velocidade no clipe base não são suportadas (`DEPTH_RAMP_UNSUPPORTED`).

## As sete famílias

| Efeito | O que faz | Validação |
| --- | --- | --- |
| `text-behind` | Texto atrás da cabeça, revelado na palavra falada. O tamanho é ajustado à largura real da fonte. Inclui punch-in opcional no clipe base. | Cenários A e B, preview e export. |
| `depth-orbit` | Cards em órbita elíptica. `depth` troca exatamente quando a órbita cruza o plano do apresentador. | Smoke visual (`.qa/presenter-depth/families`). |
| `photo-reveal` | Fotos em slots laterais com entrada pop e saída em queda. | Cenário A, preview e export. |
| `hand-carousel` | Carrossel que segue a mão (MediaPipe Hands, One Euro). Sem mão confiável, usa layout padrão e avisa a cobertura. | Só o **fallback** foi validado: os clipes de teste não têm gestos de mão. |
| `cutout-freeze` | Fundo congelado, desfocado e escurecido, com flash. Apresentador congelado com contorno e sombra, título opcional. **O áudio do clipe base continua.** | Smoke visual + verificação de áudio intacto. |
| `screen-composition` | Painel de tela em perspectiva. Em 16:9 fica do lado oposto ao rosto. Em 9:16 fica acima da cabeça se houver espaço; se não, na frente, à altura do peito. `clickAtWords` gera eventos de clique. `interactive` segue a mão quando a cobertura passa de 30%. | Cenário B. A interação por mão não foi validada (sem gestos). |
| `background-replace` | Novo fundo (`depth` −2) a partir de mídia do projeto ou de cor/degradê (PNG gerado). | Smoke visual. |

Cada grupo pode ser atualizado (`update` reaplica com o mesmo id e refaz os SFX), desativado (`toggle`) ou removido (`remove` restaura o punch-in). Qualquer camada do grupo pode ser editada direto no inspetor:

- profundidade e inclinação, com keyframes;
- camada ativa ou inativa.

## Sound design

- **Eventos.** Vêm dos efeitos (`fx.allEvents`), de animações de texto, gráficos (fim de contador), composições e transições. Cada tipo de evento tem categorias e prioridade próprias (`EVENT_MAP`).
- **Alinhamento.** O SFX é posicionado pelo **ponto de impacto**: `start = evento − hitOffset`, com `hitOffset` medido no arquivo (pico de energia) ou declarado no catálogo.
- **Regras editoriais:**
  - orçamento por minuto do modo; vídeos curtos contam como 30 s;
  - prioridade mínima por modo;
  - espaçamento;
  - densidade local;
  - repetição;
  - no máximo 2 sons sobrepostos;
  - volume relativo à loudness da voz, −4 dB quando há fala;
  - SFX **manuais são preservados**: só os automáticos são substituídos;
  - `plan` mostra o que seria colocado, o que foi pulado e por quê, e os eventos **sem som adequado** (`unavailable`).
- **Fontes de som:**
  1. Sons sintetizados embarcados: originais, redistribuíveis.
  2. Áudios curtos do próprio projeto.
  3. Bibliotecas locais autorizadas. `register-library` exige `confirmRights=true`. O catálogo pode ser um `catalog.json` genérico (`file`, `dur_ms`, `hit_ms`, `category`, `styles`, `energy`, `use_when`, `loud_db`) ou uma varredura da pasta. Os arquivos são lidos no lugar; só os sons usados são copiados para o projeto, com proveniência em `analysis/sound-provenance.json`.
- **Pacote portátil.** Sons com `redistribution: false` são marcados em `rightsNotices`. Com `excludeRestricted=true` eles ficam fora do pacote.

## Direção adaptativa e looks

`direction_storyboard generate` monta o storyboard a partir da fala editada:

- **Cenas.** A fala é dividida em pausas ≥ 0,45 s ou em pontuação final.
- **Intenção.** Heurística PT/EN classifica cada cena como hook, cta, number, demo, list, contrast, emphasis ou explain.
- **Importância e técnica.** A técnica é escolhida pelo **modo**:

| Modo | Efeitos/min | Intervalo mín. | Repetição | Câmera | Ciclos de revisão |
| --- | --- | --- | --- | --- | --- |
| `natural` | 2 | 8 s | 1 | push-in | 2 |
| `dynamic` | 5 | 4 s | 2 | punch-in, push-in | 3 |
| `motion` | 8 | 2,5 s | 2 | punch-in, focus, push-in | 3 |
| `cinematic` | 3 | 6 s | 1 | push-in, drift, ken-burns | 2 |

Cada cena registra: frase, tempos, intenção, importância, objetivo, visual primário, técnica e parâmetros, movimento, camadas, ativos, som, critérios de revisão, custo e status.

O fluxo é este:

- `edit` troca a técnica ou ignora cenas;
- `apply` executa as cenas com as tools existentes (`presenter_fx`, `applyCameraMove`, `addText`) e termina com o sound design;
- o gancho usa uma palavra dita dentro do "primeiro momento" do modo;
- efeitos consecutivos têm a duração encurtada para não se sobreporem.

**Looks** (`set-look`): minimal, kinetic, cinematic, paper, sketch, cartoon e diorama. São definições próprias de:

- tipografia, com as fontes embarcadas Inter, EB Garamond e JetBrains Mono;
- paleta;
- raio e borda;
- intensidade de movimento;
- transições;
- tratamento de profundidade;
- categorias de som;
- legendas.

O projeto pode sobrescrever qualquer campo em `analysis/direction/look.json`.

## Revisão adaptativa

`direction_storyboard review`, ou `adaptiveQa.review`, faz as checagens abaixo. Os limiares dependem do modo.

| Área | Códigos |
| --- | --- |
| Profundidade | `DEPTH_NO_SUBJECT`, `DEPTH_SEGMENT_MISSING`, `DEPTH_SEGMENT_STALE` (a mídia mudou), `DEPTH_MATTE_DESYNC`, `DEPTH_BASE_MISSING`, `DEPTH_SUBJECT_LOST` (cobertura mediana < 3%), `DEPTH_MASK_UNSTABLE` |
| Oclusão e legibilidade | `FRONT_OVER_FACE`, `FX_OVER_CAPTIONS`, `FX_TEXT_SMALL`, `FX_CARD_SMALL`, `FX_CARD_DOMINANT`, `FX_OFF_FRAME`, `FX_CLUTTER` |
| Ritmo | `TECHNIQUE_REPEATED`, `FX_BACK_TO_BACK`, `FX_DENSITY_HIGH`, `FX_DENSITY_LOW`, `FIRST_MOMENT_LATE` |
| Sincronia | `WORD_SYNC_LOST`, `WORD_SYNC_OFF`, `SFX_SYNC_OFF` (> 45 ms), `SFX_ORPHAN` |
| Áudio | `FREEZE_AUDIO_LOST`, `AUDIO_ENDS_EARLY` (com `export=true`) |
| Direção | `SCENE_FAILED` |

A revisão também reaproveita `qaService.analyzeProject`, `reviewEvidence.gather` e, com `export=true`, `qaService.analyzeExport`, que cobre quadros pretos, duração, loudness e silêncio.

O resultado traz:

- `checkTimes`: instantes sugeridos para checagem visual;
- `sheet=true`: folha de contato renderizada pelo compositor do export;
- `cycle`/`maxCycles`: o ciclo atual e o limite de ciclos de revisão do modo.

## MCP

Quatro tools, com parâmetros validados por Ajv. Ações de leitura exigem o escopo `read`; ações que alteram exigem `edit`. Nenhuma tool aceita caminho arbitrário: as mídias são referenciadas pelo nome no projeto, e a única pasta externa aceita é a de `register-library`, com confirmação de direitos.

| Tool | Ações |
| --- | --- |
| `presenter_depth` | `status`, `install-models` (`confirm=true`), `detect`, `prepare` (`dryRun` estima custo), `segments`, `review-mask` (imagem) |
| `presenter_fx` | `list`, `groups`, `apply` (`dryRun`), `update`, `toggle`, `remove` |
| `sound_design` | `events`, `plan`, `apply`, `libraries`, `register-library`, `remove-library`, `sync-report` |
| `direction_storyboard` | `modes`, `looks`, `set-look`, `generate`, `get`, `edit`, `apply`, `review` (`sheet`, `export`) |

`project_export_package` ganhou `excludeRestricted`. A UI usa as mesmas tools por `/api/creative/<tool>`.

## Desktop (inspetor)

- **Clipe de vídeo.** Seção *Profundidade (apresentador)* com:
  - instalar modelos (com confirmação);
  - escolher efeito, texto, mídias, duração e qualidade;
  - *Aplicar no playhead* e *Estimar custo*;
  - lista de efeitos do clipe, com ir para, ativar/desativar, revisar máscara e remover;
  - uso do cache.
- **Camada de efeito.** Seção com profundidade e inclinação (com keyframes), status do som e camada ativa.
- **Sem seleção.** Só o atalho *Revisar o vídeo*. Storyboard, look e sound design por cena ficam com o agente (`direction_storyboard`, `sound_design`); o check-up e as correções automáticas de quem edita moram no Revisar.
- **Biblioteca.** As mattes e os fundos gerados ficam ocultos na lista de mídia, para não serem apagados por engano.

## Dependências e termos

| Item | Uso | Licença / termos |
| --- | --- | --- |
| `@mediapipe/tasks-vision` 1.2.2 (npm, versão exata) | Runtime de visão no Chromium headless | Apache-2.0 |
| Modelos MediaPipe: `selfie_multiclass_256x256`, `selfie_segmenter`, `hand_landmarker`, `blaze_face_short_range` (~16 MB) | Segmentação, mãos e rosto | Apache-2.0 (model cards do Google). Baixados **só** com `install-models confirm=true`, verificados por sha256 e guardados em `<appData>/models/vision`. Não vão no instalador. |
| Chrome/Edge do sistema (puppeteer-core já existente) | Executa o worker isolado | Navegador do usuário; nada é instalado |
| GSAP 3.15.1 (já existente) | Não é usado pelos novos módulos | Licença padrão GSAP (sem mudança nesta entrega) |
| Vídeos de teste Pexels 8048249 e 8048443 | Só para validação, em `.qa/` (ignorado pelo Git) | Pexels License |
| Narração dos testes | Windows TTS local (Microsoft Maria, pt-BR) | Gerada localmente para teste |

Nenhuma API paga, nenhum modelo pesado instalado em silêncio e nenhum código de terceiros executado fora de isolamento.

## Desempenho medido (Windows, GPU desta máquina)

| Medida | Valor |
| --- | --- |
| Segmentação `final` (multiclass 512) em GPU | ~0,19–0,20 s/quadro de ponta a ponta (decodificação, inferência, refino e VP9). Um efeito de 3 s a 25 fps leva ~15–20 s. |
| GPU × CPU, só inferência, 75 quadros | 8,8 s × 18,9 s. PSNR da matte entre os dois: 38 dB. |
| Detecção de apresentador | ~10 s por projeto (amostras a cada ~2 s, até 24 por clipe), com cache |
| Cenário A, ponta a ponta (transcrição → export → reabertura) | ~116 s para 10 s editados |
| Cenário B, ponta a ponta | ~129 s para 11,5 s editados |

Em vídeos longos só as janelas com efeito são processadas. Estimativa, **não medida**: 20 efeitos de 3 s em 10 minutos dão ~1 500 quadros, ou ~5 min de processamento. `prepare dryRun` e *Estimar custo* informam a previsão antes de rodar. A qualidade `draft` (modelo rápido 384) existe, mas não foi medida.

## Validação

`node scripts/verify/verify-presenter-depth.js a|b` lê as entradas da fixture `presenter-depth/` e grava as evidências numa pasta temporária; com `--keep`, em `.qa/runs/presenter-depth-<x>/<data>/evidence/`.

- **A — talking head 16:9** (14/14):
  - transcrição Whisper local;
  - cortes naturais nas pausas (−3,6 s);
  - legendas;
  - texto atrás e fotos;
  - 3 SFX com desvio máximo de 0 ms do evento;
  - revisão sem problemas;
  - export sem pretos ou cortes de áudio;
  - SSIM preview × export entre 0,947 e 0,976;
  - pacote e reabertura com efeitos e SFX idênticos (SSIM 1,0).
- **B — promo de software 9:16** (13/13):
  - storyboard `motion`: texto atrás no gancho, tela do app em perspectiva e título de CTA;
  - transições;
  - 4 SFX com desvio de 0 ms;
  - SSIM entre 0,972 e 0,986;
  - reabertura idêntica.
- **Desktop/UI.** Testado no servidor de desenvolvimento, com o mesmo `web/editor` do app Tauri:
  - seções renderizadas;
  - efeito aplicado pela UI;
  - toggle;
  - modal da máscara;
  - revisão, com o limite de ciclos respeitado;
  - preview do navegador × compositor de export no mesmo instante: correlação 0,98.

## Limitações conhecidas

- **Tracking de mãos sem validação real.** Os clipes de teste não têm gestos. O carrossel e a tela interativa só foram verificados no fallback.
- **VFR.** É reamostrado para CFR no fps do projeto. Fontes com VFR extremo podem ter ±1 quadro de deriva na matte.
- **Rampas de velocidade** no clipe base não são suportadas.
- **Um recorte por instante.** Dois efeitos de profundidade simultâneos no mesmo trecho (por exemplo fundo trocado + texto atrás) ainda não são compostos juntos.
- **Captura de tela do Cenário B.** É sintética, gerada para o teste. Em 9:16 com o rosto ocupando o topo, o painel vai para o peito e fica menor (legibilidade limitada).
- **Heurísticas de intenção e palavra-chave.** São simples (PT/EN). A escolha final continua revisável em `edit`.
- **3D não é assumido.** A profundidade é 2,5D: camadas ordenadas, perspectiva por faixas e máscara.
