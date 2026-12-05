# Mixagem "voz primeiro", bibliotecas profissionais e tempo de leitura (15/11/2026)

Motivação: no Short "Roblox + IA", a voz clonada ficou baixa, os efeitos altos demais e alguns textos sumiam antes de dar para ler. As causas eram do sistema, não só daquele vídeo, então a correção vale para todo projeto.

## 1. Diagnóstico medido

| Problema | Causa |
|---|---|
| Voz baixa | O TTS sai em torno de −30 LUFS e entrava na timeline com ganho 1,0. A normalização do master subia tudo junto: voz, trilha e efeitos. |
| Efeitos altos | Volumes lineares fixos (0,35–0,7) aplicados a sons normalizados por pico: um whoosh sintetizado tem −10 LUFS momentâneo, ~20 dB acima da narração. Sons curtos mediam "−70 LUFS" (sem integrada), então o nível nunca era comparado à voz. |
| Trilha alta | Trilha só 3 dB abaixo da voz. |
| Efeitos fracos | O catálogo não tinha graves modernos (sub-drop, boom), swipes curtos, glitch digital nem digitação real. |
| Textos rápidos | Nenhuma medição de quanto tempo cada texto fica legível; as saídas eram ligadas ao beat seguinte. |

## 2. Níveis medidos (BS.1770) — `src/core/audio/audio-levels.js`

- Loudness K-ponderada em Node (filtros de 48 kHz da BS.1770), conferida contra o ffmpeg: narração −30,0 vs −29,9; trilha −18,8 vs −18,8.
- **Voz e trilha**: loudness integrada com gate. **Efeitos**: loudness momentânea máxima (400 ms), a medida que funciona para sons curtos.
- Também mede ataque, cauda, tempo do impacto, silêncio inicial, brilho e **trechos**: um arquivo com várias variações vira vários sons.
- Cache por caminho, tamanho e mtime.

**Papéis.** O alvo de cada efeito é dado em dB relativos à voz efetiva:

| Papel | Alvo | Papel | Alvo |
|---|---|---|---|
| impact | −3 | glitch | −8 |
| boom, drop | −4 | chime | −9 |
| whoosh, riser | −7 | swipe | −9 |
| pop, ui, paper, shutter, notify | −10 | tap | −11 |
| click | −12 | typing | −14 |

Efeito que cai sobre uma palavra fica mais 3 dB abaixo. O campo `level` desloca o alvo, em dB.

## 3. Balanceamento — tool `audio_balance` (`src/core/audio/audio-balance.js`)

Uma transação na timeline canônica:

1. Nivela cada trecho de voz ao alvo do preset. A correção fica limitada a ±8 dB em torno da mediana; o ganho vai até 2,8 no clipe e o resto vai para a faixa. O pico fica no máximo 3 dB acima do limitador.
2. Reposiciona a trilha (abaixo da voz, com ducking), o ambiente (voz −24) e cada efeito pelo papel.
3. Liga a normalização do master com o alvo e o pico real do preset.

| Preset | Voz | Master | Trilha abaixo da voz |
|---|---|---|---|
| shorts | −16 | −14 | 13 dB |
| youtube | −17 | −14 | 15 dB |
| podcast | −18 | −16 | 20 dB |
| cinematic | −20 | −16 | 11 dB |

O balanceamento respeita clipes com `audio.levelLocked`, faixas bloqueadas e, para agentes, trechos protegidos. `dryRun` mostra o plano.

**Onde mais o nível é aplicado:**

- `voice_narration insert` já mede e nivela cada trecho gerado (padrão −16 LUFS; `level: false` desliga).
- `sound_library_place` e `sound_design` calculam o volume pela medição e pelo papel. Volume manual vira exceção e gera aviso se passar da voz.
- No editor, o controle "Nível (auto)" é um deslocamento em dB.

## 4. Kit moderno de efeitos (sintetizado localmente, original)

São 16 sons em `src/core/audio/sound-library.js`:

- Graves: `sub-drop`, `sub-drop-short`, `bass-boom` (no máximo 1 por vídeo curto).
- Impactos curtos: `punch-hit`, `punch-hit-2`.
- Sugadas e transições: `reverse-swell` (pico no fim, alinhe o fim ao corte), `reverse-swell-short`, `whoosh-hit` (movimento mais chegada).
- Cortes rápidos: `swipe-short`, `swipe-short-2`.
- Glitch: `glitch-stutter`, `glitch-stutter-2`.
- Digitação: `typing-burst`, `typing-burst-short`.
- Interface: `shutter`, `notify-soft`.

## 5. Bibliotecas profissionais (Sonniss GDC) — `src/core/audio/sound-sources.js`

**Licença** (lida em sonniss.com/gdc-bundle-license):

- Permitido: uso comercial e em vídeos monetizados, sem atribuição. Quem baixa é o licenciado.
- Proibido: redistribuir os sons como sons (biblioteca, pacote, template, SDK) e usá-los para treinar IA.

**O que o app faz:**

