'use strict';
// Prova real da direção autônoma (docs/historico/CREATIVE_STUDIO_AUTONOMOUS_CREATIVE_DIRECTOR.md, item 13).
// Cliente MCP stdio de verdade (o mesmo caminho de qualquer modelo): nenhum import do core, nenhuma
// aprovação automática. Cada etapa é um arquivo JSON revisado (.qa/runs/autodirector-proof/steps/*.json)
// com as chamadas que o agente decidiu fazer DEPOIS de inspecionar a evidência da etapa anterior;
// o registro completo (argumentos, resultados, tempo, imagens) fica em mcp-calls.jsonl.
//   node scripts/tools/autodirector-proof.js prepare
//   node scripts/tools/autodirector-proof.js run steps/03-first-solution.json
// Workspace isolado em .qa/runs/autodirector-proof/workspace — nenhum projeto real é tocado.
const fs = require('node:fs'), path = require('node:path');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');
// PROOF_OUT=<pasta> reutiliza o mesmo cliente para outra prova isolada (ex.: .qa/runs/reference-integration)
const ROOT = path.resolve(__dirname, '../..'), OUT = process.env.PROOF_OUT ? path.resolve(ROOT, process.env.PROOF_OUT) : require('../verify/lib/qa').outDir('autodirector-proof', { persistent: true });
const RESULTS = path.join(OUT, 'results'), stateFile = path.join(OUT, 'state.json');
const env = { ...process.env, CREATIVE_STUDIO_STORAGE: path.join(OUT, 'workspace'), CREATIVE_STUDIO_APPDATA_DIR: path.join(OUT, 'appdata'), CREATIVE_STUDIO_LEGACY_WORKSPACE: path.join(OUT, 'no-legacy'), CREATIVE_STUDIO_DISABLE_SESSION_LOCK: '1', MCP_CLIENT_NAME: 'autodirector-proof-agent' };
fs.mkdirSync(RESULTS, { recursive: true });
const state = () => fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : {};
const subst = (v, s) => typeof v === 'string' ? (v === '$pid' ? s.pid : v.startsWith('$file:') ? fs.readFileSync(path.resolve(OUT, v.slice(6)), 'utf8') : v.startsWith('$ref:') ? ref(v.slice(5)) : v)
  : Array.isArray(v) ? v.map(x => subst(x, s)) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, subst(x, s)])) : v;

// $ref:<tag>:<caminho.pontuado> lê o resultado de uma chamada anterior (ex.: hash para expectedHash)
function ref(spec) { const [tag, p] = spec.split(':'); return p.split('.').reduce((o, k) => o?.[k], JSON.parse(fs.readFileSync(path.join(RESULTS, `${tag}.json`), 'utf8')).result); }
let client;
async function call(tag, name, args) {
  const t = Date.now();
  const res = await client.callTool({ name, arguments: args }, undefined, { timeout: 1800000 });
  const ms = Date.now() - t;
  const text = res.content.find(c => c.type === 'text')?.text || '{}';
  let data; try { data = JSON.parse(text); } catch { data = { text }; }
  const images = res.content.filter(c => c.type === 'image').map((img, i) => { const f = path.join(RESULTS, `${tag}-img${i}.${img.mimeType?.includes('png') ? 'png' : 'jpg'}`); fs.writeFileSync(f, Buffer.from(img.data, 'base64')); return path.relative(OUT, f); });
  const shortArgs = Object.fromEntries(Object.entries(args).map(([k, v]) => [k, typeof v === 'string' && v.length > 300 ? `<${v.length} chars>` : v]));
  fs.appendFileSync(path.join(OUT, 'mcp-calls.jsonl'), JSON.stringify({ tag, name, args: shortArgs, ms, isError: !!res.isError, images, result: data }) + '\n');
  fs.writeFileSync(path.join(RESULTS, `${tag}.json`), JSON.stringify({ name, args: shortArgs, ms, isError: !!res.isError, images, result: data }, null, 2));
  console.log(`${res.isError ? 'ERR ' : 'OK  '} ${tag} ${name} ${args.action || ''} ${(ms / 1000).toFixed(1)} s${images.length ? ` · ${images.length} img` : ''}`);
  if (res.isError) console.log('    ', JSON.stringify(data).slice(0, 600));
  return { data, isError: res.isError, ms };
}

