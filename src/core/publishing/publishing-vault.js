'use strict';

/**
 * Cofre local das credenciais de publicação (tokens OAuth, chave do cliente, sessão de upload em andamento).
 *
 * Cada segredo é um arquivo cifrado com AES-256-GCM. A chave mestra de 32 bytes fica num arquivo ao lado,
 * protegida pelo Windows (DPAPI, escopo do usuário atual): só a mesma conta do Windows, nesta máquina, consegue abri-la.
 * Fora do Windows (desenvolvimento) a chave fica num arquivo com permissão só do dono, e `info()` diz isso.
 *
 * O cofre fica na pasta de dados do programa, nunca dentro de um projeto, e nada daqui volta em respostas ou logs.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { STORAGE_ROOT, isDesktopMode } = require('../lib/storage-paths');
const { getAppDataDir } = require('../lib/desktop-settings');
const { atomicWriteFileSync } = require('../lib/atomic-fs');

const KEY_FILE = 'vault.key.json';
const NAME_RE = /^[\w.-]{1,96}$/;

/**
 * Programa instalado: pasta de dados do aplicativo, fora do workspace (que o usuário move, copia e inclui em backup).
 * Desenvolvimento e testes (sem a pasta de dados do aplicativo): junto do armazenamento em uso, para nunca tocar na instalação real.
 * O servidor local e o MCP stdio chegam à mesma pasta porque recebem as mesmas variáveis (ver a configuração MCP gerada pelo servidor).
 */
function vaultDir() {
  const appData = (process.env.CREATIVE_STUDIO_APPDATA_DIR || '').trim();
  const explicitStorage = (process.env.CREATIVE_STUDIO_STORAGE || process.env.DEEPCORE_STORAGE || '').trim();
  if (appData || (isDesktopMode() && !explicitStorage)) return path.join(getAppDataDir(), 'secrets', 'publishing');
  return path.join(STORAGE_ROOT, 'publishing', 'vault');
}

const fail = (code, message) => Object.assign(new Error(message), { code, status: 500, statusCode: 500 });

/* ── DPAPI pelo PowerShell do sistema: o dado entra e sai por stdin/stdout em base64, nunca pela linha de comando ── */
const DPAPI_SCRIPT = mode => [
  "$ErrorActionPreference = 'Stop'",
  'Add-Type -AssemblyName System.Security',
  '$data = [Convert]::FromBase64String([Console]::In.ReadToEnd().Trim())',
  `$out = [System.Security.Cryptography.ProtectedData]::${mode}($data, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)`,
  '[Console]::Out.Write([Convert]::ToBase64String($out))'
].join('; ');

