# Voice Studio: descoberta PT-BR e gerenciamento de áudio

> Correção posterior de Base/identidade vocal e instalador mais recente: [QWEN_BASE_CLONE_FIX.md](../historico/QWEN_BASE_CLONE_FIX.md), com evidências em `dist/qwen-base-clone-validation/`.

Implementação de 15/11/2026. Complementa `QWEN3_TTS_INTEGRATION.md`; preserva o provider oficial, os cinco checkpoints fixados, os assets canônicos, Whisper, timeline, Creative Engine e as três ferramentas MCP existentes.

## Catálogo e avaliações

Metadados consultados na [documentação oficial Qwen3-TTS](https://github.com/QwenLM/Qwen3-TTS#custom-voice): Vivian, Serena e Uncle_Fu têm chinês como idioma nativo; Dylan usa dialeto de Pequim; Eric usa dialeto de Sichuan e é descrito como voz de Chengdu; Ryan e Aiden são de inglês (Aiden americano); Ono_Anna é japonês; Sohee é coreano. Todos são compatíveis com português. Nenhum é anunciado pelo Phanes como nativo PT-BR. Compatibilidade não estabelece naturalidade nem sotaque brasileiro.

O editor oferece Português brasileiro (`locale=pt-BR`); o SDK continua recebendo `language=Portuguese`. Outros idiomas/variantes possuem identidades distintas. O seletor exibe idioma nativo, compatibilidade, naturalidade pessoal, sotaque observado, estado de avaliação, fonte, revisão e data. Perfis distinguem speaker oficial, voz descrita e referência de clonagem autorizada.

As seis notas opcionais de 1 a 5 são naturalidade, pronúncia, sotaque brasileiro, expressividade, consistência e adequação para narração. Há observações, favorito e aprovação pessoal explícita. A avaliação exige uma amostra concluída com hash íntegro e confirmação de escuta; o sistema não atribui notas automaticamente. MCP informa `source=personal`, data e hash da amostra. A confirmação de escuta é uma declaração do avaliador, não uma certificação automática.

Chave: checkpoint + revisão + speaker/perfil + idioma/locale; inclui descrição/referência e, para VoiceDesign, seed e sampling. Ryan 0.6B e Ryan 1.7B são independentes. As preferências ficam em `optional/qwen3-tts/voices/library/catalog.json`, junto à biblioteca existente, com gravação atômica, backup e exclusão mútua. Não há outro banco de vozes. Atualizar o app ou remover runtime/modelo não apaga essas preferências.

A ordem contextual explicita seu critério: aprovação pessoal ou naturalidade e narração ≥4/5; em seguida perfis aprovados; depois alternativas compatíveis. Não há nota agregada inferida. Favoritos desempatem dentro dos grupos. Todas as vozes continuam acessíveis. Geração automatizada sem speaker explícito usa uma opção positivamente avaliada quando existente e recusa selecionar implicitamente a voz padrão se esta tiver naturalidade ou adequação ≤2/5. A escolha manual permanece possível e recebe aviso de avaliação baixa.

## Prévias e comparação

A frase de prévia é configurável e persistente, com limite de 420 caracteres. `preview` sem `text` usa essa frase; texto explícito permite comparar outra frase. O roteiro da narração permanece separado. A mesma configuração, texto e seed reutilizam o cache verificado por hash.

Selecione de duas a seis gerações no histórico para comparar. O serviço de áudio existente mede LUFS e retorna atenuações para igualar a mais silenciosa: `gain=10^((alvo−LUFS)/20)`, sempre ≤1. O editor aplica `HTMLMediaElement.volume` apenas à reprodução e pausa os outros players. Não regrava nem normaliza os WAVs. A interface avisa se os textos diferem. A análise é reutilizada somente quando seu hash de origem corresponde ao WAV atual.

VoiceDesign oferece seis descrições iniciais editáveis: YouTube, documentário, tutorial, conversacional, energético e calmo. São instruções para o modelo instalado; não são novos modelos nem garantias de sotaque/identidade.

## Uso e limpeza

`voice-audio-management` consulta os diretórios de projetos registrados na biblioteca compartilhada, o diretório configurado, o workspace atual e o workspace padrão do app. Inspeciona projetos salvos, registros de narração, segmentos/versões, timelines, revisões, snapshots, composições, backups e cópias de restauração. Um local registrado indisponível ou metadados ilegíveis bloqueiam a limpeza. O escopo de locais verificados e os impedimentos aparecem no resultado. Não se trata de uma varredura de todos os discos ou pastas arbitrárias do computador.

Somente assets identificados por registros canônicos de narração ou pelo índice `syntheticVoice.provider=qwen3-tts` são elegíveis. O nome `tts-...` sozinho não autoriza remoção. Originais importados, referências de clonagem, pesos, blobs de modelos e Python/PyTorch não são alvos. Links simbólicos/junctions são recusados. Hardlinks usam identidade de arquivo e contagem de links para estimar quando a última referência física será removida.

| Operação | Efeito | Desfazer |
|---|---|---|
| Ocultar do histórico | Marca metadados; preserva WAVs e uso | Mostrar ocultos → restaurar histórico |
| Remover do projeto | Move geração completa sem uso para recuperação local; retira o índice e histórico ativo | Restaurar geração e áudios |
| Excluir permanentemente | Apaga os arquivos/registro elegíveis após plano e confirmação | Não; cache ainda preservado pode permitir gerar outra vez |
| Limpar cache | Apaga apenas cópias com procedência registrada e sem dependências | Regenerar com modelo disponível |

A biblioteca lista prévias, narrações finais, segmentos, versões e cache; informa bytes, duração, data, modelo/perfil e referências. Há seleção individual/em lote, ordenação por data/tamanho, filtro de prévias por modelo/perfil ou idade e limpeza de prévias sem uso. Para excluir uma geração segmentada, selecione a geração completa: um segmento/versão necessário para narração preservada é protegido. Se uma parte da geração estiver em uso externo, o conjunto é preservado.

Jobs ativos ou retomáveis são protegidos. Para um job falho/interrompido/cancelado, **Marcar job como descartável** exige confirmação e encerra essa proteção; não apaga arquivos. Depois, um novo plano pode permitir excluir a geração e limpar temporários. Arquivos `.tmp.wav` novos têm recibo de procedência e continuam protegidos enquanto o job correspondente for preservado. Caches anteriores sem procedência demonstrável aparecem como protegidos, em vez de serem apagados por suposição. Versões antigas sem prova canônica de propriedade também são preservadas.

`cleanup-plan` faz dry-run e calcula consequências, impedimentos e bytes. `cleanup` exige escopo `edit`, `confirm=true` e o token do plano. O serviço reconstrói referências/estatísticas e recusa token desatualizado. A operação adquire a mesma exclusão de recursos usada por TTS/render, prepara os arquivos antes de removê-los e reverte a preparação se um arquivo não puder ser movido. Erros de remoção são relatados individualmente; áudios preservados continuam no índice. Não execute mudanças concorrentes de referências durante a confirmação de limpeza em outro processo.

O espaço mostra modelos únicos, runtime, áudios finais/segmentos/versões, prévias, cache removível e recuperação. `logicalUnlinkedBytes` mede bytes removidos dos caminhos; `physicalRecoveredBytes` representa bytes de arquivos cujos últimos hardlinks foram removidos, **não** blocos livres medidos. `observedVolumeFreeDeltaBytes` mede a variação de espaço livre do volume, quando disponível, e pode conter atividade externa. Remoção reversível informa recuperação física zero.

## API compartilhada

Sem ferramentas adicionais: `voice_library` acrescenta `catalog`, `evaluate`, `favorite`, `settings`; `voice_narration` acrescenta `compare`, `assets`, `cleanup-plan`, `cleanup`, `hide`, `unhide`, `restore`, `discard`. O editor usa `/api/voice` → dispatcher MCP → os mesmos serviços e schemas. Consulta do catálogo/uso/plano exige leitura; alterações e exclusão exigem edição. Downloads continuam opcionais e separados; limpeza de áudio não remove componentes.

## Evidências e limites

- `npm run check`: sintaxe e 17 módulos ES do editor.
- `scripts/verify/verify-voice-quality.js`: fixtures sintéticas em workspace descartável; metadados, identidades por modelo/idioma/descrição, persistência em novo processo, favoritos, autorização, ocultar/restaurar, remoção reversível, exclusão individual/por idade/em lote, hardlinks, originais importados, referências em outro projeto/composição/revisão/snapshot, cache compartilhado/temporário, proteção e descarte explícito de job, plano desatualizado e reabertura de pacote portátil após limpeza.
- No lote medido: 1.812.848 bytes lógicos removidos, 1.359.636 bytes de arquivos com último link removido; um original importado hardlinkado permaneceu íntegro. A variação observada do volume está no JSON de cada execução.
- Comparação real: checkpoint **já instalado 0.6B CustomVoice**, Ryan e Aiden, mesmo texto/seed. Ryan: 4,64 s, −22,0 LUFS, reprodução 0,676083; Aiden: 5,36 s, −25,4 LUFS, reprodução 1,0. Uma repetição de Ryan foi atendida por cache. Hashes originais antes/depois idênticos. Nenhuma nota pessoal foi criada no armazenamento real.
- `scripts/verify/verify-voice-quality-ui.js`: Chrome headless/Puppeteer, módulo real do editor, CSS, REST e MCP. Exercita seletores, starter editável, comparação, seis notas, favorito, ocultar/restaurar, plano, confirmação de exclusão real de fixture e armazenamento; sem erros JavaScript. **Sem computer use e sem teste da janela Tauri nesta etapa.**
- Notas de QA são fixtures identificadas e isoladas; não representam escuta humana ou avaliação de naturalidade. A qualidade subjetiva e o sotaque das duas vozes reais ficam pendentes da avaliação do usuário.
- Nenhum checkpoint adicional foi baixado, nenhum vídeo foi gerado, nenhum peso foi alterado. Sem fine-tuning, serviço pago, branch, worktree, commit ou push.

Artefatos em `dist/voice-quality-validation/`. O relatório `delivery.json` registra o tamanho/hash do instalador final e a verificação de instalação limpa, sem modelos/runtime opcionais. A sessão existente do usuário foi preservada: o empacotamento utilizou uma pasta isolada e não substituiu o app principal instalado.
