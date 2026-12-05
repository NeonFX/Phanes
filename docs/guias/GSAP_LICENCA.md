# GSAP: situação da licença (dezembro de 2026)

## O que a licença diz

O GSAP 3.15.1 é distribuído pela Webflow sob a [licença padrão "no charge"](https://gsap.com/community/standard-license/) (vigente desde 30/04/2025, alterada em 30/05/2025). O uso comercial é gratuito, plugins inclusos. A licença tem uma restrição:

- **Uso proibido** (sem consentimento por escrito): usar GSAP em ferramentas que permitem criar animações visuais **sem código** e que concorrem com a criação visual de animações do Webflow.
- O FAQ da própria licença diz que código gerado por IA **não** é uso proibido. Para ferramentas visuais que não concorrem diretamente com o Webflow, a orientação é entrar em contato.

## Como o Phanes usa o GSAP

Medido no código em 03/12/2026:

- **Onde roda:** só dentro das composições renderizadas. `src/core/creative/creative-render-worker.js` serve `runtime/gsap.js`, e `src/core/creative/creative-source.js` injeta o script quando o código da composição usa `gsap`.
- **Quem escreve as animações:**
  - Os modelos do catálogo: 751 de 851 fontes em `src/assets/creative-catalog/sources/`.
  - O agente de IA, ao gerar composições em código.
- **O que a pessoa que edita faz:** troca textos, cores e parâmetros de modelos prontos. Nenhuma tela do editor constrói animação GSAP visualmente; o código do editor não chama `gsap.to`, `gsap.from` nem `gsap.timeline`.
- **O que o editor não usa:** os títulos do Motion (`motion-service.js`), as cenas profissionais novas e as curvas do renderer narrativo usam WAAPI e matemática própria. A timeline, os keyframes e o compositor do editor também não usam GSAP.

## Leitura

O Phanes é um editor de vídeo desktop, não um construtor de sites nem de interações web. O GSAP roda dentro de código já escrito (catálogo ou IA), e não há um construtor visual de animação GSAP. Isso parece fora da definição de uso proibido. Mesmo assim:

- A definição de "Competitive Products" é ampla: "criar, editar ou gerenciar animações por uma interface visual".
- A Webflow pode alterar os termos para versões futuras.
- A própria licença convida a confirmar casos de dúvida.

**Isto não é parecer jurídico.**

## Decisão recomendada

1. **Pedir confirmação por escrito à Webflow/GSAP** antes da venda do Phanes Pro, com o rascunho abaixo. Uma resposta positiva fecha o P0 de distribuição da auditoria de 01/12.
2. **Enquanto não houver resposta:** manter o GSAP 3.15.1 fixo (a licença garante o uso das versões anteriores sob os termos vigentes) e não criar nenhuma tela que monte animação GSAP sem código.
3. **Se a resposta for negativa:** trocar o runtime das composições por um adaptador compatível com a API usada pelo catálogo (`to`, `from`, `fromTo`, `timeline`, `set`, eases) sobre WAAPI. É um trabalho grande, porque 751 modelos dependem dele, e só vale a pena se for necessário.

## Rascunho do e-mail (para enviar pelo formulário de contato do GSAP ou para o suporte da Webflow)

> **Subject:** GSAP Standard License: use inside a desktop video editor (Phanes)
>
> Hello GSAP team,
>
> I'm building Phanes, a desktop video editor for Windows (Brazil) for creators who edit YouTube videos, Shorts and ads. We plan to sell a Pro subscription. I'd like to confirm that our use of GSAP 3.15.1 fits the Standard "No Charge" License.
>
> How GSAP is used:
> - GSAP runs only inside motion-graphics compositions that are rendered to video frames (headless Chromium, offline, bundled locally, no CDN).
> - The animation code comes from a fixed library of pre-written templates and from an AI agent that generates composition code.
> - Users change text, colors and parameters of those templates. The editor has no visual builder that creates GSAP animations without code, and nothing is published as a website or web interaction.
> - The output is a video file (MP4/MOV), not a website.
>
> Phanes does not build websites or web interactions and does not compete with Webflow's site builder or Interactions. Could you confirm this is a Permitted Use, or tell us what we'd need to change?
>
> Thank you,
> [nome] — Phanes
