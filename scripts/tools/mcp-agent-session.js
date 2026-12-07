'use strict';

// Interactive external MCP client for evidence-backed acceptance. It does NOT
// choose edits or simulate an AI: the operator sends each tool call as JSONL.
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');
const root = path.resolve(__dirname, '../..');
const evidenceDir = process.argv[2] ? path.resolve(process.argv[2]) : require('../verify/lib/qa').outDir('mcp-agent-session', { persistent: true });
fs.mkdirSync(evidenceDir, { recursive: true });
const log = fs.existsSync(path.join(evidenceDir, 'agent-calls.json')) ? JSON.parse(fs.readFileSync(path.join(evidenceDir, 'agent-calls.json'), 'utf8')) : [];
async function main() {
  const client = new Client({ name: 'Codex-live-creative-director', version: '1.0.0' }, { capabilities: {} });
  const transport = new StdioClientTransport({ command: process.execPath, args: [path.join(root, 'src/mcp/stdio.js')], cwd: root, env: { ...process.env, CREATIVE_STUDIO_STORAGE: path.join(evidenceDir, 'workspace'), CREATIVE_STUDIO_DISABLE_SESSION_LOCK: '1' }, stderr: 'pipe' });
  transport.stderr?.on('data', b => fs.appendFileSync(path.join(evidenceDir, 'server.log'), b));
  await client.connect(transport);
  console.log(JSON.stringify({ connected: true, tools: (await client.listTools()).tools.length, storage: path.join(evidenceDir, 'workspace') }));
  const reader = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of reader) {
    if (!line.trim()) continue;
    try {
      const incoming = JSON.parse(line);
      const request = incoming.requestFile ? JSON.parse(fs.readFileSync(path.resolve(incoming.requestFile), 'utf8')) : incoming;
      if (request.close) break;
      const started = Date.now();
      const response = await client.callTool({ name: request.tool, arguments: request.args || {} }, undefined, { timeout: 12 * 60 * 1000 });
      const text = response.content.find(c => c.type === 'text')?.text || '{}';
      let data; try { data = JSON.parse(text); } catch { data = { text }; }
      const media = [];
      for (const content of response.content.filter(c => ['image', 'audio'].includes(c.type))) {
        const ext = content.mimeType === 'image/png' ? 'png' : content.mimeType?.startsWith('image') ? 'jpg' : 'mp3';
        const file = path.join(evidenceDir, `call-${log.length + 1}-${media.length + 1}.${ext}`);
        fs.writeFileSync(file, Buffer.from(content.data, 'base64')); media.push({ file, mimeType: content.mimeType });
      }
      const receipt = { at: new Date().toISOString(), tool: request.tool, args: request.args || {}, result: data, media, isError: Boolean(response.isError), elapsedMs: Date.now() - started };
      log.push(receipt); fs.writeFileSync(path.join(evidenceDir, 'agent-calls.json'), JSON.stringify(log, null, 2));
      console.log(JSON.stringify(receipt));
    } catch (e) { console.log(JSON.stringify({ error: e.message })); }
  }
  await client.close();
}
main().catch(e => { console.error(e); process.exitCode = 1; });
