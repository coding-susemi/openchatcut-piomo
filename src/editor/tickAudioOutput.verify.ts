import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { build } from 'esbuild';
import { openBrowser } from '@remotion/renderer';
import { ffmpegBin } from '../../server/media-binaries';
import { materializeServerExportMedia } from '../../server/plugins/export-media-plan';
import { fineTrim } from '../components/timeline/timelineTickDrag';
import { keptTickSegments } from '../transcript/edit';
import { reduce } from './reducerTimeline';
import { timingPatch } from './reducerTickTiming';
import { tickAudioOutput, renderTickPcm, tickPcmSource, wavSource } from './tickAudioOutput';
import { frameRateFromFps, TICKS_PER_SECOND } from './ticks';
import { continuousVideoAudioGroups, legacyVisualVideoGroups, sharedVisualDecoder } from './transitionAudio';
import type { TimelineItem, TimelineState } from './types';

const fps = 30, rate = frameRateFromFps(fps), sample = 5292000n, frame = TICKS_PER_SECOND / 30n;
const clip = (id: string, start: bigint, duration: bigint, source = 0n): TimelineItem => ({
  id, track: 'A1', kind: 'audio', name: id, src: wavSource([Float32Array.of(1, 0, 0)]),
  ...timingPatch(start, duration, source, rate),
});
const state = (items: TimelineItem[]): TimelineState => ({ fps, width: 20, height: 20, selectedId: null, items });
const impulse = clip('impulse', sample, 2n * sample);
const output = tickAudioOutput(impulse, fps);
assert.equal(output.native, false);
const materialized = await materializeServerExportMedia(state([impulse]));
const exporter = materialized.plan.audioWindows[0]!.output;
for (const [label, plan] of [['export', exporter]] as const) {
  const pcm = renderTickPcm(plan, 0, 4, index => index === 0 ? 1 : 0);
  assert.deepEqual([...pcm], [0, 1, 0, 0]);
  const src = await tickPcmSource(impulse.src!, plan, 0, 4, new AbortController().signal);
  assert.ok(src);
  const wav = Buffer.from(src.split(',')[1]!, 'base64');
  assert.equal(wav.readInt16LE(44), 0);
  assert.ok(wav.readInt16LE(46) >= 32765);
  console.log(`${label} PCM: sample 0 silent, impulse at sample ${pcm.indexOf(1)}`);
}
await materialized.cleanup();

const a = clip('a', 0n, 2n * sample), b = clip('b', 3n * sample, sample);
const touching = reduce(state([a, b]), { type: 'retime', id: 'b', startTick: (2n * sample).toString() });
assert.equal(touching.items[1]!.startTick, (2n * sample).toString());
assert.equal(reduce(touching, { type: 'retime', id: 'b', startTick: sample.toString() }), touching);

const linked = { ...state([clip('v', 0n, frame), { ...clip('m', 0n, frame), track: 'A2' }]),
  linkGroups: [{ id: 'av', mode: 'linked' as const, anchorItemId: 'v', itemIds: ['v', 'm'] }] };
const patch = fineTrim({ ...linked.items[0]!, sourceSampleRateHz: 44100 }, fps, true, 1)!;
const trimmed = reduce(linked, { type: 'retime', id: 'v', ...patch });
for (const item of trimmed.items) {
  assert.equal(item.startTick, '5760000');
  assert.equal(item.srcInTick, '5760000');
  assert.equal(BigInt(item.durationTicks!), frame - 5760000n);
  assert.equal(BigInt(item.startTick!) + BigInt(item.durationTicks!), frame, 'linked trim keeps the original right edge');
}
assert.equal(tickAudioOutput(trimmed.items[0]!, fps, 44100).source, 1);
const runs = keptTickSegments([{ text: 'a', start: 1, end: 11 }, { text: 'b', start: 15, end: 20 }],
  new Set([1]), fps, {});
assert.equal(runs[0]!.duration, TICKS_PER_SECOND / 100n);

