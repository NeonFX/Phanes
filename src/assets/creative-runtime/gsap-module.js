// `import gsap from 'gsap'` (e `import { gsap } from 'gsap'`): é assim que se escreve vindo de Remotion ou de um
// projeto com empacotador. Aqui não há empacotador: o GSAP local já foi carregado como script clássico antes de
// qualquer módulo (creative-source.js o injeta quando a fonte cita gsap), e este módulo só o entrega pelo import.
const g = window.gsap;
if (!g) throw new Error('GSAP não foi carregado antes do módulo da composição');
export default g;
export { g as gsap };
