# Entrega — Open Creative Engine, 14/11/2026

Foi implementada e demonstrada uma camada aberta de composição integrada ao editor existente. O agente externo desta sessão (Codex) analisou material real, decidiu a montagem, criou uma cena Three.js original, dirigiu componentes Herk/HyperFrames pelo MCP, revisou imagens codificadas, corrigiu problemas e exportou um vídeo com projeto editável. Isso demonstra o fluxo funcional. **O aceite editorial profissional completo continua pendente**: a fonte disponível já era um vídeo montado, não uma sessão bruta com retomadas, e não houve referência independente nem escuta humana integral.

## Entregáveis

Na pasta `dist/creative-engine-demo/`:

- `Recursos-naturais.mp4`: export final de 70,083 s, 1280×720, 24 fps, H.264 NVENC + AAC estéreo 48 kHz. Revisão canônica `revision-6`, job `job-e4e9800604cf`.
- `Recursos-naturais-projeto.zip`: projeto completo, 53 clips, três composições, mídias e fontes. Exportou sem mídias ausentes (35 arquivos; tamanho exato no manifest.json da entrega). Importar como novo projeto pelo gerenciador de projetos do Creative Studio.
- `Recursos-naturais.otio`: export opcional da revisão final; interoperabilidade de mídia/intervalos/lanes/gaps/speed, com metadados e avisos para recursos que outros editores não entendem. O ZIP nativo é a entrega de editabilidade integral.
- `frames.png`: seis frames decodificados do MP4 final, incluindo card, cena 3D e lower third.
- `evidence/`: chamadas MCP reais, revisões, plano, proveniência, medições de paridade/áudio, verificações técnicas e preservação do original. Caminhos absolutos nos logs registram a máquina da demonstração; não são dependências necessárias para abrir o ZIP.

Instalador atualizado: `dist/Creative Studio Setup.exe`. O supervisor de recursos acompanha o desktop/MCP. Nenhuma gravação do usuário ou ambiente OTIO de QA foi incorporado ao instalador.

Conferência final: 20 hashes do manifesto do runtime foram verificados e os fontes atuais conferem com os arquivos empacotados. Instalador: 347.119.515 bytes, SHA-256 `6a94f45a6c8f5e681d2ea8531053476553428c598954933f4f1a3233e334e55a`. Também foi renderizado um frame aos 20 s de uma cópia isolada da timeline antiga de 52 clips/139,993 s; o conteúdo anterior foi preservado, incluindo suas legendas existentes. Isso verifica compatibilidade técnica nesse ponto, sem afirmar revisão integral do projeto antigo.

## Reutilização externa

Os dez repositórios da solicitação foram inspecionados em commits fixos, incluindo implementações reais. O inventário `CREATIVE_REUSE_INVENTORY.json` lista arquivos examinados, licença, dependências, resultado e motivo das exclusões.

| Origem | Resultado funcional |
|---|---|
| Herk Edit Kit | 406 registros, HTML elegível, slots/estilos/timing/proveniência e 15 documentos de workflow; refinamento das heurísticas PT-BR de retomadas; ledger de uso e revisão |
| HyperFrames | 457 registros, fontes elegíveis, contratos de GSAP/hf-seek adaptados ao isolamento; templates inseridos na timeline existente |
| motion3js | Conceitos técnicos estudados; nenhuma cópia por falta de licença geral. Cena original criada com Three.js público |
| MakeMyClip | Comparação de edição por transcrição, logs e exportadores; preservada a arquitetura canônica existente em vez de copiar outro editor |
| WhisperX | Alinhamento/diarização avaliados; não instalados. Faster-Whisper e seus timestamps permanecem |
| Auto-Editor | Implementação atual Nim examinada; medições FFmpeg já existentes preservadas, sem runtime duplicado |
| Motion Canvas | Geradores/cenas examinados; sem instalação TSX/Vite. Composições browser compiladas precisam de adaptação explícita ao contrato |
| SAM 2 | Tracking/offload avaliados; Torch/checkpoints não instalados nem anunciados disponíveis |
| OpenTimelineIO | Bridge opcional com API oficial; escrita e leitura real com versão 0.18.1 em ambiente de QA separado |
| Remotion | Código/licença examinados; runtime não distribuído devido às condições específicas para derivados/automação |

São 863 registros, dos quais 743 compatíveis após adaptação, 108 pendentes de dependências/assets e 12 bloqueados por licença/marca. Não são 863 cenas prontas. A promoção ocorre por variante no projeto após render e revisão. As duas variantes upstream usadas no filme e a composição original foram renderizadas, inspecionadas e aprovadas. A composição modular teve amostras determinísticas verificadas; não recebeu homologação de um filme complexo completo.

