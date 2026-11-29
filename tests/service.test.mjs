import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, readdir, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, basename } from 'node:path';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createLibrary } from '../library.mjs';
import { createJobs } from '../jobs.mjs';
import { createHandler } from '../routes.mjs';
import { activity } from '../conversation.mjs';
import { createRecovery } from '../recovery.mjs';
const python = process.env.AV_TOOLBOX_PYTHON || fileURLToPath(new URL('../.venv/bin/python', import.meta.url));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
test('workspace assets and media through HTTP with real local processors', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'av-service-')),
    lib = createLibrary(join(temp, 'library')),
    jobs = createJobs(lib);
  let active;
  const dest = join(temp, 'saved');
  await mkdir(dest);
  const server = createServer(
    createHandler({
      lib,
      jobs,
      workspace: temp,
      authorize: () => true,
      authorizeSession: (s) => s === 'one' || s === 'two',
      currentFlow: () => active,
      chooser: () => dest,
    }),
  );
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port + '/av-toolbox/api/';
  async function call(name, data, session = 'one', query = '') {
    const response = await fetch(
      base + name + '?session=' + session + query,
      data
        ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) }
        : {},
    );
    return { code: response.status, data: await response.json() };
  }
  async function run(tool, params, inputs, assetId) {
    const f = lib.open('one', tool, assetId);
    active = f.id;
    const res = await call('start', { id: f.id, params, inputs: inputs || f.inputs.map((x) => x.id) });
    assert.equal(res.code, 200, JSON.stringify(res));
    for (let i = 0; i < 240; i++) {
      const done = lib.flow('one', f.id);
      if (done.status === 'completed') return done;
      assert.notEqual(done.status, 'failed', done.message);
      await wait(200);
    }
    assert.fail('timed out ' + tool);
  }
  try {
    assert.equal((await call('state', null, 'foreign')).code, 403);
    assert.equal((await call('download-settings', {connection:'direct'}, 'foreign')).code,403);
    assert.equal((await call('tts-settings',{speed:1.1},'foreign')).code,403);
    assert.equal((await call('tts-settings',{speed:1.1})).data.options.speed,1.1);
    assert.equal((await call('tts-settings')).data.options.speed,1.1);
    assert.equal((await call('download-settings', {connection:'direct'})).data.settings.connection,'direct');
    const both = {download:{connection:'proxy'}, tts:{speed:1.25}};
    assert.equal((await call('toolbox-settings', both, 'foreign')).code,403);
    assert.equal((await call('toolbox-settings', {...both, tts:{speed:-1}})).code,400);
    assert.equal(lib.settings().connection,'direct');
    assert.equal(lib.ttsSettings().speed,1.1);
    const saved = await call('toolbox-settings', both);
    assert.equal(saved.code,200);
    assert.equal(saved.data.settings.connection,'proxy');
    assert.equal(saved.data.options.speed,1.25);
    assert.equal(lib.list('flow').length,0);
    assert.equal((await call('download-settings', {connection:'auto'})).code,200);
    const youtubeOrder = async () => (await call('state')).data.routes.find(r => r.domain === 'youtube.com').connection_order;
    assert.deepEqual(await youtubeOrder(), ['proxy','direct']);
    assert.equal((await call('toolbox-settings', {download:{domain_connections:{'youtube.com':'direct'}},tts:{}})).code,200);
    assert.deepEqual(await youtubeOrder(), ['direct','proxy']);
    assert.equal((await call('download-settings', {domain_connections:{'douyin.com':'proxy'}},'two')).code,200);
    assert.deepEqual(lib.settings().domain_connections, {'youtube.com':'direct','douyin.com':'proxy'});
    assert.equal((await call('download-settings', {domain_connections:{'youtube.com':'invalid'}})).code,400);
    assert.equal((await call('download-settings', {domain_connections:{'youtube.com':'auto'}})).code,200);
    assert.deepEqual(lib.settings().domain_connections, {'douyin.com':'proxy'});
    assert.deepEqual(await youtubeOrder(), ['proxy','direct']);
    assert.equal((await call('download-settings/probe', {url:'example.org',proxy_url:'wrong'})).code,400);
    const ff = execFileSync(
      python,
      ['-c', 'import imageio_ffmpeg; print(imageio_ffmpeg.get_ffmpeg_exe())'],
      { encoding: 'utf8' },
    ).trim();
    const source = join(temp, 'sample.mp4');
    execFileSync(ff, [
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      'color=c=cyan:s=80x64:r=24',
      '-f',
      'lavfi',
      '-i',
      'sine=f=300',
      '-t',
      '0.84',
      '-c:v',
      'libx264',
      '-c:a',
      'aac',
      source,
    ]);
    const bytes = await readFile(source);
    async function upload(name) {
      const r = await fetch(base + 'upload?session=one&name=' + encodeURIComponent(name), {
        method: 'POST',
        body: bytes,
      });
      assert.equal(r.status, 201);
      return (await r.json()).file;
    }
    const first = await upload('short.mp4'),
      second = await upload('second.mp4');
    assert.ok(first.has_audio && first.has_video && first.duration <= 10);
    assert.equal((await fetch(base + 'file?session=two&id=' + first.id)).status, 400);
    const x = await run('extract_audio', { format: 'mp3' }, [first.id]);
    const asset = lib.asset(x.assetIds[0]);
    assert.equal(asset.kind, 'audio');
    const handoff = lib.open('two', 'tts', asset.id);
    assert.equal(handoff.params.voice_action, 'choose');
    assert.equal(lib.open('two', 'transcribe', asset.id).inputs[0].id, asset.id);
    const live = await run('livephoto', {}, [first.id, second.id]);
    assert.equal(live.assetIds.length, 2);
    const lr = lib.asset(live.assetIds[0]);
    assert.equal(lr.paths.length, 2);
    const r = await fetch(base + 'file?session=two&id=' + lr.id + '&part=video', {
      headers: { Range: 'bytes=0-7' },
    });
    assert.equal(r.status, 206);
    assert.equal((await r.arrayBuffer()).byteLength, 8);
    assert.equal((await call('rename', { id: lr.id, name: '我的实况' })).data.asset.name, '我的实况');
    const renamedPaths = lib.asset(lr.id).paths;
    for (const path of renamedPaths) {
      assert.ok(basename(path).startsWith('我的实况.'));
      await readFile(path);
    }
    for (const path of lr.paths) await assert.rejects(readFile(path), { code: 'ENOENT' });
    for (let i = 0; i < 2; i++) assert.equal((await call('save', { ids: [lr.id] })).data.saved, 1);
    assert.deepEqual(
      (await readdir(dest)).map((n) => n.toLowerCase()).sort(),
      ['我的实况 (2).jpg', '我的实况 (2).mov', '我的实况.jpg', '我的实况.mov'].sort(),
    );
    const list = await call('state', null, 'two');
    assert.equal(list.data.assets.length, 3);
    assert.ok(list.data.flows.every((f) => f.session === 'two'));
    assert.ok(!JSON.stringify(list.data.assets).includes(temp));
    assert.equal((await call('delete', { id: lr.id })).code, 200);
    for (const path of [...lr.paths, ...renamedPaths])
      await assert.rejects(readFile(path), { code: 'ENOENT' });
    const subtitlePath = join(temp, 'test.srt');
    await writeFile(
      subtitlePath,
      '1\n00:00:01,000 --> 00:00:02,000\n第一句\n\n2\n00:00:03,000 --> 00:00:04,000\n第二句\n',
    );
    const sub = lib.put('asset', lib.outputRecord(x, [subtitlePath], 'text', {}));
    assert.equal(lib.open('one', 'tts', sub.id).params.text, '第一句\n第二句');
    const d = lib.open('one', 'download');
    active = d.id;
    const o = await call('draft', {
      id: d.id,
      params: { url: 'example.org', strategy: {}, _cookie_file: source },
      inputs: [],
    });
    assert.deepEqual(o.data.flow.params, { url: 'example.org' });
    active = null;
    assert.equal(
      (await call('start', { id: d.id, params: { url: 'example.org' }, inputs: [] })).code,
      409,
    );
    assert.equal((await call('pin-text', { text: '下期片头' })).data.pinned_text, '下期片头');
    assert.equal((await call('state', null, 'two')).data.pinned_text, '下期片头');
    assert.equal((await call('state', null, 'foreign')).code, 403);
    assert.equal((await call('pin-text', { text: '' })).data.pinned_text, '');
    const fake =
      '# Netscape HTTP Cookie File\n.example.org\tTRUE\t/\tFALSE\t0\ta\tignored\n.youtube.com\tTRUE\t/\tTRUE\t0\tb\tfixture';
    for (const oldTool of ['voice_create', 'voice_append'])
      assert.throws(() => lib.open('one', oldTool), /本地配音/);
    const captions = lib.open('one', 'transcribe');
    const downloadQuery = '&flow=' + d.id;
    const postSettings = (query) => call('settings', { connection: 'direct' }, 'one', query);
    const importCookies = (query) => fetch(base + 'site-session?session=one&platform=youtube.com' + query, {
      method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: fake,
    });
    const removeCookies = (query) => call('remove-site-session', { platform: 'youtube.com' }, 'one', query);
    active = captions.id;
    assert.equal((await call('voice-delete', { id: 'fixture' }, 'one', '&flow=' + captions.id)).code, 409);
    for (const query of ['', downloadQuery, '&flow=' + captions.id]) {
      assert.equal((await postSettings(query)).code, 409);
      assert.equal((await importCookies(query)).status, 409);
      assert.equal((await removeCookies(query)).code, 409);
    }
    assert.equal(lib.settings().connection, 'auto');
    assert.deepEqual((await call('state')).data.site_sessions, []);
    active = d.id;
    assert.equal((await postSettings(downloadQuery)).data.settings.connection, 'direct');
    assert.equal((await importCookies(downloadQuery)).status, 200);
    assert.deepEqual((await call('state')).data.site_sessions, ['youtube.com']);
    assert.ok(
      !(await readFile(join(lib.engineDir, 'website-sessions/youtube.com.txt'), 'utf8')).includes(
        'example.org',
      ),
    );
    assert.equal((await removeCookies(downloadQuery)).code, 200);
    assert.equal((await call('photos', { ids: [asset.id] })).code, 400);
    assert.equal((await call('page',{tool:'download',mode:'resume'})).code,410);
    const open = (tool, options={}, session='one') => {
      const form = lib.openConversation(session,tool,options);
      active = form.id;
      return form;
    };
    const writer = open('tts');
    const writeText = (id, text) => call('draft', {id, params:{text}, inputs:[]});
    assert.equal((await writeText(writer.id, '保留这段配音稿')).code, 200);
    open('download', {params:{url:'example.org/video'}});
    assert.equal((await writeText(writer.id, '过期的修改')).code, 409);
    const resumed = open('tts',{sourceId:writer.id});
    assert.notEqual(resumed.id, writer.id);
    assert.equal(resumed.params.text,'保留这段配音稿');
    assert.throws(()=>open('tts',{sourceId:writer.id},'two'));
    assert.throws(()=>open('download',{sourceId:writer.id}));
    assert.equal((await writeText(resumed.id,'继续写')).code,200);
    assert.equal(lib.flow('one',writer.id).params.text,'保留这段配音稿');

    await writeFile(join(temp,'本地配音.wav'), 'fixture');
    const narration = lib.outputRecord(writer, [join(temp,'本地配音.wav')], 'audio', {has_audio:true});
    lib.put('asset', {...narration, targets:[{tool:'transcribe',enabled:true},{tool:'tts',enabled:true}]});
    lib.update(lib.flow('one',writer.id), {status:'completed', assetIds:[narration.id]});
    assert.throws(() => lib.open('one','tts',narration.id));
    assert.throws(()=>open('tts',{assetId:narration.id}));
    const current = (await call('state')).data;
    assert.deepEqual(current.assets.find(a=>a.id===narration.id).targets.map(t=>t.tool), ['transcribe']);
    assert.equal(current.current_flow_id, resumed.id);
    assert.equal(open('transcribe',{assetId:narration.id}).inputs[0].id,narration.id);
    const training = open('tts',{assetId:asset.id});
    assert.equal(training.params.voice_action, 'choose');
    assert.equal(training.inputs[0].id,asset.id);
    const repeated = open('tts',{sourceId:writer.id});
    assert.deepEqual(repeated.params,{text:'保留这段配音稿',instruct:''});
    assert.equal(repeated.status,'draft');
    assert.deepEqual(repeated.assetIds,[]);
    assert.throws(()=>open('tts',{sourceId:writer.id},'two'));
    assert.equal((await call('draft',{id:writer.id,params:{text:'覆盖成品'},inputs:[]})).code,409);

  } finally {
    await jobs.dispose();
    server.close();
    await once(server, 'close');
    lib.close();
    await rm(temp, { recursive: true, force: true });
  }
});
test('a conversation download uses saved defaults even if its draft predates the settings change', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'av-download-settings-'));
  const lib = createLibrary(temp);
  let observed;
  const jobs = createJobs(lib, {worker: async request => {
    if (request.action === 'identify') return {status:'ready',title:'Fixture',specs:[
      {id:'track-720',label:'720p',format:'mp4',track_ids:['720']}]};
    observed = request.params;
    throw Error('fixture ended after recording download options');
  }});
  try {
    const task = lib.openConversation('one','download');
    const old = {url:'example.org/video',format:'mp4',quality:'720',connection:'auto',llm_enabled:true};
    lib.saveInputs('one',task.id,old,[]);
    lib.setSettings({connection:'direct',llm_enabled:false,domain_connections:{'example.org':'proxy'}});
    assert.throws(()=>jobs.start('one',{id:task.id,params:old,inputs:[]}),/先识别/);
    const identified = await jobs.identify('one',{id:task.id,url:old.url});
    const selection = identified.params;
    assert.throws(()=>jobs.start('one',{id:task.id,params:{...selection,spec_id:'fake'},inputs:[]}),/已识别的下载规格/);
    assert.throws(()=>jobs.start('one',{id:task.id,params:{...selection,url:'another.example'},inputs:[]}),/先识别/);
    jobs.start('one',{id:task.id,params:selection,inputs:[]});
    await wait(0);
    assert.equal(observed.connection,'direct');
    assert.deepEqual(observed.domain_connections, {'example.org':'proxy'});
    assert.equal(observed.llm_enabled,false);
    assert.equal(observed.selected_spec.id,'track-720');
    lib.setSettings({connection:'proxy'});
    assert.deepEqual(lib.flow('one',task.id).input_display,{connection:'direct',llm_enabled:false,spec_label:'720p'});
  } finally {
    await jobs.dispose();
    lib.close();
    await rm(temp,{recursive:true,force:true});
  }
});
test('TTS defaults validate numeric options and stay separate from download preferences', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'av-tts-preferences-'));
  let lib = createLibrary(temp);
  try {
    const defaults = lib.ttsSettings();
    const download = lib.settings();
    assert.equal(defaults.speed,1);
    assert.equal(lib.setTtsSettings({speed:1.25}).temperature,0.9);
    for (const patch of [{speed:0}, {seed:1.2}, {temperature:null}, {top_p:NaN}, {unknown:1}])
      assert.throws(()=>lib.setTtsSettings(patch));
    lib.close();
    lib = createLibrary(temp);
    assert.equal(lib.ttsSettings().speed,1.25);
    assert.equal(lib.ttsSettings().seed,42);
    assert.deepEqual(lib.settings(),download);
  } finally {
    lib.close();
    await rm(temp,{recursive:true,force:true});
  }
});
test('training history plays the committed source after upload cleanup and respects voice deletion', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'av-input-history-'));
  const lib = createLibrary(temp);
  try {
    const voiceId = 'voice_' + 'a'.repeat(32);
    const sampleId = 'sample_' + 'b'.repeat(32);
    const folder = join(lib.engineDir, 'voices', voiceId);
    const stored = join(folder, 'samples', sampleId, 'original.wav');
    await mkdir(join(folder, 'samples', sampleId), {recursive:true});
    await writeFile(stored, 'sample');
    const original = {id:'upload-one',kind:'audio',name:'原音.wav',size:6};
    const f = lib.update(lib.open('one','tts'), {status:'completed',result_voice_id:voiceId,inputs:[original]});
    await writeFile(join(folder,'voice.json'), JSON.stringify({samples:[{id:sampleId,name:original.name}]}));
    assert.deepEqual(lib.submittedFile('one',f.id,original.id).paths,[stored]);
    assert.throws(()=>lib.submittedFile('two',f.id,original.id));
    assert.throws(()=>lib.submittedFile('one',f.id,'different-input'));
    lib.update(f,{training_samples:[sampleId]});
    assert.deepEqual(lib.submittedFile('one',f.id,original.id).paths,[stored]);
    await rm(folder,{recursive:true});
    assert.throws(()=>lib.submittedFile('one',f.id,original.id));
    assert.equal(lib.flow('one',f.id).inputs[0].name,original.name);
  } finally {
    lib.close();
    await rm(temp,{recursive:true,force:true});
  }
});
test('ordered host projections freeze a previous form including a turn without a form', () => {
  const p = activity((cwd) => cwd === 'owned');
  let s = p.init({ cwd: 'owned' });
  assert.equal(p.init({ cwd: 'else' }), null);
  s = p.apply(s, {
    type: 'command/run',
    seq: 1,
    data: { name: 'av-tool', args: 'transcribe', commandId: 'cmd-a' },
  });
  s = p.apply(s, {
    type: 'command/done',
    seq: 2,
    time: 12,
    data: { kind: 'success', text: 'av-form:cmd-a', commandId: 'cmd-a' },
  });
  assert.equal(s.active, 'cmd-a');
  assert.equal(p.wire.view(s).tool, 'transcribe');
  s = p.apply(s, { type: 'turn/start', seq: 3, data: { turn: 1 } });
  assert.equal(s.active, null);
});
test('DSH recovery transmits only observations and binds a chosen field to this request', async () => {
  let envelope;
  const llm = {
    async *stream(req) {
      envelope = req;
      yield {
        type: 'block-end',
        index: 0,
        block: { type: 'text', text: '{"method":"public_page","connection":"direct","field_index":0}' },
      };
      yield { type: 'finish', reason: { kind: 'stop' } };
    },
  };
  const fn = createRecovery(llm, () => ({ provider: 'testing', model: 'fixture' }));
  const cert = await fn(
    's',
    {
      request_id: 'a'.repeat(32),
      domain: 'example.org',
      url: 'https://invalid.invalid/private?secret',
      allowed_methods: ['public_page'],
      allowed_connections: ['direct'],
      failures: [{ method: 'public_page', connection: { mode: 'direct' }, error: 'private sentinel' }],
      page_evidence: [
        {
          meta: [{ attribute: 'property', key: 'playback', url_host: 'example.org' }],
          json_url_fields: [],
        },
      ],
    },
    new AbortController().signal,
  );
  assert.deepEqual(cert.extraction_rule, { kind: 'meta', attribute: 'property', key: 'playback' });
  assert.ok(!JSON.stringify(envelope.messages).includes('private'));
});

