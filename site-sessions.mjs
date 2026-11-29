import { mkdir, writeFile, rename, rm, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
const platforms = new Set(['bilibili.com', 'youtube.com', 'douyin.com']);
function file(dir, platform) {
  if (!platforms.has(platform)) throw Error('请选择支持的平台。');
  return join(dir, 'website-sessions', platform + '.txt');
}
export async function listSessions(dir) {
  try {
    return (await readdir(join(dir, 'website-sessions')))
      .filter((n) => n.endsWith('.txt') && platforms.has(n.slice(0, -4)))
      .map((n) => n.slice(0, -4));
  } catch (e) {
    if (e.code === 'ENOENT') return [];
    throw e;
  }
}
export async function setSession(dir, platform, req) {
  const dest = file(dir, platform);
  if (!/^(application\/octet-stream|text\/plain)(;|$)/i.test(req.headers['content-type'] || ''))
    throw Error('请选择 cookies.txt 文件。');
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    if ((size += c.length) > 4 * 1024 ** 2) throw Error('登录凭据文件过大。');
    chunks.push(c);
  }
  const rows = [];
  for (const line of Buffer.concat(chunks).toString('utf8').split(/\r?\n/)) {
    if (!line.trim() || (line.startsWith('#') && !line.startsWith('#HttpOnly_'))) continue;
    const fields = line.replace(/^#HttpOnly_/, '').split('\t');
    if (fields.length !== 7) throw Error('文件格式无效，请选择 Netscape 格式的 cookies.txt。');
    const domain = fields[0].replace(/^\./, '').toLowerCase();
    if (domain === platform || domain.endsWith('.' + platform)) rows.push(line);
  }
  if (!rows.length) throw Error('文件中没有所选网站的登录凭据。');
  await mkdir(join(dir, 'website-sessions'), { recursive: true, mode: 0o700 });
  const tmp = dest + '.' + randomUUID();
  try {
    await writeFile(tmp, '# Netscape HTTP Cookie File\n' + rows.join('\n') + '\n', {
      flag: 'wx',
      mode: 0o600,
    });
    await rename(tmp, dest);
  } finally {
    await rm(tmp, { force: true });
  }
  return { ok: true };
}
export async function removeSession(dir, platform) {
  await rm(file(dir, platform), { force: true });
  return { ok: true };
}