GSAP 3.15.1, Three.js 0.187.0, puppeteer-core 25.17.0, parse5 8.1.1 e Ajv 8.20.0 são locais e fixos. GSAP tem licença própria, não MIT. Fontes OFL e avisos MIT/Apache/permissão de pipeline acompanham o runtime. Não foram copiados assets AIS, mídias demonstrativas ou marcas excluídas. `THIRD_PARTY_NOTICES.md` detalha os direitos e alterações.

## Criação e integração

Os modos biblioteca, camadas e código livre usam `creative-composition/1`. Fonte, parâmetros, schema limitado, assets, seed, duração, FPS, hash, histórico, revisão e proveniência persistem. HTML/JS/GSAP/Canvas/Three.js pode criar cenas originais. Código arbitrário oferece fonte/parâmetros; objetos individuais só têm controles quando representados em camadas estruturadas.

O resultado transparente WebM é um asset da timeline canônica. O compositor Canvas e FFmpeg/NVENC existentes fazem preview e export, preservando a versão explicitamente vinculada; uma atualização não troca silenciosamente clips já editados. Há revisão/hash esperado, refresh explícito, bloqueios manuais, jobs/cancelamento, cache por conteúdo e render parcial.

Sete grupos MCP foram adicionados (catálogo, composição, assets, referências, preferências, revisão e OTIO), totalizando 133 ferramentas anunciadas com os recursos anteriores. Permissões são verificadas por ação. O painel Creative manual usa os mesmos serviços. O guia `OPEN_CREATIVE_ENGINE.md` documenta contrato, limites, API, uso e distribuição.

Assets locais têm hash/licença/proveniência e seleção justificada. Pexels (chave necessária) e Openverse têm busca opcional por consulta, sujeita à disponibilidade da API, sem upload/download automático. Não houve homologação com credenciais reais de Pexels; Openverse não tem disponibilidade contínua garantida. Pixabay/Freesound/Wikimedia foram avaliados, sem conector ativo. Pedidos de geração persistem autorização e orçamento para um provedor externo; não constituem geração implementada ou chamada paga. O básico funciona offline.

Referências separam eventos medidos, frames, observações do agente com timestamps e direção original. Foi feito um ensaio técnico sobre a própria fonte para testar extração/persistência; **não equivale à segunda avaliação com referência independente**. Preferências têm proposta, ativação explícita, histórico e desfazer; não modificam projetos sozinhas.

## Demonstração editorial real

O usuário informou que não tinha gravações novas e indicou um projeto antigo. Foi localizado `proj-youtube-doc`, com `Meu_Video12.mp4` de aproximadamente 140 s, fala em português, música, stock e legendas já gravadas na imagem. A transcrição local existente foi reutilizada; as mídias foram copiadas para um workspace de aceite isolado. O original não foi editado.

Briefing adotado: vídeo explicativo curto sobre recursos naturais, com gancho sobre esgotamento, distinção renovável/não renovável, práticas de reciclagem/energia/consumo e encerramento. Sem alegações numéricas inventadas, zooms em excesso ou música extra sobre uma fonte já mixada.

Decisões do agente: oito trechos de fala; gancho com motosserra de B-roll real da própria fonte; card de duas categorias; comparação 3D entre ciclos de reposição e reservas finitas; lower third na fala sobre reciclagem; 39 legendas sincronizadas; dois efeitos sintetizados locais discretos. A cena 3D é ilustrativa, sem escala quantitativa ou dados fabricados. A proveniência do vídeo local autoriza o uso nesta demonstração solicitada; direitos comerciais dos stocks já presentes não foram auditados e não são transferidos pela entrega.

O heurístico identificou falsamente uma retomada entre explicações de renováveis e não renováveis. O agente manteve ambas. O Core passou a marcar retomadas/false starts como sugestões que exigem decisão explícita e sinaliza contraste/negação. Similaridade textual não representa compreensão semântica.

Registros de correção preservados:

1. Uma legenda cobria o rodapé do card Herk. Só três clips de legenda foram movidos para o alto e o intervalo foi rerenderizado.
2. A inspeção posterior do MP4 revelou que o exportador perdia `mediaName` das composições ao tentar renderizá-las novamente. A revisão inicial confirmou a posição, mas falhou em comprovar o asset codificado. Esse erro de verificação foi reconhecido, o export foi rejeitado, o vínculo foi corrigido e a presença de card/3D/alpha foi conferida em frames decodificados. Não se apresenta o primeiro export como sucesso.
3. Ajustou-se a margem superior das três legendas; depois foram corrigidos `assentáveis` → `sustentáveis`, `reduzindo -se` → `reduzindo-se` e `Ajude -nos` → `Ajude-nos`, com retiming de palavras. Os trechos corrigidos foram rerenderizados e inspecionados. Três ciclos de revisão registrados; sem loops ilimitados.

