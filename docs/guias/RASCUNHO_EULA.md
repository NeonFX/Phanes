# RASCUNHO · Contrato de Licença de Uso do Phanes

> **Rascunho para revisão de advogado. Não é aconselhamento jurídico e não deve ser publicado como está.**
> Escrito em 07/12/2026 a partir do que o Phanes faz de fato hoje. Os trechos entre colchetes são lacunas a preencher
> (`[EMPRESA]`, `[CNPJ]`, `[ENDEREÇO]`, `[E-MAIL]`, `[PREÇO]`, `[PLANO]`, `[N]`). As notas "Para revisão" explicam
> por que a cláusula está ali e o que conferir; saem da versão final.

---

## 1. Partes e aceite

Este contrato é celebrado entre **[EMPRESA]**, inscrita no CNPJ sob o nº **[CNPJ]**, com sede em **[ENDEREÇO]**,
e-mail **[E-MAIL]** ("Licenciante"), e a pessoa física ou jurídica que instala ou usa o Phanes ("Você").

Ao instalar, abrir ou usar o Phanes, Você declara ter lido e aceito este contrato. Se não concordar, não instale nem use
o programa e, se já pagou, peça o reembolso na forma da cláusula 12.

> Para revisão: identificação completa do vendedor no site e na tela de compra (Decreto 7.962/2013, art. 2º).
> O instalador ainda não mostra uma página de licença (falta `MUI_PAGE_LICENSE` no NSIS); o aceite precisa aparecer
> antes da instalação ou no primeiro uso.

## 2. Definições

- **Phanes ou Programa:** o editor de vídeo para Windows, com seu servidor local, o servidor MCP e os arquivos que o
  acompanham, na versão adquirida e nas atualizações recebidas durante o período de atualizações.
- **Componentes de Terceiros:** programas, bibliotecas, modelos e conteúdos de outros autores distribuídos com o Phanes
  ou baixados por ele a pedido Seu, cada um com a própria licença (cláusula 6).
- **Seu Conteúdo:** vídeos, áudios, imagens, textos, roteiros, gravações de voz, transcrições, projetos e qualquer outro
  material que Você importa, grava, cria ou exporta com o Phanes.
- **Cliente de IA:** o assistente de inteligência artificial que Você escolhe e conecta ao Phanes pelo protocolo MCP
  (por exemplo Claude, Codex ou outro), contratado diretamente por Você com o respectivo fornecedor.

## 3. Licença concedida

3.1. O Licenciante concede a Você uma licença **não exclusiva, intransferível e não sublicenciável** para instalar e usar
o Phanes em até **[N]** computador(es) de Sua propriedade ou sob Seu controle, para fins pessoais ou profissionais,
inclusive comerciais (por exemplo, produzir vídeos para clientes ou para Seus canais).

3.2. **Modalidade adquirida:** **[PLANO]** — por exemplo: licença perpétua da versão adquirida, com atualizações e
suporte por 12 (doze) meses a contar da compra, por **[PREÇO]**; ou faixa gratuita com recursos limitados.
A licença da versão instalada continua válida depois do fim do período de atualizações.

3.3. **Prazo de validade técnica:** cada versão do Phanes tem validade técnica de **[PRAZO]** a partir do seu lançamento,
período em que o Licenciante corrige defeitos que impeçam o uso conforme a documentação.

> Para revisão: a Lei 9.609/1998 (art. 7º) exige que o contrato informe o prazo de validade técnica da versão; o art. 8º
> obriga a manter a correção de erros durante esse prazo. Ajustar ao modelo de preço escolhido (relatório de prontidão,
> seção 4: recomendação de perpétuo com 12 meses de atualizações e uma faixa grátis em 1080p).

3.4. A licença pode depender de uma chave ou arquivo de licença, revalidado periodicamente pela internet. Sem a
revalidação dentro do prazo de carência informado no programa, recursos pagos podem ficar indisponíveis até a próxima
validação; Seus projetos e arquivos continuam acessíveis e exportáveis.

> Para revisão: hoje o Phanes não tem verificação de licença em produção (o piloto em `phanes-account.js` só fala com
> `localhost`). Manter esta cláusula só se a validação for implementada; e nunca bloquear o acesso aos projetos da pessoa.

## 4. O que Você não pode fazer

Salvo o que a lei permitir expressamente ou o que as licenças dos Componentes de Terceiros garantirem, Você não pode:

a) revender, alugar, emprestar ou distribuir o Phanes, nem compartilhar Sua chave de licença;
b) remover avisos de direitos autorais, de licença ou de marca;
c) contornar a verificação de licença;
d) usar o Phanes para violar direitos de terceiros ou a lei (cláusula 7).

Nada nesta cláusula limita os direitos que as licenças livres dos Componentes de Terceiros dão a Você sobre esses
componentes (por exemplo, copiar, estudar, modificar e redistribuir o FFmpeg nos termos da GPLv3).

> Para revisão: a cláusula clássica de "não descompilar" foi deixada de fora de propósito. O pacote inclui software sob
> GPLv3 (FFmpeg), cuja licença não pode ser restringida pelo contrato do produto; uma proibição genérica de engenharia
> reversa teria de ressalvar esses componentes. Avaliar se vale proibir só para o código próprio do Phanes.

## 5. Propriedade

O Phanes, sua marca, interface, documentação e código próprio pertencem ao Licenciante e são protegidos pela Lei
9.609/1998 e pela Lei 9.610/1998. Este contrato não transfere propriedade: concede apenas o uso descrito na cláusula 3.

## 6. Componentes de Terceiros e software livre

6.1. O Phanes inclui e usa Componentes de Terceiros, cada um regido pela própria licença, que prevalece sobre este
contrato naquilo que tratar daquele componente. A lista completa, com versão e licença, está em
**Configurações › Sobre** e no arquivo `licenses.json` da pasta de instalação. Entre eles:

- **FFmpeg** — GNU GPL versão 3. Você pode obter o código-fonte correspondente completo da versão distribuída, pelo prazo
  mínimo de 3 (três) anos, pedindo em **[E-MAIL DA OFERTA DE CÓDIGO-FONTE]** ou baixando em **[ENDEREÇO DO ESPELHO]**,
  sem custo além do de envio, se houver.
- **Python** — Python Software Foundation License.
- **Qwen3-TTS** — Apache-2.0. **Chatterbox** — MIT.
- **HyperFrames** (adaptado) — Apache-2.0. **Herk Edit Kit** (adaptado) — MIT.
- Sons e modelos **Kenney** e HDRI **Poly Haven** — CC0-1.0.

6.2. **Downloads opcionais.** Alguns recursos (motores de voz, remoção de fundo, separação de voz, detecção de rosto,
busca visual e outros "Motores") baixam modelos de terceiros quando Você os ativa, de servidores como Hugging Face,
GitHub, PyTorch e PyPI. Cada modelo segue a licença do seu autor. Alguns modelos não declaram licença dos pesos;
o Phanes avisa nesses casos e o uso fica a Seu critério.

> Para revisão: o oferecimento do código-fonte segue a GPLv3 §6(b) (oferta escrita válida por 3 anos). O contato
> (`CREATIVE_STUDIO_SOURCE_OFFER_CONTACT`) e o espelho das fontes completas (FFmpeg + bibliotecas + configuração) ainda
> precisam ser definidos. GSAP: a licença proíbe, sem consentimento escrito, ferramentas visuais sem código que concorram
> com o Webflow (ver `GSAP_LICENCA.md`); resolver antes de vender. ISNet e UVR têm pesos sem licença declarada.

## 7. Seu Conteúdo e uso responsável

7.1. **Seu Conteúdo é Seu.** O Licenciante não adquire nenhum direito sobre ele. O Phanes processa Seu Conteúdo no Seu
computador e não o envia ao Licenciante (veja a Política de Privacidade).

7.2. Você é responsável por ter os direitos e autorizações necessários sobre o que importa, edita, publica ou usa para
gerar outros conteúdos, incluindo imagem, voz e nome de pessoas, músicas, marcas e obras de terceiros.

7.3. **Vozes sintéticas e clonagem.** Os motores de voz podem gerar fala a partir de uma amostra de voz. Use amostras
apenas da Sua própria voz ou de pessoas que autorizaram esse uso de forma expressa, e não use vozes geradas para enganar,
fraudar ou se passar por outra pessoa. Alguns motores marcam o áudio gerado com marca d'água inaudível.

7.4. **Bancos de mídia.** Fotos e vídeos buscados no Pexels e no Openverse seguem a licença indicada em cada item; o
Phanes registra os créditos e os coloca na descrição das publicações. Itens CC BY exigem atribuição.

## 8. Inteligência artificial

8.1. O Phanes **não hospeda nem vende serviço de IA gerativa**. Os recursos de IA rodam de duas formas, ambas escolhidas
por Você: (a) **modelos locais**, instalados e executados no Seu computador; (b) **Seu Cliente de IA**, conectado pelo
MCP, que lê e edita Seus projetos a Seu pedido.

