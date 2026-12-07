# Qwen3-TTS nativo e Voice Studio

> Registro da integração inicial. A evolução PT-BR, gerenciamento de áudios e o instalador mais recente estão em [VOICE_QUALITY_AND_AUDIO_MANAGEMENT.md](../sistemas/VOICE_QUALITY_AND_AUDIO_MANAGEMENT.md) e `dist/voice-quality-validation/delivery.json`. Os hashes/tamanhos abaixo descrevem a entrega inicial.

> Correção posterior de clonagem Base e instalador atual: [QWEN_BASE_CLONE_FIX.md](../historico/QWEN_BASE_CLONE_FIX.md) e `dist/qwen-base-clone-validation/delivery.json`.

Implementação de 15/11/2026. O editor e os agentes usam os mesmos modelos opcionais, perfis, jobs e assets. Não há servidor Gradio, API paga ou segunda timeline. O aplicativo funciona sem Qwen instalado.

## Evidência e estado da entrega

| Superfície | Estado comprovado |
|---|---|
| 0.6B CustomVoice / CUDA / SDPA | Inferência real na RTX 3070 Ti, WAV, timeline, Whisper, legendas e MP4 curto |
| 1.7B VoiceDesign / CUDA / SDPA | Inferência real na mesma GPU de 8 GB; amostra de comparação entregue |
| Segmentos e regeneração | Inferência real; dois WAVs preservados por SHA-256, uma frase alterada, duração e posições atualizadas, sincronização stale, nova legendagem, exportação e reabertura de ZIP |
| Selo de aprovação / evidência após regeneração | Invalidação explícita acionada por regeneração real; estado inicial de aprovação preparado em fixture de metadados (`invalidation-validation.json`), sem alegar revisão visual de um render real |
| 1.7B CustomVoice, 0.6B Base, 1.7B Base | Implementados pelos métodos oficiais; dependentes de download; **não homologados com inferência nesta entrega** |
| CPU | Caminho explícito implementado em float32; **não homologado nesta máquina** |
| Clonagem | Perfis, consentimento, referência privada, conversão, transcrição auxiliar e cache oficial de prompts implementados; sem amostra de clonagem real nesta entrega |
| Descrição e identidade vocal | VoiceDesign real; consistência de identidade entre falas não aprovada |
| Naturalidade / sotaque brasileiro | Amostras disponíveis; **avaliação auditiva humana pendente** |
| Roteiros de 5–15 minutos | Segmentação e retomada implementadas; não foi gerada uma sessão completa dessa duração |

Os contratos não usam inferência simulada. `npm run tts:verify` testa apenas validações, confirmação e scopes; isso não conta como homologação de modelo. Os testes reais estão em `.qa/tts/validation.json`. O histórico de diagnóstico inclui uma tentativa inicial que falhou no bootstrap; o worker corrigido importou as extensões nativas antes de iniciar a leitura bloqueante de stdin no Windows.

## Arquitetura

`Voice Studio / MCP → voice-service → QwenTtsProvider → worker Python isolado → WAV → media-service → timeline canônica → Faster-Whisper → legendas / Creative Engine / exportação`.

- `src/core/voice/tts-model-manager.js`: catálogo, revisões, instalação explícita, progresso, hashes, remoção e deduplicação.
- `src/core/voice/tts-provider.js`: processo privado NDJSON, timeout, erros específicos, cancelamento, descarregamento e recuperação por novo processo.
- `src/tts/qwen_worker.py`: SDK oficial `qwen-tts`, um checkpoint por processo, SDPA, safetensors e geração offline. Não recebe código ou executáveis do agente.
- `src/core/voice/voice-service.js`: perfis, cache, segmentos duráveis, assets, regeneração, montagem, alinhamento e inserção.
- `src/core/gpu-lease.js`: exclusão entre processos MCP/backend para TTS e renderização. Exportações aguardam o recurso; uma nova narração recebe `GPU_BUSY` se uma exportação já ocupa o recurso.
- `web/editor/js/voices.js`: painel integrado à biblioteca. REST e MCP passam pelo mesmo dispatcher e pelos mesmos schemas.

Jobs TTS aparecem no sistema de jobs existente (`kind: tts`) e no aviso de encerramento do desktop. O renderizador não apaga seus segmentos ao limpar jobs interrompidos. A limpeza de cache de análise preserva `analysis/narrations/`.

