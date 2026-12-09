import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { createServer } from 'vite';
import { openBrowser } from '@remotion/renderer';
import { ffmpegBin } from '../../server/media-binaries';
import { createCommandBus } from '../editor/commandBus';
import { planLocal } from '../editor/commandPlan';
import { sampleTickKeyframes } from '../editor/keyframes';
import { projectColorPipeline } from './colorPipeline';
import { linearDissolve, linearOver } from './linearOracle';
import { selectTransitionPreviewAdapter } from './previewAdapter';
import { SegmentPreviewStore } from '../../server/segment-cache/store';
import { serveSegment } from '../../server/segment-cache/http';
import { probeSegment, renderSegment } from '../../server/segment-cache/renderer';
import { outputHashes, videoGrid } from '../editor/segmentHash';
import { buildTimelineSegments } from '../editor/segmentModel';
import { frameRateFromFps, frameToTick } from '../editor/ticks';

const bus = createCommandBus({ revision: 0, projectId: 'qa', doc: {
  version: 8, assets: [], mediaFolders: [], activeTimelineId: 'root', timelines: [{
    id: 'root', name: 'Root', order: 0, width: 64, height: 64, fps: 30, selectedId: null, items: [],
  }],
} });
assert.equal(projectColorPipeline(bus.projectedDoc()), 'srgb-legacy');
assert.equal(bus.applyLocal(planLocal(bus.getSnapshot(), { type: 'setColorPipeline', colorPipeline: 'linear-f32' })).status, 'applied');
const loaded = createCommandBus(JSON.parse(JSON.stringify(bus.checkpoint())));
assert.equal(projectColorPipeline(loaded.projectedDoc()), 'linear-f32');
assert.equal(projectColorPipeline({ colorPipeline: 'bad' }), 'srgb-legacy');
const sampleProject = bus.projectedDoc();
const sameScene = { ...sampleProject, timelines: sampleProject.timelines.map(t => ({ ...t, items: [{
  id: 'base', name: 'base', kind: 'solid' as const, track: 'V1', startFrame: 0, durationInFrames: 8,
  props: {color: 'white'},
}] })) };
const keyFor = async (colorPipeline?: 'linear-f32' | 'srgb-legacy') =>
  (await buildTimelineSegments({...sameScene, colorPipeline})).video[0]?.cacheKey;
const legacyKey = await keyFor('srgb-legacy'), linearKey = await keyFor('linear-f32');
assert.match(legacyKey!,/^[0-9a-f]{64}$/); assert.match(linearKey!,/^[0-9a-f]{64}$/);
assert.equal(await keyFor(),legacyKey); assert.notEqual(linearKey,legacyKey);
console.log('same scene JCS v2: legacy',legacyKey,'linear',linearKey);
for (const selected of [true, false]) {
  assert.equal(selectTransitionPreviewAdapter({ mode: 'player', selected, colorPipeline: 'linear-f32',
    type: 'cross-dissolve', texturable: true, hasShader: true }).adapter, 'gl-transition');
}
let bezierMax = 0;
// Evaluate at points generated parametrically, independent of the inverse solver.
const origin = 9_000_000_000_000_000_000n, span = 1_000_000_000n;
for (let n = 0; n <= 1000; n++) {
  const t = n / 1000, u = 1 - t, x = 3*u*u*t*.42 + 3*u*t*t*.58 + t**3, y = 3*u*t*t + t**3;
  const value = sampleTickKeyframes([{ tick: origin, value: 0, easing: 'easeInOut' }, { tick: origin + span, value: 1 }],
    origin + BigInt(Math.round(x * Number(span))));
  bezierMax = Math.max(bezierMax, Math.abs(value - y));
}
assert.ok(bezierMax <= 1e-6);
console.log(`Bezier 1001 parameter samples, max error ${bezierMax}; CommandV1 reload and bad-value default pass`);

