import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { resolve, dirname } from 'node:path';
const root = dirname(fileURLToPath(import.meta.url));
export function runWorker(request, { onEvent = () => {}, signal } = {}) {
  signal?.throwIfAborted();
  const python = process.env.AV_TOOLBOX_PYTHON || resolve(root, '.venv/bin/python');
  const child = spawn(python, [resolve(root, 'engine/bridge.py')], {
    cwd: root,
    detached: true,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, PYTHONUNBUFFERED: '1', PYTHONDONTWRITEBYTECODE: '1' },
  });
  return new Promise((done, fail) => {
    let value,
      error,
      strategy,
      stderr = '',
      killTimer,
      callbackError;
    const kill = (sig) => {
      try {
        process.kill(-child.pid, sig);
      } catch {}
    };
    const abort = () => {
      kill('SIGTERM');
      killTimer = setTimeout(() => kill('SIGKILL'), 1500);
      killTimer.unref();
    };
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    const lines = createInterface({ input: child.stdout });
    lines.on('line', (line) => {
      let item;
      try {
        item = JSON.parse(line);
      } catch {
        return;
      }
      if (item.type === 'result') value = item.value;
      else if (item.type === 'error') error = item.message;
      else if (item.type === 'needs_strategy') strategy = item.request;
      else if (!callbackError) {
        try {
          onEvent(item);
        } catch (e) {
          callbackError = e;
          abort();
        }
      }
    });
    child.stderr.on('data', (chunk) => {
      stderr = (stderr + chunk).slice(-2000);
    });
    child.stdin.on('error', () => {});
    child.on('error', fail);
    child.once('close', (code) => {
      clearTimeout(killTimer);
      signal?.removeEventListener('abort', abort);
      lines.close();
      if (signal?.aborted) return fail(Error('任务已取消。'));
      if (callbackError) return fail(callbackError);
      if (strategy) return fail(Object.assign(Error('需要选择适用的下载方法。'), { strategy }));
      if (error || code !== 0 || value === undefined)
        return fail(
          Error(
            error ||
              '本地执行器未完成任务。' +
                (stderr.includes('ModuleNotFoundError') ? '请检查本地运行环境。' : ''),
          ),
        );
      done(value);
    });
    child.stdin.end(JSON.stringify(request));
  });
}