const video = (it: TimelineItem): TimelineItem => ({ ...it, kind: 'video', track: 'V1' });
const first = video(clip('first', sample, frame));
const second = video(clip('second', sample + frame, frame, frame));
assert.equal(continuousVideoAudioGroups([first, second], [], fps).length, 1);
const group = { ...first, durationTicks: (frame * 2n).toString(), durationInFrames: 2 };
const pcmOf = (it: TimelineItem) => renderTickPcm(tickAudioOutput(it, fps), 0, 3202, i => Math.sin(i));
const p = pcmOf(first), q = pcmOf(second);
assert.deepEqual(pcmOf(group), p.map((n, i) => n + q[i]!));
const fast = { ...second, durationInFrames: 220, durationTicks: (220n * frame).toString(), playbackRate: 1.005 };
assert.equal(continuousVideoAudioGroups([first, fast], [], fps).length, 0);
assert.deepEqual(legacyVisualVideoGroups([first, fast])[0], [first, fast]);
const pos = 201 * 1600 + 1;
assert.equal(renderTickPcm(tickAudioOutput(first, fps), pos, pos + 1, () => 1)[0], 0);
assert.equal(renderTickPcm(tickAudioOutput(fast, fps), pos, pos + 1, () => 1)[0], 1);
const decoder = sharedVisualDecoder(legacyVisualVideoGroups([first, fast])[0]![0]!);
assert.equal(decoder.muted, true);
const pictureFrame = 202;
const legacyFrame = decoder.trimBefore + Math.floor((pictureFrame - first.startFrame) * decoder.playbackRate);
const changedFrame = fast.srcInFrame! + Math.floor((pictureFrame - fast.startFrame) * fast.playbackRate);
const pixels = execFileSync(ffmpegBin(), ['-v', 'error', '-f', 'lavfi', '-i',
  "color=r=30:s=16x16:d=7,geq=lum='60+mod(N*31,150)':cb=90:cr=170", '-f', 'framemd5', '-'], { encoding: 'utf8' })
  .split(/\r?\n/).filter(line => /^\d+,/.test(line)).map(line => line.split(',').at(-1)!.trim());
assert.ok(pixels[pictureFrame]);
assert.equal(pixels[legacyFrame], pixels[pictureFrame], 'legacy visual clock preserves the picture 201f into clip 2');
assert.notEqual(pixels[changedFrame], pixels[pictureFrame], 'fixture discriminates using the independent audio clock for picture');
console.log(`Frame ${pictureFrame} pixels=${pixels[legacyFrame]} (incorrect frame ${changedFrame}=${pixels[changedFrame]})`);
console.log('Linked trim: each clip lost 5760000 ticks, right edges unchanged:', frame.toString());

// Browser fixture observes the real @remotion/media decoder mounts and forwards every
// prop unchanged. No timing helper is substituted. Fetch observation distinguishes a
// WAV handed to an actual decoder from a URI merely computed or left in React state.
const decoderObserver = `
import React, {useLayoutEffect, useRef} from 'react';
import {useCurrentFrame} from 'remotion';
import {Audio as RealAudio, Video as RealVideo} from '@remotion/media';
function observe(Component, kind) {
  return function ObservedDecoder(props) {
    const key = useRef(Symbol()), frame = useCurrentFrame();
    useLayoutEffect(() => {
      const volume = typeof props.volume === 'function' ? props.volume(frame) : (props.volume ?? 1);
      window.mounts.set(key.current, {kind, src: props.src, muted: props.muted || !volume, volume, frame});
      return () => {window.mounts.delete(key.current)};
    });
    return React.createElement(Component, props);
  };
}
export const Audio = observe(RealAudio, 'audio'), Video = observe(RealVideo, 'video');
`;

