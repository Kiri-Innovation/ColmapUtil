import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { formatFileSize, formatPointCount, trustedGaussianCount, readFileSize } from './gaussianStats.js';

test('decimal sizes and point counts include zero, boundaries and large units', () => {
  for (const [input, expected] of [[0,'0B'],[999,'999B'],[1000,'1KB'],[999949,'999.9KB'],
    [999950,'1MB'],[173665929,'173.7MB'],[1e9,'1GB'],[1e12,'1TB'],[1e15,'1PB']]) {
    assert.equal(formatFileSize(input),expected);
  }
  for (const [input, expected] of [[0,'0 points'],[999,'999 points'],[1000,'1K points'],
    [648000,'648K points'],[999950,'1M points'],[2300000,'2.3M points'],[1e9,'1B points'],[1e12,'1T points']]) {
    assert.equal(formatPointCount(input),expected);
  }
  for (const input of [null,undefined,NaN,Infinity,-1,1.2,'648000',Number.MAX_SAFE_INTEGER+1]) {
    assert.equal(formatFileSize(input),null); assert.equal(formatPointCount(input),null);
  }
  assert.equal(formatFileSize(Number.MAX_SAFE_INTEGER),'9PB');
});

test('only effective FTGS/KiriV and parsed static PLY counts are trusted', () => {
  assert.equal(trustedGaussianCount({loaded:true,gaussianCount:648000,vertexCount:648064}),648000);
  assert.equal(trustedGaussianCount({loaded:true,plyRenderType:'3dgs',vertexCount:257}),257);
  assert.equal(trustedGaussianCount({loaded:true,gaussianCount:0}),0);
  assert.equal(trustedGaussianCount({loaded:true,plyRenderType:'3dgs',vertexCount:0}),0);
  for (const model of [null,{loaded:false,gaussianCount:12},{loaded:true,vertexCount:648064},
    {loaded:true,gaussianCount:NaN},{loaded:true,gaussianCount:-1}]) assert.equal(trustedGaussianCount(model),null);
});

test('one Range probe validates total size, rejects error lengths and cancels bodies', async () => {
  const original = globalThis.fetch;
  try {
    for (const [status,headers,expected] of [
      [206,{'content-range':'bytes 0-0/173665929','content-length':'1'},173665929],
      [206,{'content-length':'1'},null], [200,{'content-length':'2048'},2048],
      [200,{},null], [404,{'content-length':'31'},null], [416,{'content-range':'bytes */0'},0],
      [206,{'content-range':'bytes 0-0/9007199254740992'},null],
    ]) {
      let calls=0,cancelled=0;
      globalThis.fetch = async (url,options) => {
        calls++; assert.equal(url,'/model.ftgs.ply?token=opaque');
        assert.deepEqual(options.headers,{Range:'bytes=0-0'});
        return {status,headers:new Headers(headers),body:{cancel:async()=>{cancelled++;}}};
      };
      assert.equal(await readFileSize('/model.ftgs.ply?token=opaque'),expected);
      assert.equal(calls,1); assert.equal(cancelled,1);
    }
  } finally {globalThis.fetch=original;}
});

// Exercise the production hook's lifecycle with deterministic async responses.
// Deliberately let a cancelled request resolve, to verify stale replies too.
function harness() {
  const slots=[],effects=[],requests=[];
  let index=0,api,source='/a.ftgs.ply',scene;
  const context={
    useState(initial) {const i=index++;if(!(i in slots))slots[i]=initial;
      return [slots[i],next=>{slots[i]=typeof next==='function'?next(slots[i]):next;}];},
    useMemo(make,deps) {const i=index++,old=slots[i];
      if(!old||deps.some((d,j)=>d!==old.deps[j]))slots[i]={deps,value:make()};return slots[i].value;},
    useCallback(fn,deps) {return context.useMemo(()=>fn,deps);},
    useEffect(fn,deps) {const i=index++,old=slots[i];
      if(!old||deps.some((d,j)=>d!==old.deps[j]))effects.push(()=>{old?.cleanup?.();slots[i]={deps,cleanup:fn()};});},
    AbortController,Number,
    fetch:(url,options)=>new Promise(resolve=>requests.push({url,options,resolve})),
  };
  vm.createContext(context);
  const code=readFileSync(new URL('./gaussianStats.js',import.meta.url),'utf8')
    .replace(/^import[^\n]*\n/,'').replaceAll('export ','');
  vm.runInContext(code+'\nthis.makeStats=useGaussianStats;',context);
  const render=(flush=true)=>{index=0;api=context.makeStats(source,scene);if(flush)while(effects.length)effects.shift()();return api;};
  const model=value=>({getObject:()=>value});
  scene=model({loaded:true,gaussianCount:648000});render();
  return {get api(){return api;},requests,render,
    switchTo(url,value,flush=true){source=url;scene=model(value);return render(flush);},
    async resolve(i,size){requests[i].resolve({status:206,headers:new Headers({'content-range':`bytes 0-0/${size}`}),body:{cancel:async()=>{}}});
      await new Promise(resolve=>setImmediate(resolve));return render();},
    unmount(){for(const slot of slots)slot?.cleanup?.();},
  };
}

