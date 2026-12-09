// Optional local Chromium check. Neither the editor profile nor the user's uploads are touched.
import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { createServer } from 'vite';
import { SegmentPreviewStore } from './store.ts';
import { serveSegment } from './http.ts';
import type { SegmentSpec } from './renderer.ts';
import { wavSource } from '../../src/editor/tickAudioOutput.ts';
const root = await mkdtemp(join(tmpdir(), 'occ-segment-browser-'));
const store = new SegmentPreviewStore(join(root, 'store'));
const require = createRequire(import.meta.url);
let posts = 0;
let lookups = 0;
const coldStarts = new Map<string, number>(), coldMs = new Map<string, number>(), warmMs = new Map<string, number>();
const audio: SegmentSpec[] = [];
const samples = Float32Array.from({ length: 6000 }, (_, i) => 0.2 * Math.sin(i * 2 * Math.PI * 440 / 48000));
const tone = Buffer.from(wavSource([samples]).split(',')[1], 'base64');
const vite = await createServer({
  configFile: false, cacheDir: join(root, 'vite'), publicDir: false,
  server: { host: '127.0.0.1', port: 0, fs: { allow: [process.cwd(), await realpath('node_modules'), root] } },
  optimizeDeps: { entries: ['server/segment-cache/player.qa.tsx'] },
  plugins: [{ name: 'segment-qa', configureServer(server) {
    server.middlewares.use('/api/segment-preview', (req, res) => {
      const spec: SegmentSpec = JSON.parse(new URL(req.url!, 'http://localhost').searchParams.get('spec')!);
      const entered = performance.now();
      res.once('finish', () => {
        if (spec.kind !== 'video') return;
        if (req.method === 'HEAD' && res.statusCode === 404) coldStarts.set(spec.cacheKey, entered);
        if (req.method === 'HEAD' && res.statusCode === 200) warmMs.set(spec.cacheKey, performance.now() - entered);
        if (req.method === 'POST' && res.statusCode === 204) coldMs.set(spec.cacheKey, performance.now() - coldStarts.get(spec.cacheKey)!);
      });
      if (req.method === 'HEAD') lookups++;
      if (req.method === 'POST') {
        if (spec.kind === 'video') posts++; else audio.push(spec);
      }
      void serveSegment(req, res, store).catch(e => { console.error(e); res.writeHead(500).end(); });
    });
    server.middlewares.use('/tone.wav', (_req, res) => { res.writeHead(200, { 'Content-Type': 'audio/wav', 'Content-Length': tone.length }); res.end(tone); });
    server.middlewares.use('/fixture', (_req, res) => {
      res.setHeader('Content-Type', 'text/html');
      res.end('<style>body{margin:0}.cc-preview-stage{height:240px;width:240px;display:grid;place-items:center}.cc-preview-hover-frame{display:none}</style><div id="root"></div><script type="module" src="/server/segment-cache/player.qa.tsx"></script>');
    });
  } }],
});
try {
  await vite.listen();
  const serverAddress = vite.httpServer!.address();
  assert.ok(serverAddress && typeof serverAddress !== 'string');
  const script = join(root, 'capture.cjs');
  await writeFile(script, `
const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
app.setPath('userData', ${JSON.stringify(join(root, 'browser'))});
app.commandLine.appendSwitch('autoplay-policy','no-user-gesture-required');
const wait = ms => new Promise(r => setTimeout(r, ms));
app.whenReady().then(async () => {
 const w = new BrowserWindow({show:false,width:700,height:500,webPreferences:{backgroundThrottling:false}});
 w.webContents.on('console-message', (_e, d) => { if(d.level === 'error') console.error(d.message); });
 const js = code => w.webContents.executeJavaScript(code);
 await w.loadURL('http://127.0.0.1:${serverAddress.port}/fixture');
 async function ready() { for(let i=0;i<200;i++) { if(await js('!!window.qaReady')) return; await wait(200); } throw Error('no warm preview'); }
 async function pixel(frame) {
   await js('qaSeek('+frame+')'); await wait(200);
   if(frame===0) {
     let decoded=false;
     for(let i=0;i<100;i++){
       decoded=await js('Array.from(document.querySelectorAll(".cc-preview-canvas video")).some(v=>v.readyState>=2 && v.currentSrc.split("#")[0]===new URL(window.qaPictureSrc,location.href).href)');
       if(decoded)break;await wait(25);
     }
     assert.ok(decoded,'current cache key did not reach video decoder: '+await js('JSON.stringify([qaPictureSrc,...Array.from(document.querySelectorAll("video"),v=>[v.currentSrc,v.readyState])])'));
     await js('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))');
   }
   const pt = await js('(()=>{const r=document.querySelector(".cc-preview-canvas").getBoundingClientRect();return {x:Math.floor(r.x+r.width/2),y:Math.floor(r.y+r.height/2),width:1,height:1}})()');
   return (await w.capturePage(pt)).toBitmap()[0];
 }
 for(const [stage,value] of [['before',255],['edit',0],['undo',255]]) {
   if(stage!=='before'){await js(stage==='edit'?'qaEdit()':'qaUndo()');await wait(100);}
   await ready(); const first=await pixel(0);
   assert.ok(await js('!!document.querySelector(".cc-preview-canvas video[src*=segment-preview]")'), 'no cached player video');
   const pair=[first,await pixel(1)];
   assert.ok(!await js('!!document.querySelector(".cc-preview-canvas video[src*=segment-preview]")'), 'cached video mounted at split');
   assert.ok(pair.every(v=>Math.abs(v-value)<=2), stage+': '+pair); console.log(stage+' Chromium pixels '+pair);
   if(stage==='before'){await js('qaSelect()');await wait(150);}
 }
 const bar = id => js('Array.from(document.querySelectorAll("#bar-'+id+' span"),e=>getComputedStyle(e).backgroundColor)');
 assert.deepEqual(await bar('left'),['rgb(55, 181, 109)']); assert.deepEqual(await bar('right'),[]);
 await js('qaCostly()');await wait(200);assert.deepEqual(await bar('left'),['rgb(226, 85, 85)']);
 assert.equal(await js('qaNativeNeed'),'None');assert.deepEqual(await bar('native'),[]);
 await js('qaLegacy()'); await wait(200);assert.deepEqual(await bar('left'),['rgb(219, 171, 65)']);
 console.log('mounted RenderBarOverlay: green/warm, yellow/realtime, red/render, no bar/native or split');
 async function pixels(selector,frame) {
   await js('qaSeek('+frame+')');await wait(200);
   const rect=await js('(()=>{const r=document.querySelector('+JSON.stringify(selector)+').getBoundingClientRect();return {x:Math.round(r.x),y:Math.round(r.y),width:Math.round(r.width),height:Math.round(r.height)}})()');
   return {rect,bytes:(await w.capturePage(rect)).toBitmap()};
 }
 const legacy=[await pixels('.cc-preview-canvas',0),await pixels('.cc-preview-canvas',1)];
 assert.ok(new Set(legacy[0].bytes).size>4,'legacy scene must not be a blank screenshot');
 const {width,height}=legacy[0].rect;
 await js('qaBaseline(true)');await wait(200);
 await js('Object.assign(document.querySelector(".qa-baseline").style,{width:"'+width+'px",height:"'+height+'px"})');
 for(let n=0;n<2;n++){
   const live=await pixels('.qa-baseline',n); assert.deepEqual(live.bytes,legacy[n].bytes);
   console.log('legacy frame '+n+' same-run live baseline: '+live.bytes.length+' BGRA bytes, zero differences');
 }
 await js('qaBaseline(false)');await wait(200);
 for(const offset of [0,1]){
   await js('qaSound('+offset+')');await wait(100);
   let ready=false;
   for(let i=0;i<150;i++){ if(await js('!!window.qaSoundReady')){ready=true;break;} await wait(100); }
   assert.ok(ready,'no cached PCM for offset '+offset);
   const inputs=await js('qaExport()');
   assert.deepEqual(inputs.refs,['/tone.wav']);
   assert.ok(inputs.preview.length===2 && inputs.preview.every(x=>x.startsWith('blob:')&&!inputs.refs.includes(x)));
   console.log('warm export plan: /tone.wav master only, both Player preview artifacts excluded');
   const pcm=[];
   for(const f of [offset,offset+2]){
     await js('qaSeek('+f+')'); await wait(180);
     pcm.push(...await js('qaPcm()'));
   }
   const exactCount=offset===0?4804:4805;
   assert.equal(pcm.length,exactCount);
   const master=Buffer.from(${JSON.stringify(tone.toString('base64'))},'base64');
   // Independent integer NTSC clock, not chunkSample() or a cache field.
   const boundary=f=>Math.floor(f*48000*1001/30000),start=boundary(offset);
   const reference=Buffer.from(master.subarray(0,44+exactCount*2));
   reference.writeUInt32LE(reference.length-8,4); reference.writeUInt32LE(exactCount*2,40);
   for(let f=0;f<3;f++) for(let n=boundary(offset+f);n<boundary(offset+f+1);n++){
     const i=n-start,expected=Math.round(master.readInt16LE(44+i*2)*f/2);
     reference.writeInt16LE(expected,44+i*2);
     assert.equal(Math.round(pcm[i])||0,expected||0,'signed PCM mismatch at sample '+i);
   }
   const control=await js('qaReferencePcm('+JSON.stringify('data:audio/wav;base64,'+reference.toString('base64'))+')');
   assert.equal(control.length,exactCount);
   const maxDelta=pcm.reduce((n,s,i)=>Math.max(n,Math.abs(s-control[i])),0);
   assert.equal(maxDelta,0,'Player decoded output must exactly equal the independent reference decoded in Chromium');
   console.log('Player captureStream decoded output offset='+offset+': '+pcm.length+' samples, maxDelta='+maxDelta+' LSB');
 }
}).then(()=>app.exit(0),e=>{console.error(e);app.exit(1)});
`);
  const proc = spawn(require('electron') as string, [script], { stdio: 'inherit' });
  const timer = setTimeout(() => proc.kill(), 90_000);
  try {
    const status = await new Promise<number | null>((resolve, reject) => { proc.once('error', reject); proc.once('close', resolve); });
    assert.equal(status, 0);
    assert.equal(posts, 2, 'undo/legacy must not encode');
    assert.equal(lookups, 7, 'three picture plans plus four PCM segments; selection and legacy do not request jobs');
    assert.equal(warmMs.size, 1);
    for (const [key, warm] of warmMs) {
      const cold = coldMs.get(key)!;
      assert.ok(cold >= 2 * warm);
      console.log(`Chromium regeneration: cold lookup + live composition + publish ${cold.toFixed(1)}ms; undo hit ${warm.toFixed(1)}ms`);
    }
    assert.equal(audio.length, 4, 'two PCM pieces each at distinct NTSC phases');
  } finally { clearTimeout(timer); }
} finally { await vite.close(); await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
console.log('Chromium segment Player QA PASS');