function dpapi(mode, buffer) {
  return new Promise((resolve, reject) => {
    const exe = path.join(process.env.SystemRoot || process.env.windir || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const encoded = Buffer.from(DPAPI_SCRIPT(mode), 'utf16le').toString('base64');
    let child;
    try { child = spawn(exe, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }); }
    catch { return reject(fail('VAULT_UNAVAILABLE', 'Não foi possível usar a proteção de credenciais do Windows.')); }
    const out = [];
    let done = false;
    const timer = setTimeout(() => { if (!done) { done = true; try { child.kill(); } catch {} reject(fail('VAULT_UNAVAILABLE', 'A proteção de credenciais do Windows não respondeu.')); } }, 30000);
    child.stdout.on('data', chunk => out.push(chunk));
    child.stderr.on('data', () => {}); // o texto de erro do PowerShell não vai para lugar nenhum
    child.on('error', () => { if (!done) { done = true; clearTimeout(timer); reject(fail('VAULT_UNAVAILABLE', 'Não foi possível usar a proteção de credenciais do Windows.')); } });
    child.on('close', code => {
      if (done) return;
      done = true; clearTimeout(timer);
      const text = Buffer.concat(out).toString('utf8').trim();
      if (code !== 0 || !text) return reject(fail('VAULT_UNAVAILABLE', mode === 'Unprotect' ? 'As credenciais guardadas não pertencem a este usuário do Windows. Conecte a conta de novo.' : 'O Windows recusou proteger as credenciais.'));
      try { resolve(Buffer.from(text, 'base64')); } catch { reject(fail('VAULT_UNAVAILABLE', 'Resposta inválida da proteção de credenciais do Windows.')); }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(buffer.toString('base64'));
  });
}

let cached = null; // { dir, key, protection }
let loading = null;

async function loadKey({ create = false } = {}) {
  const dir = vaultDir();
  if (cached && cached.dir === dir) return cached;
  if (loading && loading.dir === dir) return loading.promise;
  const promise = (async () => {
    const file = path.join(dir, KEY_FILE);
    let stored = null;
    try { stored = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (err) { if (err.code !== 'ENOENT') stored = { broken: true }; }
    if (stored && !stored.broken && typeof stored.key === 'string') {
      const raw = Buffer.from(stored.key, 'base64');
      const key = stored.protection === 'dpapi' ? await dpapi('Unprotect', raw) : raw;
      if (key.length !== 32) throw fail('VAULT_UNAVAILABLE', 'A chave do cofre de credenciais está danificada. Conecte as contas de novo.');
      return (cached = { dir, key, protection: stored.protection === 'dpapi' ? 'dpapi' : 'file' });
    }
    if (!create) return null;
    const key = crypto.randomBytes(32);
    fs.mkdirSync(dir, { recursive: true });
    if (process.platform === 'win32') {
      const wrapped = await dpapi('Protect', key);
      atomicWriteFileSync(file, JSON.stringify({ v: 1, protection: 'dpapi', scope: 'CurrentUser', key: wrapped.toString('base64') }));
      return (cached = { dir, key, protection: 'dpapi' });
    }
    atomicWriteFileSync(file, JSON.stringify({ v: 1, protection: 'file', key: key.toString('base64') }));
    try { fs.chmodSync(file, 0o600); } catch {}
    return (cached = { dir, key, protection: 'file' });
  })();
  loading = { dir, promise };
  try { return await promise; } finally { if (loading && loading.promise === promise) loading = null; }
}

const fileOf = (dir, name) => {
  if (!NAME_RE.test(String(name))) throw fail('VAULT_NAME', 'Nome de segredo inválido');
  return path.join(dir, `${name}.enc`);
};

/** Guarda (cifrado) um objeto pequeno. */
async function put(name, value) {
  const k = await loadKey({ create: true });
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', k.key, iv);
  cipher.setAAD(Buffer.from(String(name), 'utf8'));
  const data = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
  atomicWriteFileSync(fileOf(k.dir, name), JSON.stringify({ v: 1, iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64') }));
  try { if (process.platform !== 'win32') fs.chmodSync(fileOf(k.dir, name), 0o600); } catch {}
}

/** Lê um segredo; null quando não existe ou não abre com a chave deste usuário. */
async function get(name) {
  const dir = vaultDir();
  let raw;
  try { raw = JSON.parse(fs.readFileSync(fileOf(dir, name), 'utf8')); } catch { return null; }
  const k = await loadKey();
  if (!k) return null;
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', k.key, Buffer.from(raw.iv, 'base64'));
    decipher.setAAD(Buffer.from(String(name), 'utf8'));
    decipher.setAuthTag(Buffer.from(raw.tag, 'base64'));
    return JSON.parse(Buffer.concat([decipher.update(Buffer.from(raw.data, 'base64')), decipher.final()]).toString('utf8'));
  } catch { return null; }
}

function remove(name) {
  try { fs.rmSync(fileOf(vaultDir(), name), { force: true }); } catch {}
}

/** Como o cofre está protegido (sem abrir nada): 'dpapi' | 'file' | null (ainda vazio). */
function info() {
  const dir = vaultDir();
  let protection = null;
  try { protection = JSON.parse(fs.readFileSync(path.join(dir, KEY_FILE), 'utf8')).protection || null; } catch {}
  return { dir, protection, expected: process.platform === 'win32' ? 'dpapi' : 'file' };
}

module.exports = { put, get, remove, info, vaultDir, dpapi };
