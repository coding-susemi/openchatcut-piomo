import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'vite';
import { ffmpegBin } from '../media-binaries.ts';

// Opt-in: npx tsx src/media/previewMedia.verify.ts --chrome (CHROME_BIN overrides discovery).
const dir = await mkdtemp(join(tmpdir(), 'occ-proxy-chrome-'));
const gates = new Map(['direct.mp4', 'prores.mov'].map(name => [name, {
  held: Promise.withResolvers<void>(), release: Promise.withResolvers<void>(), calls: 0,
}]));
const result = Promise.withResolvers<string>();
let broken = false, badReads = 0, rawProResReads = 0;
const vite = await createServer({
  configFile: false, publicDir: false, cacheDir: join(dir, 'vite'), logLevel: 'error',
  optimizeDeps: { entries: ['server/preview-qa/mounted.tsx'] },
  server: { host: '127.0.0.1', port: 0, fs: { allow: [process.cwd(), await realpath('node_modules')] } },
  plugins: [{ name: 'preview-qa', configureServer(server) {
    server.middlewares.use(async (req, res, next) => {
      const url = new URL(req.url!, 'http://localhost'), path = url.pathname;
      if (path.startsWith('/qa/') || path.startsWith('/api/') || path.startsWith('/media/') || path === '/fixture') {
        console.log('Chrome request:', req.url);
      }
      const src = url.searchParams.get('src')?.split('/').at(-1) ?? '';
      const gate = gates.get(src);
      if (path === '/fixture') {
        res.setHeader('Content-Type', 'text/html');
        // Exercise @remotion/media's real native-video fallback (devices without WebCodecs).
        res.end(`<script>delete window.VideoDecoder</script><style>.cc-preview-stage{height:240px;width:240px;display:grid;place-items:center}</style><div id="root"></div><script type="module">
          import('/server/preview-qa/mounted.tsx').catch(e=>fetch('/qa/result',{method:'POST',body:String(e)}));
        </script>`);
      } else if (path === '/api/preview-proxy' && gate) {
        const codec = src.endsWith('.mov') ? 'prores' : 'h264';
        res.setHeader('Content-Type', 'application/json');
        if (url.searchParams.has('codecOnly')) { res.end(JSON.stringify({ codec })); return; }
        gate.calls++; gate.held.resolve(); await gate.release.promise;
        res.end(JSON.stringify({ source: { src: '/media/uploads/'+src, codec }, proxy: {
          status: 'ready', reason: 'compatibility', previewSrc: `/qa/${src}-proxy.mp4`,
        } }));
      } else if (path === '/qa/held' && gate) { await gate.held.promise; res.end(); }
      else if (path === '/qa/release' && gate) { gate.release.resolve(); res.end(); }
      else if (path === '/qa/break-master') { broken = true; res.end(); }
      else if (path === '/media/uploads/prores.mov') { rawProResReads++; res.writeHead(404).end(); }
      else if (path === '/media/uploads/direct.mp4' || path.endsWith('-proxy.mp4')) {
        const master = path === '/media/uploads/direct.mp4';
        const bytes = master && broken ? (badReads++, Buffer.from('not a video'))
          : await readFile(join(dir, master ? 'blue.mp4' : 'red.mp4'));
        res.writeHead(200, { 'Cache-Control': 'no-store', 'Content-Type': 'video/mp4', 'Content-Length': bytes.length }).end(bytes);
      } else if (path === '/qa/result') {
        let message = ''; for await (const chunk of req) message += String(chunk);
        res.end(); result.resolve(message);
      } else next();
    });
  } }],
});
try {
  for (const color of ['red', 'blue']) execFileSync(ffmpegBin(), ['-loglevel', 'error', '-f', 'lavfi', '-i',
    `color=${color}:size=64x64:rate=24:duration=2`, '-c:v', 'libx264', '-movflags', '+faststart', join(dir, color+'.mp4')]);
  await vite.listen();
  const addr = vite.httpServer!.address(); assert.ok(addr && typeof addr !== 'string');
  const executable = process.env.CHROME_BIN || [
    'C:/Program Files/Google/Chrome/Application/chrome.exe', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome', '/usr/bin/chromium',
  ].find(existsSync);
  assert.ok(executable, 'Set CHROME_BIN to installed Chrome');
  const child = spawn(executable, [`--user-data-dir=${join(dir, 'profile')}`, '--headless=new',
    '--disable-background-networking', '--no-first-run', '--no-default-browser-check', '--autoplay-policy=no-user-gesture-required',
    `http://127.0.0.1:${addr.port}/fixture`], { stdio: 'ignore' });
  const closed = once(child, 'close');
  const timer = setTimeout(() => result.resolve('Chrome fixture timeout'), 75000);
  try {
    assert.equal(await Promise.race([result.promise, closed.then(() => 'Chrome exited before reporting')]), 'PASS');
    assert.equal(rawProResReads, 0);
    assert.ok(badReads > 0, 'Chrome must actually fail to decode the master');
    assert.deepEqual([...gates.values()].map(g => g.calls), [1, 1]);
    console.log('Chrome PASS: pending placeholder/no decoder error; released red proxy frame; blue master decode error → red proxy frame and seek, same Player.');
  } finally { clearTimeout(timer); child.kill(); await closed; }
} finally {
  for (const g of gates.values()) { g.held.resolve(); g.release.resolve(); }
  await vite.close(); await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
}
