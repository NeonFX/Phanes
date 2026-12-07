// THREE global para blocos do catálogo escritos para o three.js clássico (three.min.js da CDN, r147).
// O render não sai para a rede (o worker recusa todo pedido externo), então creative-source.js troca o
// <script src=".../three.min.js"> por este módulo, servido do three local, e os scripts seguintes do bloco
// viram módulo para rodarem depois dele, na mesma ordem.
//
// Diferenças de versão que mudam a imagem, ajustadas para o bloco sair como foi desenhado:
//   - antes da r152 as cores não eram convertidas: ColorManagement desligado e saída linear;
//   - antes da r155 as luzes ambiente, direcional e hemisférica rendiam π vezes menos por unidade.
import * as T from 'three';

T.ColorManagement.enabled = false;
const THREE = { ...T };
THREE.WebGLRenderer = class extends T.WebGLRenderer {
  constructor(params) { super(params); this.outputColorSpace = T.LinearSRGBColorSpace; }
};
// só a intensidade dada na criação (é o que os blocos do catálogo fazem); escrita depois fica como está
THREE.AmbientLight = class extends T.AmbientLight {
  constructor(color, intensity = 1) { super(color, intensity * Math.PI); }
};
THREE.DirectionalLight = class extends T.DirectionalLight {
  constructor(color, intensity = 1) { super(color, intensity * Math.PI); }
};
THREE.HemisphereLight = class extends T.HemisphereLight {
  constructor(sky, ground, intensity = 1) { super(sky, ground, intensity * Math.PI); }
};
window.THREE = THREE;
