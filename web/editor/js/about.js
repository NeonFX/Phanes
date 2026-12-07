// Configurações › Sobre: versão e build, o que sai do computador, componentes e licenças.
import { api, h, put, toast, copyText, cleanUiErrorMessage } from './store.js';
import { openModal } from './ui.js';

const chip = (label, tone = '') => h('span', { class: `pn-chip plain${tone ? ` ${tone}` : ''}` }, label);
const section = (title, right, ...children) => h('section', { class: 'pg-sec' },
  h('div', { class: 'pg-sec-head' }, h('h2', {}, title), h('span', { class: 'sp' }), right || null), ...children);
const button = (label, onclick, cls = '') => h('button', { type: 'button', class: `btn${cls ? ` ${cls}` : ''}`, onclick }, label);
const dateBr = iso => { const d = iso ? new Date(iso) : null; return d && !Number.isNaN(+d) ? d.toLocaleDateString('pt-BR') : null; };

// O que pode sair do computador, e quando. Nada acontece sozinho em segundo plano.
const NETWORK = [
  ['Agente (MCP)', 'Só neste computador (127.0.0.1).'],
  ['Motores e recursos opcionais', 'Baixados quando você instala.'],
  ['Banco de mídia', 'Pexels e Openverse, quando você busca.'],
  ['Publicação', 'YouTube, TikTok e Instagram, nas contas que você conectar.']
];

async function openNotice(id) {
  try {
    const n = await api(`/system/about/notice?id=${encodeURIComponent(id)}`);
    openModal({ title: n.label, width: 'min(760px, 94vw)',
      body: h('div', { class: 'stack' }, h('div', { class: 'row' }, chip(n.license)), h('pre', { class: 'about-notice', tabindex: 0 }, n.text)) });
  } catch (err) { toast(cleanUiErrorMessage(err, 'Não foi possível abrir o aviso.'), true); }
}

function supportText(info) {
  const b = info.build || {};
  return [
    `Phanes ${info.version} (${info.mode === 'desktop' ? 'instalado' : 'desenvolvimento'})`,
    b.commit ? `Build ${b.short}${b.dirty ? ' (modificado)' : ''}${b.builtAt ? ` · ${b.builtAt}` : ''}` : null,
    ...info.components.filter(c => c.version).map(c => `${c.name} ${c.version}`),
    `Sistema: ${navigator.userAgent}`
  ].filter(Boolean).join('\n');
}

export function aboutView() {
  const body = h('div', { class: 'pg-body about-page' });
  let info = null;

  const render = () => {
    if (!info) return put(body, h('div', { class: 'pg-skel' }, h('i'), h('i'), h('i')));
    const b = info.build || {};
    const buildLine = [b.short ? `build ${b.short}` : null, dateBr(b.builtAt), info.mode === 'desktop' ? null : 'desenvolvimento'].filter(Boolean).join(' · ');
    put(body,
      h('div', { class: 'stat-card' },
        h('div', { class: 'grow' }, h('b', {}, `Phanes ${info.version}`), buildLine ? h('span', { class: 'mono' }, buildLine) : null),
        b.dirty ? chip('Modificado', 'warn') : null,
        button('Copiar dados', () => copyText(supportText(info), 'Dados da versão copiados'), 'sm')),
      section('Privacidade', null,
        h('p', { class: 'muted about-lead' }, 'Sem telemetria. Projetos e mídias ficam neste computador.'),
        h('div', { class: 'row-list dense' }, NETWORK.map(([title, text]) =>
          h('div', { class: 'row-item' }, h('div', { class: 'grow' }, h('b', {}, title), h('span', {}, text)))))),
      section('Componentes', null,
        h('div', { class: 'row-list dense' }, info.components.map(c =>
          h('div', { class: 'row-item' },
            h('div', { class: 'grow' }, h('b', {}, c.name, chip(c.license, /GPL/.test(c.license) ? 'warn' : ''))),
            c.version ? h('span', { class: 'mono muted ver' }, c.version) : null,
            c.notice ? button('Licença', () => openNotice(c.notice), 'sm ghost') : null)))),
      section('Licenças', info.packages ? button(`${info.packages.totals.npm + info.packages.totals.python} pacotes`, () => openNotice('packages'), 'sm ghost') : null,
        h('div', { class: 'row-list dense' },
          info.notices.filter(n => n.id !== 'ffmpeg' && n.id !== 'python').map(n =>
            h('div', { class: 'row-item' },
              h('div', { class: 'grow' }, h('b', {}, n.label, chip(n.license))),
              button('Abrir', () => openNotice(n.id), 'sm ghost'))),
          info.addons.map(a =>
            h('div', { class: 'row-item' },
              h('div', { class: 'grow' }, h('b', {}, a.label, chip(a.license))),
              h('span', { class: 'muted ver', title: a.installed ? null : 'Baixado só se você instalar em Motores de IA' }, a.installed ? 'Instalado' : 'Opcional'))))));
  };

  async function load() {
    try { info = await api('/system/about'); } catch (err) { toast(cleanUiErrorMessage(err), true); return; }
    render();
  }
  render();
  return { el: body, load };
}
