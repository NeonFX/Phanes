# RASCUNHO · Política de Privacidade do Phanes

> **Rascunho para revisão de advogado. Não é aconselhamento jurídico e não deve ser publicado como está.**
> Escrito em 07/12/2026 a partir do comportamento real do Phanes (código conferido: o programa não tem telemetria, relatório
> de erros automático nem servidor próprio que receba dados). Lacunas entre colchetes: `[EMPRESA]`, `[CNPJ]`,
> `[ENDEREÇO]`, `[E-MAIL]`, `[PLATAFORMA]`, `[ENCARREGADO]`. As notas "Para revisão" saem da versão final.
> A política precisa ficar num endereço público do site: a verificação do app OAuth do Google e os termos das APIs do
> YouTube, da Meta e do TikTok pedem o link.

---

## Resumo

- **O Phanes roda no seu computador.** Seus vídeos, áudios, projetos, transcrições, vozes e textos ficam na pasta de dados
  do programa, na sua máquina. **Nós não recebemos esse conteúdo.**
- **O programa não envia telemetria** (estatísticas de uso) nem relatórios de erro para nós.
- Dados só saem do seu computador **quando você usa um recurso que fala com outro serviço**: publicar numa rede social,
  buscar no banco de mídia, baixar um motor opcional ou conectar o seu assistente de IA. Cada caso está explicado abaixo.
- Nós tratamos dados seus apenas para **vender a licença, emitir nota e dar suporte**.

## 1. Quem é o responsável

**[EMPRESA]**, CNPJ **[CNPJ]**, **[ENDEREÇO]** ("nós") é a controladora dos dados pessoais descritos na seção 4.
Contato para privacidade: **[E-MAIL]**. Encarregado pelo tratamento de dados: **[ENCARREGADO]**.

> Para revisão: agentes de tratamento de pequeno porte podem ser dispensados de indicar encarregado
> (Resolução CD/ANPD nº 2/2022), mas precisam manter um canal de comunicação com o titular.

## 2. O que fica só no seu computador

O Phanes guarda localmente, na pasta de dados do programa (no Windows, dentro da sua pasta de usuário):

- projetos, linha do tempo, versões automáticas e mídias importadas, gravadas ou exportadas;
- transcrições, legendas, textos e roteiros;
- amostras de voz e vozes criadas nos motores de voz locais;
- análises de imagem e áudio, miniaturas, prévias e o cache das buscas;
- registros técnicos (logs) do próprio programa, usados só se você os enviar ao suporte;
- números do canal lidos das redes (visualizações, retenção), guardados para mostrar na tela Desempenho.

Nada disso é enviado a nós. Se você desinstalar o Phanes ou apagar a pasta de dados, esses arquivos deixam de existir
no programa (mídias que você salvou em outras pastas continuam onde estão).

**Motores de IA locais** (transcrição, voz, remoção de fundo, detecção de rosto, busca visual e outros) rodam no seu
computador. O áudio e a imagem processados por eles não saem da máquina.

## 3. Quando dados saem do seu computador

Só acontece quando você usa o recurso, e vai direto para o serviço envolvido (não passa por nós).

**a) Publicação no YouTube, Instagram e TikTok.** Ao conectar uma conta, você entra na própria rede e autoriza o Phanes.
O token de acesso fica guardado **no seu computador**, num cofre protegido pelo Windows (DPAPI: só a sua conta do
Windows, nesta máquina, consegue abrir). Quando você publica, o vídeo, o título, a descrição, as tags, a miniatura e as
legendas vão para a rede escolhida. O Phanes também lê da rede a lista de playlists e os números do canal e dos vídeos
para as telas de Publicação e Desempenho. Se o Windows não oferecer essa proteção, o programa avisa na tela que as
credenciais ficam num arquivo local comum.

**b) Banco de mídia (Pexels e Openverse).** Os termos que você busca são enviados a esses serviços, com a chave de API
que você cadastrou (guardada no mesmo cofre local). Itens baixados vêm com os dados de crédito do autor.

**c) Downloads de motores e modelos opcionais.** Ao ativar um motor, o programa baixa arquivos de servidores como
Hugging Face, GitHub, PyTorch e PyPI. Esses servidores recebem os dados normais de um download (endereço IP, data e hora).
Nenhum conteúdo seu é enviado.

**d) Seu assistente de IA (MCP).** Se você conectar um assistente (por exemplo Claude ou Codex), ele poderá ler pelo
Phanes o que pedir para cumprir suas instruções: transcrições, quadros de vídeo, textos e o estado dos projetos. O que o
assistente lê pode ser enviado aos servidores do fornecedor dele, conforme o contrato e a política de privacidade **entre
você e esse fornecedor**. O Phanes não escolhe, não hospeda e não recebe nada dessa conexão; ela só existe se você a
configurar, e você pode removê-la a qualquer momento.

