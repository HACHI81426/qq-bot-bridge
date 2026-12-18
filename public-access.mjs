import { createHash, timingSafeEqual } from 'node:crypto';
import { constants, existsSync, readdirSync, lstatSync, mkdirSync, openSync, closeSync, fstatSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';

export const alias = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(value);
export const openid = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,256}$/.test(value);
export const secretOk = value => typeof value === 'string' && /^[0-9a-f]{64}$/i.test(value);

export function authenticated(req, secret, basic = false) {
  if (!secretOk(secret)) return false;
  const actual = Buffer.from(req.headers.authorization || '');
  const expected = Buffer.from(basic ? 'Basic ' + Buffer.from('bridge:' + secret).toString('base64') : 'Bearer ' + secret);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export function localRequest(req, port) {
  const host = '127.0.0.1:' + port;
  return req.socket.remoteAddress === '127.0.0.1' && req.headers.host === host &&
    req.headers['sec-fetch-site'] !== 'cross-site' &&
    (!req.headers.origin || req.headers.origin === 'http://' + host);
}

export function qqOwner(bot, allowed) {
  const candidate = bot.adminOpenid || (allowed.length === 1 ? allowed[0] : '');
  return openid(candidate) && allowed.includes(candidate) ? candidate : '';
}

export function qqIdentity(owner, event) {
  return Boolean(owner && !event.group_openid && event.author?.user_openid === owner &&
    typeof event.id === 'string' && event.id.length >= 1 && event.id.length <= 256);
}

export function managedDir(base, ...segments) {
  let current = realpathSync(base);
  for (const segment of segments) {
    if (!alias(segment)) throw Error('Invalid directory alias');
    const next = path.join(current, segment);
    try { mkdirSync(next, { mode: 0o700 }); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    const stat = lstatSync(next);
    if (stat.isSymbolicLink() || !stat.isDirectory() || path.relative(next, realpathSync(next))) throw Error('Unsafe directory');
    current = next;
  }
  return current;
}

export function ownerDirectory(base, bot, owner) {
  return managedDir(base, 'public-files', bot, createHash('sha256').update(owner).digest('hex'));
}

export function outboundFile(root, candidate, limit) {
  const name = path.basename(candidate);
  const file = path.resolve(root, candidate);
  if (path.relative(path.join(root, name), file) ||
      !/^[\p{L}\p{N}_ -][\p{L}\p{N}_. -]*\.(png|jpe?g|gif|webp|pdf|txt|csv|wav|mp3|zip)$/iu.test(name)) throw Error('Unapproved file');
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || path.relative(file, realpathSync(file))) throw Error('Unsafe file');
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  try {
    const opened = fstatSync(fd);
    if (opened.dev !== stat.dev || opened.ino !== stat.ino || opened.nlink !== 1 || opened.size > limit) throw Error('Unsafe file');
    const buffer = readFileSync(fd);
    if (buffer.length > limit) throw Error('File too large');
    return { file, stat: opened, buffer };
  } finally { closeSync(fd); }
}

export function qqAssetUrl(raw, upload = false) {
  const url = new URL(String(raw).startsWith('//') ? 'https:' + raw : raw);
  const family = upload ? ['myqcloud.com', 'qq.com'] : ['qpic.cn', 'qq.com.cn', 'qq.com'];
  if (url.protocol !== 'https:' || url.port || url.username || url.password || url.hash ||
      !family.some(domain => url.hostname.endsWith('.' + domain))) throw Error('Untrusted QQ attachment host');
  return url.href;
}

export async function downloadBytes(raw, limit, request = fetch) {
  const response = await request(qqAssetUrl(raw), { redirect: 'error', signal: AbortSignal.timeout(20_000) });
  if (!response.ok || Number(response.headers.get('content-length')) > limit || !response.body) throw Error('Download rejected');
  const reader = response.body.getReader();
  const parts = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(parts, size);
      size += value.byteLength;
      if (size > limit) throw Error('Attachment size exceeded');
      parts.push(value);
    }
  } finally { await reader.cancel().catch(() => {}); }
}

export function codexEnvironment(home) {
  const env = { CODEX_HOME: home, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: home };
  for (const key of ['PATH', 'Path', 'PATHEXT', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return env;
}

export const codexPolicy = ['--ask-for-approval', 'never', '-c', 'sandbox_mode="read-only"',
  '-c', 'features.shell_tool=false', '-c', 'features.apps=false', '-c', 'features.plugins=false',
  '-c', 'web_search="disabled"'];

export const validWeixinAccount = value => alias(value) && value === value.toLowerCase() &&
  !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$/.test(value);
export const weixinDisplayName = value => typeof value === 'string' && value.trim().length > 0 &&
  value.trim().length <= 60 && !/[\x00-\x1f\x7f]/.test(value) ? value.trim() : '';

export function weixinProfiles(base) {
  const dir = path.join(base, 'data', 'weixin');
  if (!existsSync(dir)) return [];
  const stateRoot = managedDir(base, 'data', 'weixin');
  return readdirSync(stateRoot, { withFileTypes: true }).filter(entry => entry.isDirectory() && validWeixinAccount(entry.name))
    .flatMap(entry => {
      try {
        const accountDir = managedDir(stateRoot, entry.name);
        const file = path.join(accountDir, 'profile.json');
        const stat = lstatSync(file);
        if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024) return [];
        const name = weixinDisplayName(JSON.parse(readFileSync(file, 'utf8')).name);
        return name && existsSync(path.join(accountDir, 'binding.json')) ? [{ name }] : [];
      } catch { return []; }
    });
}
