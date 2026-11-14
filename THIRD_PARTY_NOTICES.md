# Avisos de terceiros

Este arquivo cobre o material incorporado ou adaptado pelo Diretor e Open Creative Engine. Dependências npm, Python e Rust mantêm seus avisos nos próprios pacotes, incluídos no runtime quando distribuídos. O inventário completo com commits está em `docs/CREATIVE_REUSE_INVENTORY.json`.

## Herk Edit Kit

Fonte: https://github.com/nateherkai/herk-edit-kit, commit `10511e5af86fc47756ea89803b397422e2d89284`.

O que foi aproveitado:

- `src/core/speech-editing.js`: a lógica de candidatos de corte (hesitações, gaguejos, palavras recomeçadas, retomadas) é uma **adaptação para português** do `find-cut-candidates` do kit. Ela foi reescrita em JavaScript sobre a transcrição local do Creative Studio.
- `src/core/style-profiles.js` e `src/core/sound-library.js`: orientação de ritmo, legenda e mixagem adaptada do playbook; números reajustados, nenhum áudio copiado.
- `src/assets/creative-catalog`: 406 registros, HTML elegível e 15 documentos de workflow, tratados como dados de referência. IDs de estilos upstream são preservados como metadados de procedência; não implicam afiliação. Templates usam tokens próprios e fontes locais. Fontes, alterações e hashes constam no catálogo.

O que **não** foi usado:

- marcas, logotipos, tokens e exemplos da AI Automation Society (AIS), que o próprio kit declara não licenciados para reuso;
- mídias de exemplo e capturas de referência;
- direitos sobre marcas e identidades citadas pelos nomes dos estilos;
- imagens, sons, vídeos ou capturas de terceiros do kit.

Textos originais completos acompanham o runtime em `src/assets/creative-catalog/licenses/HERK-LICENSE.txt`, `HERK-PIPELINE-PERMISSION.txt` e `HERK-THIRD-PARTY.md`. As adaptações de tokens, fontes, parâmetros e seek foram realizadas pelo Creative Studio em 2026-11-14.

Licença do material original do kit:

```text
MIT License

Copyright (c) 2026 Nate Herk

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

Recursos de pipeline do kit (permissão de uso):

```text
Herk Edit Kit Use Permission

Copyright 2026 the contributors to this teaching kit.

Permission is granted to students and other recipients to use, copy, modify,
and share the original teaching-kit code, templates, and documentation, and to
use them to produce personal or commercial videos. Retain this notice when
redistributing the kit or substantial portions of its source materials.

Third-party software, fonts, and assets remain subject to their respective
licenses. No rights to third-party trademarks, likenesses, or excluded media
are granted. See THIRD_PARTY_NOTICES.md.

THE MATERIAL IS PROVIDED AS IS, WITHOUT WARRANTY OF ANY KIND. THE CONTRIBUTORS
ARE NOT LIABLE FOR CLAIMS OR DAMAGES ARISING FROM ITS USE.
```

## motion3js

Fonte: repositório "motion3js" (playbook de motion graphics). O repositório não declara licença, então **nenhum código ou arquivo foi copiado**.

Só ideias gerais foram adotadas, reescritas do zero em `src/core/graphics.js`:

- cada quadro é função pura do tempo e dos parâmetros;
- aleatoriedade apenas com semente fixa;
- curvas de easing nomeadas.

## HyperFrames

Fonte: https://github.com/heygen-com/hyperframes, commit `b5e9bc6893a7a5b4ab306151c362f46b1b24e4e1`. Código sob Apache-2.0; 457 registros indexados. Apenas HTML elegível é incluído, com procedência e hash; mídia de exemplo e identidades de marca não são redistribuídas. Blocos centrados em marcas ficam bloqueados como metadados. A licença integral acompanha `src/assets/creative-catalog/licenses/HYPERFRAMES-APACHE-2.0.txt`.

Alterações: substituição de CDNs por dependências locais autorizadas, tokens neutros, fontes locais, slots de texto, frames em sandbox e adaptação dos contratos `__timelines`/`hf-seek`. O Studio/compilador/serviço de nuvem upstream não é distribuído. O arquivo NOTICE, se presente na origem auditada, deve acompanhar a licença; nenhum NOTICE na raiz foi encontrado nesse checkout.

## Bibliotecas do render isolado

- **Three.js 0.187.0**, MIT: `node_modules/three/LICENSE`. APIs públicas usadas na cena original `resource-cycles-3d.html`; nenhum código motion3js copiado.
- **GSAP 3.15.1**, licença padrão GSAP, **não MIT**. Aviso original preservado no cabeçalho de `node_modules/gsap/dist/gsap.js`; termos: https://gsap.com/standard-license/. Código roda localmente em composições; os termos específicos, inclusive a restrição sobre ferramentas visuais concorrentes ao Webflow, continuam aplicáveis.
- **puppeteer-core 25.17.0**, Apache-2.0. Avisos de autoria/licença preservados nos fontes do pacote; texto Apache integral em `src/assets/creative-catalog/licenses/PUPPETEER-APACHE-2.0.txt`. Controla Edge/Chrome instalado; não baixa nem redistribui Chromium.
- **parse5 8.1.1**, MIT, e **Ajv 8.20.0**, MIT: licenças nos pacotes. Fazem parsing e validação; não constituem a barreira de segurança.
- O compositor mantém **@napi-rs/canvas** e seus avisos. FFmpeg, Python e Faster-Whisper mantêm os avisos do runtime já existente.

## Projetos avaliados sem redistribuição

MakeMyClip (MIT), WhisperX (BSD-2-Clause no commit auditado), Auto-Editor (Unlicense), Motion Canvas (MIT), SAM 2 (Apache-2.0 e aviso adicional BSD-3-Clause) e Remotion (licença própria) foram avaliados. Seus runtimes/modelos não foram incorporados. Não se presume licença de pesos ou serviços. OpenTimelineIO é opcional: o bridge original usa a API oficial de uma instalação separada; a biblioteca não acompanha o instalador. As restrições da licença Remotion impedem assumir redistribuição irrestrita em um produto de automação.

## Fontes

Embutidas em `src/assets/fonts` (WOFF2, pesos 400 e 700), sob a SIL Open Font License 1.1. O texto de cada licença acompanha os arquivos:

- **Inter**: `OFL-inter.txt`
- **EB Garamond**: `OFL-eb-garamond.txt`
- **JetBrains Mono**: `OFL-jetbrains-mono.txt`

## Sons

Os sons da biblioteca (`src/core/sound-library.js`) são **gerados por síntese no próprio computador**, a partir de código deste repositório. Não há gravações nem amostras de terceiros, e não há licença externa a cumprir.

Músicas e vídeos que o usuário importa continuam sob a licença de origem; verificá-la é responsabilidade de quem importa.
