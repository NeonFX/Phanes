# Avisos de terceiros

Este arquivo cobre o material de terceiros incorporado ou adaptado pela camada do Diretor de IA. Dependências npm, Python e Rust mantêm as licenças publicadas nos próprios pacotes.

## Herk Edit Kit

Fonte: repositório "herk-edit-kit" (kit didático de edição de vídeo).

O que foi aproveitado:

- `src/core/speech-editing.js`: a lógica de candidatos de corte (hesitações, gaguejos, palavras recomeçadas, retomadas) é uma **adaptação para português** do `find-cut-candidates` do kit. Ela foi reescrita em JavaScript sobre a transcrição local do Creative Studio.
- `src/core/style-profiles.js` e `src/core/sound-library.js`: valores de ritmo, legenda e mixagem, e a orientação da paleta sonora, **partem do playbook do kit**. Os números foram reajustados; nenhum arquivo de áudio ou template do kit foi copiado.

O que **não** foi usado:

- marcas, logotipos, tokens e exemplos da AI Automation Society (AIS), que o próprio kit declara não licenciados para reuso;
- mídias de exemplo e capturas de referência;
- nomes de referência estética (Vox, Kallaway, Infinite);
- pacotes HyperFrames e GSAP.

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

## Fontes

Embutidas em `src/assets/fonts` (WOFF2, pesos 400 e 700), sob a SIL Open Font License 1.1. O texto de cada licença acompanha os arquivos:

- **Inter**: `OFL-inter.txt`
- **EB Garamond**: `OFL-eb-garamond.txt`
- **JetBrains Mono**: `OFL-jetbrains-mono.txt`

## Sons

Os sons da biblioteca (`src/core/sound-library.js`) são **gerados por síntese no próprio computador**, a partir de código deste repositório. Não há gravações nem amostras de terceiros, e não há licença externa a cumprir.

Músicas e vídeos que o usuário importa continuam sob a licença de origem; verificá-la é responsabilidade de quem importa.
