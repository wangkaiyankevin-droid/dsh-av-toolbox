// Real jobs -> worker process -> Python downloader -> FFmpeg -> persisted assets.
// Only transport (reserved .example names routed to an isolated fixture server)
// and the DSH model stream are deterministic substitutes. No live account/model.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,rm,mkdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {execFileSync} from 'node:child_process';
import {createLibrary} from '../library.mjs';
import {createJobs} from '../jobs.mjs';
import {runWorker} from '../worker.mjs';
import {createRecovery} from '../recovery.mjs';

const python=process.env.AV_TOOLBOX_PYTHON || fileURLToPath(new URL('../.venv/bin/python',import.meta.url));
const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));

async function terminal(lib,id){
  for(let i=0;i<300;i++){
    const flow=lib.flow('session',id);
    if(['completed','failed','cancelled'].includes(flow.status))return flow;
    await wait(50);
  }
  assert.fail('real worker did not finish within 15 seconds');
}

test('host recovery learns an observed field through real workers and honors both switches',async t=>{
  const temp=await mkdtemp(join(tmpdir(),'av-host-recovery-'));
  const fixtureHosts=['learned.recovery.example','disabled.recovery.example','task-off.recovery.example','switch.recovery.example'];
  const ffmpeg=execFileSync(python,['-c','import imageio_ffmpeg;print(imageio_ffmpeg.get_ffmpeg_exe())'],{encoding:'utf8'}).trim();
  const media=join(temp,'fixture.mp4');
  execFileSync(ffmpeg,['-hide_banner','-loglevel','error','-nostdin','-y','-f','lavfi','-i','testsrc=size=96x64:rate=10',
    '-f','lavfi','-i','sine=frequency=440:sample_rate=24000','-t','0.6','-c:v','libx264','-pix_fmt','yuv420p','-c:a','aac',media]);
  const bytes=await readFile(media),httpRequests=[];
  const server=createServer((req,res)=>{
    httpRequests.push({method:req.method,host:req.headers.host,path:req.url});
    if(req.url.startsWith('/media/')){
      res.writeHead(200,{'Content-Type':'video/mp4','Content-Length':bytes.length});
      return res.end(req.method==='HEAD'?undefined:bytes);
    }
    const path=req.url.split('?')[0];
    const page='<html><title>Fixture page only</title><script id="publication-state" type="application/json">'
      +JSON.stringify({publication:{primary:{stream_location:'/media/'+path.slice(1)+'.mp4'}}})+'</script></html>';
    res.writeHead(200,{'Content-Type':'text/html','Content-Length':Buffer.byteLength(page)});
    res.end(req.method==='HEAD'?undefined:page);
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  const port=server.address().port;
  const launcher=join(temp,'fixture-python');
  await writeFile(launcher,`#!${python}
import json, runpy, socket, sys
from pathlib import Path
from urllib.parse import urlsplit
hosts=set(json.loads(${JSON.stringify(JSON.stringify(fixtureHosts))}))
script=Path(sys.argv[1]).resolve()
sys.path.insert(0,str(script.parent))
import downloader
original_guard=downloader._public_url
def fixture_guard(url):
    if urlsplit(url).hostname in hosts:
        return url
    return original_guard(url)
downloader._public_url=fixture_guard
original_dns=socket.getaddrinfo
def fixture_dns(host, port, *args, **kwargs):
    return original_dns('127.0.0.1' if host in hosts else host,port,*args,**kwargs)
socket.getaddrinfo=fixture_dns
runpy.run_path(str(script),run_name='__main__')
`,{mode:0o700});
  const previousPython=process.env.AV_TOOLBOX_PYTHON;
  process.env.AV_TOOLBOX_PYTHON=launcher;
  const lib=createLibrary(join(temp,'library'));
  const modelCalls=[],events=[],hostProgress=[],needs=[],executions=[];
  const originalUpdate=lib.update;
  lib.update=(flow,patch)=>{
    if(patch.progress)hostProgress.push(patch.progress);
    return originalUpdate(flow,patch);
  };
  let duringModel;
  const llm={async *stream(envelope){
    modelCalls.push(envelope);
    const observed=JSON.parse(envelope.messages[0].content[0].text);
    const field=observed.fields.find(item=>JSON.stringify(item.field.path)==='["publication","primary","stream_location"]');
    assert.ok(field,'the real Python page_evidence ARRAY must reach the model as observed fields');
    assert.equal(observed.platform.includes('recovery.example'),true);
    assert.ok(!JSON.stringify(envelope).includes('private-token'));
    assert.ok(!JSON.stringify(envelope).includes(temp));
    if(duringModel)await duringModel();
    const choice=JSON.stringify({method:'public_page',connection:'direct',field_index:field.index});
    yield {type:'text-delta',index:0,text:choice.slice(0,18)};
    yield {type:'text-delta',index:0,text:choice.slice(18)};
    yield {type:'block-end',index:0,block:{type:'text',text:choice}};
    yield {type:'finish',reason:{kind:'stop'}};
  }};
  const worker=async(request,options={})=>{
    executions.push(request);
    try{
      return await runWorker(request,{...options,onEvent:event=>{events.push(event);options.onEvent?.(event);}});
    }catch(error){if(error.strategy)needs.push(error.strategy);throw error;}
  };
  const jobs=createJobs(lib,{worker,recover:createRecovery(llm,session=>{
    assert.equal(session,'session');return {provider:'fixture-dsh-provider',model:'observed-field-selector'};
  })});
  const url=(host,path)=>`http://${host}:${port}/${path}`;
  async function start(host,path,extra={}){
    const flow=lib.open('session','download');
    const params={url:url(host,path),format:'mp4',...extra};
    lib.saveInputs('session',flow.id,params,[]);
    const ready=await jobs.identify('session',{id:flow.id,url:params.url});
    assert.equal(ready.assetIds.length,0);
    jobs.start('session',{id:flow.id,params:ready.params,inputs:[]});
    return terminal(lib,flow.id);
  }
  try{
    await t.test('default-on -> actual NeedsStrategy -> DSH selection -> real output and rule saved',async()=>{
      assert.equal(lib.settings().llm_enabled,true);
      lib.setSettings({connection:'direct'});
      const flow=await start(fixtureHosts[0],'first.html?private-token=fixture');
      assert.equal(flow.status,'completed',flow.message);
      assert.equal(needs.length,1);
      assert.ok(Array.isArray(needs[0].page_evidence));
      assert.equal(modelCalls.length,1);
      assert.equal(modelCalls[0].purpose,'av-toolbox-download-recovery');
      assert.equal(flow.assetIds.length,1);
      const asset=lib.asset(flow.assetIds[0]);
      assert.ok(asset.has_audio&&asset.has_video&&asset.size>0);
      const output=execFileSync(ffmpeg,['-hide_banner','-loglevel','error','-nostdin','-i',asset.paths[0],'-t','0.1','-f','null','-']);
      assert.equal(output.length,0);
      const rows=await jobs.execute('routes');
      const learned=rows.find(row=>row.domain===fixtureHosts[0]);
      assert.equal(learned.verified,true);
      assert.deepEqual(learned.successful_extraction_rule,{kind:'json_path',script_id:'publication-state',path:['publication','primary','stream_location']});
      assert.equal(learned.learned_from,'host_strategy');
      const restart=executions.find(request=>request.params?.strategy);
      assert.equal(restart.params.strategy.request_id,needs[0].request_id);
      const probeIndex=events.findIndex(event=>event.type==='probe');
      const progressIndex=events.findIndex(event=>event.type==='progress');
      assert.ok(probeIndex>=0&&progressIndex>probeIndex);
      assert.equal(events[progressIndex].downloaded_bytes,0);
      assert.ok(events.some(event=>event.type==='progress'&&event.downloaded_bytes>0));
      const hostProbe=hostProgress.findIndex(event=>event.type==='probe');
      const hostFirstProgress=hostProgress.findIndex(event=>event.type==='progress');
      assert.ok(hostProbe>=0&&hostFirstProgress>hostProbe,'host must retain the first real progress after probe');
      assert.equal(hostProgress[hostFirstProgress].downloaded_bytes,0);
    });
    await t.test('global off -> different URL reuses saved rule with zero model calls',async()=>{
      lib.setSettings({llm_enabled:false});
      const calls=modelCalls.length,oldNeeds=needs.length;
      const flow=await start(fixtureHosts[0],'second.html');
      assert.equal(flow.status,'completed',flow.message);
      assert.equal(modelCalls.length,calls);
      assert.equal(needs.length,oldNeeds);
      const learned=(await jobs.execute('routes')).find(row=>row.domain===fixtureHosts[0]);
      assert.equal(learned.success_count,2);
      assert.ok(httpRequests.some(request=>request.path==='/media/second.html.mp4'));
    });
    await t.test('global off prevents recovery for an unlearned domain',async()=>{
      const calls=modelCalls.length,oldNeeds=needs.length;
      await assert.rejects(()=>start(fixtureHosts[1],'first.html'));
      assert.equal(lib.list('asset').length,2);
      assert.equal(modelCalls.length,calls);
      assert.equal(needs.length,oldNeeds);
    });
    await t.test('per-task off prevents recovery even when global switch is on',async()=>{
      lib.setSettings({llm_enabled:true});
      const calls=modelCalls.length,oldNeeds=needs.length;
      await assert.rejects(()=>start(fixtureHosts[2],'first.html',{llm_enabled:false}));
      assert.equal(lib.list('asset').length,2);
      assert.equal(modelCalls.length,calls);
      assert.equal(needs.length,oldNeeds);
    });
    await t.test('switch off while the model responds prevents strategy execution and learning',async()=>{
      const calls=modelCalls.length;
      duringModel=()=>{lib.setSettings({llm_enabled:false});};
      await assert.rejects(()=>start(fixtureHosts[3],'first.html'),/模型辅助已关闭/);
      assert.equal(lib.list('asset').length,2);
      assert.equal(modelCalls.length,calls+1);
      const rejected = lib.list('flow').find(f=>f.params.url.includes(fixtureHosts[3]));
      assert.equal(rejected.assetIds.length,0);
      const row=(await jobs.execute('routes')).find(row=>row.domain===fixtureHosts[3]);
      assert.equal(row.verified,false);
      assert.equal(executions.filter(request=>request.params?.url?.includes(fixtureHosts[3])&&request.params?.strategy).length,0);
    });
  }finally{
    await jobs.dispose();lib.close();server.close();await once(server,'close');
    if(previousPython===undefined)delete process.env.AV_TOOLBOX_PYTHON;else process.env.AV_TOOLBOX_PYTHON=previousPython;
    await rm(temp,{recursive:true,force:true});
  }
});

test('DSH recovery rejects unobserved code, URLs and model-selected credentials',async()=>{
  for(const choice of [
    {method:'public_page',connection:'direct',code:'anything'},
    {method:'public_page',connection:'direct',url:'https://unobserved.example/video'},
    {method:'public_page',connection:'direct',_cookie_file:'/private/path'},
    {method:'public_page',connection:'proxy',field_index:0},
    {method:'public_page',connection:'direct',field_index:999},
  ]){
    const llm={async *stream(){yield {type:'block-end',index:0,block:{type:'text',text:JSON.stringify(choice)}};yield {type:'finish',reason:{kind:'stop'}};}};
    const recover=createRecovery(llm,()=>({provider:'fixture',model:'fixture'}));
    assert.equal(await recover('session',{request_id:'a'.repeat(32),domain:'public.example',allowed_methods:['public_page'],allowed_connections:['direct'],page_evidence:[{meta:[{attribute:'name',key:'publication:stream',url_host:'public.example'}]}]},new AbortController().signal),null);
  }
});