test('an interrupted Live Photo rename restores both committed paths on reopen', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'av-pair-recovery-'));
  let lib = createLibrary(dir);
  try {
    const output = join(dir, 'outputs', 'sample');
    await mkdir(output);
    const names = ['scene.JPG', 'scene.MOV'];
    const old = names.map((n) => join(output, n)),
      renamed = names.map((n) => join(output, n.replace('scene', 'revised')));
    await Promise.all(old.map((file, i) => writeFile(file, String(i))));
    const f = lib.open('session', 'livephoto');
    const a = lib.put('asset', lib.outputRecord(f, old, 'livephoto', { has_video: true, duration: 2 }));
    lib.put('pending-move', { id: a.id, moves: old.map((from, i) => [from, renamed[i]]) });
    const { rename } = await import('node:fs/promises');
    await rename(old[0], renamed[0]);
    lib.close();
    lib = createLibrary(dir);
    assert.deepEqual(await Promise.all(lib.asset(a.id).paths.map((file) => readFile(file, 'utf8'))), [
      '0',
      '1',
    ]);
    assert.deepEqual(lib.list('pending-move'), []);
    await writeFile(renamed[1], 'existing');
    assert.throws(() => lib.rename(a.id, 'revised'), /已有这个名称/);
    assert.equal(await readFile(renamed[1], 'utf8'), 'existing');
    assert.equal(lib.asset(a.id).name, 'scene');
  } finally {
    lib.close();
    await rm(dir, { recursive: true, force: true });
  }
});
