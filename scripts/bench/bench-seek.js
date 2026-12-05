#!/usr/bin/env node
'use strict';

/**
 * Latência de seek de um <video> no motor do editor (Chromium/Edge), como o preview faz ao arrastar o
 * playhead: currentTime → quadro pronto (requestVideoFrameCallback / seeked).
 *
 *   node scripts/bench/bench-seek.js <arquivo.mp4> [<outro.mp4> ...] [--seeks 40]
 *
 * Serve os arquivos por HTTP local com Range (como o backend) e faz seeks aleatórios reprodutíveis.
 */
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');

const argv = process.argv.slice(2);
const files = argv.filter(a => !a.startsWith('--') && fs.existsSync(a)).map(f => path.resolve(f));
const SEEKS = Number(argv[argv.indexOf('--seeks') + 1]) || 40;

function serve() {
  return new Promise(resolve => {
    const server = http.createServer((req, res) => {
      const idx = Number(new URL(req.url, 'http://x').searchParams.get('i'));
      if (!Number.isInteger(idx) || !files[idx]) { res.writeHead(200, { 'content-type': 'text/html' }); return res.end('<!doctype html><title>seek</title>'); }
      const file = files[idx];
      const size = fs.statSync(file).size;
      const m = /bytes=(\d*)-(\d*)/.exec(req.headers.range || '');
      if (m) {
        const start = m[1] ? +m[1] : 0, end = m[2] ? Math.min(+m[2], size - 1) : size - 1;
        res.writeHead(206, { 'content-type': 'video/mp4', 'accept-ranges': 'bytes', 'content-range': `bytes ${start}-${end}/${size}`, 'content-length': end - start + 1 });
        fs.createReadStream(file, { start, end }).pipe(res);
      } else {
        res.writeHead(200, { 'content-type': 'video/mp4', 'accept-ranges': 'bytes', 'content-length': size });
        fs.createReadStream(file).pipe(res);
      }
    });
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

async function main() {
  const server = await serve();
  const port = server.address().port;
  const puppeteer = require('puppeteer-core');
  const browserPath = [process.env.CREATIVE_STUDIO_BROWSER, ...[process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA].filter(Boolean).flatMap(p => [path.join(p, 'Microsoft/Edge/Application/msedge.exe'), path.join(p, 'Google/Chrome/Application/chrome.exe')])].filter(Boolean).find(p => fs.existsSync(p));
  const browser = await puppeteer.launch({ executablePath: browserPath, headless: true, args: ['--autoplay-policy=no-user-gesture-required'] });
  const out = [];
  try {
    for (let i = 0; i < files.length; i++) {
      const page = await browser.newPage();
      await page.goto(`http://127.0.0.1:${port}/`);
      const r = await page.evaluate(async (src, seeks) => {
        const v = document.createElement('video');
        v.muted = true; v.preload = 'auto'; v.src = src; document.body.appendChild(v);
        await new Promise((res, rej) => { v.onloadeddata = res; v.onerror = () => rej(new Error('load')); });
        const D = v.duration;
        let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
        const times = [];
        const once = t => new Promise(res => {
          const s = performance.now();
          const done = () => res(performance.now() - s);
          if (v.requestVideoFrameCallback) v.requestVideoFrameCallback(done); else v.addEventListener('seeked', done, { once: true });
          v.currentTime = t;
        });
        // scrub: saltos aleatórios (como clicar na régua) e passos curtos (como arrastar o playhead)
        for (let k = 0; k < seeks; k++) times.push(['jump', await once(rnd() * (D - 1))]);
        let t = D * 0.37;
        for (let k = 0; k < seeks; k++) { t = Math.min(D - 0.5, t + 0.2); times.push(['drag', await once(t)]); }
        const stat = arr => { const s = arr.slice().sort((a, b) => a - b); return { median: Math.round(s[Math.floor(s.length / 2)]), p90: Math.round(s[Math.floor(s.length * 0.9)]), max: Math.round(s[s.length - 1]) }; };
        return { duration: D, jump: stat(times.filter(x => x[0] === 'jump').map(x => x[1])), drag: stat(times.filter(x => x[0] === 'drag').map(x => x[1])) };
      }, `http://127.0.0.1:${port}/v?i=${i}`, SEEKS);
      out.push({ file: path.basename(files[i]), ...r });
      await page.close();
    }
  } finally { await browser.close(); server.close(); }
  console.log(JSON.stringify(out, null, 2));
}
main().catch(e => { console.error(e); process.exitCode = 1; });