- **Não** embute, hospeda nem baixa os arquivos.
- O painel **Sons** mostra a fonte recomendada (GDC 2026: 7,47 GB, 5 zips; GDC 2024 como variedade), o resumo da licença e os botões "Abrir página oficial" e "Ler a licença".
- O usuário baixa os zips pelo navegador. O botão **Importar** só fica ativo depois que os zips são detectados em Downloads ou na Área de Trabalho e o usuário confirma a licença.
- A importação extrai os zips para `STORAGE_ROOT/sound-libraries/<fonte>` e registra a biblioteca com `redistribution:false` e `aiTraining:false`. Em seguida mede cada som em segundo plano (com progresso), sem treinar nenhum modelo.
- Os sons importados aparecem primeiro em `sound_library_list` (`source: local`), com papel, medição e qualidade, e na lista do editor.
- O pacote de projeto os exclui por padrão (`excludeRestricted`).

**MCP** (`sound_design`):

- `sources` / `index-status`: fontes recomendadas e estado da importação.
- `source-detect`: procura os zips baixados.
- `source-import`: importa; exige `confirmLicense: true`.

**HTTP**: `GET /api/sound-sources`, `POST /api/sound-sources/:id/detect|import`.

## 6. QA de mixagem — `src/core/audio/mix-check.js`

- **Timeline (sem renderizar)**:
  - `VOICE_LOW` (voz efetiva abaixo de −24 LUFS);
  - `VOICE_INCONSISTENT` (trechos variam mais de 6 dB);
  - `MUSIC_TOO_LOUD` (trilha a menos de 8 dB da voz);
  - `EFFECT_LOUDER_THAN_VOICE`;
  - `EFFECT_ABOVE_ROLE_TARGET`;
  - `SFX_DENSITY_HIGH` (mais de 45 por minuto).
- **Arquivo renderizado**: `EXPORT_MIX_SPIKE` aponta blocos de 400 ms mais de 5 dB acima da mediana da fala no próprio MP4, com os efeitos que caem ali. `qa_analyze_export` devolve `exportAudio.spikes`.
- `VOICE_PEAK_LIMITED` (info): ganho alto contido pelo limitador do master, porque a mixagem é em ponto flutuante. Só vira `VOLUME_TOO_HIGH` quando passaria do que o limitador contém sem achatar a voz.

## 7. Tempo de leitura — `src/core/speech/text-timing.js` + worker do sandbox

**Medição.** O worker de render das composições e mundos registra, a cada quadro, os textos desenhados:

- canvas `fillText`/`strokeText` e texto DOM visível;
- com tamanho efetivo e opacidade;
- ignora texto abaixo de 2,8% do lado menor do quadro (textura) e com opacidade abaixo de 0,35.

**Regras:**

- Texto não falado precisa de 0,45 s + palavras/3,3 s (mínimo 0,8 s), mais 0,15 s por outro texto que surge junto.
- Texto que repete a fala precisa de 0,25 s + palavras/5 s (mínimo 0,45 s). Números contam: "1 SEMANA" casa com "uma semana".
- Máquina de escrever vira um único texto, contado desde a primeira letra. Fragmentos de 1–2 quadros contidos em outro texto não contam.
- Composições vizinhas são costuradas: texto que continua no plano seguinte não "some no corte".
- Vale o render que o **clipe** usa, não o mais recente.

**Onde aparece:**

- `creative_composition render` devolve `readability`.
- `creative_direction observe` mostra a flag `TEXT_TOO_FAST`.
- A QA da timeline e da exportação inclui `TEXT_TOO_FAST`.
- `COMPOSITION_CLIP_OUTDATED` avisa quando um clipe toca um render antigo depois de um novo render.

**Kit** (`creative/kit`):

- `readTime(text, {spoken})`;
- `readEnd(at, text)`;
- `hold(t, at, text, {until, spoken})` — opacidade que nunca sai antes do tempo de leitura.

## 8. Resultado no Short "Roblox + IA" (mesma narração)

| Medida | Antes | Depois |
|---|---|---|
| Voz efetiva antes do master | −30 LUFS | −16 LUFS |
| Trilha em relação à voz | −3,3 dB | −13 dB |
| Efeitos acima da voz (modelo da timeline) | 36 | 0 |
| Trechos do MP4 > 5 dB acima da fala | 12 (até +7,8 dB) | 0 |
| Arquivo final | — | −14,1 LUFS, −1,6 dBTP |
| Efeitos | 43 | 30 (kit novo; nenhum volume manual) |
| Toast de erro | 0,4 s | 2,4 s |
| Placar | 1,3 s | 2,1 s |
| "1 TARDE" | 0,67 s | 0,9 s |
| "A MELHOR IDEIA" | 0,77 s | 1,2 s |

Ficam como informação: os dias do calendário (1,2–1,5 s contra 1,55 s exigido) e o fim do código (decorativo).

## 9. Limitações

- A qualidade estética de cada som (timbre, "tier S") não é medida: a medição garante nível e encaixe; a escolha continua sendo do diretor.
- O kit sintetizado não substitui gravações profissionais: a Sonniss depende do download do usuário (cerca de 7,5 GB).
- A leitura mede texto em composições e mundos. Legendas e componentes nativos da timeline continuam com a checagem antiga de duração do clipe (`TEXT_TOO_BRIEF`).
- A regra de leitura é conservadora e genérica: não sabe se um rótulo curto é decorativo. Por isso o resultado é `info` até 60% do tempo exigido e `warning` abaixo disso.