test('size and count appear independently without another probe at load completion',async()=>{
  const h=harness();assert.equal(h.requests.length,1);
  await h.resolve(0,173665929);assert.equal(h.api.fileSize,173665929);assert.equal(h.api.vertexCount,null);
  h.api.loaded();h.render();assert.equal(h.api.vertexCount,648000);assert.equal(h.requests.length,1);
  h.switchTo('/static.ply',{loaded:true,plyRenderType:'3dgs',vertexCount:257});
  h.api.loaded();h.render();assert.equal(h.api.vertexCount,257);assert.equal(h.api.fileSize,null);
  h.unmount();
});

test('source switch immediately hides old values and ignores cancelled replies/callbacks',async()=>{
  const h=harness();const old=h.api;h.api.loaded();h.render();
  const next=h.switchTo('/legacy.splatv',{loaded:true,vertexCount:1024},false);
  assert.equal(next.fileSize,null);assert.equal(next.vertexCount,null);
  h.render();assert.equal(h.requests[0].options.signal.aborted,true);
  await h.resolve(0,173665929);assert.equal(h.api.fileSize,null);
  assert.equal(old.loaded(),false);assert.equal(old.failed(),false);
  h.api.loaded();h.render();assert.equal(h.api.vertexCount,null);
  await h.resolve(1,4096);assert.equal(h.api.fileSize,4096);h.unmount();
});

test('failure clears metadata and late size/completion cannot resurrect it',async()=>{
  const h=harness();h.api.loaded();h.render();assert.equal(h.api.vertexCount,648000);
  h.api.failed();h.render();assert.equal(h.api.vertexCount,null);assert.equal(h.api.fileSize,null);
  await h.resolve(0,173665929);assert.equal(h.api.fileSize,null);assert.equal(h.api.loaded(),false);
  h.switchTo('/zero.ply',{loaded:true,plyRenderType:'3dgs',vertexCount:0});
  h.api.loaded();h.render();assert.equal(h.api.vertexCount,0);
  h.unmount();assert.equal(h.requests[1].options.signal.aborted,true);
  await h.resolve(1,0);assert.equal(h.api.fileSize,null);
});

test('progress is source-scoped; late events cannot revive failed, switched or unmounted viewers',()=>{
  const h=harness(),old=h.api;
  h.api.downloadProgress({modelUrl:'/wrong',phase:'downloading',loadedBytes:1,totalBytes:3});h.render();assert.equal(h.api.progress,null);
  h.api.downloadProgress({modelUrl:'/a.ftgs.ply',phase:'downloading',loadedBytes:1,totalBytes:3});h.render();assert.equal(h.api.progress.loadedBytes,1);
  h.api.loaded();h.render();assert.equal(h.api.progress,null);
  h.switchTo('/b.ply',{loaded:true,plyRenderType:'3dgs',vertexCount:257});
  old.downloadProgress({modelUrl:'/a.ftgs.ply',phase:'processing'});h.render();assert.equal(h.api.progress,null);
  h.api.failed(new Error('network'));h.render();assert.equal(h.api.progress.phase,'error');
  h.api.downloadProgress({modelUrl:'/b.ply',phase:'downloading',loadedBytes:2});h.render();assert.equal(h.api.progress.phase,'error');
  h.unmount();h.api.downloadProgress({modelUrl:'/b.ply',phase:'processing'});h.render();assert.equal(h.api.progress.phase,'error');
});
