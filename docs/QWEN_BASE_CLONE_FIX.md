# Qwen Base: contratos, identidade e validação real de clonagem

Correção de 15/11/2026, sem computer use. Artefatos finais: `dist/qwen-base-clone-validation/`. O `delivery.json` contém tamanho/hash do instalador desta correção.

## Diagnóstico do caso “Minha voz”

Foram encontrados dois jobs concluídos no projeto do usuário: `tts-68b0a2ccfef3` e `tts-1fa51d4c31fb`. Ambos registravam `1.7B-Base`, revisão `fd4b254389122332181a7c3db7f27e918eec64e3`, perfil `voice-6ce9ecc7f2d5`, referência com hash correspondente e `cached=false`. Ambos também continham o campo herdado `speaker=Ryan`.

O worker instalado tinha o mesmo SHA-256 do código inicial auditado (`ef1843846a3d2c764f9505f4c7641c287706682125ebf2040608e1fd17563f86`). Nesse código, o caminho Base chamava `create_voice_clone_prompt(ref_audio=referência, ref_text=transcrição, x_vector_only_mode=False)` e `generate_voice_clone`. O argumento `speaker` era usado exclusivamente na outra ramificação, CustomVoice. Assim, o código e os registros históricos apontavam para ICL, apesar do rótulo Ryan. **Eles não continham recibo de execução do SDK**, portanto não foram promovidos retrospectivamente a execuções comprovadas.

Não se concluiu que o resultado estranho fosse apenas visual. Foram auditados referência, transcrição, cache, código instalado, WAVs antigos e novas inferências reais. Whisper local reconheceu as palavras esperadas dos dois WAVs antigos. Esse resultado informa conteúdo lexical; não informa identidade, sotaque, timbre ou naturalidade.

## Contratos por checkpoint

| Tipo | Entrada vocal | SDK | Identificação da geração comprovada |
|---|---|---|---|
| CustomVoice | Speaker oficial | `generate_custom_voice` | Speaker efetivo |
| Base/Clone | Perfil autorizado, referência íntegra e modo explícito | `generate_voice_clone` | Nome do perfil + ICL/x-vector |
| VoiceDesign | Descrição vocal, com ou sem perfil | `generate_voice_design` | Nome do perfil ou descrição correspondente |

Core, provider e worker rejeitam misturas incompatíveis. Base/VoiceDesign não recebem speaker CustomVoice. Tipo desconhecido não entra em uma ramificação genérica de clonagem. O worker verifica o tipo efetivo do checkpoint (`base`, `custom_voice`, `voice_design`) e o diretório da revisão selecionada. Não existe substituição por Ryan nem por outro checkpoint.

O perfil antigo foi preservado, inclusive seu JSON. O catálogo omite o campo inerte `speaker` de perfis não CustomVoice na representação pública. Os registros antigos permanecem no disco e seu campo legado não é usado como origem vocal no histórico. Uma solicitação nova que tente enviar `speaker=Ryan` com Base recebe `TTS_MODE_CONFLICT`.

Referências já existentes não são sobrescritas por `save`. Alterar gravação/transcrição exige criar outro perfil; mudar o modo da geração não regrava a referência. Salvar um perfil pela UI seleciona automaticamente o ID retornado.

## ICL e x-vector

