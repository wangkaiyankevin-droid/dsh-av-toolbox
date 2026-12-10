/** Real DSH 0.2.2-rc.5 isolated host test. No desktop profile or window access.
 * Run: <bundled-node> tests/host-smoke.mjs
 * DSH_AV_TEST_CLI optionally overrides the official installed CLI executable.
 * Outputs a temporary evidence directory; destroys only its own child process.
 */
import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {appendFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import net from 'node:net';

const plugin = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const cli = process.env.DSH_AV_TEST_CLI || '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh';
assert(existsSync(cli), 'Official installed DSH CLI not found');
assert(existsSync(join(plugin, 'index.mjs')), 'Plugin index.mjs must be completed before this test');
const root = mkdtempSync(join(tmpdir(), 'dsh-av-host-smoke-'));
const home = join(root, 'dsh-home');
const state = join(root, 'av-toolbox');
const workspace = join(state, '音视频工具箱');
const other = join(root, 'unrelated-workspace');
for (const directory of [home, workspace, other, state]) mkdirSync(directory, {recursive:true});
const env = {...process.env, DSH_HOME:home, DSH_AGENTS_HOME:join(root,'agents'),
  AV_TOOLBOX_DATA:state,
  PATH:dirname(process.execPath)+':'+(process.env.PATH||'/usr/bin:/bin')};
// No model credentials or existing DSH service endpoints are needed for commands.
for (const key of Object.keys(env)) if (/(?:API_KEY|ACCESS_TOKEN|AUTH_TOKEN)$/.test(key)) delete env[key];
const report = {root,cli,plugin,workspace,state,desktopProfileTouched:false,browserOpened:false,modelRequests:0};
if (process.env.DSH_AV_TEST_KEEP_ALIVE === '1') {
  // Prepare the UI fixture before the host first loads its voice catalogue.
  const voice={id:'voice_'+'a'.repeat(32),name:'临时测试音色'};
  const dir=join(state,'engine','voices',voice.id);
  mkdirSync(dir,{recursive:true});
  for (const file of ['embedding.npz','report.json']) writeFileSync(join(dir,file),'fixture');
  writeFileSync(join(dir,'voice.json'),JSON.stringify({...voice,embedding:'embedding.npz',
    report:'report.json',samples:[],sample_count:0,revision:1}));
  report.voiceFixture=voice;
}
console.log('Isolated DSH evidence: '+root);
function official(args,label) {
  const result=spawnSync(cli,args,{cwd:plugin,env,encoding:'utf8',timeout:90000,maxBuffer:8*1024*1024});
  writeFileSync(join(root,label+'.log'),(result.stdout||'')+(result.stderr||''));
  assert(!result.error, result.error?.message);
  assert.equal(result.status,0,`${label} failed; inspect ${join(root,label+'.log')}`);
  return result.stdout;
}
report.version=official(['--version'],'version').trim();
official(['--profile','av-smoke','--from-default-profile','web','--dump-config'],'profile-init');
official(['plugin','--profile','av-smoke','add','link:'+plugin,'--offline','--ignore-scripts'],'plugin-add');
const profile=JSON.parse(readFileSync(join(home,'profiles/av-smoke/package.json'),'utf8'));
report.installedDependency=profile.dependencies?.['dsh-av-toolbox'];
assert(report.installedDependency,'Official plugin add did not persist a dependency');

const token=randomBytes(18).toString('hex');
const probePath='/__av_smoke_'+token;
const probe=join(root,'host-probe.mjs');
writeFileSync(probe, `
export const inject=['webServer','workspaceController','sessionController','agents','commands','tools','llm'];
export function apply(ctx) {
  const provider='av-local-fixture', model='fixture', stats={requests:0,toolCalls:0};
  const info={provider,id:model,name:'Local test model',contextWindow:65536};
  ctx.llm.registerAdapter([provider],{
    providerInfo:()=>({id:provider,name:provider}), providerRetryPolicy(){}, imageRequestPricing(){},
    listModels:async()=>[info],resolveModel:async()=>info,
    async prepareCall(){return {model:info,stream:async function*(request){
      stats.requests++;
      const prefix='把这段话配成音频：';
      const content=request.messages.filter(m=>m.role==='user').flatMap(m=>m.content)
        .findLast(b=>b.type==='text' && b.text.startsWith(prefix))?.text;
      if(content && !stats.toolCalls && request.tools?.some(t=>t.name==='av_open_tool')){
        stats.toolCalls++;
        yield {type:'block-start',index:0,blockType:'tool-call'};
        yield {type:'block-end',index:0,block:{type:'tool-call',id:'fixture-'+stats.toolCalls,
          name:'av_open_tool',arguments:JSON.stringify({tool:'tts',text:content.slice(prefix.length)})}};
        yield {type:'finish',reason:{kind:'tool-calls'}};
      } else {
        const text='已收到。';
        yield {type:'block-start',index:0,blockType:'text'};
        yield {type:'text-delta',index:0,text};
        yield {type:'block-end',index:0,block:{type:'text',text}};
        yield {type:'finish',reason:{kind:'stop'}};
      }
    }};}
  });
  ctx.get('webServer').register({kind:'exact',path:${JSON.stringify(probePath)},handler:async (request,response)=>{
    const answer=(value,status=200)=>{response.writeHead(status,{'Content-Type':'application/json'});response.end(JSON.stringify(value));};
    try {
      const query=new URL(request.url,'http://127.0.0.1').searchParams;
      const method=query.get('method');
      if(method==='stats')return answer(stats);
      if(method==='ready')return answer({ready:true});
      const target=method==='other'?${JSON.stringify(other)}:${JSON.stringify(workspace)};
      const created=await ctx.get('workspaceController').create({path:target});
      const session=query.get('session')?{sessionId:query.get('session')}:await ctx.get('sessionController').create({workspaceId:created.workspace.workspaceId});
      const agent=ctx.get('agents').get(session.sessionId);
      if(!agent)throw Error('Real host did not activate the created agent');
      if(method==='target' && !query.get('session')) agent.model.select({provider,model});
      const commands=ctx.get('commands');
      let names=[];
      for(let i=0;i<40;i++){
        names=commands.list(agent).map(c=>c.name);
        if(method==='other'||names.includes('av-tool'))break;
        await new Promise(r=>setTimeout(r,50));
      }
      if (method === 'target' && !query.get('session')) {
        // A native command completes without starting an AV form in this conversation.
        const result = await commands.execute(agent,'/permission',[],new AbortController().signal);
        if (!result) throw Error('Native permission command was unavailable');
      }
      const tool=query.get('tool')||'download';
      if(!['download','transcribe'].includes(tool))throw Error('Test command not allowlisted');
      const execution=await commands.execute(agent,'/av-tool '+tool,[],new AbortController().signal);
      const tools=ctx.get('tools'),signal=new AbortController().signal;
      // Availability resolution requires a captured selection even when no
      // model request is made. This deliberately nonexistent route is never run.
      const admitted=await tools.resolve({agent,signal,modelSelection:{provider:'isolated-smoke-no-model',model:'none'}});
      const toolNames=tools.definitions(agent,admitted).map(t=>t.name);
      const executable=!!tools.executable('av_open_tool',agent,admitted);
      admitted.dispose();
      let forcedRejected=null;
      if(method==='other')try{await tools.get('av_open_tool',agent).execute({tool:'download'},{agent,signal});forcedRejected=false}catch{forcedRejected=true}
      const events=agent.session.snapshotEvents(0).filter(e=>e.type==='command/run'||e.type==='command/done');
      return answer({sessionId:session.sessionId,workspaceId:created.workspace.workspaceId,names,
        execution:execution??null,events,toolNames,executable,forcedRejected,modelCalls:agent.session.snapshotEvents(0).filter(e=>e.type==='llm/request').length});
    }catch(error){return answer({error:String(error.stack||error)},500);}
  }});
}
`);
const patch=join(root,'probe.patch.yml');
writeFileSync(patch, '- insert:\n    - id: av-smoke-probe\n      name: '+JSON.stringify(pathToFileURL(probe).href)+'\n');
const port=await new Promise((done,reject)=>{const server=net.createServer();server.once('error',reject);server.listen(0,'127.0.0.1',()=>{const port=server.address().port;server.close(()=>done(port));});});
const base='http://127.0.0.1:'+port;
const child=spawn(cli,['--profile','av-smoke','--patch',patch,'--no-open','--host','127.0.0.1','--port',String(port)],
  {cwd:plugin,env,stdio:['ignore','pipe','pipe'],detached:true});
let logs='';
const log=part=>{logs+=part;appendFileSync(join(root,'host.log'),part)};
child.stdout.on('data',log);child.stderr.on('data',log);
let spawnError;child.on('error',error=>{spawnError=error});
let cookie='';
async function fetchJSON(path,options={},timeout=20000){
  const response=await fetch(base+path,{...options,headers:{Origin:base,...(cookie?{Cookie:cookie}:{}),...options.headers},signal:AbortSignal.timeout(timeout)});
  const body=await response.text();
  let value;try{value=JSON.parse(body)}catch{throw Error('Non-JSON response '+response.status+': '+body.slice(0,250))}
  return {status:response.status,value};
}
try {
  let ready=false;
  for(let i=0;i<160;i++){
    if(spawnError)throw spawnError;
    if(child.exitCode!==null)throw Error('DSH host exited early; see host.log');
    try{ready=(await fetchJSON(probePath+'?method=ready',{},500)).value.ready===true}catch{}
    if(ready)break;
    await new Promise(r=>setTimeout(r,250));
  }
  assert(ready,'Isolated DSH did not become ready; see host.log');
  const launchURL=logs.match(/http:\/\/127\.0\.0\.1:\d+\/\?token=[A-Za-z0-9_-]+/)?.[0];
  assert(launchURL,'Own isolated host did not emit its launch URL');
  const exchange=await fetch(launchURL,{redirect:'manual',signal:AbortSignal.timeout(5000)});
  cookie=exchange.headers.get('set-cookie')?.split(';')[0]||'';
  assert(cookie,'Isolated host did not issue its own operator cookie');
  report.launchURL=launchURL;
  report.statsURL=base+probePath+'?method=stats';
  const bootstrap=await fetchJSON('/av-toolbox/api/bootstrap');
  assert.equal(bootstrap.status,200);
  report.bootstrap=bootstrap.value;
  const native=await fetchJSON(probePath+'?method=target');
  assert.equal(native.status,200,JSON.stringify(native.value));
  assert.equal(native.value.execution?.result?.kind,'success',JSON.stringify(native.value));
  assert.match(native.value.execution.result.text,/^av-form:/);
  assert(native.value.events.some(e=>e.type==='command/run'));
  assert(native.value.events.some(e=>e.type==='command/done'));
  assert.equal(native.value.modelCalls,0);
  assert(native.value.toolNames.includes('av_open_tool')&&native.value.executable);
  const targetState=await fetchJSON('/av-toolbox/api/state?session='+encodeURIComponent(native.value.sessionId));
  assert.equal(targetState.status,200,JSON.stringify(targetState.value));
  const flowId=native.value.execution.result.text.slice('av-form:'.length);
  assert(targetState.value.flows.some(f=>f.id===flowId&&f.tool==='download'));
  const sessionQuery='?session='+encodeURIComponent(native.value.sessionId);
  const draft=await fetchJSON('/av-toolbox/api/draft'+sessionQuery,{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({id:flowId,params:{url:'https://example.com/test.mp4'},inputs:[]})});
  assert.equal(draft.status,200,JSON.stringify(draft.value));
  const next=await fetchJSON(probePath+'?method=target&session='+encodeURIComponent(native.value.sessionId)+'&tool=transcribe');
  assert.equal(next.status,200,JSON.stringify(next.value));
  assert.equal(next.value.execution.result.kind,'success');
  const oldDraft=await fetchJSON('/av-toolbox/api/draft'+sessionQuery,{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({id:flowId,params:{url:'https://example.com/changed.mp4'},inputs:[]})});
  assert.equal(oldDraft.status,409,JSON.stringify(oldDraft.value));
  const nextFlow=next.value.execution.result.text.slice('av-form:'.length);
  const newDraft=await fetchJSON('/av-toolbox/api/draft'+sessionQuery,{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({id:nextFlow,params:{language:'zh',format:'srt'},inputs:[]})});
  assert.equal(newDraft.status,200,JSON.stringify(newDraft.value));
  const foreign=await fetchJSON(probePath+'?method=other');
  assert.equal(foreign.status,200,JSON.stringify(foreign.value));
  assert(!foreign.value.names.includes('av-tool'),'Toolbox command leaked to an unrelated workspace');
  assert.equal(foreign.value.execution,null,'Unknown workspace executed a dedicated command');
  assert(!foreign.value.toolNames.includes('av_open_tool'));
  assert.equal(foreign.value.executable,false);
  assert.equal(foreign.value.forcedRejected,true);
  const denied=await fetchJSON('/av-toolbox/api/state?session='+encodeURIComponent(foreign.value.sessionId));
  assert(denied.status===403||denied.status===404,'Other workspace was allowed to read toolbox state');
  report.nativeCommand={sessionId:native.value.sessionId,flowId,nextFlow,lifecycleEvents:native.value.events.length,currentDraftStatus:newDraft.status,historicalDraftStatus:oldDraft.status};
  report.unrelatedWorkspace={commandVisible:false,toolVisible:false,forcedToolRejected:true,execution:null,apiStatus:denied.status};
  report.passed=true;
}catch(error){
  report.passed=false;report.error=String(error.stack||error);process.exitCode=1;
}finally{
  report.baseURL=base;report.hostPid=child.pid;
  if(child.pid&&!(report.passed&&process.env.DSH_AV_TEST_KEEP_ALIVE==='1')){
    try{process.kill(-child.pid,'SIGTERM')}catch{}
    await Promise.race([new Promise(r=>child.once('exit',r)),new Promise(r=>setTimeout(r,3000))]);
    if(child.exitCode===null)try{process.kill(-child.pid,'SIGKILL')}catch{}
  }
  writeFileSync(join(root,'host.log'),logs);
  writeFileSync(join(root,'report.json'),JSON.stringify(report,null,2));
  console.log(JSON.stringify({passed:report.passed,report:join(root,'report.json'),...(report.error?{error:report.error}:{})},null,2));
  if(report.passed&&process.env.DSH_AV_TEST_KEEP_ALIVE==='1'){
    console.log('Keeping isolated host for UI validation at '+base+'; stop process group '+child.pid+' after inspection.');
    child.stdout.destroy();child.stderr.destroy();child.unref();
  }
}