## Checkpoints oficiais e controles

Todos os IDs abaixo têm prefixo `Qwen/Qwen3-TTS-12Hz-`. O catálogo completo, os hashes dos arquivos e as revisões imutáveis estão em `src/assets/tts/checkpoints.json`. As model cards das revisões consultadas declaram Apache-2.0.

| ID no Studio | Modo | Instrução natural | Tamanho lógico aproximado | Revisão |
|---|---|---|---|---|
| 0.6B-CustomVoice | Speakers oficiais | Não; a implementação oficial ignora `instruct` neste tamanho | 2,498 GB | `85e237c12c027371202489a0ec509ded67b5e4b5` |
| 1.7B-CustomVoice | Speakers oficiais | Estilo e emoção | 4,520 GB | `0c0e3051f131929182e2c023b9537f8b1c68adfe` |
| 0.6B-Base | Clonagem autorizada | Não | 2,516 GB | `5d83992436eae1d760afd27aff78a71d676296fc` |
| 1.7B-Base | Clonagem autorizada | Não | 4,544 GB | `fd4b254389122332181a7c3db7f27e918eec64e3` |
| 1.7B-VoiceDesign | Descrição de voz | Descrição obrigatória | 4,520 GB | `5ecdb67327fd37bb2e042aab12ff7391903235d3` |

Não existe VoiceDesign 0.6B neste catálogo oficial. O backend rejeita instruções em checkpoints que não as suportam; a UI esconde esses controles. Speakers: Vivian, Serena, Uncle_Fu, Dylan, Eric, Ryan, Aiden, Ono_Anna e Sohee. Nenhum deles é apresentado como speaker brasileiro nativo.

Portuguese é o idioma do SDK para português. Também estão disponíveis os outros nove idiomas oficiais e Auto. Seed, temperature, top-p, top-k, repetition penalty e limite de tokens são parâmetros de amostragem; não garantem repetibilidade bit a bit em qualquer máquina nem controle exato de velocidade/entonação. Não há slider de ritmo fictício. Fades, volume e mudanças editoriais de velocidade continuam no pipeline de áudio existente.

## Instalação opcional e Windows

No editor, abrir **Vozes IA → Modelos e runtime opcionais**. Cada instalação informa origem, licença, tamanho e exige confirmação. Não há download na inicialização ou ao gerar áudio.

1. Ter um Python 3.12 x64 capaz de criar ambientes. Desde 07/12/2026 o Python embarcado leva `venv` e `ensurepip` (2,6 MB) e é o primeiro candidato: quem compra não precisa instalar nada à parte. Ele continua sem ser modificado; o `Lib/sitecustomize.py` dele (`scripts/build/python-sitecustomize.py`) tira os site-packages da transcrição do caminho só dentro de um venv, para o import e o pip do ambiente das vozes verem apenas os pacotes dele. Um Python completo de fora (python.org) configurado nas Dependências também serve. Sem nenhum dos dois (instalação antiga), a instalação opcional falha com `TTS_PYTHON_REQUIRED`; as demais funções do aplicativo continuam disponíveis.
2. Instalar o runtime opcional. O backend cria um venv separado, instala torch/torchaudio 2.9.1 pelo índice oficial CUDA 12.8 ou CPU e `qwen-tts==0.1.1` pelo PyPI.
3. Instalar somente o checkpoint desejado. O primeiro alvo recomendado para testar o hardware é 0.6B CustomVoice.
4. Verificar integridade e gerar uma prévia antes de usar uma narração final.

`src/tts/runtime-constraints.txt` fixa as dependências transitivas efetivamente usadas nesta homologação Windows/Python 3.12. O recibo local registra versões, plataforma, CUDA, GPU, licenças declaradas e tamanho do ambiente. O Python completo de base é uma dependência modular externa: não se deve removê-lo enquanto o venv depender dele. O Studio não instala Python de sistema silenciosamente.

Não foram exigidos WSL, Docker, FlashAttention, quantização ou bibliotecas de forks. O pacote oficial pode imprimir avisos sobre FlashAttention/SoX ausentes; CustomVoice e VoiceDesign foram exercitados sem esses binários. Conversões de referência usam FFmpeg. Não se afirma que qualquer função não testada dispense todas as dependências mencionadas pelo upstream.

## Persistência, cache e privacidade

