import { api, desktopOpenExternal, h, put } from './store.js';

const planLabels = { free: 'Gratuito', paid: 'Pro pago', temporary: 'Pro temporário' };
const requestAccount = action => api('/desktop/account', { json: { action }, headers: { 'X-Phanes-Account': '1' } });

export function accountPage() {
  const el = h('div', { class: 'pg-sec' });
  const status = h('p', { role: 'status' });
  let account = { state: 'loading' };
  let busy = false;

  const button = (label, run, primary = false) =>
    h('button', { type: 'button', class: 'btn' + (primary ? ' primary' : ''), disabled: busy, onclick: run }, label);

  function render() {
    const { state, user, code, verificationUrl, license, receipt } = account;
    const messages = {
      loading: 'Consultando o vínculo…', disabled: 'A conta Phanes ainda não está disponível nesta instalação.',
      guest: 'Vincule esta instalação à sua conta no site do Phanes para usar os recursos do seu plano.',
      revoked: 'O acesso deste dispositivo foi revogado. Você pode vincular a conta novamente.',
      ended: 'O código expirou ou foi recusado. Solicite outro código.',
      waiting: 'Digite no site o código exibido abaixo e volte para verificar o vínculo.',
      linked: user ? user.name + ' · ' + user.email : ''
    };
    const actions = [];
    if (['guest', 'revoked', 'ended'].includes(state)) {
      actions.push(button('Vincular conta', () => update('start'), true));
    }
    if (state === 'waiting') {
      actions.push(button('Abrir site para autorizar', () => desktopOpenExternal(verificationUrl), true));
      actions.push(button('Verificar vínculo', () => update('verify')));
      actions.push(button('Cancelar', () => update('cancel')));
    }
    if (state === 'linked') {
      if (license && license.plan !== 'free') actions.push(button('Ver comprovante Pro', () => update('license-receipt')));
      actions.push(button('Sair desta instalação', () => update('sign-out')));
    }
    if (state !== 'waiting') actions.push(button('Verificar status', () => update('status')));
    put(el, h('p', {}, messages[state]),
      state !== 'linked' ? h('p', { class: 'muted' }, 'Editar, exportar e abrir seus projetos não dependem de conta.') : null, code ? h('p', {}, h('strong', { class: 'mono' }, code)) : null,
      state === 'linked' && license ? h('p', { 'data-license-plan': license.plan },
        h('strong', {}, planLabels[license.plan]),
        license.expiresAt ? ' · Válido até ' + new Date(license.expiresAt).toLocaleString('pt-BR') : null) : null,
      h('div', { class: 'row wrap' }, ...actions),
      receipt ? h('p', { 'data-license-receipt': receipt.id }, 'Concessão ' + receipt.id) : null,
      status);
  }

  async function update(action) {
    if (busy) return;
    busy = true;
    status.textContent = '';
    render();
    try {
      account = await requestAccount(action);
      if (account.remoteRevocationPending) status.textContent = 'Você saiu deste app. Revogue este dispositivo no site para encerrar a sessão no servidor.';
      if (action === 'verify' && account.state === 'waiting') status.textContent = 'O site ainda está aguardando a confirmação.';
    } catch (err) {
      if (action === 'license-receipt' && err.status === 403) {
        account = await requestAccount('status').catch(() => ({ ...account, license: null, receipt: null }));
      } else if (account.state === 'linked') {
        account = { ...account, license: null, receipt: null };
      }
      status.textContent = err.message;
    } finally {
      busy = false;
      render();
    }
  }

  render();
  return { el, load: () => update('status') };
}