async function main() {
  const [command, file] = process.argv.slice(2);
  if (command === 'prepare') {
    // derivativo da gravação real autorizada (captura do próprio editor com narração TTS local)
    fs.mkdirSync(path.join(OUT, 'inputs'), { recursive: true });
    const src = require('../verify/lib/qa').fixture('editorial/pilot-raw.mp4'), dst = path.join(OUT, 'inputs/demo-raw.mp4');
    fs.copyFileSync(src, dst);
    fs.writeFileSync(path.join(OUT, 'inputs/provenance.json'), JSON.stringify({ source: 'fixture editorial/pilot-raw.mp4 (npm run qa:fixtures)', material: '81 s screen capture of the Creative Studio editor itself with local Windows TTS narration (no filmed presenter). The stock presenter visible inside the recorded editor UI was previously authorized for QA; no new stock downloads, no benchmark media.', use: 'Autonomous creative director proof (item 13)' }, null, 2));
    console.log('PREPARED', dst);
    return;
  }
  if (command === 'tools') {
    // o que qualquer cliente MCP vê: instruções do servidor e a lista de ferramentas (filtro opcional por nome)
    client = new Client({ name: 'autodirector-proof', version: '1' });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(ROOT, 'src/mcp/stdio.js')], cwd: ROOT, env, stderr: 'pipe' }));
    const { tools } = await client.listTools();
    if (!file) console.log(client.getInstructions?.() || '', '\n\n' + tools.map(t => `${t.name} — ${String(t.description || '').split('\n')[0].slice(0, 140)}`).join('\n'));
    else for (const t of tools.filter(t => t.name === file || t.name.startsWith(file))) console.log(JSON.stringify(t, null, 1));
    await client.close();
    return;
  }
  if (command !== 'run' || !file) throw new Error('uso: prepare | tools [nome] | run <steps/arquivo.json>');
  const stepFile = path.resolve(OUT, file), step = JSON.parse(fs.readFileSync(stepFile, 'utf8'));
  const prefix = path.basename(stepFile, '.json');
  client = new Client({ name: 'autodirector-proof', version: '1' });
  const transport = new StdioClientTransport({ command: process.execPath, args: [path.join(ROOT, 'src/mcp/stdio.js')], cwd: ROOT, env, stderr: 'pipe' });
  transport.stderr?.on('data', b => fs.appendFileSync(path.join(OUT, 'server-stderr.log'), b));
  await client.connect(transport);
  const cost = { step: prefix, startedAt: new Date().toISOString(), calls: [] };
  try {
    for (let i = 0; i < step.calls.length; i++) {
      const c = step.calls[i], s = state();
      const tag = `${prefix}-${String(i).padStart(2, '0')}-${c.tag || c.name}`;
      let r = await call(tag, c.name, subst(c.args || {}, s));
      // poll: { path: 'a.b', in: ['completed', 'failed'], intervalMs, timeoutMs } repete a MESMA chamada (job durável no servidor)
      if (c.poll && !r.isError) {
        const until = Date.now() + (c.poll.timeoutMs || 1800000), get = d => String(c.poll.path).split('.').reduce((o, k) => o?.[k], d);
        while (!c.poll.in.includes(get(r.data)) && Date.now() < until) { await new Promise(res => setTimeout(res, c.poll.intervalMs || 5000)); r = await call(tag, c.name, subst(c.args || {}, s)); if (r.isError) break; }
      }
      cost.calls.push({ tag, ms: r.ms, isError: !!r.isError });
      if (c.saveProject && !r.isError) fs.writeFileSync(stateFile, JSON.stringify({ ...s, pid: r.data.project?.id || r.data.id }, null, 2));
      if (r.isError && !c.allowError) throw new Error(`${tag} falhou`);
    }
  } finally {
    cost.totalMs = cost.calls.reduce((a, c) => a + c.ms, 0);
    fs.appendFileSync(path.join(OUT, 'cost.jsonl'), JSON.stringify(cost) + '\n');
    await client.close();
  }
}
main().catch(async e => { console.error(e.message || e); if (client) await client.close().catch(() => {}); process.exitCode = 1; });