const fixture = `
import React from 'react';
import {createRoot} from 'react-dom/client';
import {Player} from '@remotion/player';
import {TimelineComposition} from '/src/editor/TimelineComposition';
import {effectiveColorPipeline} from '/src/gl/colorPipeline';
import {activeGlRuntimeCount} from '/src/gl/runtime';
import {cachedPictureAt,useSegmentPreview} from '/src/media/segmentPreview';
import {useContentStableProject} from '/src/editor/selectionStable';
import {createEditorStore} from '/src/editor/store';
import {SettingsDialog} from '/src/components/settings/SettingsDialog';
import {Html5Video, Sequence, useCurrentFrame} from 'remotion';
const root = createRoot(document.querySelector('#root'));
const solid=(id,track,color,opacity=1)=>({id,track,kind:'solid',name:id,startFrame:0,durationInFrames:214,props:{color},transform:{opacity}});
const vid=(id,start,srcIn,len,speed=1)=>({id,track:'V1',kind:'video',name:id,src:'/video.mp4',startFrame:start,srcInFrame:srcIn,
  durationInFrames:len,playbackRate:speed,width:64,height:64});
function image(color){const c=document.createElement('canvas'); c.width=c.height=64;
 const x=c.getContext('2d');x.fillStyle=color;x.fillRect(0,0,64,64);return c.toDataURL()}
const images=['black','white'].map(image);
function Picture(props){
 const hit=cachedPictureAt(props.segments,useCurrentFrame());
 return hit?React.createElement(Sequence,{from:hit.owner.decodeFrameRange[0]},
   React.createElement(Html5Video,{src:hit.src,muted:true,style:{width:64,height:64}})):React.createElement(TimelineComposition,props);
}
function CacheProbe({project,playerProps}){
 const stableProject=useContentStableProject(project);
 const segments=useSegmentPreview(stableProject,'root',playerProps.durationInFrames);
 React.useEffect(()=>{window.cachePlan=segments&&{
  pipeline:segments.project.colorPipeline,ready:segments.ready.size,
  key:segments.model.video[0]?.cacheKey,authored:project.colorPipeline,
  selected:project.timelines[0].selectedId,
  complete:segments.model.video.filter(s=>s.cacheKey&&s.dispFrameRange[0]<s.dispFrameRange[1]).every(s=>segments.ready.has(s.cacheKey))
 };},[segments,project]);
 return React.createElement(Player,{...playerProps,component:Picture,inputProps:{...playerProps.inputProps,segments}});
}
window.settings=()=>{
 const doc={version:8,assets:[],mediaFolders:[],activeTimelineId:'root',timelines:[{
   id:'root',order:0,name:'Root',width:64,height:64,fps:30,items:[],selectedId:null}]};
 const store=createEditorStore(doc,'mounted-settings');
 root.render(React.createElement(SettingsDialog,{onClose:()=>{},projectCommands:store.commands}));
 window.checkpoint=()=>store.bus.checkpoint();
};
window.scene=(kind,frame,linear,selected=false,warm=false)=>{
 const split=[vid('one',0,0,4),vid('two',4,4,210,linear?1:1.005)];
 const items=kind==='over'?[solid('bottom','V1','black'),solid('top','V2','white',.5)]:
   kind==='split'?[...split,solid('top','V2','white',.5)]:
   kind==='legacy'?split:kind==='reference'?[vid('single',0,0,214)]:
   images.map((src,i)=>({id:'i'+i,track:'V1',kind:'image',name:'img',src,width:64,height:64,startFrame:i*10,durationInFrames:10}));
 const duration=(kind==='legacy'||kind==='reference')?214:kind==='dissolve'?20:8;
 for(const item of items)item.durationInFrames=Math.min(duration-item.startFrame,item.durationInFrames);
 const transitions=kind==='dissolve'?[{id:'tr',type:'cross-dissolve',durationInFrames:5,outgoingItemId:'i0',incomingItemId:'i1'}]:[];
 const state={id:'root',name:'root',order:0,fps:30,width:64,height:64,trackOrder:['V2','V1'],
  tracks:{V1:{kind:'video', muted:true},V2:{kind:'video',muted:true}},items,transitions,selectedId:null};
 const project={version:8,activeTimelineId:'root',timelines:[state],assets:[],mediaFolders:[],colorPipeline:linear?'linear-f32':'srgb-legacy'};
 const playerProps={component:TimelineComposition,
 inputProps:{state,project,selectedItemId:selected?'i1':null},durationInFrames:duration,fps:30,compositionWidth:64,compositionHeight:64,
 initialFrame:frame,acknowledgeRemotionLicense:true,style:{width:64,height:64}};
 const show=(id)=>{
   const view={...state,selectedId:id,selectedIds:id?[id]:[]};
   const p={...project,timelines:[view]};
   const props={...playerProps,inputProps:{...playerProps.inputProps,state:view,project:p,selectedItemId:id}};
   root.render(warm?React.createElement(CacheProbe,{key:kind+frame,project:p,playerProps:props}):
     React.createElement(Player,{key:[kind,frame,linear,selected].join(),...props}));
 };
 window.selectOnly=()=>show('i1');
 show(selected?'i1':null);
};
window.glCount=activeGlRuntimeCount;
window.effective=effectiveColorPipeline('linear-f32');
`;

