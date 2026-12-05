'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { atomicWriteFileSync } = require('./lib/atomic-fs');
const { getAppDataDir } = require('./lib/desktop-settings');
const { dpapi } = require('./publishing/publishing-vault');

const CLIENT_ID = 'phanes-desktop';
const TOKEN = /^[A-Za-z0-9_-]{20,128}$/;
const UNAVAILABLE = 'O serviço local de contas está indisponível. Tente novamente.';
let pending = null;
let operation = Promise.resolve();

function configuredOrigin() {
  if (process.platform !== 'win32' || !process.env.CREATIVE_STUDIO_APPDATA_DIR) return null;
  try {
    const url = new URL(process.env.PHANES_ACCOUNT_URL || '');
    return url.protocol === 'http:' && url.hostname === 'localhost' && url.port &&
      !url.username && !url.password && url.href === url.origin + '/' ? url.origin : null;
  } catch { return null; }
}

const sessionFile = () => path.join(getAppDataDir(), 'secrets', 'account', 'session.dpapi');

async function readToken(origin) {
  try {
    const encrypted = fs.readFileSync(sessionFile());
    const session = JSON.parse((await dpapi('Unprotect', encrypted)).toString('utf8'));
    return session.origin === origin && TOKEN.test(session.token) ? session.token : null;
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw Object.assign(new Error('Não foi possível abrir o vínculo guardado no Windows.'), { statusCode: 503 });
  }
}

async function saveToken(origin, token) {
  const encrypted = await dpapi('Protect', Buffer.from(JSON.stringify({ origin, token }), 'utf8'));
  atomicWriteFileSync(sessionFile(), encrypted);
}

async function request(origin, route, { method = 'GET', token, body, deviceName } = {}) {
  const headers = { Accept: 'application/json' };
  if (token) headers.Authorization = 'Bearer ' + token;
  if (body) headers['Content-Type'] = 'application/json';
  if (deviceName) headers['X-Phanes-Device'] = deviceName;
  try {
    const response = await fetch(origin + route, {
      method, headers, body: body ? JSON.stringify(body) : undefined,
      redirect: 'error', signal: AbortSignal.timeout(5000)
    });
    return { status: response.status, data: await response.json() };
  } catch {
    throw Object.assign(new Error(UNAVAILABLE), { statusCode: 503 });
  }
}

function waiting() {
  return { state: 'waiting', code: pending.code, verificationUrl: pending.verificationUrl, expiresAt: pending.expiresAt };
}

async function linkedStatus(origin, token, includeReceipt = false) {
  const resource = includeReceipt ? '/api/account/desktop/license/pro' : '/api/account/desktop';
  const result = await request(origin, resource, { token });
  if (result.status === 401) {
    fs.rmSync(sessionFile(), { force: true });
    return { state: 'revoked' };
  }
  if (includeReceipt && result.status === 403) {
    throw Object.assign(new Error('O comprovante exige uma licença Pro ativa.'), { statusCode: 403 });
  }
  if (result.status !== 200 || !result.data?.user || !result.data?.deviceId || (includeReceipt && !result.data.receipt)) {
    throw new Error(UNAVAILABLE);
  }
  const { user, deviceId, license, receipt } = result.data;
  return {
    state: 'linked', user, deviceId,
    license: license || { plan: 'free', expiresAt: null },
    ...(includeReceipt ? { receipt } : {})
  };
}

async function signOut(origin) {
  pending = null;
  const file = sessionFile();
  let token = null;
  const hadLocalSession = fs.existsSync(file);
  if (origin && hadLocalSession) token = await readToken(origin).catch(() => null);
  fs.rmSync(file, { force: true });

  let remoteRevocationPending = hadLocalSession;
  if (token) {
    const result = await request(origin, '/api/account/desktop', { method: 'DELETE', token }).catch(() => null);
    remoteRevocationPending = ![200, 401].includes(result?.status);
  }
  return { state: origin ? 'guest' : 'disabled', remoteRevocationPending };
}

async function perform(action, deviceName) {
  const origin = configuredOrigin();
  if (action === 'sign-out') return signOut(origin);
  if (!origin) return { state: 'disabled' };
  if (pending?.origin !== origin || pending?.expiresAt <= Date.now()) pending = null;
  const token = await readToken(origin);
  if (token) return linkedStatus(origin, token, action === 'license-receipt');
  if (action === 'license-receipt') {
    throw Object.assign(new Error('Vincule sua conta primeiro.'), { statusCode: 401 });
  }

  if (action === 'start' && !pending) {
    const data = (await request(origin, '/api/auth/device/code', { method: 'POST', body: { client_id: CLIENT_ID } })).data;
    if (!data.device_code || !data.user_code || !Number.isFinite(data.expires_in) || !Number.isFinite(data.interval)) {
      throw new Error('Não foi possível iniciar o vínculo. Tente novamente.');
    }
    const verificationUrl = new URL('/conta', origin);
    verificationUrl.searchParams.set('user_code', data.user_code);
    const label = String(deviceName || os.hostname()).replace(/[^a-zA-Z0-9 ._-]/g, '').trim().slice(0, 60);
    pending = {
      origin, secret: data.device_code, code: data.user_code, verificationUrl: verificationUrl.href,
      label: label || 'Phanes Desktop', expiresAt: Date.now() + data.expires_in * 1000,
      interval: data.interval * 1000, nextPoll: 0
    };
  }
  if (action === 'cancel') pending = null;
  if (!pending) return { state: 'guest' };
  if (action !== 'verify' || Date.now() < pending.nextPoll) return waiting();

  pending.nextPoll = Date.now() + pending.interval;
  const { status, data } = await request(origin, '/api/auth/device/token', {
    method: 'POST', deviceName: pending.label,
    body: { grant_type: 'urn:ietf:params:oauth:grant-type:device_code', device_code: pending.secret, client_id: CLIENT_ID }
  });
  if (status === 200 && TOKEN.test(data.access_token)) {
    pending = null;
    try { await saveToken(origin, data.access_token); }
    catch (err) {
      await request(origin, '/api/account/desktop', { method: 'DELETE', token: data.access_token }).catch(() => {});
      throw err;
    }
    return linkedStatus(origin, data.access_token);
  }
  if (data.error === 'slow_down') {
    pending.interval += 5000;
    pending.nextPoll = Date.now() + pending.interval;
  }
  if (['authorization_pending', 'slow_down'].includes(data.error)) return waiting();
  pending = null;
  return { state: 'ended' };
}

function accountAction(action, deviceName) {
  if (!['status', 'start', 'verify', 'cancel', 'sign-out', 'license-receipt'].includes(action)) {
    throw Object.assign(new Error('Ação de conta inválida.'), { statusCode: 400 });
  }
  const next = operation.then(() => perform(action, deviceName));
  operation = next.catch(() => {});
  return next;
}

module.exports = { accountAction };