O fluxo também revelou uma exceção antiga em edição somente de cor (`effects.length` sem effects) e uma direção `colorGrade:false` descartada na normalização. Ambos foram corrigidos com verificação focada. O decodificador de composições VP9 agora usa libvpx para preservar alpha; proxy MP4 não substitui esse WebM. Mídia de composição ausente gera erro, sem desaparecer silenciosamente do filme.

## Evidência, performance e limites

O export final válido tem 1682 frames, 34.330.653 bytes e levou 38,1 s nesta máquina com NVENC. QA: áudio presente, −14,1 LUFS integrado, pico verdadeiro −1,5 dBFS, nenhum intervalo preto ou silêncio detectado. Isso não comprova agradabilidade sonora, ausência de todo congelamento ou naturalidade de todos os cortes. Foram inspecionados frames da fonte, composições, cortes e MP4s; não houve escuta humana integral.

A comparação PNG canônico vs MP4 final nos tempos 6, 12 e 37 s mediu erro médio RGB absoluto de aproximadamente 1,97, 1,10 e 1,52 em escala 0–255, coerente com compressão H.264. A inspeção visual confirmou os três gráficos, inclusive o lower third com fundo transparente sobre footage. Isso é amostragem em três instantes, não uma prova pixel a pixel de todo o filme. O render isolado exige hashes exatos nos tempos amostrados em ordem invertida.

Renders originais medidos: Three.js 7,5 s/180 frames em 36,6 s; Herk 6 s/144 frames em 42,0 s; HyperFrames 4,8 s/116 frames em 30,1 s. São medições desta máquina, não benchmark universal. O teste simples do runtime empacotado renderizou 12 frames em 4,9 s.

Verificações concluídas:

- Dez checks focados: catálogo/proveniência, scopes/schema/caminhos, render real/cache/revisão, MP4 com composição/alpha, negação de rede/acesso nativo/origem pai/storage, término de loop infinito, conflitos de versão, preferências/desfazer e edição somente de cor/direção sem grade.
- Regressão de portabilidade 9/9: projetos, duplicação, full/lightweight ZIP, integridade, traversal/payload executável, relink por hash, snapshots/recuperação, limpeza segura, MCP e REST. O teste passou a respeitar o novo gate explícito de render/revisão.
- Sintaxe CJS e 15 módulos ES do editor. Auditoria npm sem vulnerabilidades reportadas na execução desta entrega.
- MCP via executável nativo empacotado com PATH só de Windows; capacidades disponíveis, 133 ferramentas e render isolado determinístico real. Python/Faster-Whisper/canvas do runtime passaram nas probes de staging.
- Smoke test do desktop empacotado: backend pronto em cerca de dois segundos e encerramento gracioso, com logs isolados.
- Interface web local: abertura de projeto, timeline, Creative/catálogo e controles do projeto; sem exceção JavaScript capturada, com um 404 de recurso registrado.

**O controle por Computer Use da janela nativa foi negado** (`Computer Use was not approved to use creative-studio`). Não foi contornado nem repetido por outro mecanismo de UI. Portanto cliques/navegação reais no WebView2 e instalação interativa do novo NSIS não foram homologados nesta sessão. Smoke/startup e browser não são essa homologação.

## Segurança e preservação

Na conferência final foi reforçado o vínculo entre aprovação e WebM exato (nome/hash/evidência), inclusive troca de resolução e restauração do cache. A variante diferente fica bloqueada até ser revisada, e mídia adulterada é rejeitada. As três aprovações da demonstração foram vinculadas novamente aos arquivos já inspecionados, sem alterar a timeline/export. A reimportação real do ZIP preservou 53 clips, três composições e nove mídias sem ausência; o frame 3D aos 12 s teve SHA-256 idêntico ao frame canônico da origem.

Código do agente roda apenas em Chromium com sandbox habilitado, origem opaca, CSP restritiva e arquivos/dependências locais declarados. Worker fixo separado, perfil efêmero, sem Node/Tauri/IPC, rede geral ou segredos. O supervisor Windows aplica CPU/memória/processos/prazo e kill-on-close. Regex/parser não são apresentados como sandbox. O sistema bloqueia execução se os requisitos faltarem; Three.js usa render software dentro do orçamento. Esses testes cobrem os escapes exercitados, não uma auditoria externa formal do Chromium/OS.

O hash do `timeline.json` do projeto antigo foi comparado ao baseline e a gravação original foi mantida. O relatório de preservação acompanha as evidências. Alterações pré-existentes de Project Manager/portabilidade e correção da tela preta foram preservadas. Nenhuma branch, worktree, commit, push ou PR foi criada. Nenhuma gravação foi enviada a provedores de geração/bancos de mídia nem crédito externo gasto.

Para concluir o aceite editorial definido originalmente, ainda são necessários material bruto com retomadas, referência visual independente, escuta humana e navegação nativa autorizada. O catálogo inteiro não foi homologado individualmente, modelos pesados permanecem opcionais e serviços externos não foram anunciados como disponíveis sem configuração.