async function browserQa() {
  const temp = await mkdtemp(join(tmpdir(), 'occ-linear-parity-'));
  const signal = new AbortController().signal;
  const run = promisify(execFile);
  const ff = (...args: string[]) => run(ffmpegBin(), ['-v','error','-nostdin','-y',...args], {timeout:30000});
  const evidence = process.env.OCC_LINEAR_EVIDENCE;
  let browser: Awaited<ReturnType<typeof openBrowser>> | undefined;
  let vite: Awaited<ReturnType<typeof createServer>> | undefined;
  try {
    // Black before the cut, white afterwards; alternate late frames so a one-frame slip is visible.
    const video = join(temp, 'video.mp4');
    await ff('-f','lavfi','-i', "nullsrc=s=64x64:r=30,geq=lum='if(lt(N,4),16,if(lt(N,8),235,16+219*mod(N,2)))':cb=128:cr=128",
      '-frames:v','220','-c:v','libx264','-crf','0','-pix_fmt','yuv420p',video);
    const movie = await readFile(video);
    const previewStore = new SegmentPreviewStore(join(temp,'published'));
    const requests = {HEAD:0,POST:0,GET:0};
    vite = await createServer({configFile:false,cacheDir:join(temp,'vite'),publicDir:false,
      server:{host:'127.0.0.1',port:0,fs:{allow:[process.cwd(),await realpath('node_modules')]}},
      optimizeDeps:{entries:['src/editor/TimelineComposition.tsx','src/components/settings/SettingsDialog.tsx','src/media/segmentPreview.ts'],
        include:['react','react-dom/client','@remotion/player','@remotion/web-renderer']},
      plugins:[{name:'parity-fixture',resolveId(id){if(id==='/parity.tsx')return '\0parity.tsx';},
        load(id){if(id==='\0parity.tsx')return fixture;},
        configureServer(server){
          server.middlewares.use('/api/segment-preview',(req,res)=>{
            if(req.method==='HEAD'||req.method==='POST'||req.method==='GET')requests[req.method]++;
            void serveSegment(req,res,previewStore).catch(e=>{console.error(e);res.writeHead(500).end();});
          });
          server.middlewares.use('/video.mp4',(_req,res)=>{res.writeHead(200,{'Content-Type':'video/mp4','Content-Length':movie.length});res.end(movie);});
          server.middlewares.use('/fixture',(_req,res)=>{res.setHeader('Content-Type','text/html');
            res.end('<style>*{margin:0}</style><div id="root"></div><script type="module" src="/parity.tsx"></script>');});
        }}]});
    await vite.listen();
    const addr = vite.httpServer!.address(); assert.ok(addr && typeof addr !== 'string');
    try { browser = await openBrowser('chrome',{logLevel:'error',chromiumOptions:{gl:'angle'}}); }
    catch (cause) { throw new Error('Cannot launch headless Chromium for linear parity. Use --no-browser only for a CPU-only check.',{cause}); }
    const page = await browser.newPage({context:()=>null,logLevel:'error',indent:false,pageIndex:0,onBrowserLog:null,
      onLog:({logLevel,previewString})=>{if(logLevel==='error')console.error(previewString);}});
    const js = page.evaluate.bind(page) as unknown as <T>(code:string)=>Promise<T>;
    const pause = (ms:number)=>new Promise(r=>setTimeout(r,ms));
    const load = async()=>{
      await page.goto({url:`http://127.0.0.1:${addr.port}/fixture`,timeout:30000});
      for(let i=0;i<200;i++){if(await js('typeof scene === "function"'))return;await pause(100);}
      throw Error('Player fixture did not mount');
    };
    await load();
    assert.equal(await js('effective'),'linear-f32','no real EXT_color_buffer_half_float');
    await js('settings()');
    const control=`Array.from(document.querySelectorAll('select')).find(s=>s.querySelector('option[value="linear-f32"]'))`;
    for(let i=0;i<100&&!await js(`!!(${control})`);i++)await pause(50);
    assert.deepEqual(await js(`(()=>{const s=${control};return [s.value,s.getBoundingClientRect().width>0&&s.checkVisibility()]})()`),['srgb-legacy',true]);
    await js(`(()=>{const s=${control};s.value='linear-f32';s.dispatchEvent(new Event('change',{bubbles:true}))})()`);
    const mounted=await js<ReturnType<typeof bus.checkpoint>>('checkpoint()');
    assert.equal(mounted.doc.colorPipeline,'linear-f32'); assert.equal(mounted.revision,1);
    assert.equal(mounted.receipts.length,1);assert.equal(mounted.receipts[0].projectId,'mounted-settings');
    assert.equal(mounted.receipts[0].payloadDigest,bus.checkpoint().receipts[0].payloadDigest);
    console.log('mounted SettingsDialog: visible legacy default -> linear-f32, one matching CommandV1 payload receipt, revision 1');
    const capture = async(kind:string,frame:number,linear:boolean,selected=false,warm=false,selectionOnly=false)=>{
      await js(selectionOnly?'selectOnly()':`scene(${JSON.stringify(kind)},${frame},${linear},${selected},${warm})`);
      await pause(200);
      // Poll decoder readiness, not a successful comparison to the oracle.
      for(let i=0;i<200;i++){
        const ready = await js(warm?`window.cachePlan?.complete && cachePlan.selected===${selected?'"i1"':'null'} &&
          Array.from(document.querySelectorAll("#root video")).some(v=>v.currentSrc.includes("segment-preview") && v.readyState>=2 && !v.seeking)`:
          linear?'glCount()>0 && !!document.querySelector("#root canvas")':
          '!!document.querySelector("#root canvas, #root video, #root img")');
        if(ready)break;
        if(i===199)throw Error(`no picture for ${kind} f${frame}: ${await js('document.body.innerText')}`);
        await pause(50);
      }
      await pause(200);
      const shot=await page._client().send('Page.captureScreenshot',{format:'png',clip:{x:0,y:0,width:64,height:64,scale:1}});
      const file=join(temp,`${kind}-${frame}-${linear}-${selected}${warm?'-hit':''}.png`);
      const bytes=Buffer.from(shot.value.data,'base64');await writeFile(file,bytes);
      if(evidence){await mkdir(evidence,{recursive:true});await writeFile(join(evidence,file.slice(temp.length+1)),bytes);}
      const raw=file+'.rgb';await ff('-i',file,'-pix_fmt','rgb24','-f','rawvideo',raw);
      return {rgb:await readFile(raw),file};
    };
    function compare(label:string,rgb:Buffer,target:number|Buffer,limit=1,maxLimit=3){
      assert.equal(rgb.length,64*64*3);
      const errors=Array.from(rgb,(v,i)=>Math.abs(v-(typeof target==='number'?target:target[i]))).sort((a,b)=>a-b);
      const p99=errors[Math.ceil(errors.length*.99)-1],max=errors.at(-1)!;
      console.log(`${label}: p99=${p99}/255 max=${max}/255 rgb0=${rgb[0]}`);
      assert.ok(p99<=limit&&max<=maxLimit,label);
    }
    const white=[1,1,1,1] as const, black=[0,0,0,1] as const;
    const half=Math.round(255*linearOver(black,[1,1,1,.5])[0]);
    const over=await capture('over',0,true);
    compare('cold over',over.rgb,half);
    const split2=await capture('split',2,true),split4=await capture('split',4,true);
    compare('cold split before cut',split2.rgb,half);
    compare('split after cut',split4.rgb,255);
    const dissolveOff=await capture('dissolve',10,true,false),dissolveOn=await capture('dissolve',10,true,true);
    const dissolveTarget=Math.round(255*linearDissolve(black,white,.5)[0]);
    compare('live dissolve unselected',dissolveOff.rgb,dissolveTarget);
    compare('live dissolve selected',dissolveOn.rgb,dissolveTarget);
    compare('legacy 1.005x clip 2 at local frame 201',(await capture('legacy',205,false)).rgb,
      (await capture('reference',205,false)).rgb,0,0);
    for (const [kind,frame,selected,live] of [['over',0,false,over],['split',2,false,split2],['split',4,false,split4],
      ['dissolve',10,false,dissolveOff],['dissolve',10,true,dissolveOn]] as const) {
      const before={...requests};
      const url=()=>js<string>('Array.from(document.querySelectorAll("#root video")).find(v=>v.currentSrc.includes("segment-preview"))?.currentSrc');
      const previous=selected?await url():null;
      const hit=(await capture(kind,frame,true,selected,true,selected)).rgb;
      const label=`H.264 hit vs live ${kind} f${frame} selected=${selected}`;
      compare(label,hit,live.rgb,4,4);
      const luma=(b:Buffer)=>Array.from({length:b.length/3},(_,i)=>(.2126*b[3*i]+.7152*b[3*i+1]+.0722*b[3*i+2])/255);
      const a=luma(hit),b=luma(live.rgb),n=a.length;
      const x=a.reduce((s,v)=>s+v,0)/n,y=b.reduce((s,v)=>s+v,0)/n;
      const variance=a.reduce((s,v,i)=>s+(v-x)**2+(b[i]-y)**2,0)/n;
      const cov=a.reduce((s,v,i)=>s+(v-x)*(b[i]-y),0)/n;
      const ssim=(2*x*y+.0001)*(2*cov+.0009)/((x*x+y*y+.0001)*(variance+.0009));
      console.log(`${label} SSIM=${ssim}`);assert.ok(ssim>=.99);
      if(selected){
        assert.ok(previous);assert.equal(await url(),previous);
        const delta={HEAD:requests.HEAD-before.HEAD,GET:requests.GET-before.GET,POST:requests.POST-before.POST};
        console.log(`selection-only unselected -> i1, same warm hit: HEAD=${delta.HEAD} GET=${delta.GET} POST=${delta.POST}`);
        assert.deepEqual(delta,{HEAD:0,GET:0,POST:0});
      }
    }
    // Read a real store hit: same spec, no second producer; an unversioned or
    // wrong-pipeline file must fail the same probe even when its stream is valid.
    const grid=videoGrid({start:0n,end:frameToTick(1n,frameRateFromFps(30))},frameRateFromFps(30));
    const hash='a'.repeat(64),{cacheKey}=await outputHashes(hash,grid);
    const spec={...grid,cacheKey:cacheKey!,contentHash:hash,colorPipeline:'linear-f32' as const,width:64,height:64,fps:30};
    const store=new SegmentPreviewStore(join(temp,'store')),input=join(temp,'live.mp4');
    await ff('-loop','1','-framerate','30','-i',over.file,'-frames:v','1','-c:v','libx264','-pix_fmt','yuv420p',input);
    assert.equal(await probeSegment(spec,input,signal),false);
    await store.ensure(spec,signal,(part,abort)=>renderSegment(spec,input,part,abort));
    await store.ensure(spec,signal,async()=>assert.fail('unexpected warm render'));
    assert.ok(await store.read(spec,signal,async hit=>{
      assert.equal(await probeSegment({...spec,colorPipeline:'srgb-legacy'},hit,signal),false);
      const raw=join(temp,'warm.rgb');await ff('-i',hit,'-pix_fmt','rgb24','-f','rawvideo',raw);
      const warm=await readFile(raw);compare('H.264 hit',warm,over.rgb,4,4);
      // For this constant image both variances and covariance are zero.
      assert.equal(new Set(over.rgb).size,1);assert.equal(new Set(warm).size,1);
      const x=over.rgb[0]/255,y=warm[0]/255,ssim=(2*x*y+0.0001)/(x*x+y*y+0.0001);
      console.log('H.264 SSIM',ssim);assert.ok(ssim>=.99);
    }));
    await page.evaluateOnNewDocument(`const ext=WebGL2RenderingContext.prototype.getExtension;
      WebGL2RenderingContext.prototype.getExtension=function(name){return name==='EXT_color_buffer_half_float'?null:ext.call(this,name)};`);
    await load();assert.equal(await js('effective'),'srgb-legacy');
    assert.ok(requests.HEAD>0&&requests.POST>0&&requests.GET>0);
    const before={...requests};
    let fallbackKey='';
    let fallbackBytes: Buffer | undefined;
    for(const requested of ['linear-f32','srgb-legacy']){
      await js(`window.cachePlan=null;scene("over",0,${requested==='linear-f32'},false,true)`);
      for(let i=0;i<150&&!await js(`cachePlan?.authored===${JSON.stringify(requested)}`);i++)await pause(50);
      const projection=await js<{pipeline:string;ready:number;key:string;authored:string}>('cachePlan');
      assert.equal(projection.authored,requested);assert.equal(projection.pipeline,'srgb-legacy');
      assert.equal(projection.ready,0);assert.match(projection.key,/^[0-9a-f]{64}$/);
      if(fallbackKey)assert.equal(projection.key,fallbackKey);fallbackKey=projection.key;
      assert.equal(await js('document.querySelectorAll("video[src*=segment-preview]").length'),0);
      const shot=await page._client().send('Page.captureScreenshot',{format:'png',clip:{x:0,y:0,width:64,height:64,scale:1}});
      const png=Buffer.from(shot.value.data,'base64'), file=join(temp,'fallback.png'), raw=file+'.rgb';
      await writeFile(file,png);await ff('-i',file,'-pix_fmt','rgb24','-f','rawvideo',raw);
      const pixels=await readFile(raw);
      compare(`missing EXT requested=${requested}`,pixels,fallbackBytes??128,fallbackBytes?0:1,fallbackBytes?0:1);
      fallbackBytes=pixels;
      if(evidence)await writeFile(join(evidence,`missing-ext-${requested}.png`),png);
    }
    assert.equal(await js('glCount()'),0);assert.equal(await js('document.querySelectorAll("#root canvas").length'),0);
    assert.deepEqual(requests,before);
    console.log('missing EXT on warm store: linear requested and explicit legacy have identical effective key;',
      'HEAD=0 GET=0 POST=0, ready=0, 0 GL runtimes and 0 compositor canvases');
  } finally {
    try {await browser?.close({silent:true});} finally {
      try {await vite?.close();} finally {await rm(temp,{recursive:true,force:true,maxRetries:5,retryDelay:100});}
    }
  }
}
if (process.argv.includes('--no-browser')) console.log('linear parity: CPU-only (--no-browser); Chromium assertions skipped');
else {
  console.log('linear parity: running headless Chromium assertions');
  await browserQa();
  console.log('linear parity: headless Chromium assertions passed');
}
