import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { ALL_FORMATS, Input, UrlSource, EncodedPacketSink } from 'mediabunny';
import { serveDiskFile } from '../media-dir.ts';
import { copyFile, mkdtemp, readdir, rename, rm, stat, truncate, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { extname, join } from 'node:path';
import { ffmpegBin } from '../media-binaries.ts';
import { handlePreviewProxy, handlePreviewProxyFile, runPreviewProcess } from '../preview-proxy.ts';
import { buildChunk, cachedChunk, epochOf, pinChunk, pruneChunks, validateClockMap } from './chunkStore.ts';
import { parseGopPackets, probeVodSource, playlistWindows, viewportWindow } from './gopIndex.ts';
import { importLocalMedia } from '../local-media-import.ts';
import { materializeServerExportMedia } from '../plugins/export-media-plan.ts';
import { isDirectoryImportedFile } from '../../shared/directory-import.ts';
import { sha256File } from '../../shared/node-content-hash.ts';
import { offthreadVideoTransparent } from '../../src/editor/serverVideoDecoder.ts';
import { clipPreviewSrc, projectPlaybackItem, setClipPreviewAttached } from '../../src/media/previewMedia.ts';
import type { TimelineItem } from '../../src/editor/types.ts';
import { resolveServerVideoDecoder } from '../../remotion/video-decoder.mjs';

const dir = await mkdtemp(join(tmpdir(),'occ-vod-'));
const signal = new AbortController().signal;
const local = (n:string)=>join(dir,n);
const atomic = async (path:string, write:(tmp:string)=>Promise<void>)=>{
  const tmp = path+'.part'+extname(path);
  try { await write(tmp); await rename(tmp,path); } finally { await rm(tmp,{force:true}); }
};
const encode = (args:string[])=>runPreviewProcess(ffmpegBin(),['-v','error','-y',...args],signal,60000);
try {
  // Reproduce the endpoint bug without a MOV, large file, high resolution or long duration.
  const master = '/media/uploads/long-gop.mp4', original = local('long-gop.mp4');
  await encode(['-f','lavfi','-i','testsrc2=size=160x96:rate=10:duration=16','-c:v','libx264',
    '-g','50','-keyint_min','50','-sc_threshold','0','-bf','0',original]);
  const gopHit = {name:'long-gop.mp4',file:original,source:await stat(original)};
  const api = createServer((req,res)=>{
    if (req.url === master) { void serveDiskFile(req,res,original); return; }
    const handler = req.url?.startsWith('/api/preview-proxy-file?') ? handlePreviewProxyFile : handlePreviewProxy;
    void handler(req,res,{
      resolve:async()=>gopHit,cachePath:(_n,_s,k,x)=>local('long-gop.'+k+'.'+x),atomicBuild:atomic,
      runDerivative:(_q,_r,_k,work)=>work(signal),serveCached:serveDiskFile,
      sendJson:(r,status,b)=>{r.writeHead(status);r.end(JSON.stringify(b));},
      handleError:(r,_label,e)=>{r.writeHead(500);r.end(String(e));},logError:()=>{},
    });
  });
  api.listen(0,'127.0.0.1'); await once(api,'listening');
  const addr = api.address(); assert.ok(addr && typeof addr !== 'string');
  const origin = 'http://127.0.0.1:'+addr.port, realFetch = globalThis.fetch;
  const inputs = new Map<string, Input>();
  const packetAt = async (src:string, time:number) => {
    let input = inputs.get(src);
    if (!input) { input=new Input({formats:ALL_FORMATS,source:new UrlSource(origin+src)}); inputs.set(src,input); }
    const track=await input.getPrimaryVideoTrack(); assert.ok(track);
    const p=await new EncodedPacketSink(track).getPacket(time); assert.ok(p); return p.timestamp;
  };
  try {
    const query = '/api/preview-proxy?src='+encodeURIComponent(master);
    assert.deepEqual(await (await realFetch(origin+query+'&codecOnly=1')).json(), { codec: 'h264' });
    const ingest = await (await realFetch(origin+query+'&probe=1')).json();
    assert.equal(ingest.vod,true,'ingest must keep the long-GOP master');
    const payload=await (await realFetch(origin+query)).json();
    assert.equal(payload.source.longGop,true); assert.equal(payload.proxy.kind,'vod-viewport');
    assert.deepEqual([payload.proxy.chunk.start,payload.proxy.chunk.end],[0,4]);
    assert.equal(payload.proxy.chunk.fps,10); assert.equal(payload.proxy.chunk.chunkPts.length,40);
    const seek=await (await realFetch(origin+query+'&timeMs=11000')).json();
    assert.equal(seek.kind,'vod-viewport'); assert.deepEqual([seek.start,seek.end],[7,15]);
    assert.ok(!existsSync(local('long-gop.proxy.mp4')));
    // Invoke the selected-clip control's production request path while advancing the playback clock.
    // Node fetch needs the origin that a browser provides for same-origin requests.
    globalThis.fetch=(url,init)=>realFetch(typeof url==='string' && url.startsWith('/') ? origin+url : url,init);
    const a:TimelineItem={id:'a',name:'first',kind:'video',track:'V1',startFrame:0,srcInFrame:80,durationInFrames:60,src:master};
    const b={...a,id:'b',name:'second',track:'V2'};
    await setClipPreviewAttached(a.id,true,master); await setClipPreviewAttached(b.id,false,master);
    for(let frame=0;frame<6;frame++) {
      if(frame===3) {await setClipPreviewAttached(a.id,false,master);await setClipPreviewAttached(b.id,true,master);}
      const pa=projectPlaybackItem(a), pb=projectPlaybackItem(b);
      assert.equal(pa.src===master,frame>=3); assert.equal(pb.src===master,frame<3);
      const time=(80+frame)/10;
      const [ta,tb]=await Promise.all([packetAt(pa.src!,time),packetAt(pb.src!,time)]);
      assert.ok(Math.abs(ta-tb)<=0.100001 && Math.abs(ta-time)<=0.100001 && Math.abs(tb-time)<=0.100001);
    }
    const cadence=await probeVodSource(local('long-gop.vod-12000.mp4'),signal); assert.equal(cadence.fps,10);
    console.log('Long-GOP HTTP viewport [0,4), seek [7,15); two clip attachments swapped at frame 83, both playback clocks within one frame at 10 fps');
  } finally {
    globalThis.fetch=realFetch; setClipPreviewAttached('a',undefined); setClipPreviewAttached('b',undefined);
    for(const input of inputs.values()) input.dispose();
    api.closeAllConnections(); await new Promise<void>(resolve=>api.close(()=>resolve()));
    for(const name of await readdir(dir)) if (name.startsWith('long-gop.')) await rm(local(name));
  }
  const file = local('clip.mov');
  await encode(['-f','lavfi','-i','color=red@0.5:size=80x48:rate=10:duration=16,format=yuva444p10le',
    '-vf',"select='not(eq(mod(n,7),3))'",'-fps_mode','vfr','-c:v','prores_ks','-profile:v','4',file]);
  const source = await stat(file), hit = {file,source};
  const s = await probeVodSource(file,signal);
  assert.equal(s.codec,'prores');
  assert.equal(s.width,80); assert.equal(s.height,48); assert.equal(s.duration,16); assert.equal(s.alpha,true);
  const imported = await importLocalMedia(file,'clip.mov',{stat, hashFile:sha256File,registerReference:async()=>{}});
  assert.equal(imported.proxyKind,'vod'); assert.equal(imported.masterProbe?.duration,16);
  const path = local('clip.vod-12000.webm');
  assert.equal(cachedChunk(path),undefined);
  const ready = {status:'ready', reason:'vod-viewport', previewSrc:'/api/preview-proxy-file?playlist=1'} as const;
  setClipPreviewAttached('a',true); setClipPreviewAttached('b',false);
  assert.equal(clipPreviewSrc('a',file,ready),ready.previewSrc);
  assert.equal(clipPreviewSrc('b',file,ready),ready.previewSrc,'detaching never exposes an unprobed MOV');
  setClipPreviewAttached('a',undefined); setClipPreviewAttached('b',undefined);
  const chunk = await buildChunk(hit,path,12,signal,atomic);
  assert.deepEqual([chunk.start,chunk.end],[8,16]);
  assert.ok(chunk.sourcePts.some((p,i,a)=>i && p-a[i-1]>0.15));
  assert.equal(chunk.sourcePts.length,chunk.chunkPts.length);
  assert.throws(()=>validateClockMap(7,8,chunk.fps,chunk.sourcePts,chunk.chunkPts),/duration or PTS mismatch/);
  assert.equal((await probeVodSource(path,signal)).alpha,true);
  // Use the same Input/UrlSource+ALL_FORMATS as @remotion/media. Seek by master time, not chunk-relative time.
  const http = createServer((req,res)=>{void handlePreviewProxyFile(req,res,{
    resolve:async()=>({...hit,name:'clip.mov'}), cachePath:(_n,_s,k,x)=>local('clip.'+k+'.'+x),atomicBuild:atomic,
    runDerivative:(_q,_r,_k,work)=>work(signal), serveCached:serveDiskFile,
    sendJson:(r,status,b)=>{r.writeHead(status);r.end(JSON.stringify(b));},
    handleError:(r,_label,e)=>{r.writeHead(500);r.end(String(e));},logError:()=>{},
  });});
  http.listen(0,'127.0.0.1'); await once(http,'listening');
  const address = http.address(); assert.ok(address && typeof address!=='string');
  const url = 'http://127.0.0.1:'+address.port+'/api/preview-proxy-file?'+new URLSearchParams({src:'/media/uploads/clip.mov',playlist:'1',epoch:epochOf(source)});
  const input = new Input({source:new UrlSource(url),formats:ALL_FORMATS});
  try {
    // Mediabunny reports the last video sample's end; a WebM final packet can have no explicit duration.
    const decodedEnd = await input.computeDuration();
    assert.ok(Math.abs(decodedEnd-s.duration) <= 1/s.fps, 'decoder duration differs from master by more than a frame');
    const track = await input.getPrimaryVideoTrack(); assert.ok(track);
    const packet = await new EncodedPacketSink(track).getPacket(14.5);
    assert.ok(packet && Math.abs(packet.timestamp-14.5)<=0.11);
  } finally { input.dispose(); http.closeAllConnections(); await new Promise<void>(resolve=>http.close(()=>resolve())); }
  const large = {...imported,name:'clip.mov',kind:'video',importId:'vod-1',size:1.5*1024**3+1,sourceModifiedAt:1,contentHash:''};
  assert.equal(isDirectoryImportedFile(large),true);
  assert.equal(isDirectoryImportedFile({...large,size:100}),false);
  if (process.env.VOD_MANUAL_QA === '1') {
    const sparse = local('large.mov'); await copyFile(file,sparse);
    if (process.platform === 'win32') execFileSync('fsutil',['sparse','setflag',sparse]);
    await truncate(sparse,large.size);
    const importedLarge = await importLocalMedia(sparse,'large.mov',{stat,hashFile:async()=>{throw Error('unexpected large-file hash');},registerReference:async()=>{}});
    assert.equal(importedLarge.contentHash,''); assert.equal(importedLarge.proxyKind,'vod');
    assert.equal(isDirectoryImportedFile({...large,...importedLarge,size:(await stat(sparse)).size}),true);
    console.log('Native import: real sparse MOV byte size '+(await stat(sparse)).size+'; hash deferred, preload validator accepted.');
  }
  assert.deepEqual(viewportWindow(32456,32460),{start:32452,end:32460});
  for(const duration of [0.95,4,7,8,9,12,16,17.2,32460]) {
    const w=playlistWindows(duration); assert.equal(w[0].start,0); assert.equal(w.at(-1)?.end,duration);
    for(let i=1;i<w.length;i++) assert.ok(Math.abs(w[i].start-w[i-1].end)<0.00001);
  }
  assert.throws(()=>viewportWindow(-1,16),/invalid seek/);
  const release = pinChunk(path);
  try { assert.equal(pruneChunks(dir,1),false); assert.ok(existsSync(path)); } finally { release(); }
  await truncate(path,32); assert.equal(cachedChunk(path),undefined);
  assert.equal(pruneChunks(dir,1),true); assert.equal(existsSync(path),false);
  await assert.rejects(buildChunk(hit,path,12,AbortSignal.abort(),atomic));
  const cancel = new AbortController();
  await assert.rejects(buildChunk(hit,path,12,cancel.signal,async (dest,write)=>{
    await atomic(dest,async tmp=>{ await write(tmp); cancel.abort(); });
  }),{name:'AbortError'});
  assert.ok(!existsSync(path));
  assert.throws(()=>parseGopPackets('garbage,K_',0),/invalid GOP/);
  assert.throws(()=>parseGopPackets('1.0,broken',0),/invalid GOP/);
  await assert.rejects(buildChunk(hit,path,12,signal,async (dest,write)=>{
    await atomic(dest,async tmp=>{await write(tmp); await utimes(file,new Date(),new Date(source.mtimeMs+2000));});
  }),/stale/);
  assert.ok(!existsSync(path));
  const options = {uploadDirectory:dir,resolveUpload:(name:string)=>existsSync(local(name))?local(name):null,
    resolveUploadReference:()=>null,hydrateUpload:async()=>null};
  const snapshot=(src:string,sourceFilename:string,hash?:string)=>({id:'t',fps:30,items:[{id:'v',kind:'video',src,startFrame:0,durationInFrames:12,sourceFilename,sourceContentHash:hash}]});
  const mov = await materializeServerExportMedia(snapshot('/media/uploads/clip.alpha.webm','clip.mov'),options);
  assert.equal(mov.snapshot.items[0].src,'/media/uploads/clip.mov#master-alpha');
  assert.ok(offthreadVideoTransparent(mov.snapshot.items[0].src)); await mov.cleanup();
  for(const platform of ['win32','darwin','linux']) assert.equal(resolveServerVideoDecoder({platform,nativeMaster:true,override:''}),'offthread');
  await encode(['-i',file,'-c:v','libx264','-pix_fmt','yuv420p',local('clip.mp4')]);
  await assert.rejects(materializeServerExportMedia(snapshot('/media/uploads/clip.mp4','clip.mkv'),options),/relink.*clip.mkv/);
  await encode(['-i',local('clip.mp4'),'-c','copy',local('clip.mkv')]);
  const mkv = await materializeServerExportMedia(snapshot('/media/uploads/clip.mkv','clip.mkv',await sha256File(local('clip.mkv'))),options);
  assert.equal(mkv.snapshot.items[0].src,'/media/uploads/clip.mkv'); await mkv.cleanup();
  if (process.env.VOD_MANUAL_QA === '1') {
    const {renderTimeline,setUploadsDirProvider} = await import('../../remotion/render.mjs');
    const {disposeServeBundle} = await import('../../remotion/serve-bundle.mjs');
    setUploadsDirProvider(()=>dir);
    try {
      for(const [name,render] of [['mov',mov],['mkv',mkv]] as const) {
        const state={...render.snapshot,width:80,height:48,fit:'contain',tracks:{V1:{kind:'video'}},trackOrder:['V1'],
          selectedId:null,selectedIds:[],assets:[],items:render.snapshot.items.map(i=>({...i,name,track:'V1'}))};
        const outputLocation=local(name+'-render.mp4');
        await renderTimeline({state,outputLocation,codec:'h264',frameRange:[0,2],signal:AbortSignal.timeout(180000)});
        const pixel = execFileSync(ffmpegBin(),['-v','error','-i',outputLocation,'-frames:v','1','-vf','scale=1:1','-f','rawvideo','-pix_fmt','rgb24','-']);
        assert.ok(name==='mov' ? pixel[0]>80 && pixel[0]<175 : pixel[0]>180,'unexpected red channel '+pixel[0]);
        console.log('Real headless master render '+name+' pixel '+[...pixel].join(','));
      }
    } finally {await disposeServeBundle();}
  }
  await assert.rejects(materializeServerExportMedia(snapshot('/media/uploads/clip.mkv','clip.mkv','0'.repeat(64)),options),/relink/);
  const long = local('nine-hours.mp4');
  // Real 32460s/1922px file. Omit the middle pictures (101 encoded frames instead of 324600).
  await encode(['-f','lavfi','-i','color=size=1922x64:rate=10:duration=10.1','-vf',"setpts='if(eq(N,0),0,PTS+32449.9/TB)'",
    '-fps_mode','vfr','-g','10','-bf','0','-c:v','libx264','-preset','ultrafast',long]);
  const metadata = await probeVodSource(long,signal); assert.equal(metadata.width,1922); assert.equal(metadata.duration,32460);
  const longPath=local('nine-hours.vod-32456000.mp4');
  const tail=await buildChunk({file:long,source:await stat(long)},longPath,32456,signal,atomic);
  assert.deepEqual([tail.start,tail.end,tail.sourcePts.length],[32452,32460,80]);
  await rm(longPath);
  await writeFile(local('bad.mp4'),'not a gop index');
  await assert.rejects(buildChunk({file:local('bad.mp4'),source:await stat(local('bad.mp4'))},local('bad.vod-0.mp4'),0,signal,atomic));
  assert.ok(!(await readdir(dir)).some(n=>n.includes('.part') || n.includes('.vod-')));
  console.log('VOD: real VFR ProRes alpha 80x48/16s, '+chunk.chunkPts.length+' verified PTS; HLS seek; real sparse 1922px/32460s tail [32452,32460); master preflight and adversarial checks passed.');
} finally { await rm(dir,{recursive:true,force:true}); }
