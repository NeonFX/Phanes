# Chatterbox Multilingual pt-BR — segundo motor de voz

Motor de voz local e opcional, ajustado para português do Brasil, ao lado do Qwen3-TTS. Nada é baixado nem instalado sem confirmação explícita do usuário; nenhum áudio sai da máquina.

> **Estado desta entrega.** A integração (trava de arquivos, instalador, worker, contrato de configuração, recibo, MCP e interface) está verificada por contrato, com um **motor simulado** e com o **motor real** (runtime e pesos instalados numa pasta isolada de teste, removida depois pelo próprio `voice_models remove`/`remove-runtime`; voz gerada nos dois modos, com recibo conferido, inclusive pelo app desktop instalado via MCP). Velocidade, memória e fidelidade ao texto estão em "Medições no motor real". Sotaque e naturalidade ainda não foram julgados por escuta.

## O que é

| | |
|---|---|
| Checkpoint | [`ResembleAI/Chatterbox-Multilingual-pt-br`](https://huggingface.co/ResembleAI/Chatterbox-Multilingual-pt-br) — `t3_pt_br.safetensors` (2,14 GB), `s3gen_v3.pt` (1,06 GB), tokenizador |
| Arquivos-base | [`ResembleAI/chatterbox`](https://huggingface.co/ResembleAI/chatterbox) — `ve.pt` (codificador de voz), `conds.pt` (voz embutida), `Cangjie5_TC.json` |
| Código | pacote PyPI [`chatterbox-tts`](https://pypi.org/project/chatterbox-tts/) 0.1.7 ([GitHub](https://github.com/resemble-ai/chatterbox)), MIT |
| Runtime | Python 3.12 (ou 3.11), PyTorch/torchaudio 2.6.0 (CUDA 12.4 ou CPU), ambiente próprio em `%LOCALAPPDATA%\CreativeStudio\optional\chatterbox-tts` — separado do Qwen e do Whisper |
| Trava | `src/assets/tts/chatterbox-checkpoints.json`: revisão de cada repositório, tamanho e hash (SHA-256 ou git OID) de cada arquivo |
| Licença | MIT (Resemble AI) — `src/assets/tts/LICENSE-CHATTERBOX.txt`, `THIRD_PARTY_NOTICES.md` |

Dois checkpoints lógicos sobre os mesmos pesos (arquivos iguais são baixados uma vez):

- `chatterbox-pt-br` — **voz embutida** (`speaker: "Padrao"`).
- `chatterbox-pt-br-clone` — **voz de referência**: condiciona por um áudio de um perfil de voz autorizado (`cloneMode: "prompt"`, sem transcrição). Um perfil de clonagem já salvo para o Qwen serve aos dois motores.

## Uso pelo MCP

```
voice_models  { action: "status" }                                        → providers[] (runtime por motor) e models[]
voice_models  { action: "setup-runtime", provider: "chatterbox" }         → plano; repita com confirm: true
voice_models  { action: "install", modelId: "chatterbox-pt-br" }          → plano; repita com confirm: true
voice_narration { action: "preview",  projectId, modelId: "chatterbox-pt-br" }
voice_narration { action: "generate", projectId, modelId: "chatterbox-pt-br", text, sampling: { exaggeration: 0.6, cfg_weight: 0.4 } }
voice_library { action: "save", projectId, modelId: "chatterbox-pt-br-clone", mediaName: "minha-voz.wav", name: "Minha voz", authorized: true }
voice_narration { action: "generate", projectId, modelId: "chatterbox-pt-br-clone", voiceId, text }
```

Diferenças em relação ao Qwen (o serviço recusa o que o motor não aceita, com código de erro):

| | Qwen3-TTS | Chatterbox pt-BR |
|---|---|---|
| Idiomas | vários | só `Portuguese` (pt-BR) — `TTS_LANGUAGE` |
| Estilo por texto (`instructions`) | 1.7B | não há — `TTS_UNSUPPORTED_CONTROL`; use `sampling.exaggeration` (0,25–2; 0,5 neutro) |
| Amostragem | `temperature`, `top_p`, `top_k`, `repetition_penalty`, `max_new_tokens` | `temperature`, `top_p`, `min_p`, `repetition_penalty`, `exaggeration`, `cfg_weight` (0–1) |
| Clonagem | `icl` (áudio + transcrição) ou `x-vector` | `prompt` (só o áudio; até 10 s são usados) |
| Trecho por geração | ~420 caracteres, uma frase por trecho | 60 a ~280 caracteres: frases curtas do mesmo parágrafo são reunidas (o motor para em ~40 s de áudio por chamada e inventa sons em trechos muito curtos) |
| Pico | float original | float original; ganho linear único quando o pico real passa de −1 dBFS |
| Marca d'água | — | Perth, inaudível, em toda saída (aplicada pelo próprio motor) |

O restante é igual: segmentos retomáveis, cache por impressão digital, recibo do worker por segmento, perfis com consentimento, inserção na timeline, alinhamento e legendas, limpeza de áudios. A impressão digital do cache do Qwen não mudou — áudios já gerados continuam válidos.

## Como o worker carrega o modelo

`src/tts/chatterbox_worker.py` segue a receita do Space oficial pt-BR, com as classes do pacote publicado:

1. `torch.load` é forçado a `weights_only=True` em todo o processo: um `.pt` com código embutido é recusado sem executar.
2. `VoiceEncoder` ← `ve.pt` (estrito); `T3` multilíngue com vocabulário de 2454 símbolos ← `t3_pt_br.safetensors`; `S3Gen` ← `s3gen_v3.pt` (não estrito, como no Space, mas com a cobertura das chaves **medida**: abaixo de 98% a carga para com `TTS_CHATTERBOX_S3GEN_MISMATCH` em vez de gerar ruído); `MTLTokenizer`; `conds.pt` como voz embutida.
3. O front-end de chinês do tokenizador é desligado antes da construção (ele baixaria arquivos na carga).
4. Geração com `language_id="pt"`. O recibo registra motor, versão, checkpoint e revisão, modo, texto (hash), semente, amostragem efetiva, marca d'água, cobertura do S3Gen e, na clonagem, o hash da referência lida.

`voice-identity.js` só considera a execução comprovada com um recibo do próprio Chatterbox que bata com a configuração pedida; recibo do Qwen não vale e não há fallback entre motores.

## Verificação

`npm run tts:chatterbox:verify` (não baixa nada):

- **Contrato**: trava com revisões e hashes, planos que exigem confirmação, configuração por motor, reunião de frases curtas, impressão digital do Qwen inalterada, recibo e identidade, esquema MCP, catálogo, sintaxe dos scripts Python.
- **Motor simulado** (quando existe um Python com PyTorch — por padrão o runtime do Qwen, usado só como interpretador): o worker real sobe com um pacote `chatterbox` de mentira e pesos minúsculos; exercita protocolo, receita de carga, voz embutida, voz de referência com prompt reaproveitado, narração em segmentos, ganho de segurança de pico, cache, inserção na timeline, recusa de `.pt` com pickle e parada quando os pesos não batem com o motor.

Também conferido no exe desktop empacotado (perfil isolado): os dois motores aparecem em **Vozes IA**, cada um com o próprio runtime; escolher um checkpoint Chatterbox troca idioma, voz, modo de clonagem e controles de amostragem.

## Medições no motor real

Feitas em 2026-11-17 numa instalação isolada (`CREATIVE_STUDIO_CHATTERBOX_HOME` apontando para uma pasta de teste), pelo caminho normal `voice_models` → `voice_library` → `voice_narration`. Máquina: Windows 11, RTX 3070 Ti (8 GB), Python 3.12.3.

| | Medido |
|---|---|
| Instalação do runtime | 366 s, 5,5 GB (PyTorch/torchaudio 2.6.0+cu124, `chatterbox-tts` 0.1.7, `perth` 1.0.1) |
| Download dos pesos | 106 s, 3,0 GB, todos os arquivos conferidos por hash; o segundo checkpoint reaproveita os arquivos (8 s) |
| `s3gen_v3.pt` na classe `S3Gen` do pacote | cobertura 0,9992: faltam só 2 buffers fixos (`tokenizer._mel_filters`, `tokenizer.window`), recriados na construção; nenhuma chave a mais, nenhum formato divergente |
| Carga do modelo | ~8 s |
| Memória | pico de 3,4–3,55 GB de VRAM e ~5,6 GB de RAM |
| Velocidade | 1,1–1,5 s de processamento por segundo de áudio depois do aquecimento (1,4–4,0 no primeiro trecho de cada job). Referência nesta máquina: Qwen 0.6B CustomVoice 6,2 e 1.7B VoiceDesign 3,0 |
| Reprodutibilidade | mesma `seed` ⇒ mesmas durações de trecho entre execuções |
| Saída | 24 kHz mono, recibo conferido (`identity.verified`), marca d'água Perth |

Texto de teste (47 palavras, com pergunta, frase curta e dois-pontos), transcrito de volta pelo Faster-Whisper:

| Modo | Erros de palavra | Observação |
|---|---|---|
| Voz de referência (`chatterbox-pt-br-clone`, referência sintética em pt-BR) | 2 de 47 | os 2 são "dez"/"três" escritos como numerais: o texto foi dito inteiro |
| Idem, expressiva (`exaggeration` 0,8, `cfg_weight` 0,3) | 2 de 47 | idem |
| Voz embutida (`chatterbox-pt-br`) | 5 de 47 | "trilha" virou "triga" e sobrou uma palavra inventada no fim |
| Voz embutida com `cfg_weight` 0 | 5 de 47 | "colocar a trilha" virou "como caratelha" |

A semelhança de timbre com a referência (cosseno no codificador de voz do próprio Chatterbox) foi 0,95 nas saídas com voz de referência e 0,60–0,65 na voz embutida. Volume: voz embutida em torno de −17,5 LUFS; voz de referência em torno de −22 LUFS (segue o nível da gravação de referência).

**Conclusão medida:** o motor funciona, é 2 a 5 vezes mais rápido que o Qwen nesta máquina e, com voz de referência gravada em pt-BR, diz o texto certo. A voz embutida é menos estável e troca ou inventa palavras; confira com `voice_narration action=align` antes de usar.

**Limite destas medições:** a transcrição automática mede se as palavras foram ditas, não sotaque nem naturalidade. Ninguém ouviu os áudios ainda; a referência usada foi uma voz sintética do sistema, não uma gravação humana. Uma frase só de teste não é amostra estatística.

### Conferência do texto falado

O gerador não confia mais no áudio: cada trecho é transcrito no próprio computador (Faster-Whisper) e alinhado com o texto pedido (`src/core/voice/voice-fidelity.js`). Se a fala difere, o trecho é refeito, até 3 tomadas, e fica a melhor; palavras inventadas depois do fim do texto são cortadas. O resultado vai no recibo: `narration.fidelity.verdict` (`exact`, `close` ou `different`) e, por trecho, `segments[].result.fidelity` (`heard`, `substitutions`, `missing`, `extra`, `attempts`, `usedAttempt`, `trimmedSeconds`). Em **Vozes IA** aparece como “Texto conferido”, “Quase igual” ou “Fala diferente do texto”, com o que foi ouvido em cada trecho. `CREATIVE_STUDIO_TTS_VERIFY_TEXT=0` desliga a conferência; sem transcritor instalado o recibo traz `checked:false`.

Medido em 2026-11-17 no motor real, com 8 textos de 15 a 24 palavras (164 no total) e conferência pelo Faster-Whisper `small`:

| Modo | Narrações sem nenhuma diferença | Palavras diferentes no arquivo final |
|---|---|---|
| Voz embutida, sem conferência (11 gerações de 6 textos) | 3 de 11 | de 2 a 4 por narração nas demais; uma delas inventou uma frase inteira no fim |
| Voz embutida, com conferência | 6 de 8 | 3 de 164 (1,8%), nenhuma sobra no fim; 5 das 8 precisaram de segunda tomada |
| “Voz padrão em português”, com conferência | 8 de 8 | 0 de 164, todas na primeira tomada |

A “Voz padrão em português” é uma voz de referência feita com a própria voz embutida: o app gera uma amostra em português, só aceita uma que saia igual ao texto e a salva como perfil do checkpoint de clonagem. É voz sintética do modelo, guardada só neste computador; nenhuma pessoa é imitada. Em **Vozes IA** o aviso “Esta voz pode trocar palavras” oferece criá-la; pelo MCP, a receita está no guia (`voice_library action=save` com `modelId=chatterbox-pt-br-clone`).

Custo e limites: a conferência soma cerca de 10 s por trecho (mais o tempo das tomadas refeitas). O transcritor também erra, principalmente em nomes próprios e siglas, então um `close` pode ser erro de quem ouve e não de quem fala. Oito textos curtos não são amostra estatística, e a conferência não foi exercitada no Qwen3-TTS com o motor real.

### Defeitos que só o motor real mostrou (corrigidos)

- **Cópia da voz.** `copy.deepcopy` das condicionais falha com tensores na GPU. O worker cria um novo `Conditionals` sobre os mesmos tensores (`fresh()`); o `generate()` do pacote substitui `conds.t3`, nunca altera os tensores.
- **Download escondido na carga.** O tokenizador monta um front-end de chinês: busca `Cangjie5_TC.json` no Hub e o `spacy-pkuseg` baixa 34 MB do GitHub para `~/.pkuseg`. O worker desliga os dois (`quiet_chinese_frontend()`): nada é baixado na carga e nada é escrito fora da pasta gerenciada. (`Cangjie5_TC.json` continua na trava, mas não é mais lido.)
- **Frases curtas.** Um trecho de poucas palavras ("Não é.") gerava 1,5–3 s de sons inventados. Frases curtas do mesmo parágrafo são reunidas até passar de 60 caracteres (`segmentMinChars`), sem passar de 280.
- **Pico.** A voz embutida chegava a pico de amostra 1,00–1,02 e até +0,9 dBFS entre amostras. Cada trecho cujo pico real (4× sobreamostrado) passa de −1 dBFS recebe um único ganho linear até −1 dBFS; o recibo registra `rawPeak`, `rawTruePeak`, `truePeak` e `safetyGainDb`. Conferido com `ffmpeg ebur128=peak=true`: −1,0 dBFS nos arquivos finais.

## O que falta comprovar

- **Sotaque e naturalidade.** Dependem de escuta humana. A hipótese que motivou a integração (soar melhor que o Qwen em português) segue sem veredito: gere a mesma prévia nos dois motores e compare em `voice_narration action=compare`.
- **Voz de referência com gravação humana.** O teste usou uma voz sintética como referência.
- **Série RTX 50.** PyTorch 2.6.0 + CUDA 12.4 não a cobre (nelas, CPU).
- **Modo CPU.** Não medido.
- **Textos longos.** Só um roteiro de 47 palavras foi gerado no motor real; estabilidade em narrações de vários minutos não foi medida.
