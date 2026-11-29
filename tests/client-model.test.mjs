import test from 'node:test';
import assert from 'node:assert/strict';
import {filterAssets,freshFilters,filterError,validateFlow,defaults,submittedFields,request,draftStore,flushSession,needsFlush,sessionStore} from '../client/model.js';

test('asset filters combine filename, kind, format, inclusive local dates and byte size',()=>{
  const prior=process.env.TZ;process.env.TZ='America/New_York';
  try{
    const assets=[
      {id:'match',name:'Holiday.MP4',kind:'video',size:2*1024**2,created_at:'2026-03-08T23:59:59-04:00'},
      {id:'next',name:'Holiday.mp4',kind:'video',size:2*1024**2,created_at:'2026-03-09T00:00:00-04:00'},
      {id:'before',name:'Holiday.mp4',kind:'video',size:2*1024**2,created_at:'2026-03-07T23:59:59-05:00'},
      {id:'other-kind',name:'Holiday.mp4',kind:'audio',size:2*1024**2,created_at:'2026-03-08T12:00:00-04:00'},
      {id:'too-large',name:'Holiday.mp4',kind:'video',size:4*1024**2,created_at:'2026-03-08T12:00:00-04:00'},
    ];
    const filters={...freshFilters(),query:'holi',kind:'video',format:'mp4',from:'2026-03-08',to:'2026-03-08',minSize:'1',maxSize:'3'};
    assert.deepEqual(filterAssets(assets,filters).map(a=>a.id),['match']);
    assert.match(filterError({...filters,to:'2026-03-07'}),/结束日期/);
    assert.match(filterError({...filters,minSize:'5'}),/最大大小/);
  }finally{if(prior===undefined)delete process.env.TZ;else process.env.TZ=prior;}
});

test('validation accepts long local TTS and enforces whole-clip Live Photo limit and voice choice',()=>{
  assert.equal(validateFlow('tts',{text:'长文本。'.repeat(1000)},[]),'');
  assert.match(validateFlow('tts',{text:'  '},[]),/配音文字/);
  assert.equal(validateFlow('livephoto',{},[{duration:10}]),'');
  assert.match(validateFlow('livephoto',{},[{duration:10.01}]),/10 秒/);
  assert.match(validateFlow('livephoto',{},[{duration:null}]),/时长明确/);
  assert.match(validateFlow('tts',{voice_action:'voice_create'},[{id:'audio'}]),/名称/);
  assert.match(validateFlow('tts',{voice_action:'voice_append'},[{id:'audio'}]),/音色/);
  assert.equal(defaults('download',{connection:'proxy',llm_enabled:false}).connection,'proxy');
});

test('read-only inputs use submitted settings for each tool and retain historical voice labels', () => {
  const fields = (tool, params, display) => Object.fromEntries(submittedFields({tool, params, input_display:display}));
  assert.deepEqual(fields('tts', {text:'第一段\n第二段',language:'Chinese',voice_id:'deleted-voice'}, {voice_name:'旧音色'}),
    {'配音文字':'第一段\n第二段','音色':'旧音色','语言':'中文'});
  assert.deepEqual(fields('download',{url:'example.org/a',format:'mp4',quality:'720',proxy_url:'private'}, {connection:'direct',llm_enabled:false}),
    {'视频链接':'example.org/a','画质':'优先 720p','保存格式':'MP4','连接方式':'直接连接','模型辅助':'关闭'});
  assert.deepEqual(fields('transcribe',{language:'auto',format:'srt'}),{'识别语言':'自动识别','输出格式':'SRT'});
  assert.deepEqual(fields('extract_audio',{format:'wav'}),{'音频格式':'WAV'});
  assert.deepEqual(fields('livephoto',{}),{});
  assert.deepEqual(fields('tts',{voice_action:'voice_create',name:'新音色',reference_text:'原文'}),{'音色名称':'新音色','材料备注':'原文'});
  assert.deepEqual(fields('voice_append',{voice_id:'old'}, {voice_name:'旁白'}),{'追加训练到':'旁白'});
});

test('interactive native operations and uploads do not impose a short timeout',async()=>{
  const original=globalThis.fetch,calls=[];
  globalThis.fetch=async(url,init)=>{calls.push({url,init});return Response.json({ok:true});};
  try{
    await request('save','session-one',{ids:['a']});
    await request('photos','session-one',{ids:['a']});
    await request('upload','session-one',undefined,{raw:new Blob(['fixture']),query:{name:'中文.wav'}});
    await request('state','session-one');
    assert.equal(calls[0].init.signal,undefined);assert.equal(calls[1].init.signal,undefined);assert.equal(calls[2].init.signal,undefined);
    assert.ok(calls[3].init.signal instanceof AbortSignal);
    assert.equal(new URL(calls[2].url,'http://localhost').searchParams.get('name'),'中文.wav');
    assert.equal(new URL(calls[0].url,'http://localhost').searchParams.get('session'),'session-one');
  }finally{globalThis.fetch=original;}
});

test('drafts serialize edits made during a save and stay isolated by session',async()=>{
  const original=globalThis.fetch,calls=[];let release;
  const gate=new Promise(resolve=>{release=resolve;});
  globalThis.fetch=async(url,init)=>{
    const payload=JSON.parse(init.body),at=calls.length;calls.push({url,payload});
    if(at===0)await gate;
    return Response.json({flow:{id:payload.id,tool:'download',params:payload.params,inputs:[],status:'draft'}});
  };
  try{
    const flow={id:'draft-race',tool:'download',params:{url:'one'},inputs:[]};
    const a=draftStore('session-a',flow,{}),b=draftStore('session-b',flow,{});
    a.edit({params:{url:'first'}});const saving=a.flush();
    a.edit({params:{url:'latest'}});b.edit({params:{url:'different-session'}});release();await saving;
    assert.deepEqual(calls.map(c=>c.payload.params.url),['first','latest']);
    assert.equal(needsFlush('session-a'),false);assert.equal(needsFlush('session-b'),true);
    assert.equal(sessionStore('session-a').snapshot().flows[0].params.url,'latest');
    await flushSession('session-b');
    assert.equal(new URL(calls[2].url,'http://localhost').searchParams.get('session'),'session-b');
    assert.equal(calls[2].payload.params.url,'different-session');
    assert.equal(needsFlush('session-b'),false);
  }finally{globalThis.fetch=original;}
});