Padrão: `%LOCALAPPDATA%\CreativeStudio\optional\qwen3-tts\`.

| Pasta/arquivo | Conteúdo |
|---|---|
| `runtime/` | Venv Qwen/PyTorch, isolado do Faster-Whisper |
| `runtime-receipt.json` | Inventário e proveniência da instalação |
| `models/<id>/<revision>/` | Snapshots fixados e recibos de integridade |
| `blobs/` | Arquivos por hash, compartilhados por hardlinks |
| `voices/` | Configurações e referências privadas locais de clonagem |
| `cache/` | WAVs float originais e métricas por fingerprint |
| `installation.json` | Progresso e erro da última instalação |
| `gpu-lease.json` | Exclusão de operações, recuperável após morte do proprietário |

O tokenizer de fala de 682.293.092 bytes tem o mesmo SHA-256 nos checkpoints consultados. Também há arquivos de tokenizer de texto idênticos. O armazenamento por hash compartilha esses arquivos sem depender de symlinks privilegiados no Windows. Foram observados **três hardlinks** para o tokenizer: blob + os dois modelos instalados. Os dois checkpoints entregues usam **6.331.797.060 bytes únicos** de arquivos de modelo; o ambiente Python instalado ocupa aproximadamente **5.486.477.505 bytes**, sem contar o Python completo de base. Tamanhos lógicos dos snapshots somam hardlinks; não devem ser confundidos com bytes físicos duplicados.

LFS usa SHA-256; arquivos Git menores são verificados pelo Git blob SHA-1 da revisão fixada. Downloads usam ranges limitados e o hash integral é obrigatório antes de marcar um checkpoint pronto. `verify` relê todos os arquivos. Arquivos safetensors são preferidos; não há `torch.load` de prompts privados nem `trust_remote_code=True`.

O fingerprint inclui checkpoint/revisão, versão do provider/runtime, texto, idioma, modo, speaker/perfil, descrição, amostragem, seed, dispositivo e hash/texto da referência autorizada. Reutilização exige também SHA-256 válido do WAV. Regeneração com `fresh=true` cria uma nova tentativa; os segmentos não alterados reutilizam os resultados reais anteriores.

No projeto: `analysis/narrations/<id>.json` guarda texto, configuração, estado, métricas, offsets e hashes por segmento. Os WAVs e a narração montada são mídia canônica em `raw/`. Substituições guardam versões originais em assets separados. Projetos portáteis incluem esses áudios e metadados; não incluem modelos nem o runtime Qwen.

## Perfis de voz

Um perfil é uma configuração reutilizável, não um arquivo de áudio nem um modelo treinado. Há presets salvos, favoritos, descrições e referências autorizadas, além do histórico de gerações por projeto.

Para Base, importar uma referência de 2–60 s, conferir duração/características, obter auxílio do Whisper se já houver modelo local instalado, revisar a transcrição e confirmar que a voz é própria ou autorizada. A cópia privada é convertida para WAV mono/24 kHz. O worker usa `create_voice_clone_prompt` e reutiliza os prompts oficiais em memória durante o job. Nada é enviado a serviços externos.

Excluir um perfil remove a configuração e sua cópia privada; preserva os áudios sintetizados. A mídia de referência originalmente importada fica marcada como privada. Pacotes excluem essa amostra por padrão, inclusive quando não está na timeline. Compartilhar exige a opção explícita **Incluir referências privadas de clonagem de voz**, disponível no exportador e no MCP (`includePrivateVoiceReferences=true`). A exclusão do perfil não apaga automaticamente o arquivo que o usuário importou no projeto.

VoiceDesign salva descrição e configurações. Isso permite novas tentativas e comparação; não representa uma identidade vocal garantida. Para identidade mais consistente, uma referência autorizada e Base constituem outro modo, que ainda precisa de homologação nesta entrega.

## Interface manual

O painel **Vozes IA** permite selecionar checkpoint, idioma, speaker ou perfil, escrever texto, pedir prévia, gerar narração, ouvir os WAVs, salvar perfil, favoritar, inserir no playhead e editar/regenerar uma frase. Os assets são salvos automaticamente e também aparecem na aba Mídia. Ações de alinhamento e medição reutilizam Whisper e AudioService.

Na janela Tauri empacotada, foram observados seleção e controles por checkpoint, histórico com controles de reprodução, prévia VoiceDesign real de 4,48 s, geração final com reaproveitamento dessa prévia, inserção no playhead e regeneração real para 7,52 s. A timeline passou a ter 11 clipes e a duração do clipe foi atualizada. Evidência: `.qa/tts/native-ui-validation.json`. Isso valida o fluxo manual; não representa aprovação auditiva da voz.

Não há normalização independente agressiva por frase. As fontes originais são WAV float de 24 kHz mono, com medição de pico, duração, amostras, último trecho e métricas de geração. Loudness e true peak são medidos pelo FFmpeg no serviço de áudio existente; falhas de medição são reportadas como desconhecidas, sem valores fictícios. O mixer/exportador existente aplica o perfil escolhido pelo projeto, conversão de canais/sample rate, ducking, fades e proteção contra clipping.

## Narração longa, timeline e Creative Engine

O roteiro é dividido por parágrafos/frases com `Intl.Segmenter`; frases maiores têm blocos de até cerca de 420 caracteres, cortados em espaços, sem dividir palavras. Cada segmento tem ID estável. Um erro ou cancelamento preserva os segmentos já prontos. `resume` verifica cache e continua; `regenerate` muda apenas os blocos pedidos. O limite de texto por job é 100.000 caracteres e há até 800 segmentos.

Os segmentos são montados em um asset contínuo sem substituir os originais, sem sobrepor sílabas e sem inventar timestamps por caractere. As pausas geradas são mantidas. Cliques, artefatos e continuidade subjetiva ainda exigem escuta; a entrega não certifica uma sessão humana de 15 minutos.

`insert` cria clipes de áudio comuns na faixa existente, com metadados `syntheticVoice`. É possível mover, cortar, aplicar fades/volume e vincular as decisões às cenas pelas operações normais. Regeneração de um clipe inteiro atualiza sua duração, desloca os segmentos posteriores da mesma narração, preserva os outros WAVs e remove somente as legendas dependentes. Cortes manuais, rampas ou faixas bloqueadas incompatíveis interrompem a substituição com erro específico, para evitar corromper a edição. Nesses casos, inserir uma nova versão explicitamente.

A mudança de bytes usa `mediaService.noteContentChange`, invalida caches acústicos/Whisper automáticos e marca a análise como stale. Correções manuais de transcrição não são apagadas silenciosamente. `align` mede timestamps reais pelo Faster-Whisper e alimenta a inteligência de mídia usada pelo Creative Engine. Não inicia download de Whisper; exige um modelo já instalado no gerenciador existente.

O Creative Engine conserva seu mecanismo atual de hashes, áudio, palavras e revisão. Composição sincronizada afetada passa a stale; a aprovação é explicitamente desmarcada e `renderEvidenceId` é invalidado, preservando os arquivos históricos e registrando o motivo. O fluxo é **reanalisar → resync → renderizar → revisar → refresh**. A evidência do Teste C registrou mudanças reais em mídia, palavras e layout de áudio; a limpeza do selo/evidência foi conferida adicionalmente em fixture de metadados. Não foi criada uma pipeline visual concorrente.

## Workflows e MCP

As três ferramentas usam `action`, schemas com validação e respostas de jobs/IDs. Ações mutáveis exigem scope `edit`; leitura não instala nem gera. A API não aceita executáveis ou caminhos de saída arbitrários para o worker. Metadados importados são validados novamente antes de executar geração.

| Ferramenta | Ações |
|---|---|
| `voice_models` | status/list, plan, install, setup-runtime, verify, unload, remove, remove-runtime, cancel-install |
| `voice_library` | list, save, delete, transcribe-reference |
| `voice_narration` | generate, preview, status/list, cancel, resume, regenerate, insert, align, analyze |

Exemplo, com modelos/runtime previamente instalados e autorizados:

```json
{"tool":"voice_narration","action":"generate","projectId":"...","modelId":"0.6B-CustomVoice","language":"Portuguese","speaker":"Ryan","text":"Hoje vamos construir um sistema de mineração no Roblox Studio.","seed":12345}
```

Consultar `status` até concluir; usar `insert` com `start` e a revisão esperada da timeline; então `align`. `status` pagina os segmentos com `offset`/`limit` (20 por padrão, máximo 50); `list` pagina resumos, para não devolver centenas de métricas/textos de uma narração longa de uma só vez. Diferentes narrações/perfis podem ser usados para personagens. Toda solicitação de download continua exigindo autorização explícita, inclusive por agentes.

O workflow existente `narrative-explainer` aceita `inputs.materialType="narration"` e `inputs.narration={text,modelId,...}` ou `inputs.narrationId`. A preparação usa o mesmo job TTS e o restante usa inspeção, transcrição, direção editorial, Creative Engine, mixagem, revisão e exportação existentes. Também continua aceitando mídia humana ou mista. A integração de entrada por roteiro foi implementada; a entrega não executou um novo filme autônomo completo até aprovação editorial.

## Medições locais

Windows 11 x64, RTX 3070 Ti 8 GB, Ryzen 5 5600X, 32 GB RAM, Python 3.12.3, torch/torchaudio 2.9.1+cu128, `qwen-tts` 0.1.1, BF16/SDPA. Sem quantização ou FlashAttention.

Mesma frase do exemplo acima; 0.6B usa Ryan, 1.7B usa VoiceDesign com descrição brasileira. São modos/vozes diferentes: esta medição não é um benchmark controlado de arquitetura ou qualidade.

| Medida | 0.6B CustomVoice | 1.7B VoiceDesign |
|---|---:|---:|
| Carregamento do checkpoint | 2,40 s | 3,19 s |
| Geração da frase | 29,33 s | 11,64 s |
| Áudio produzido | 4,72 s | 3,92 s |
| RTF medido | 6,21 | 2,97 |
| Pico VRAM alocada pelo PyTorch | 2.312.691.200 B | 4.309.347.328 B |
| Pico RAM do worker | 2.661.793.792 B | 4.684.627.968 B |
| Pico da forma de onda | 0,586 | 0,691 |
| Worker ao terminar o job | Encerrado | Encerrado |

A primeira execução inclui custos frios de kernels/importação; os tempos não sustentam uma afirmação geral de que 1.7B é mais rápido. VRAM alocada pelo PyTorch não inclui todo o consumo gráfico do desktop/driver. O 1.7B testado coube nesta condição real; isso não homologa os outros checkpoints, sequências muito longas, concorrência ou toda GPU de 8 GB. Não houve OOM nesses testes, e a recuperação de OOM não foi forçada artificialmente.

No corpus extra de português, com oito segmentos incluindo uma frase longa, foram produzidos 60,16 s no 0.6B e 48,24 s no 1.7B. Os maiores picos de VRAM alocada foram 2.762.048.000 B e 4.695.545.856 B, respectivamente. Os totais de job (156,70 s / 163,21 s) incluem cache de frases já geradas e não servem como benchmark comparável entre modelos. Todos os workers foram encerrados ao final.

Medição FFmpeg dos áudios originais: frase 0.6B -24,0 LUFS / -4,6 dBTP; frase 1.7B -20,1 LUFS / -3,2 dBTP; narração do Teste C -23,9 LUFS / -4,1 dBTP. Não houve clipping detectado nessas três medições. Os níveis originais diferem: ajustar o volume ao comparar a percepção das vozes. Não houve normalização por segmento para mascarar diferenças.

## Amostras e português brasileiro

Em `.qa/tts/`: `fast-pt-BR.wav`, `quality-pt-BR.wav`, `windows-pt-BR.wav` (Microsoft Daniel como referência básica), `fast-corpus-pt-BR.wav`, `quality-corpus-pt-BR.wav`, `windows-corpus-pt-BR.wav`, `portuguese-corpus.txt`, `segments-pt-BR.wav`, `segments-after-regeneration.wav`, `fast-export.mp4`, `segments-export.mp4` e `tts-segments.zip`. As cópias reunidas para escuta ficam em `dist/voice-studio-validation/`, com uma página HTML de comparação local.

O corpus dirigido usa as três frases pedidas e acrescenta pergunta, exclamação, pausas, números em dígitos e por extenso, siglas (VRAM, GPU, FPS), Qwen3-TTS, FFmpeg, Windows 11, YouTube, Roblox Studio, Phanes e termos como preview/render. A frase mais longa permanece em um único segmento sem corte interno. Esse corpus foi gerado realmente nos dois modelos e no TTS Windows. A avaliação auditiva sistemática continua pendente: ouvir para avaliar sotaque, naturalidade, pronúncia, estabilidade, identidade entre falas, respiração, pausas e últimas palavras. O suporte nominal a Portuguese e a transcrição automática não substituem essa avaliação.

## Distribuição e instalação limpa

O NSIS contém apenas o provider, seu worker/configurações e o produto anterior. Pesos, venv Qwen, PyTorch/CUDA e referências privadas ficam **completamente fora** do payload. O Python já embarcado para Whisper continua tendo sua função anterior. `.gitignore`, filtro de staging e `verify-tts-package.js` bloqueiam pesos e pacotes opcionais indevidos. O build executa essa verificação antes de compilar o NSIS.

O instalador final mede **358.942.988 bytes (342,31 MiB)**, SHA-256 `bcb56ae36f24d96b1547497e91470d5a8c5546128704cf459d35222207a35e6b`. O relatório `.qa/tts/desktop-validation.json` conferiu 18 hashes de fontes do payload instalado, 143 ferramentas MCP, startup Tauri em modo empacotado e o erro `TTS_MODEL_MISSING` sem downloads implícitos. Esse tamanho corresponde ao aplicativo existente com FFmpeg, Whisper e recursos, sem adicionar os gigabytes do Qwen.

A validação limpa usa o mesmo instalador com `/S /QA /D=<pasta descartável>`. `/QA` instala o payload real sem encerrar a instalação do usuário, alterar atalhos/registro ou instalar WebView2. A máquina de QA já possui WebView2. A UI Tauri foi aberta com workspace e diretório TTS vazios; mostrou modelos não instalados e continuou editável. Isso não é um teste de provisionamento de Windows sem WebView2 ou Python completo. Atualizações removem somente o runtime empacotado em `$INSTDIR`, preservando os componentes opcionais em LOCALAPPDATA.

A janela nativa é validada separadamente das verificações de JS e API. O desktop mantém o Win32 Job Object existente; fechamento normal cancela instalações/jobs e encerra o worker. EOF e monitoramento do processo pai também impedem o worker de permanecer após perda do backend. A saída de erro e as métricas ficam associadas ao job.

Cancelamento entre dois processos e retomada com inferência real foram exercitados em `.qa/tts/control-validation.json`. Perfis e empacotamento privado foram verificados com uma referência sintética de QA, em `.qa/tts/privacy/privacy-validation.json`: exclusão padrão, inclusão explícita e exclusão do perfil preservando a mídia do projeto. A remoção de runtime foi exercitada em um diretório descartável; os pesos e o runtime reais instalados foram preservados.

## Licenças e atualização

Fontes primárias: [QwenLM/Qwen3-TTS](https://github.com/QwenLM/Qwen3-TTS), [API oficial de inferência](https://github.com/QwenLM/Qwen3-TTS/blob/main/qwen_tts/inference/qwen3_tts_model.py), [dependências oficiais](https://github.com/QwenLM/Qwen3-TTS/blob/main/pyproject.toml), [modelos oficiais Qwen](https://huggingface.co/Qwen), [PyTorch](https://pytorch.org/get-started/previous-versions/), [Python 3.12](https://www.python.org/downloads/release/python-31210/).

O aviso Apache-2.0 do upstream está em `src/assets/tts/LICENSE-QWEN3-TTS.txt`. qwen-tts/Transformers/Accelerate/Gradio declaram Apache-2.0; PyTorch declara BSD-3-Clause. O LICENSE efetivo do wheel torchaudio 2.9.1+cu128 foi inspecionado e declara BSD-2-Clause, embora seu campo de metadados de licença esteja vazio. NumPy/LLVM e dependências têm avisos adicionais; SoundFile inclui libsndfile, e wheels CUDA incluem termos NVIDIA. O recibo local inventaria as versões e declarações transitivas; os avisos dos wheels são preservados no ambiente externo. Esta entrega não incorpora esses binários no NSIS nem concede uma autorização geral para redistribuí-los.

Para atualizar: consultar as fontes oficiais, revisar licença/model card da nova revisão, atualizar o lock de arquivos e hashes, revisar pins/constraints do runtime e repetir os três testes pequenos e a validação do payload. Não trocar revisões ou instalar forks silenciosamente. Instalar a nova revisão em pasta separada, verificar hashes e manter os áudios/fontes anteriores. Só depois remover componentes antigos mediante escolha do usuário. Tokens Hugging Face não são necessários para estes checkpoints públicos e não são salvos no repositório.