**e) Abrir links.** Links para as páginas das redes ou da documentação abrem no seu navegador.

> Para revisão: a transferência internacional nos itens (a)–(d) ocorre a pedido do titular e para executar o serviço
> que ele pediu (LGPD, art. 33, VIII e IX); conferir o enquadramento. A integração com o YouTube deve seguir a
> "Google API Services User Data Policy" (uso limitado), inclusive a divulgação abaixo (seção 6).

## 4. Dados que nós tratamos

| Dado | Para quê | Base legal (LGPD) | Por quanto tempo |
|---|---|---|---|
| Nome, e-mail, país e dados da compra (recebidos da **[PLATAFORMA]**; não recebemos dados de cartão) | Vender, entregar e validar a licença; emitir nota fiscal | Execução de contrato (art. 7º, V); obrigação legal (art. 7º, II) | Enquanto a licença existir e pelo prazo fiscal (5 anos) |
| Chave de licença e data da última validação | Verificar se a licença está ativa | Execução de contrato | Enquanto a licença existir |
| Mensagens de suporte e o que você anexar (por exemplo, o "Copiar dados" de Configurações › Sobre) | Responder e corrigir problemas | Execução de contrato; legítimo interesse (art. 7º, IX) | Até 2 anos depois do último contato |
| Pedido do código-fonte de software livre (GPL) | Enviar o código-fonte | Obrigação legal/contratual da licença GPL | Até o atendimento |

Não vendemos dados pessoais, não fazemos publicidade direcionada e não criamos perfis de uso.

> Para revisão: hoje o programa não tem verificação de licença em produção; ajustar a linha "Chave de licença" ao que
> for implementado (por exemplo, o que a revalidação envia: só a chave e um identificador do computador).
> Confirmar o prazo fiscal com o contador.

## 5. Seus direitos

Pela LGPD (art. 18), você pode pedir: confirmação de que tratamos dados seus, acesso, correção, anonimização, bloqueio ou
eliminação de dados desnecessários, portabilidade, informação sobre compartilhamento e revisão do consentimento quando ele
for a base. Peça pelo **[E-MAIL]**; respondemos em até 15 dias. Você também pode reclamar à Autoridade Nacional de
Proteção de Dados (ANPD).

Os dados que ficam só no seu computador (seção 2) estão sob o seu controle: apague-os no próprio programa ou na pasta de
dados.

## 6. Dados do Google e do YouTube

Quando você conecta o YouTube, o Phanes pede acesso para enviar vídeos, gerenciar os vídeos e playlists do canal e ler
os relatórios de desempenho (YouTube Data API e YouTube Analytics API). Esses dados são usados **somente** para os
recursos que você vê no Phanes (publicar, agendar, acompanhar o vídeo e mostrar o desempenho), ficam no seu computador e
não são transferidos a terceiros, usados para publicidade nem lidos por pessoas da nossa equipe.

Você pode desconectar a conta em Publicação, o que apaga os tokens do seu computador, e revogar o acesso a qualquer
momento em https://myaccount.google.com/permissions. O uso do YouTube está sujeito aos Termos de Serviço do YouTube
(https://www.youtube.com/t/terms) e à Política de Privacidade do Google (https://policies.google.com/privacy).

> Para revisão: listar os escopos exatos pedidos pelo app OAuth do Phanes quando ele existir (hoje cada pessoa usa o
> próprio projeto do Google Cloud). Instagram e TikTok: incluir os textos equivalentes exigidos pela Meta e pelo TikTok
> antes do App Review / auditoria.

## 7. Segurança

Credenciais de redes e chaves de API ficam cifradas pelo Windows (DPAPI) no seu computador. O servidor interno do Phanes
só aceita conexões da própria máquina (endereço 127.0.0.1). Nós não temos acesso remoto ao seu computador nem aos seus
projetos.

## 8. Crianças e adolescentes

O Phanes não é dirigido a menores de 18 anos. A compra deve ser feita por pessoa maior ou com autorização do responsável.
As redes sociais têm idades mínimas próprias para publicar.

## 9. Mudanças nesta política

Se esta política mudar, a nova versão é publicada nesta página com a data de atualização e, se a mudança for relevante,
avisada no programa.

---

**[EMPRESA]** · CNPJ **[CNPJ]** · **[ENDEREÇO]** · **[E-MAIL]** · Última atualização: **[DATA]**