const app = `
import React from 'react';
import {createRoot} from 'react-dom/client';
import {Player} from '@remotion/player';
import {TimelineComposition} from './src/editor/TimelineComposition';
window.mounts = new Map(); const fetched = new Set();
const realFetch = window.fetch;
window.fetch = async (...args) => {
  const response = await realFetch(...args);
  fetched.add(typeof args[0] === 'string' ? args[0] : args[0].url || String(args[0]));
  return response;
};
// Parallel, read-only tap after the Player master gain. The original connection is
// untouched; the tap's output is always zero. Capture impulses, not decoder starts.
const connect = AudioNode.prototype.connect, live = [];
let taps = 0, ended = false;
AudioNode.prototype.connect = function(dest,...args) {
  const result = connect.call(this,dest,...args);
  if(dest === this.context.destination && this instanceof GainNode) {
    const ctx = this.context, bus = this;
    ctx.audioWorklet.addModule('/tap.js').then(()=>{
      const tap = new AudioWorkletNode(ctx,'output-probe');
      tap.port.onmessage = e => live.push(...e.data);
      connect.call(bus,tap); connect.call(tap,dest); taps++;
    });
  }
  return result;
};
const mode=location.pathname.slice(1), src=location.origin+'/camera.mov', ref=React.createRef();
const base={kind:'video',name:'camera',track:'v',src,width:64,height:48,srcInFrame:0};
const timed=(id, start, length, source, rate=1)=>({...base,id,startFrame:Math.round(start/1600),
  durationInFrames:Math.max(1,Math.round(length/1600)),srcInFrame:source/1600,playbackRate:rate,
  startTick:String(start*5292000),durationTicks:String(length*5292000),srcInTick:String(source*5292000)});
const a=timed('a',1,16000,0), b=timed('b',16001,16000,16000);
const items = mode==='impulse' ? [{...timed('impulse',1,2,0),kind:'audio',track:'a',src:'/impulse.wav'}]
  : mode==='ungrouped' ? [a,{...b,src:src+'?independent-decoder'}]
  : mode==='mixed' || mode==='live' ? [a,{...b,playbackRate:1.005}]
  : mode==='pixels' ? [a,{...timed('b',16001,368000,16000,1.005)}]
  : mode==='legacy' ? [timed('reference',1,384000,0)]
  : mode==='wrong' ? [timed('independent',0,368000,16000,1.005)]
  : [a,b];
const initialFrame=mode==='pixels'||mode==='legacy'?211:mode==='wrong'?201:mode==='impulse'||mode==='live'?0:10;
const state={items,selectedId:null,fps:30,width:64,height:48,trackOrder:['v','a'],tracks:{v:{kind:'video'},a:{kind:'audio'}}};
createRoot(document.querySelector('#app')).render(<Player ref={ref} component={TimelineComposition}
  initialFrame={initialFrame} durationInFrames={['pixels','legacy','wrong'].includes(mode)?240:30}
  fps={30} compositionWidth={64} compositionHeight={48} inputProps={{state,browserRenderer:true}}
  style={{width:64,height:48}}/>);
window.result=()=>({
  audio:[...window.mounts.values()].filter(x=>x.kind==='audio').map(x=>({...x,from:ref.current.getCurrentFrame()-x.frame,fetched:fetched.has(x.src)})),
  video:[...window.mounts.values()].filter(x=>x.kind==='video').map(x=>({muted:x.muted})), taps,ended,live
});
window.play=()=>{ref.current.addEventListener('ended',()=>{ended=true});ref.current.play()};
`;

