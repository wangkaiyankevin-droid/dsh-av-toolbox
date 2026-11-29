import { mkdirSync, copyFileSync, constants, rmSync, statSync } from 'node:fs';
import { join, basename, dirname, resolve, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import { runWorker } from './worker.mjs';
import { fileKind, publicFile, safeName } from './library.mjs';

export function createJobs(lib, { recover, worker = runWorker } = {}) {
  const running = new Map(),
    snapshots = new Map(),
    inspections = new Map();
  // A former host process can leave an unfinished job. No partial file becomes an asset.
  for (const f of lib.list('flow')) {
    if (['running', 'queued'].includes(f.status)) {
      lib.update(f, {
        status: 'interrupted',
        message: 'DSH 已重启，可以重新执行这项任务。',
        progress: {},
      });
      if (f.attempt && /^[a-f0-9-]{36}$/.test(f.attempt))
        rmSync(join(lib.directory, 'outputs', f.attempt), { recursive: true, force: true });
    }
  }
  const execute = (action, data = {}, options = {}) =>
    worker({ action, state: lib.engineDir, ...data }, options);
  function cached(key, params) {
    const signature = JSON.stringify(params);
    const snapshot = snapshots.get(key);
    if (snapshot && snapshot.signature === signature) return snapshot.promise;
    const promise = execute(key, {params}).catch((e) => {
      if (snapshots.get(key)?.promise === promise) snapshots.delete(key);
      throw e;
    });
    snapshots.set(key, {signature, promise});
    return promise;
  }
  function refresh(key) {
    snapshots.delete(key);
  }
  async function describe(file, session, name) {
    const info = await execute('describe', { inputs: [file] });
    return lib.put('input', {
      id: basename(resolve(file, '..')),
      session,
      paths: [file],
      name,
      size: statSync(file).size,
      kind: fileKind(name, info),
      duration: info.duration ?? null,
      has_audio: !!info.has_audio,
      has_video: !!info.has_video,
    });
  }
  function selectAction(f) {
    if (f.tool === 'tts' && f.params.voice_action) {
      if (f.params.voice_action === 'choose') throw Error('请选择新建音色，或给已有音色添加训练物料。');
      if (['voice_append', 'voice_create'].includes(f.params.voice_action)) return f.params.voice_action;
    }
    return f.tool;
  }
  const sourceFile = (a) => (a.kind === 'livephoto' ? a.paths[1] : a.paths[0]);
  function validate(f, action) {
    if (action === 'download' && !String(f.params.url || '').trim())
      throw Error('请粘贴分享口令或视频网址。');
    if (action === 'tts' && !String(f.params.text || '').trim()) throw Error('请输入配音文字。');
    if (!['download', 'tts'].includes(action) && !f.inputs.length) throw Error('请先选择文件。');
    if (action === 'voice_create' && !String(f.params.name || '').trim())
      throw Error('请输入音色名称。');
    if (action === 'voice_append' && !f.params.voice_id) throw Error('请选择要追加训练的音色。');
    for (const a of f.inputs) {
      if (action === 'livephoto' && (!a.has_video || !a.duration || a.duration > 10))
        throw Error(a.duration > 10 ? '仅支持10秒以内视频' : '无法读取视频时长。');
      if (
        ['extract_audio', 'transcribe', 'voice_create', 'voice_append'].includes(action) &&
        !a.has_audio
      )
        throw Error(a.name + ' 没有可处理的音轨。');
    }
  }
  const mediaLock = new Set();
  const phaseNames = {
    probing: '正在读取视频信息',
    ready: '已读取视频信息',
    downloading: '正在下载',
    attempt_failed: '当前方法未能下载',
    processing: '正在整理文件',
    completed: '文件已下载',
    recovery: '正在选择下载方式',
  };
  async function run(f, action, ctl, staged, dir) {
    let resultVoiceId, trainingSamples;
    const options = {
      signal: ctl.signal,
      onEvent: (event) => {
        if (action === 'tts' && event.type === 'tts_model') {
          const latest = lib.flow(f.session, f.id);
          const display = {...latest.input_display, model:event.model};
          if (event.speaker && !display.voice_name) display.voice_name = event.speaker;
          lib.update(latest, {input_display:display});
          return;
        }
        if (
          ['voice_create', 'voice_append'].includes(action) &&
          event.percent === 100 &&
          /^voice_[a-f0-9]{32}$/.test(event.voice_id || '')
        ) {
          resultVoiceId = event.voice_id;
          trainingSamples = event.sample_ids;
        }
        const info = Object.fromEntries(
          Object.entries(event).filter(([k]) =>
            [
              'type',
              'phase',
              'domain',
              'method',
              'connection',
              'downloaded_bytes',
              'total_bytes',
              'total_estimated',
              'speed_bps',
              'percent',
              'message',
              'title',
              'index',
              'count',
              'eta_seconds',
            ].includes(k),
          ),
        );
        const stamp = Date.now(),
          entry = running.get(f.id);
        if (
          entry &&
          info.type === 'progress' &&
          entry.type === 'progress' &&
          stamp - entry.last < 200 &&
          info.percent !== 100 &&
          info.speed_bps !== null
        )
          return;
        if (entry) {
          entry.last = stamp;
          entry.type = info.type;
        }
        const latest = lib.flow(f.session, f.id);
        lib.update(latest, {
          progress: info,
          message: String(info.message || phaseNames[info.phase] || latest.message),
        });
      },
    };
    let locked = false;
    try {
      ctl.signal.throwIfAborted();
      if (['tts', 'transcribe', 'voice_create', 'voice_append'].includes(action)) {
        while (mediaLock.size) {
          await new Promise((r) => setTimeout(r, 160));
          ctl.signal.throwIfAborted();
        }
        mediaLock.add(f.id);
        locked = true;
      }
      const params = action === 'download' ? { ...lib.settings(), ...f.params } : f.params;
      let display = {};
      if (action === 'download') {
        params.selected_spec = f.recognition.specs.find(s => s.id === params.spec_id);
        params.quality = 'best'; // The exact recognized streams select the download.
        if (f.recognition.strategy) params.strategy = f.recognition.strategy;
        display = { connection: params.connection, llm_enabled: params.llm_enabled, spec_label:params.selected_spec.label };
      }
      if ((action === 'tts' || action === 'voice_append') && params.voice_id) {
        const voices = await cached('voices').catch(() => []);
        display.voice_name = voices.find(v => v.id === params.voice_id)?.name;
      }
      lib.update(lib.flow(f.session, f.id), { status: 'running', message: '正在处理', input_display: display });
      async function processOne(inputs, batch) {
        const out = join(dir, 'result-' + batch);
        const request = { params, inputs, out };
        try {
          return await execute(action, request, options);
        } catch (e) {
          if (
            action !== 'download' ||
            !e.strategy ||
            !params.llm_enabled ||
            !lib.settings().llm_enabled ||
            !recover
          )
            throw e;
          options.onEvent({
            type: 'phase',
            phase: 'recovery',
            message: '预置方法未成功，正在请 DSH 模型选择公开下载方式',
          });
          const strategy = await recover(f.session, e.strategy, ctl.signal);
          ctl.signal.throwIfAborted();
          if (!strategy) throw Error('DSH 模型没有找到可用的公开下载方式。');
          if (!lib.settings().llm_enabled) throw Error('模型辅助已关闭。');
          return await execute(
            action,
            { ...request, out: out + '-recovered', params: { ...params, strategy } },
            options,
          );
        }
      }
      const assets = [],
        batches = action === 'livephoto' ? staged.map((p) => [p]) : [staged];
      for (const [index, inputs] of batches.entries()) {
        ctl.signal.throwIfAborted();
        if (batches.length > 1)
          options.onEvent({
            type: 'phase',
            message: '正在转换 ' + (index + 1) + ' / ' + batches.length,
          });
        const files = await processOne(inputs, index);
        for (const file of files) {
          if (!resolve(file.path).startsWith(resolve(dir) + sep)) throw Error('输出位置无效。');
        }
        if (action === 'livephoto') {
          const still = files.find((x) => /\.jpe?g$/i.test(x.path)),
            mov = files.find((x) => /\.mov$/i.test(x.path));
          if (!still || !mov) throw Error('Live Photo 缺少配对文件。');
          assets.push(lib.outputRecord(f, [still.path, mov.path], 'livephoto', mov));
        } else {
          for (const file of files) {
            const kind = fileKind(file.path, file);
            if (kind !== 'other') assets.push(lib.outputRecord(f, [file.path], kind, file));
          }
        }
      }
      ctl.signal.throwIfAborted();
      const training = ['voice_create', 'voice_append'].includes(action);
      if (!training && !assets.length) throw Error('没有得到有效的结果文件。');
      if (training) refresh('voices');

      lib.tx(() => {
        for (const a of assets) lib.put('asset', a);
        lib.update(lib.flow(f.session, f.id), {
          status: 'completed',
          assetIds: assets.map((a) => a.id),
          ...(training && resultVoiceId ? { result_voice_id: resultVoiceId, training_samples: trainingSamples } : {}),
          progress: { percent: 100 },
          message: training ? '音色训练完成' : `已生成 ${assets.length} 项结果`,
        });
      });
      if (training) {
        // Trained voices own their private reference copies. Do not keep a second
        // inbox copy of an upload used only by this completed training task.
        for (const file of f.inputs) {
          const input = lib.get('input', file.id);
          if (
            !input ||
            lib
              .list('flow')
              .some(
                (other) =>
                  other.id !== f.id &&
                  !['completed', 'cancelled'].includes(other.status) &&
                  other.inputs.some((item) => item.id === file.id),
              )
          )
            continue;
          try {
            rmSync(dirname(input.paths[0]), { recursive: true, force: true });
            lib.del('input', file.id);
          } catch {
            /* Other sessions may still hold that upload open. */
          }
        }
      }
    } catch (error) {
      const message = String(error.message || error)
        .replace(/https?:\/\/[^\s]+/gi, '[网址]')
        .slice(0, 700);
      lib.update(lib.flow(f.session, f.id), {
        status: ctl.signal.aborted ? 'cancelled' : 'failed',
        message: ctl.signal.aborted ? '已取消' : message,
        progress: {},
      });
      rmSync(dir, { recursive: true, force: true });
    } finally {
      if (action === 'download') refresh('routes');
      running.delete(f.id);
      if (locked) mediaLock.delete(f.id);
      rmSync(join(dir, 'inputs'), { recursive: true, force: true });
    }
  }
  function identify(session, {id, url}, signal, stillCurrent = async () => true) {
    const flow = lib.flow(session, id);
    if (flow.tool !== 'download' || !['draft','failed','interrupted','cancelled'].includes(flow.status) ||
        !url?.trim() || flow.params.url !== url)
      throw Error('请在当前视频下载表单中填写链接，再识别资源。');
    inspections.get(id)?.ctl.abort();
    const ctl = new AbortController();
    const combined = signal ? AbortSignal.any([signal, ctl.signal]) : ctl.signal;
    const token = randomUUID();
    lib.update(flow, {identify_token:token, recognition:null});
    const operation = (async () => {
      const params = {...lib.settings(), url};
      if (!flow.conversation_owned && !flow.page_owned) {
        for (const key of ['connection','llm_enabled'])
          if (Object.hasOwn(flow.params, key)) params[key] = flow.params[key];
      }
      let info, strategy;
      try {
        info = await execute('identify', {params}, {signal:combined});
      } catch (error) {
        if (!error.strategy || !params.llm_enabled || !lib.settings().llm_enabled || !recover) throw error;
        combined.throwIfAborted();
        if (!(await stillCurrent())) throw Error('请返回当前下载表单重新识别。');
        strategy = await recover(session, error.strategy, combined);
        combined.throwIfAborted();
        if (!lib.settings().llm_enabled) throw Error('模型辅助已关闭。');
        if (!strategy) throw Error('未识别到可下载的资源。');
        info = await execute('identify', {params:{...params, strategy}}, {signal:combined});
      }
      if (!info?.specs?.length || info.status !== 'ready') throw Error(info?.error || '未识别到可下载的规格。');
      if (!(await stillCurrent())) throw Error('请返回当前下载表单重新识别。');
      combined.throwIfAborted();
      const current = lib.flow(session, id);
      if (current.identify_token !== token || current.params.url !== url)
        throw Error('链接已更改，请重新识别资源。');
      const first = info.specs[0];
      return lib.update(current, {identify_token:null, status:'draft', message:'',
        recognition:{id:token, url, title:info.title, duration:info.duration, specs:info.specs, strategy},
        params:{...current.params, recognition_id:token, spec_id:first.id, format:first.format}});
    })().finally(() => {
      if (inspections.get(id)?.ctl === ctl) {
        inspections.delete(id);
        const latest = lib.flow(session, id);
        if (latest.identify_token === token) lib.update(latest, {identify_token:null});
      }
      refresh('routes');
    });
    inspections.set(id, {ctl, promise:operation});
    return operation;
  }

  function start(session, body) {
    if (running.has(body.id)) return lib.flow(session, body.id);
    const before = lib.flow(session, body.id);
    const spec = before.tool === 'download' ? lib.recognizedSpec(before, body.params) : null;
    const f = lib.saveInputs(session, body.id, body.params ?? {}, body.inputs ?? []);
    if (f.tool === 'assets') throw Error('请选择处理工具。');
    const action = selectAction(f);
    validate(f, action);
    const attempt = randomUUID(),
      dir = join(lib.directory, 'outputs', attempt);
    const staged = [];
    try {
      f.inputs.forEach((file, index) => {
        const a = lib.fileFor(file.id, session),
          base = join(dir, 'inputs', String(index));
        mkdirSync(base, { recursive: true, mode: 0o700 });
        const source = sourceFile(a);
        const filename = a.kind === 'livephoto' ? safeName(a.name) + '.mov' : safeName(a.name);
        const target = join(base, filename);
        copyFileSync(source, target, constants.COPYFILE_FICLONE);
        staged.push(target);
      });
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    } catch (e) {
      rmSync(dir, { recursive: true, force: true });
      throw e;
    }
    const queued = lib.update(f, {
      attempt,
      status: 'queued',
      ...(action === 'download' && (f.conversation_owned || f.page_owned) ? { params: { ...f.params, ...lib.paramsFor('download', lib.settings()) } } : {}),
      ...(action === 'tts' ? {params: {
        ...f.params, language: f.params.language || 'Chinese',
        instruct: !f.params.voice_id || f.params.voice_id.startsWith('builtin:') ? String(f.params.instruct || '').trim() : '',
        tts_options: lib.ttsSettings(),
      }} : {}),
      input_display: spec ? {spec_label:spec.label} : {},
      assetIds: [],
      progress: {},
      message: '等待执行',
    });
    const ctl = new AbortController(),
      entry = { ctl, last: 0 };
    running.set(f.id, entry);
    entry.promise = Promise.resolve().then(() => run(queued, action, ctl, staged, dir));
    return queued;
  }
  async function state(session) {
    const settings = lib.settings();
    const [voices, routes] = await Promise.all([
      cached('voices'), cached('routes', {domain_connections: settings.domain_connections}),
    ]);
    return {
      flows: lib.list('flow').filter((f) => f.session === session),
      assets: lib.list('asset').map(publicFile),
      voices: voices.map((v) =>
        Object.fromEntries(
          ['id', 'name', 'builtin', 'deletable', 'revision', 'sample_count', 'created_at', 'updated_at']
            .filter((k) => Object.hasOwn(v, k))
            .map((k) => [k, v[k]]),
        ),
      ),
      routes,
      settings,
    };
  }
  function cancel(session, id) {
    const f = lib.flow(session, id);
    running.get(f.id)?.ctl.abort();
    return f;
  }
  async function deleteVoice(id) {
    if (
      [...running.keys()].some((key) => {
        const f = lib.get('flow', key);
        return f.params?.voice_id === id;
      })
    )
      throw Error('该音色正在使用，等任务结束后再删除。');
    await execute('voice_delete', { params: { id } });
    refresh('voices');
    return { ok: true };
  }
  async function dispose() {
    const work = [...running.values(), ...inspections.values()];
    for (const e of work) e.ctl.abort();
    await Promise.allSettled(work.map((e) => e.promise));
  }
  return { identify, start, cancel, state, execute, describe, deleteVoice, dispose, refresh };
}
