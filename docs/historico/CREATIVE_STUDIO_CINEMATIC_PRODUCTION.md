# Produção cinematográfica autônoma — "Depois que o sol se põe" (16/11/2026)

Peça real de 65,5 s, 1080p30 H.264/AAC, feita inteiramente pelo caminho normal do Phanes
(cliente MCP stdio `scripts/tools/autodirector-proof.js`, workspace isolado em `.qa/cinematic/production`).
Nenhum projeto real foi tocado. Tudo o que está abaixo foi medido; nada aqui afirma paridade com o
vídeo de referência — isso exige avaliação humana.

![Folha do corte final](../images/cinematic-final-contact.jpg)

## 1. Otimização de render (seek de `<video>`)

| Medida | Resultado |
|---|---|
| Linha de base, composição inteira | 226,9 s de parede; 271 s acumulados em seek |
| Padrão atual, trecho 12–16 s | 37,9 s, saída bit a bit idêntica à linha de base |
| Quadros decodificados por FFmpeg (rawvideo) fora do Job do Windows | ~230–345 ms/quadro — sem ganho expressivo |
| Mesmo transporte dentro do Job (1536 MiB, 50% CPU) | renderer morre (quadro 45 com heap 128 MB, quadro 6 com 512 MB; commit ~900 MB). Causa não diagnosticada |

Decisão: o transporte de quadros (`mediaFrames`) ficou **experimental, desligado por padrão**
(`mediaFrames: true` explícito). Sandbox, CSP (`img-src data: ${host}/assets/`) e Job não foram
afrouxados. Não há ganho de desempenho a reivindicar nesta etapa.

## 2. Roteiro e voz

- Roteiro original em 9 parágrafos (`.qa/cinematic/production/script.txt`), 14 segmentos.
- Não havia gravação real; usado o clone autorizado **"Minha voz"** (`voice-6ce9ecc7f2d5`):
  Qwen3-TTS 1.7B-Base, revisão `fd4b2543…`, `generate_voice_clone`, modo ICL, `referenceHash ed047b81…`,
  `fallbackUsed=false` em **todos** os 14 recibos, semente 20261116. Narração marcada sintética e
  creditada na cartela final.
- Inteligibilidade conferida pelo Whisper ao alinhar: o texto voltou praticamente idêntico; duas
  divergências ("a janelas", "à meia-noite") parecem ligação de fonemas do ASR — não confirmadas por
  escuta humana.

## 3. Tratamento de voz (novo: `voice_narration action=treat`)

Novo módulo `src/core/voice/voice-processing.js`: cadeia **não destrutiva por clipe** (`clip.audio.voice`),
aplicada pelo exportador antes do ganho do clipe. Cada parâmetro é **derivado da medida** e o motivo
fica gravado (`reasons`):

| Etapa | Medida → decisão nesta voz |
|---|---|
| F0 por autocorrelação | p10 105 Hz, mediana 123 Hz |
| Passa-altas 24 dB/oit. (70–100 Hz, teto 0,8×F0 p10) | sub-60 Hz a −16,3 dB do corpo → **80 Hz** |
| Corte de lama 300 Hz | 200–450 Hz a +6,1 dB do corpo → **−2,6 dB** |
| Compressor 2:1–3:1 pela LRA | LRA 3,2 LU, RMS −30,1 dBFS → **2:1** a partir de −26,1 dBFS, ataque 10 ms |
| De-esser depois do compressor | busca a menor intensidade que leva o p98 de 5–9 kHz a ≤ +0,5 dB do corpo → **0,70** |
| Presença / ar | presença já adequada; 24 kHz não tem banda para shelf de ar → nenhum |
| Compensação | +3,2 dB para manter −30,5 LUFS (o nivelamento do `audio_balance`, medido na origem, continua válido) |

Antes → depois (medido): picos de sibilância **+2,9 → +0,4 dB** do corpo com a mediana quase intacta
(−17,6 → −16,4 dB); sub-60 Hz −16 → −30 dB; lama +6,1 → +5,0 dB; LRA 3,2 → 3,0; loudness preservada.
Erros corrigidos durante o desenvolvimento: a banda "<80 Hz" de 24 dB/oit. vazava a fundamental (levava
o passa-altas a 100 Hz e afinaria a voz); o `deesser` medido pela média da banda parecia inútil (a
média não muda) — a métrica passou a ser o pico (p98) em janelas de 50 ms com gate relativo.

Entregas: `final/voice/1-voz-crua.wav`, `2-voz-tratada.wav`, `3-voz-na-mixagem-3.5-24s.wav`,
`tratamento-medidas.json`.

## 4. Edição

- **Filmagem por significado da frase**, não por palavra-chave: sol sobre o rio → prédio contra o sol
  → ponte "cor de cobre"; **tríptico** das verticais em "uma a uma, as janelas" (cada painel entra
  numa palavra, sem ampliar vertical para 16:9); "apagam"/"acendem" no corte do prédio escuro para as
  luzes da cidade; táxi indo embora em "de passagem"; **díptico** das duas cidades na tese; passagem
  pelo escuro para o amanhecer (salto de horas).