Os dois caminhos usam as APIs oficiais do [Qwen3-TTS](https://github.com/QwenLM/Qwen3-TTS/blob/main/qwen_tts/inference/qwen3_tts_model.py):

- **ICL:** áudio + transcrição exata. O prompt contém embedding, códigos de fala e texto de referência. Ausência de transcrição, hash divergente ou incompatibilidade grosseira de tamanho/duração geram erro antes da inferência.
- **X-vector:** apenas embedding vocal. A transcrição não é enviada ao SDK e os códigos de fala não entram no prompt. A interface explica a diferença e não promete fidelidade perceptiva equivalente.

ICL é a opção inicial quando há transcrição no perfil. Um modo ICL explicitamente selecionado nunca é trocado silenciosamente por x-vector. A seleção está visível no formulário, histórico e recibo.

A referência canônica é validada antes de consultar o cache, mesmo em cache hit: hash, WAV completo PCM16, mono 24 kHz, duração de 2–60 s, sinal não silencioso, amplitude e clipping. As estatísticas retornadas são numéricas. A checagem de caracteres/duração detecta inconsistências evidentes e não certifica correspondência palavra a palavra.

O worker relê os bytes, verifica SHA-256 e decodifica esses mesmos bytes em memória. É essa matriz de áudio que entra na criação do prompt oficial. O prompt é conferido quanto a `icl_mode`, `x_vector_only_mode`, códigos de referência e embedding finito. Seu cache em memória inclui modelo, revisão, perfil, referência, modo e hash da transcrição. Não há prompt pickle nem alteração de pesos.

Para a referência existente: 23,1467 s, 24 kHz, mono, pico 0,17245, RMS 0,03053, clipping zero. A transcrição salva tem 414 caracteres e 59 palavras. A conferência independente com Whisper local reconheceu 60 palavras, diferença normalizada de uma palavra (1,69%). Não se regravou áudio nem se corrigiu automaticamente o texto. A revisão exata continua sendo importante no uso de ICL.

## Identidade e rastreabilidade

O contrato novo grava recibo por segmento com checkpoint/revisão, tipo real do modelo, método SDK, perfil/nome, hash da referência, hash da transcrição usada, flags efetivas do prompt, contagem de amostras/embedding, seed, sampling, job, segmento e identificador da versão de geração.

O backend confere o recibo contra o pedido, incluindo texto-alvo por hash, perfil, modo, seed e sampling. A identidade só fica verificada quando todos os segmentos da geração concluída têm recibos compatíveis e vínculo com o job/versão atuais. Os assets e clipes recebem os metadados correspondentes. VoiceDesign sem perfil exibe sua descrição, nunca Ryan como origem.

O cache de WAV usa a configuração do contrato novo, incluindo perfil, revisão, modo e hashes. Cache legado sem recibo não homologa uma execução nova. Ao reutilizar um resultado comprovado, o recibo mantém o job de origem; `usage` identifica o job/segmento/versão que o reutilizou. O histórico informa a reutilização e permite abrir os parâmetros efetivos do worker.

O catálogo também separa favoritos/avaliações por ICL e x-vector, incluindo perfis legados. A seleção de modo atualiza esse contexto e o cartão informa o modo avaliado; favoritar ICL não favorece x-vector automaticamente.

Transcrição privada completa não entra no config persistido das novas narrações, recibos ou diagnósticos. Ela permanece na biblioteca local e é lida somente para o pedido ICL. Exceções e saídas da biblioteca durante clonagem são tratadas sem registrar o conteúdo privado. Diagnósticos registram hashes, medidas, tipos de exceção e posições de código, sem áudio, embedding ou transcrição.

## Resultado real na RTX 3070 Ti

Mesmo perfil existente e mesma frase inédita, seed 151126, 1.7B Base oficial já instalado, BF16/SDPA:

| Modo | WAV | Geração | Pico | Pico VRAM PyTorch | Evidência |
|---|---:|---:|---:|---:|---|
| ICL | 5,84 s | 16,958 s | 0,14258 | 4.985.928.192 bytes | Base, referência lida, transcrição usada, códigos presentes |
| X-vector | 7,28 s | 22,367 s | 0,16309 | 4.562.374.656 bytes | Base, referência lida, transcrição ignorada, códigos ausentes |

Ambos produziram WAVs mono 24 kHz finitos e sem clipping. Os recibos confirmaram `generate_voice_clone`, 555.520 amostras da referência, embedding de 2.048 elementos, perfil/hash corretos e `fallbackUsed=false`. Uma repetição ICL foi atendida por cache comprovado, com vínculo separado para o novo job.

Whisper local reconheceu as 15 palavras esperadas em ambos os WAVs novos, sem diferença normalizada. Isso é uma checagem lexical, **não é nota de semelhança vocal**. Nenhuma avaliação pessoal foi inventada ou salva automaticamente.

Os hashes do perfil, sua cópia de referência e a gravação importada original permaneceram iguais. Nenhum checkpoint novo foi baixado. Foram criados apenas projetos de QA e WAVs sintéticos para esta validação; a voz padrão global não foi alterada.

## Interface e validação

- Formulário com modo ICL/x-vector e explicações; contratos sem speaker indevido.
- Envio de prévia/narração sinaliza submissão imediatamente. Jobs existentes persistem carregamento, referência, prompt, geração, conclusão ou erro; contagens mostram segmentos realmente prontos. Há cancelamento pelo mesmo job.
- A instalação mostra bytes contados; a UI calcula a porcentagem desses bytes. Quando não há contagem confiável, mostra a etapa, sem inventar percentual de geração ou runtime.
- Instalações concluídas mostram confirmação de conclusão, mesmo quando um recibo antigo guardou contadores parciais. Instalações novas consolidam os bytes totais somente após a verificação integral do checkpoint.
- Voltar à aba consulta o mesmo job, preservando seleção/progresso.
- Histórico distingue parâmetros comprovados de gerações legadas sem recibo. Perfil salvo continua sendo configuração, não certificação de clonagem.

`verify-clone-contract.js` testou combinações inválidas, referência alterada, transcrição ausente, isolamento de cache, preservação do perfil e histórico legado sem reclassificação, usando fixtures sintéticas.

`verify-qwen-base-clone.js` executou as duas inferências reais e a repetição em cache. `audit-private-clone-reference.py` e `audit-clone-output-content.py` fizeram verificações locais sem emitir transcrições.

`verify-clone-ui.js` utilizou Chrome headless/Puppeteer, módulo real do editor e REST/dispatcher MCP. O pedido real chegou a Base com perfil/modo corretos, sem speaker, reutilizou WAV comprovado e exibiu “Minha voz · ICL”. Também testou seleção automática de perfil sintético criado/removido pelo próprio teste, submissão/conclusão, mudança de aba e renderização de progresso. A prova visual de download usou contadores em fixture, sem iniciar download. O runtime exibiu etapa sem um percentual fictício. Não houve computer use nem automação da janela Tauri.

As regressões de avaliações, limpeza segura, reabertura de pacote e privacidade passaram; `npm run check` validou os 17 módulos ES. O instalador final foi verificado em destino vazio com Qwen ausente, sem download implícito, e com comparação de hashes do código empacotado. Consulte os JSONs da entrega para a evidência exata.

## Limites e uso

**Homologação técnica:** Base ICL e x-vector, com esta referência e este hardware, foram executados e validados sem fallback. **Fidelidade perceptiva:** depende da escuta do usuário. As medições não distinguem automaticamente sotaque, timbre ou naturalidade e não autorizam afirmar que toda clonagem futura terá boa semelhança.

O defeito comprovado da implementação era a herança/identificação indevida de speaker e a ausência de contratos/recibos suficientemente explícitos; também faltavam escolha x-vector e feedback de seleção/andamento. A referência apresentou integridade e boa correspondência lexical. Não foi demonstrado um defeito perceptivo específico do modelo nem uma falha de identidade no WAV antigo. A comparação local permite avaliar essas questões separadamente, sem atribuir culpa ao modelo ou à gravação por suposição.

Pesos e ambiente Qwen/PyTorch seguem fora do Git/NSIS. A sessão instalada aberta foi preservada; o aplicativo principal não foi substituído automaticamente. Use o novo instalador para carregar a correção nessa instalação. Não houve serviço pago, fine-tuning, novo provider, vídeo, branch, worktree, commit ou push.