8.2. O uso do Cliente de IA é regido pelo contrato entre Você e o fornecedor dele, inclusive quanto aos dados que o
cliente envia aos servidores do fornecedor. O Licenciante não controla nem responde pelo Cliente de IA.

8.3. Transcrições, cortes sugeridos, tratamento de voz, legendas, textos de publicação e demais resultados automáticos
podem conter erros. Revise antes de publicar. Publicações preparadas pelo Cliente de IA só são enviadas depois da Sua
aprovação no Phanes.

## 9. Serviços de terceiros (redes e APIs)

9.1. Os recursos de publicação usam as APIs do YouTube, do Instagram e do TikTok, e as buscas de mídia usam as APIs do
Pexels e do Openverse. O uso desses serviços está sujeito aos termos de cada um. Em particular, **ao usar os recursos do
YouTube no Phanes, Você concorda com os Termos de Serviço do YouTube** (https://www.youtube.com/t/terms) e reconhece a
**Política de Privacidade do Google** (https://policies.google.com/privacy).

9.2. As redes podem mudar regras, limites de uso (por exemplo, a cota diária de envios da API do YouTube), aprovações ou
encerrar o acesso. O Licenciante não garante a disponibilidade desses serviços.

> Para revisão: a menção aos Termos do YouTube e à Política do Google é exigida pelos Termos de Serviço das APIs do
> YouTube para apps que usam a API. Hoje cada pessoa conecta o YouTube com o próprio projeto do Google Cloud; com o app
> OAuth próprio do Phanes, essa cláusula passa a ser obrigatória.

## 10. Atualizações e suporte

10.1. Durante o período de atualizações da Sua modalidade, Você recebe as novas versões publicadas. O programa pode
avisar e baixar atualizações; nenhuma atualização apaga Seus projetos.

10.2. Suporte por **[E-MAIL]**, em dias úteis, com primeira resposta em até **[PRAZO]**. Para agilizar, a tela
Configurações › Sobre tem o botão "Copiar dados", que copia só versão, sistema e componentes (sem Seu Conteúdo).

## 11. Garantia

O Licenciante garante que o Phanes funciona de forma substancialmente conforme a documentação durante o prazo de validade
técnica da versão e corrigirá os defeitos comunicados nesse prazo (Lei 9.609/1998, art. 8º). Requisitos mínimos de
sistema: **[REQUISITOS]** (Windows 10/11 64 bits, WebView2).

> Para revisão: cláusulas que exoneram o fornecedor de qualquer responsabilidade são nulas em relação de consumo (CDC,
> art. 51, I). Por isso o texto não traz o "fornecido no estado em que se encontra" das licenças estrangeiras.

## 12. Direito de arrependimento e reembolso

Compras feitas pela internet podem ser canceladas em até **7 (sete) dias** contados da compra ou do recebimento da
licença, com devolução integral do valor pago (CDC, art. 49). Pedidos pelo **[E-MAIL]** ou pela plataforma de
pagamento **[PLATAFORMA]**. Após o reembolso, a licença é desativada. **[Prazo maior opcional, ex.: 14 ou 30 dias.]**

## 13. Responsabilidade

13.1. O Licenciante responde pelos danos que causar nos termos da lei. Nas relações que não sejam de consumo, a
responsabilidade total do Licenciante fica limitada ao valor pago pela licença nos 12 meses anteriores ao fato.

13.2. Recomenda-se manter cópia de segurança dos projetos e mídias originais. O Phanes guarda versões automáticas dos
projetos, mas não substitui um backup.

## 14. Término

Este contrato vale enquanto Você mantiver a licença. Ele termina se Você descumprir a cláusula 4 e não corrigir em
15 (quinze) dias depois de avisado. Com o término, Você deve parar de usar os recursos pagos; Seus projetos e arquivos
continuam Seus.

## 15. Alterações

Mudanças neste contrato valem para versões novas e são mostradas na atualização. A versão que Você já tem continua regida
pelo contrato aceito na instalação.

## 16. Lei e foro

Aplica-se a lei brasileira. Fica eleito o foro do domicílio do consumidor; nas relações que não sejam de consumo, o foro
de **[CIDADE/UF]**.

---

**[EMPRESA]** · CNPJ **[CNPJ]** · **[ENDEREÇO]** · **[E-MAIL]** · Versão do contrato: **[DATA]**