async function mountedPlayerProof() {
  const repo = fileURLToPath(new URL('../../', import.meta.url));
  // `--git-common-dir` resolves to the main checkout even in a linked worktree.
  const common = execFileSync('git', ['rev-parse', '--git-common-dir'], { cwd: repo, encoding: 'utf8' }).trim();
  const evidence = join(dirname(resolve(repo, common)), '.omo/evidence/fap/t5-player');
  await mkdir(evidence, { recursive: true });
  const bundle = await build({
    stdin: { contents: app, resolveDir: repo, loader: 'tsx' }, bundle: true, write: false,
    jsx: 'automatic', resolveExtensions: ['.ts', '.tsx', '.js', '.jsx', '.json'],
    define: { 'process.env.NODE_ENV': '"production"', 'import.meta.env.DEV': 'false' },
    loader: { '.frag': 'text', '.vert': 'text', '.glsl': 'text', '.css': 'empty' },
    plugins: [{ name: 'observe-real-media-mounts', setup(builder) {
      builder.onResolve({ filter: /^@remotion\/media$/ }, args => args.importer.endsWith('TimelineMediaLayer.tsx')
        ? { path: 'observed', namespace: 'probe' } : undefined);
      builder.onLoad({ filter: /.*/, namespace: 'probe' }, () => ({ contents: decoderObserver, resolveDir: repo, loader: 'js' }));
    } }],
  });
  // Lossless PCM, two distinct impulses. Marker 2 moves by exactly 40 samples
  // at 1.005x; using the picture clock for audio is therefore observable.
  const markers = new Float32Array(48000 * 8);
  markers[4800] = 0.5; markers[24040] = -0.75;
  const wav = (pcm: Float32Array) => Buffer.from(wavSource([pcm]).split(',')[1]!, 'base64');
  const media = execFileSync(ffmpegBin(), ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=red:s=64x48:r=30:d=8',
    '-f', 'wav', '-i', 'pipe:0', '-vf', "geq=lum='60+mod(N*31,150)':cb=90:cr=170",
    '-c:v', 'libx264', '-bf', '0', '-c:a', 'pcm_s16le', '-movflags', 'frag_keyframe+empty_moov', '-f', 'mov', 'pipe:1'],
  { input: wav(markers) });
  const server = createServer((req, res) => {
    const path = req.url?.split('?')[0];
    if (path === '/tap.js') {
      res.setHeader('Content-Type', 'application/javascript');
      return res.end(`registerProcessor('output-probe',class extends AudioWorkletProcessor {
        process(inputs) {
          const d=inputs[0]?.[0], peaks=[];
          if(d) for(let i=0;i<d.length;i++) if(Math.abs(d[i])>0.15) peaks.push([currentFrame+i,d[i]]);
          if(peaks.length) this.port.postMessage(peaks);
          return true;
        }
      });`);
    }
    if (path === '/app.js') { res.setHeader('Content-Type', 'application/javascript; charset=utf-8'); return res.end(bundle.outputFiles[0]!.contents); }
    if (path === '/impulse.wav' || path === '/camera.mov') {
      const data = path === '/impulse.wav' ? wav(Float32Array.of(1, 0, 0)) : media;
      res.setHeader('Content-Type', path === '/impulse.wav' ? 'audio/wav' : 'video/quicktime');
      res.setHeader('Accept-Ranges', 'bytes');
      const range = /bytes=(\d+)-(\d*)/.exec(req.headers.range ?? '');
      if (!range) return res.end(data);
      const lo = Number(range[1]), hi = Math.min(range[2] ? Number(range[2]) : data.length - 1, data.length - 1);
      if (lo > hi) { res.statusCode = 416; return res.end(); }
      res.writeHead(206, { 'Content-Range': `bytes ${lo}-${hi}/${data.length}` }); return res.end(data.subarray(lo, hi + 1));
    }
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end('<body style="margin:0"><div id="app"></div><script src="/app.js"></script></body>');
  });
  const executable = [process.env.CHROME_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome', '/usr/bin/chromium']
    .find((p): p is string => !!p && existsSync(p));
  const browser = await openBrowser('chrome', { browserExecutable: executable, chromeMode: 'chrome-for-testing' });
  try {
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    const address = server.address(); assert.ok(address && typeof address !== 'string');
    const page = await browser.newPage({ context: () => null, logLevel: 'error', indent: false, pageIndex: 0,
      onBrowserLog: null, onLog: () => {} });
    const client = page._client();
    const visit = (name: string) => page.goto({ url: `http://127.0.0.1:${address.port}/${name}`, timeout: 20000 });
    const evaluate = async <T,>(expression: string): Promise<T> => {
      const { value } = await client.send('Runtime.evaluate', { expression, returnByValue: true, userGesture: true });
      assert.ok(!value.exceptionDetails, value.exceptionDetails?.exception?.description);
      return value.result.value as T;
    };
    const until = async <T,>(label: string, probe: () => Promise<T | undefined>) => {
      const deadline = Date.now() + 15000;
      do {
        const value = await probe();
        if (value !== undefined) return value;
        await new Promise(r => setTimeout(r, 75));
      } while (Date.now() < deadline);
      throw Error(`Timed out: ${label}`);
    };
    type Mounts = {
      audio: { src: string; from: number; volume: number; muted: boolean; fetched: boolean }[];
      video: { muted: boolean }[]; ended: boolean; taps: number; live: [number, number][];
    };
    const snapshot = () => evaluate<Mounts | undefined>('window.result?.()');
    const mounted = async (name: string, count: number) => {
      await visit(name);
      return until(`${name}: ${count} actual decoded WAV mounts`, async () => {
        const s = await snapshot();
        if (!s || s.audio.length < count || !s.audio.every(x => x.fetched)) return;
        assert.equal(s.audio.length, count);
        assert.ok(s.video.every(x => x.muted), 'no picture decoder contributes duplicate sound');
        return s;
      });
    };
    // Mix only the actual fetched decoder inputs, at the observed enclosing Sequence
    // positions and gains, not positions or rates calculated by the timing helpers.
    const mix = (s: Mounts) => {
      const channels = s.audio.map(voice => {
        assert.match(voice.src, /^data:audio\/wav;base64,/); assert.ok(!voice.muted);
        const bytes = Buffer.from(voice.src.split(',')[1]!, 'base64');
        assert.equal(bytes.readUInt32LE(24), 48000); assert.equal(bytes.readUInt16LE(22), 1);
        return { ...voice, bytes, offset: 1600 * voice.from, length: (bytes.length - 44) / 2 };
      });
      const pcm = new Int32Array(Math.max(...channels.map(c => c.offset + c.length)));
      for (const c of channels) for (let i = 0; i < c.length; i++) pcm[c.offset + i]! += c.volume * c.bytes.readInt16LE(44 + 2 * i);
      return pcm;
    };
    const peaks = (pcm: Int32Array) => Array.from(pcm.entries()).filter(([,v]) => Math.abs(v) > 100);
    const impulsePcm = mix(await mounted('impulse', 1));
    const assertWavPrefix = (prefix: number[]) => assert.deepEqual(prefix, [0, 32766, 0]);
    const prefix = [...impulsePcm.slice(0, 3)];
    assertWavPrefix(prefix);
    assert.deepEqual(peaks(impulsePcm), [[1, 32766]]);
    assert.throws(() => assertWavPrefix([0, 32766, 99]), { code: 'ERR_ASSERTION' });
    console.log('Mounted Player WAV prefix:', prefix, '; rejected corrupt prefix [0, 32766, 99]');
    const grouped = mix(await mounted('grouped', 1)), independent = mix(await mounted('ungrouped', 2));
    const assertPcmLength = (pcm: Int32Array) => assert.equal(pcm.length, 33_600);
    assertPcmLength(grouped);
    assertPcmLength(independent);
    assert.throws(() => assertPcmLength(grouped.subarray(1)), { code: 'ERR_ASSERTION' });
    assert.deepEqual(peaks(grouped), [[4801, 16384], [24041, -24576]]);
    assert.deepEqual(grouped, independent, 'all samples match, including the single-sample phase and seam');
    const unequal = mix(await mounted('mixed', 2));
    assert.deepEqual(peaks(unequal), [[4801, 16384], [24001, -24576]]);
    console.log(`Grouped (1 decoder) vs ungrouped (2): ${grouped.length} identical samples; mixed-rate peaks`, peaks(unequal));

    // Independent FFmpeg reference gates readiness. Black/blank/transient frames
    // cannot qualify even if two Players happen to produce identical screenshots.
    const colorAt = (n: number) => execFileSync(ffmpegBin(), ['-v','error','-i','pipe:0','-vf',`select=eq(n\\,${n})`,
      '-frames:v','1','-pix_fmt','rgb24','-f','rawvideo','pipe:1'], { input: media }).subarray(0, 3);
    const hashes: string[] = [];
    for (const [name, n] of [['pixels', 211], ['legacy', 211], ['wrong', 212]] as const) {
      await visit(name);
      const expected = colorAt(n), other = colorAt(n === 211 ? 212 : 211);
      const distance = (a: Buffer, b: Buffer) => Math.hypot(...Array.from(a, (v, i) => v - b[i]!));
      const separation = distance(expected, other);
      assert.ok(separation > 40, 'neighboring frames must be distinguishable');
      const png = await until(`${name} displays source frame ${n}`, async () => {
        const { value } = await client.send('Page.captureScreenshot', { format:'png', clip:{ x:0, y:0, width:64, height:48, scale:1 } });
        const data = Buffer.from(value.data, 'base64');
        const rgb = execFileSync(ffmpegBin(), ['-v','error','-i','pipe:0','-pix_fmt','rgb24','-f','rawvideo','pipe:1'], { input:data });
        const center = rgb.subarray(3*(24*64+32), 3*(24*64+32)+3);
        // Chrome and FFmpeg have different YUV conversion matrices. Use disjoint
        // readiness neighborhoods, then compare the actual Chrome PNG bytes exactly.
        return distance(center, expected) < separation / 2 ? data : undefined;
      });
      const path = join(evidence, `${name}-clip2-plus201.png`);
      await writeFile(path, png, { flush: true });
      hashes.push(createHash('sha256').update(await readFile(path)).digest('hex'));
      console.log(`${name} Player PNG: ${path} SHA256=${hashes.at(-1)}`);
    }
    assert.equal(hashes[0], hashes[1], 'pair retains the original 1.000x picture clock');
    assert.notEqual(hashes[0], hashes[2], 'independent 1.005x picture clock must show a different source frame');
    await mounted('live', 2); // Player premounts clip 2 before starting clip 1.
    await until('master bus AudioWorklet ready', async () => (await snapshot())?.taps === 1 ? true : undefined);
    await evaluate('window.play()');
    const live = await until('real Player playback reaching end', async () => { const s = await snapshot(); return s?.ended ? s : undefined; });
    assert.equal(live.taps, 1);
    const assertLiveImpulses = (impulses: Mounts['live']) => {
      assert.equal(impulses.length, 2);
      assert.deepEqual(impulses, [[4801, 0.5], [24001, -0.75]]);
    };
    assertLiveImpulses(live.live);
    assert.throws(() => assertLiveImpulses([[4802, 0.5], [24002, -0.75]]), { code: 'ERR_ASSERTION' });
    console.log('Rejected shifted impulses [[4802, 0.5], [24002, -0.75]] and truncated parity buffer (33599 samples)');
    console.log('Playing 1.000x + 1.005x: two impulses at the real master gain output:', live.live);
  } finally {
    await browser.close({ silent: true });
    server.closeAllConnections(); server.close();
  }
}
await mountedPlayerProof();
