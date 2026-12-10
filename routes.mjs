import { createReadStream, createWriteStream } from 'node:fs';
import { readFile, stat, mkdir, rm, copyFile, constants } from 'node:fs/promises';
import { join, extname, basename } from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import { listSessions, setSession, removeSession } from './site-sessions.mjs';
import { safeName, publicFile, ttsParameters } from './library.mjs';

const prefix = '/av-toolbox/';
const statics = { 'client.css': 'text/css', 'ui.js': 'text/javascript', 'model.js': 'text/javascript' };
const operations = [
  'pin-text',
  'site-session',
  'remove-site-session',
  'bootstrap',
  'state',
  'flow',
  'page',
  'file',
  'draft',
  'start',
  'identify',
  'cancel',
  'upload',
  'settings',
  'tts-settings',
  'toolbox-settings',
  'save',
  'delete',
  'rename',
  'voice-delete',
  'photos',
  'probe',
];
const downloadSettingsRoutes = new Map([
  ['api/download-settings', 'api/settings'],
  ['api/download-settings/site-session', 'api/site-session'],
  ['api/download-settings/remove-site-session', 'api/remove-site-session'],
  ['api/download-settings/probe', 'api/probe'],
]);
export const paths = [...Object.keys(statics), ...operations.map((i) => 'api/' + i), ...downloadSettingsRoutes.keys()].map(
  (i) => prefix + i,
);
const problem = (message, status = 400) => Object.assign(Error(message), { status });
async function json(req) {
  if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] || ''))
    throw problem('请用工具箱的表单提交。', 415);
  const chunks = [];
  let n = 0;
  for await (const c of req) {
    if ((n += c.length) > 1024 ** 2) throw problem('表单内容过大。', 413);
    chunks.push(c);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks));
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch {}
  throw problem('表单内容无效。');
}
function send(res, status, data, type = 'application/json') {
  res.writeHead(status, {
    'Content-Type': type + '; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(type === 'application/json' ? JSON.stringify(data) : data);
}
const mime = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mkv': 'video/x-matroska',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.flac': 'audio/flac',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.txt': 'text/plain',
  '.srt': 'text/plain',
  '.vtt': 'text/vtt',
};
async function preview(req, res, record, part) {
  const index = record.kind === 'livephoto' && part === 'video' ? 1 : 0;
  const path = record.paths[index],
    ext = extname(path).toLowerCase(),
    { size } = await stat(path);
  const name = record.name + (record.kind === 'livephoto' ? ext : '');
  const headers = {
    'Content-Type': mime[ext] || 'application/octet-stream',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "sandbox; default-src 'none'",
    'Content-Disposition': "inline; filename*=UTF-8''" + encodeURIComponent(name).replace(/'/g, '%27'),
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'private, no-store',
  };
  let start = 0,
    end = size - 1,
    status = 200;
  const range = req.headers.range;
  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (match && (match[1] || match[2])) {
      if (match[1]) {
        start = Number(match[1]);
        if (match[2]) end = Math.min(end, Number(match[2]));
      } else start = Math.max(0, size - Number(match[2]));
    }
    if (!match || (!match[1] && !match[2]) || start > end || start >= size) {
      res.writeHead(416, { ...headers, 'Content-Range': 'bytes */' + size });
      return res.end();
    }
    status = 206;
    headers['Content-Range'] = 'bytes ' + start + '-' + end + '/' + size;
  }
  res.writeHead(status, { ...headers, 'Content-Length': end - start + 1 });
  if (!size || req.method === 'HEAD') return res.end();
  await pipeline(createReadStream(path, { start, end }), res);
}
async function upload(req, lib, jobs, session, name) {
  const dir = join(lib.directory, 'inputs', randomUUID()),
    path = join(dir, safeName(name));
  await mkdir(dir, { mode: 0o700 });
  let bytes = 0;
  try {
    const count = new Transform({
      transform(c, enc, cb) {
        bytes += c.length;
        cb(null, c);
      },
    });
    await pipeline(req, count, createWriteStream(path, { flags: 'wx', mode: 0o600 }));
    if (!bytes) throw problem('文件为空，请重新选择。');
    return publicFile(await jobs.describe(path, session, basename(path)));
  } catch (e) {
    await rm(dir, { recursive: true, force: true });
    throw e;
  }
}
export async function chooseFolder() {
  try {
    const { stdout } = await promisify(execFile)('/usr/bin/osascript', [
      '-e',
      'POSIX path of (choose folder with prompt "选择音视频文件的保存位置")',
    ]);
    return stdout.trimEnd();
  } catch (e) {
    if (/-128\b/.test(e.stderr || '')) return null;
    throw problem('无法打开系统文件夹选择器，请确认 DSH 有权限访问文件夹。');
  }
}
export async function saveFiles(records, chooser) {
  const dir = await chooser();
  if (!dir) return { saved: 0, cancelled: true };
  const saved = [];
  try {
    for (const record of records) {
      const pair = record.kind === 'livephoto',
        base = pair ? record.name : basename(record.name, extname(record.name));
      for (let n = 1; ; n++) {
        const suffix = n === 1 ? '' : ' (' + n + ')',
          created = [];
        try {
          for (const path of record.paths) {
            const dest = join(dir, safeName(base) + suffix + extname(path));
            await copyFile(path, dest, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
            created.push(dest);
          }
          saved.push(...created);
          break;
        } catch (e) {
          await Promise.all(created.map((p) => rm(p, { force: true })));
          if (e.code !== 'EEXIST') throw e;
        }
      }
    }
    return { saved: records.length };
  } catch (e) {
    await Promise.all(saved.map((p) => rm(p, { force: true })));
    throw problem('保存失败，请检查目标文件夹的剩余空间和写入权限。');
  }
}
function selected(lib, ids) {
  if (!Array.isArray(ids) || !ids.length || ids.some((id) => typeof id !== 'string'))
    throw problem('请先选择文件。');
  return [...new Set(ids)].map((id) => lib.asset(id));
}
export function createHandler({
  lib,
  jobs,
  workspace,
  workspacePaths = [workspace],
  authorize,
  authorizeSession,
  chooser = chooseFolder,
  currentFlow,
  version = '1.4.7',
}) {
  const photosBusy = new Set(),
    saving = new Set();
  const busy = (id) => photosBusy.has(id) || saving.has(id);
  async function canEdit(session, id) {
    lib.flow(session, id);
    return !currentFlow || (await currentFlow(session)) === id;
  }
  return async (req, res) => {
    const { host, origin, 'sec-fetch-site': site } = req.headers;
    if (
      !/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host || '') ||
      !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress) ||
      ['cross-site', 'same-site'].includes(site) ||
      (origin && origin !== 'http://' + host)
    )
      return send(res, 403, { error: '请在本机 DSH 中操作。' });
    res.setHeader('X-AV-Toolbox-Version', version);
    if (!authorize(req)) return send(res, 401, { error: '请从 DSH 重新打开工具箱。' });
    try {
      const u = new URL(req.url, 'http://localhost'),
        path = u.pathname.slice(prefix.length),
        q = u.searchParams;
      if (req.method === 'GET' && Object.hasOwn(statics, path))
        return send(
          res,
          200,
          await readFile(new URL('./client/' + path, import.meta.url)),
          statics[path],
        );
      if (req.method === 'GET' && path === 'api/bootstrap')
        return send(res, 200, { workspace, workspace_paths: workspacePaths, version });
      const session = q.get('session');
      if (!session || !(await authorizeSession(session)))
        throw problem('请在音视频工具箱的会话中操作。', 403);
      const settingsRoute = downloadSettingsRoutes.get(path);
      const key = req.method + ' ' + (settingsRoute ?? path);
      if (!settingsRoute && ['POST api/settings', 'POST api/site-session', 'POST api/remove-site-session'].includes(key)) {
        const id = q.get('flow');
        if (!id || !(await canEdit(session, id)))
          throw problem('请在当前视频下载表单中打开下载设置。', 409);
        const flow = lib.flow(session, id);
        if (flow.tool !== 'download' || ['running', 'queued', 'completed'].includes(flow.status))
          throw problem('请在可编辑的视频下载表单中修改下载设置。', 409);
      }
      if (key === 'POST api/site-session')
        return send(res, 200, await setSession(lib.engineDir, q.get('platform'), req));
      if (key === 'POST api/upload')
        return send(res, 201, { file: await upload(req, lib, jobs, session, q.get('name')) });
      if (key === 'GET api/file' || key === 'HEAD api/file') {
        const file = q.has('source_flow')
          ? lib.submittedFile(session, q.get('source_flow'), q.get('id'))
          : lib.fileFor(q.get('id'), session);
        return await preview(req, res, file, q.get('part'));
      }
      const data = req.method === 'POST' ? await json(req) : {};
      if (path === 'api/tts-settings') {
        const id = q.get('flow');
        if (q.has('flow')) {
          if (!id || !(await canEdit(session, id))) throw problem('请从当前本地配音表单打开设置。', 409);
          const flow = lib.flow(session, id);
          if (flow.tool !== 'tts' || flow.params.voice_action) throw problem('请从本地配音打开设置。', 409);
        }
        if (req.method === 'GET') return send(res, 200, {
          parameters: ttsParameters, options: lib.ttsSettings(), models: await jobs.execute('tts_models'),
        });
        if (req.method === 'POST') return send(res, 200, { options: lib.setTtsSettings(data) });
      }
      if (['POST api/draft', 'POST api/start', 'POST api/identify'].includes(key) && !(await canEdit(session, data.id)))
        throw problem('该表单属于历史轮次，请重新打开工具。', 409);
      let result;
      switch (key) {
        case 'GET api/settings':
          result = {settings:lib.settings()};
          break;
        case 'GET api/state': {
          const state = await jobs.state(session),
            active = currentFlow ? await currentFlow(session) : null;
          result = {
            ...state,
            pinned_text: lib.get('preference', 'narration')?.text || '',
            current_flow_id: active,
            flows: state.flows.map((f) => ({ ...f, editable: active === f.id })),
            site_sessions: await listSessions(lib.engineDir),
          };
          break;
        }
        case 'POST api/pin-text': {
          if (typeof data.text !== 'string') throw problem('请输入要置顶的文字。');
          const text = data.text.trim();
          if (text) lib.put('preference', { id: 'narration', text });
          else lib.del('preference', 'narration');
          result = { pinned_text: text };
          break;
        }
        case 'POST api/remove-site-session':
          result = await removeSession(lib.engineDir, data.platform);
          break;
        case 'POST api/page':
          throw problem('工具已移到音视频工具箱对话，请从侧栏重新进入。', 410);
        case 'GET api/flow': {
          const f = lib.flow(session, q.get('id'));
          result = { flow: { ...f, editable: await canEdit(session, f.id) } };
          break;
        }
        case 'POST api/draft':
          result = { flow: lib.saveInputs(session, data.id, data.params, data.inputs) };
          break;
        case 'POST api/identify': {
          const ctl = new AbortController();
          const abort = () => ctl.abort();
          res.once('close', abort);
          try {
            result = {flow:await jobs.identify(session, data, ctl.signal, () => canEdit(session, data.id))};
          } finally {
            res.off('close', abort);
          }
          break;
        }
        case 'POST api/start':
          result = { flow: jobs.start(session, data) };
          break;
        case 'POST api/cancel':
          result = { flow: jobs.cancel(session, data.id) };
          break;
        case 'POST api/toolbox-settings':
          if ([data.download, data.tts].some(patch => !patch || typeof patch !== 'object' || Array.isArray(patch)))
            throw problem('设置数据不完整，请重新打开工具箱设置。');
          result = lib.tx(() => ({
            settings: lib.setSettings(data.download),
            options: lib.setTtsSettings(data.tts),
          }));
          break;
        case 'POST api/settings':
          result = { settings: lib.setSettings(data) };
          break;
        case 'POST api/probe':
          try {
            const params = {...lib.paramsFor('download', data), ...lib.downloadSettings(data)};
            if (data.recognition_id) {
              const task = lib.flow(session, data.flow_id);
              params.selected_spec = lib.recognizedSpec(task, data);
              params.quality = 'best';
              if (task.recognition.strategy) params.strategy = task.recognition.strategy;
            }
            result = await jobs.execute('probe', {params});
          } finally {
            jobs.refresh('routes');
          }
          break;
        case 'POST api/save': {
          const records = selected(lib, data.ids);
          if (records.some((a) => saving.has(a.id))) throw problem('正在保存选中的文件。', 409);
          for (const a of records) saving.add(a.id);
          try {
            result = await saveFiles(records, chooser);
          } finally {
            for (const a of records) saving.delete(a.id);
          }
          break;
        }
        case 'POST api/delete':
          if (busy(data.id)) throw problem('请等文件保存或添加至相册后再删除。', 409);
          result = lib.remove(data.id);
          break;
        case 'POST api/rename':
          if (busy(data.id)) throw problem('请等文件保存或添加至相册后再重命名。', 409);
          result = { asset: lib.rename(data.id, data.name) };
          break;
        case 'POST api/voice-delete': {
          const id = q.get('flow');
          if (!id || !(await canEdit(session, id)))
            throw problem('请在当前本地配音表单中管理音色。', 409);
          const flow = lib.flow(session, id);
          if (flow.tool !== 'tts' || flow.params.voice_action || ['running', 'queued', 'completed'].includes(flow.status))
            throw problem('请在可编辑的本地配音表单中管理音色。', 409);
          result = await jobs.deleteVoice(data.id);
          break;
        }
        case 'POST api/photos': {
          const entries = selected(lib, data.ids);
          if (entries.some((a) => a.kind !== 'livephoto')) throw problem('请仅选择 Live Photo。');
          if (entries.some((a) => photosBusy.has(a.id)))
            throw problem('正在添加所选文件，请等待相册返回结果。', 409);
          const pending = entries.filter((a) => !a.photos_added_at);
          pending.forEach((a) => photosBusy.add(a.id));
          try {
            if (!pending.length) {
              result = { added: 0, already: entries.length };
              break;
            }
            const receipt = await jobs.execute('photos', { pairs: pending.map((a) => a.paths) });
            if (receipt.added !== pending.length) throw problem('相册未确认全部文件，请检查系统相册。');
            lib.tx(() =>
              pending.forEach((a) =>
                lib.put('asset', { ...lib.asset(a.id), photos_added_at: new Date().toISOString() }),
              ),
            );
            result = { added: receipt.added, already: entries.length - pending.length };
          } finally {
            pending.forEach((a) => photosBusy.delete(a.id));
          }
          break;
        }
        default:
          throw problem('不支持此操作。', 405);
      }
      if (result?.flow && result.flow.editable === undefined)
        result.flow = { ...result.flow, editable: await canEdit(session, result.flow.id) };
      send(res, 200, result);
    } catch (e) {
      if (!res.headersSent) {
        const message =
          e.code && /^(EACCES|ENOENT|ENOSPC|EIO)$/.test(e.code)
            ? '无法读写文件，请检查文件位置、磁盘空间及权限。'
            : String(e.message || '处理失败。');
        send(res, e.status || 400, { error: message });
      }
    }
  };
}