- **Respiro**: frases reposicionadas com pausas antes das viradas (meia-noite, tese, amanhecer).
- **Tipografia integrada** (cenas `overlay` do diretor editorial, sistema `nocturne`, EB Garamond +
  Inter, cobre `#f69251` medido na própria filmagem): título, par "apagam/acendem", tese, cartela.
- **Movimento**: push-in lento nas passagens de tempo, pan no prédio; tom de cor ajustado por plano.
- **Som**: "Valley Sunset" (Alejandro Magaña, Mixkit) escolhida por medida — única das 4 candidatas
  com arco dinâmico (LRA 11,3; as outras eram masters densos a −9/−10 LUFS ou planas); início natural
  da faixa sob o título e o **fim natural** dela sob a cartela; ambientes por período (trânsito ao
  entardecer, rua à noite, carro na chuva, manhã).

### Decisões do agente sobre o diretor (registradas no plano)
O diretor propôs `data` para "pouco antes das **seis**, as **duas** se cruzam" (hora do dia e as duas
cidades não são dados), rótulo "O problema" na abertura (não é vídeo de tese) e uma lista com
marcadores sobre a rua (lia como slide). Os três foram trocados/removidos, com motivo no log.

## 5. Rascunho → crítica → revisão → final

![Rascunho v1](../images/cinematic-draft-v1.jpg)

| Versão | Crítica (medida/vista) | Correção |
|---|---|---|
| Cenas v1 | "apagam" em cobre brilhante contradizia o sentido; lista com marcadores; créditos quebrando | novo `emphasisTone: 'muted'` no motor; lista removida; novo tom `credit` |
| Rascunho v1 (−16,6 LUFS) | 4 s de quadro cinza turvo; painel vertical fantasma no dissolve para o amanhecer; Tóquio saturado destoando; créditos sem contraste; ducking −15 dB sumia com a música | plano encurtado + contraste + táxi; passagem pelo escuro; correção de cor; crédito na cor principal; ducking −8 dB; master −15 |
| Revisão v2 (−15,7 LUFS) | planos estáticos nas passagens de tempo; trilha final entrando tarde no fade | push-in/pan; trilha final reinserida no in-point 98 s |
| **Final** | QA do arquivo: aprovado | — |

Final medido (`qa_analyze_export`): 1920×1080, 30 fps, H.264 + AAC 48 kHz estéreo, 65,5 s,
**−15,6 LUFS integrados, −1,3 dBTP**, sem silêncio, sem preto, sem picos; fala (mediana momentânea)
−14,3 LUFS.

## 6. Proveniência

`final/provenance.json`: 20 vídeos Mixkit (título e URL oficiais, licença Mixkit Stock Video Free,
consultado em 16/11/2026, restrições, SHA-256, papel no corte — um baixado e não usado), trilha
(Mixkit Stock Music Free: web/redes sim; TV/rádio, CD/DVD e jogos não) e 3 ambientes (Mixkit Sound
Effects Free). As páginas da Mixkit não exibem autor para os vídeos — registrado assim, não inventado.

## 7. Pacote e editor

- Pacote portátil **leve** (metadados + hashes, 3,6 MB): itens Mixkit não podem ser redistribuídos
  isolados e a referência privada da voz fica fora por padrão.
- Editor (servidor QA isolado na porta 4192): o projeto abre com todas as faixas (cenas, legendas
  ocultas, painéis, vídeo, voz, música, ambientes) e o mixer por faixa. **A prévia ficou preta** no
  painel do navegador, que estava oculto (página em segundo plano não decodifica vídeo) — não é
  evidência nem de falha nem de sucesso; validação visual da prévia e homologação completa do
  Inspector ficam pendentes para uma sessão com o painel visível ou o exe via CDP.

## 8. Arquivos alterados nesta etapa

| Arquivo | Mudança |
|---|---|
| `src/core/voice/voice-processing.js` (novo) | análise da voz, cadeia derivada, prévias cru/tratado |
| `src/core/export/frame-exporter.js` | aplica `clip.audio.voice` na exportação |
| `src/core/timeline/timeline-ops-ext.js`, `timeline-engine.js` | preservam `audio.voice` e `levelLocked` (antes `setClipProps` descartava `levelLocked`) |
| `src/mcp/tools/voice.js`, `schemas/voice.js`, `schemas/editor.js` | ação `treat`; documentação de `audio.voice` |
| `src/core/creative/narrative-scenes.js` | `emphasisTone` (ênfase pelo sentido) e conclusão `tone: 'credit'` |

## 9. Limites honestos

- A tipografia está mais contida e coerente com o gênero, mas **não há avaliação humana** contra o
  benchmark; não afirmamos empate.
- A voz é um clone sintético; o tratamento melhora medidas objetivas, não substitui escuta.
- O tratamento vale na exportação; a prévia do editor ainda toca a voz sem a cadeia.
- O diretor editorial ainda confunde horas/quantidades ditas com dados e usa rótulos de vídeo-tese; o
  agente corrigiu manualmente — melhorar a heurística por gênero é a próxima prioridade.
