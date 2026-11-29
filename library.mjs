import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import {
  mkdirSync,
  realpathSync,
  existsSync,
  readFileSync,
  statSync,
  rmSync,
  renameSync,
  readdirSync,
} from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';

export const actions = [
  'download',
  'transcribe',
  'tts',
  'extract_audio',
  'livephoto',
];
export const defaultSettings = { connection: 'auto', llm_enabled: true, proxy_url: '', domain_connections: {} };
export const ttsParameters = JSON.parse(readFileSync(new URL('./engine/tts-parameters.json', import.meta.url), 'utf8'));
const ttsDefaults = Object.fromEntries(Object.entries(ttsParameters).map(([key, rule]) => [key, rule.default]));
export const safeName = (name) =>
  basename(String(name || ''))
    .normalize('NFC')
    .replace(/[\p{Cc}<>:"/\\|?*]/gu, '_')
    .trim()
    .replace(/^\.+/, '')
    .slice(0, 140) || '文件';
const publicKeys = [
  'id',
  'name',
  'size',
  'kind',
  'duration',
  'has_audio',
  'has_video',
  'format',
  'tool',
  'created_at',
  'session',
  'targets',
];
export function publicFile(f) {
  const result = Object.fromEntries(publicKeys.filter(k => Object.hasOwn(f, k)).map(k => [k, f[k]]));
  if (f.flow_id || Array.isArray(f.targets)) result.targets = targets(f);
  return result;
}
const audioExt = new Set(['mp3', 'wav', 'm4a', 'flac', 'ogg', 'aac', 'aiff', 'aif', 'opus']);
export function fileKind(name, info = {}) {
  if (info.has_video) return 'video';
  if (info.has_audio) return 'audio';
  const ext = extname(name).slice(1).toLowerCase();
  if (['txt', 'vtt', 'srt', 'md'].includes(ext)) return 'text';
  if (audioExt.has(ext)) return 'audio';
  if (['mp4', 'mov', 'webm', 'mkv', 'avi', 'm4v'].includes(ext)) return 'video';
  return 'other';
}
function narrationText(path) {
  const text = readFileSync(path, 'utf8')
    .replace(/^\uFEFF/, '')
    .trim();
  if (!['.srt', '.vtt'].includes(extname(path).toLowerCase())) return text;
  return text
    .split(/\r?\n\s*\r?\n/)
    .flatMap((cue) => {
      const lines = cue.split(/\r?\n/),
        time = lines.findIndex((line) => line.includes('-->'));
      if (time < 0) return [];
      return lines
        .slice(time + 1)
        .map((line) => line.replace(/<[^>]*>/g, '').trim())
        .filter(Boolean);
    })
    .join('\n');
}
export function targets(a) {
  const target = (tool, enabled = true, reason = '') => ({
    tool,
    enabled,
    ...(enabled ? {} : { reason }),
  });
  if (a.kind === 'video')
    return [
      target('extract_audio', !!a.has_audio, '视频没有音轨'),
      target(
        'livephoto',
        a.duration > 0 && a.duration <= 10,
        a.duration > 10 ? '仅支持10秒以内视频' : '无法读取视频时长',
      ),
    ];
  if (a.kind === 'audio') {
    const next = [target('transcribe')];
    if (a.tool !== 'tts') next.push(target('tts'));
    return next;
  }
  if (a.kind === 'livephoto' && a.has_audio) return [target('extract_audio')];
  if (a.kind === 'text') return [target('tts')];
  return [];
}
export function createLibrary(directory) {
  for (const sub of ['inputs', 'outputs', 'engine'])
    mkdirSync(join(directory, sub), { recursive: true, mode: 0o700 });
  directory = realpathSync(directory);
  const db = new DatabaseSync(join(directory, 'toolbox.sqlite'));
  db.exec(
    'PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS record(kind TEXT,id TEXT,body TEXT,PRIMARY KEY(kind,id));',
  );
  const sel = db.prepare('SELECT body FROM record WHERE kind=? AND id=?');
  const ls = db.prepare('SELECT body FROM record WHERE kind=? ORDER BY rowid DESC');
  const up = db.prepare(
    'INSERT INTO record(kind,id,body) VALUES(?,?,?) ON CONFLICT(kind,id) DO UPDATE SET body=excluded.body',
  );
  const del = db.prepare('DELETE FROM record WHERE kind=? AND id=?');
  const get = (k, id) => {
    const row = sel.get(k, id);
    return row ? JSON.parse(row.body) : null;
  };
  const list = (k) => ls.all(k).map((r) => JSON.parse(r.body));
  const put = (k, v) => {
    up.run(k, v.id, JSON.stringify(v));
    return v;
  };
  const tx = (fn) => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const r = fn();
      db.exec('COMMIT');
      return r;
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  };
  function asset(id) {
    const a = get('asset', id);
    if (!a) throw Error('资产不存在，可能已被删除。');
    return a;
  }
  function fileFor(id, session) {
    const input = get('input', id);
    if (input?.session === session && existsSync(input.paths[0])) return input;
    return asset(id);
  }
  function flow(session, id) {
    const f = get('flow', id);
    if (!f || f.session !== session) throw Error('当前会话没有这项任务。');
    return f;
  }
  // Training may release the upload after committing the original to the voice library.
  function submittedFile(session, flowId, fileId) {
    const f = flow(session, flowId);
    const index = f.inputs.findIndex(file => file.id === fileId);
    if (index < 0) throw Error('这份文件不属于此任务。');
    const upload = get('input', fileId);
    const record = upload?.session === session ? upload : get('asset', fileId);
    if (record && existsSync(record.paths[0])) return record;
    const voiceId = f.result_voice_id;
    if (!/^voice_[0-9a-f]{32}$/.test(voiceId || '')) throw Error('原文件已不可用。');
    const root = join(directory, 'engine', 'voices', voiceId);
    const manifest = join(root, 'voice.json');
    if (!existsSync(manifest)) throw Error('原文件已不可用。');
    const file = f.inputs[index];
    const sampleId = f.training_samples?.[index];
    const samples = JSON.parse(readFileSync(manifest, 'utf8')).samples;
    const candidates = samples.filter(s => sampleId ? s.id === sampleId : s.name === safeName(file.name));
    const paths = candidates.filter(s => /^sample_[0-9a-f]{32}$/.test(s.id))
      .map(s => join(root, 'samples', s.id, 'original' + extname(file.name).toLowerCase()))
      .filter(path => statSync(path, { throwIfNoEntry: false })?.size === file.size);
    if (paths.length !== 1) throw Error('原文件已不可用。');
    return { ...file, paths };
  }
  const formKeys = {
    download: ['url', 'quality', 'format', 'connection', 'llm_enabled', 'spec_id', 'recognition_id'],
    tts: ['text', 'voice_id', 'language', 'instruct', 'voice_action', 'name', 'reference_text'],
    extract_audio: ['format'],
    transcribe: ['format', 'language'],
    voice_create: ['name', 'reference_text'],
    voice_append: ['voice_id', 'reference_text'],
    livephoto: [],
    assets: [],
  };
  function paramsFor(tool, fields) {
    return Object.fromEntries(
      (formKeys[tool] || [])
        .filter((key) => Object.hasOwn(fields, key))
        .map((key) => [key, fields[key]]),
    );
  }
  const now = () => new Date().toISOString();
  function update(f, patch) {
    return put('flow', { ...f, ...patch, updated_at: now() });
  }
  function open(session, tool, assetId, stableId) {
    if (stableId && get('flow', stableId)) return flow(session, stableId);
    if (tool === 'voice_create' || tool === 'voice_append')
      throw Error('请打开「本地配音」，在「音色管理」中操作。');
    if (![...actions, 'assets', 'settings'].includes(tool)) throw Error('请选择音视频工具箱中的功能。');
    const id = stableId || randomUUID(),
      date = now();
    const params = {},
      inputs = [];
    if (assetId) {
      const src = asset(assetId);
      const next = targets(src).find((t) => t.tool === tool);
      if (!next?.enabled) throw Error(next?.reason || '文件格式不适用于这个工具。');
      if (tool === 'tts' && src.kind === 'audio') {
        params.voice_action = 'choose';
        inputs.push(publicFile(src));
      } else if (tool === 'tts' && src.kind === 'text') params.text = narrationText(src.paths[0]);
      else inputs.push(publicFile(src));
    }
    return put('flow', {
      id,
      session,
      tool,
      params,
      inputs,
      status: 'draft',
      message: '',
      progress: {},
      assetIds: [],
      created_at: date,
      updated_at: date,
    });
  }
  function openConversation(session, tool, options = {}, stableId) {
    return tx(() => {
      if (stableId && get('flow', stableId)) return flow(session, stableId);
      const { assetId, sourceId, params = {} } = options;
      const task = open(session, tool, assetId, stableId);
      if (sourceId) {
        const source = flow(session, sourceId);
        if (tool === 'tts' && source.tool === 'tts' && source.status === 'completed' && !source.params?.voice_action && !assetId) {
          const {text = '', instruct = ''} = source.params || {};
          return update(task, {conversation_owned: true, params: {text, instruct}});
        }
        if (source.tool !== tool || !['draft','failed','cancelled','interrupted'].includes(source.status))
          throw Error('请选择可以继续填写的任务。');
        return update(task, { conversation_owned: true, params: paramsFor(tool,source.params), inputs: source.inputs });
      }
      const initial = {...task.params};
      if (tool === 'download' && typeof params.url === 'string') initial.url = params.url;
      if (tool === 'tts' && !assetId) {
        for (const field of ['text','voice_id','language','instruct'])
          if (typeof params[field] === 'string') initial[field] = params[field];
        if (['voice_create', 'voice_append'].includes(params.voice_action)) initial.voice_action = params.voice_action;
      }
      return update(task, {conversation_owned: true, params: initial});
    });
  }
  function recognizedSpec(flow, params) {
    const resource = flow.recognition;
    if (!resource || resource.id !== params?.recognition_id || resource.url !== params.url)
      throw Error('请先识别当前链接的资源，再开始下载。');
    const spec = resource.specs.find(s => s.id === params.spec_id && s.format === params.format);
    if (!spec) throw Error('请选择已识别的下载规格。');
    return spec;
  }
  function saveInputs(session, id, params, ids) {
    const f = flow(session, id);
    if (['running', 'queued', 'completed'].includes(f.status)) throw Error('此任务已提交，请新建任务。');
    if (params === null || typeof params !== 'object' || Array.isArray(params) || !Array.isArray(ids))
      throw Error('表单数据无效。');
    const inputs = [...new Set(ids)].map((id) => publicFile(fileFor(id, session)));
    const changedUrl = f.tool === 'download' && f.params.url !== params.url;
    return update(f, { params: paramsFor(f.tool, params), inputs,
      ...(changedUrl ? {recognition:null, identify_token:null} : {}) });
  }
  function outputRecord(f, paths, kind, info) {
    const id = randomUUID(),
      name = basename(paths[0]),
      size = paths.reduce((sum, p) => sum + statSync(p).size, 0);
    const a = {
      id,
      paths,
      session: f.session,
      flow_id: f.id,
      tool: f.tool,
      kind,
      name: kind === 'livephoto' ? basename(name, extname(name)) : name,
      size,
      format: kind === 'livephoto' ? 'Live Photo' : extname(name).slice(1).toUpperCase(),
      created_at: now(),
      duration: info.duration ?? null,
      has_audio: !!info.has_audio,
      has_video: !!info.has_video,
    };
    a.targets = targets(a);
    return a;
  }
  // The journal and the asset record share a database transaction. After an
  // interrupted paired move, the next host restores the last committed paths.
  function restoreMoves(moves) {
    for (const [from, to] of [...moves].reverse()) {
      if (existsSync(to)) renameSync(to, from);
    }
  }
  for (const row of list('pending-move')) {
    restoreMoves(row.moves);
    del.run('pending-move', row.id);
  }
  const trash = join(directory, '.removing');
  if (existsSync(trash))
    for (const id of readdirSync(trash)) {
      if (!get('asset', id)) rmSync(join(trash, id), { recursive: true, force: true });
    }
  function moveAndCommit(id, moves, commit) {
    for (const [from, to] of moves) {
      if (existsSync(to) && statSync(to).ino !== statSync(from).ino)
        throw Error('同一目录下已有这个名称，请换一个文件名。');
    }
    put('pending-move', { id, moves });
    const moved = [];
    try {
      for (const [from, to] of moves) {
        renameSync(from, to);
        moved.push([from, to]);
      }
      tx(() => {
        commit();
        del.run('pending-move', id);
      });
    } catch (e) {
      restoreMoves(moved);
      del.run('pending-move', id);
      throw e;
    }
  }
  function rename(id, name) {
    const a = asset(id),
      clean = safeName(name);
    if (typeof name !== 'string' || !name.trim() || clean !== name.trim().normalize('NFC'))
      throw Error('请输入有效的文件名。');
    const pair = a.kind === 'livephoto',
      ext = pair ? '' : extname(a.paths[0]);
    a.name = ext && !clean.toLowerCase().endsWith(ext.toLowerCase()) ? clean + ext : clean;
    const old = a.paths;
    a.paths = old.map((p) => join(dirname(p), a.name + (pair ? extname(p) : '')));
    const moves = old.map((p, i) => [p, a.paths[i]]).filter(([from, to]) => from !== to);
    moveAndCommit(id, moves, () => put('asset', a));
    return publicFile(a);
  }
  function remove(id) {
    const a = asset(id),
      bin = join(trash, id);
    mkdirSync(bin, { recursive: true, mode: 0o700 });
    const moves = a.paths.filter(existsSync).map((from) => [from, join(bin, basename(from))]);
    moveAndCommit(id, moves, () => del.run('asset', id));
    rmSync(bin, { recursive: true, force: true });
    return { ok: true };
  }
  function settings() {
    const { id, ...s } = get('settings', 'current') || {};
    return { ...defaultSettings, ...s };
  }
  function downloadSettings(patch) {
    const s = { ...settings() };
    if ('connection' in patch) {
      if (!['auto', 'direct', 'proxy'].includes(patch.connection)) throw Error('请选择连接方式。');
      s.connection = patch.connection;
    }
    if ('domain_connections' in patch) {
      const changes = patch.domain_connections;
      if (!changes || typeof changes !== 'object' || Array.isArray(changes))
        throw Error('网站连接顺序无效。');
      const preferences = new Map(Object.entries(s.domain_connections));
      for (const [domain, mode] of Object.entries(changes)) {
        if (!domain || domain.length > 253 || /[\s/?#@]/u.test(domain) ||
            !['auto', 'direct', 'proxy'].includes(mode))
          throw Error('请为网站选择有效的连接顺序。');
        if (mode === 'auto') preferences.delete(domain);
        else preferences.set(domain, mode);
      }
      s.domain_connections = Object.fromEntries(preferences);
    }
    if ('llm_enabled' in patch) {
      if (typeof patch.llm_enabled !== 'boolean') throw Error('模型开关值无效。');
      s.llm_enabled = patch.llm_enabled;
    }
    if ('proxy_url' in patch) {
      const v = String(patch.proxy_url || '').trim();
      if (v) {
        let u;
        try {
          u = new URL(v);
        } catch {
          throw Error('请输入完整的代理地址。');
        }
        if (
          !['http:', 'https:', 'socks5:', 'socks5h:', 'socks4:'].includes(u.protocol) ||
          u.username ||
          u.password
        )
          throw Error('请输入本机配置的 HTTP 或 SOCKS 代理地址。');
      }
      s.proxy_url = v;
    }
    return s;
  }
  function setSettings(patch) {
    const s = downloadSettings(patch);
    put('settings', { id: 'current', ...s });
    return s;
  }
  function ttsSettings() {
    return { ...ttsDefaults, ...get('settings', 'tts')?.options };
  }
  function setTtsSettings(patch) {
    const options = ttsSettings();
    for (const [key, value] of Object.entries(patch)) {
      const rule = ttsParameters[key];
      if (!Object.hasOwn(ttsParameters, key)) throw Error('未知的配音参数。');
      if (!Number.isFinite(value) || value < rule.min || value > rule.max ||
          (rule.step === 1 && !Number.isInteger(value))) {
        throw Error(`${rule.label}应在 ${rule.min} 至 ${rule.max} 之间${rule.step === 1 ? '，并使用整数' : ''}。`);
      }
      options[key] = value;
    }
    put('settings', {id:'tts', options});
    return options;
  }
  return {
    directory,
    paramsFor,
    recognizedSpec,
    engineDir: join(directory, 'engine'),
    get,
    list,
    put,
    del: (k, id) => del.run(k, id),
    tx,
    asset,
    openConversation,
    fileFor,
    submittedFile,
    flow,
    update,
    open,
    saveInputs,
    outputRecord,
    rename,
    remove,
    settings,
    setSettings,
    ttsSettings,
    setTtsSettings,
    downloadSettings,
    close: () => db.close(),
  };
}
