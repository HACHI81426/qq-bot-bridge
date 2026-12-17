import { createHash, randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, lstatSync, openSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { isIPv4 } from 'node:net';
import path from 'node:path';
import { appServerTurn } from './app-server.mjs';
import { alias, managedDir, openid, outboundFile } from './public-access.mjs';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const threadId = value => typeof value === 'string' && /^[a-f0-9-]{36}$/i.test(value);
const forcedCommand = 'qq-group-app-server';
const bridgeCommand = /^(?:帮助|help|菜单|指令|新话题|话题|切换话题|归档(?:话题|聊天|会话|对话)?|重命名|文件|状态|话题列表|用量|查用量|余额|查余额|选模|模型|思考深度|收件箱|直连|清空|停止|追加|dot)(?:$|\s|[：:])/i;

function workerArgs(scope, config) {
  const key = path.join(scope, 'identity');
  const hosts = path.join(scope, 'known_hosts');
  for (const file of [key, hosts]) {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) throw Error('Invalid group worker credential file');
  }
  const knownHosts = hosts.replaceAll('\\', '/');
  if (/["%\r\n]/.test(knownHosts)) throw Error('Invalid group worker directory');
  return ['-F', 'none', '-T', '-p', String(config.port), '-i', key,
    '-o', 'BatchMode=yes', '-o', 'IdentitiesOnly=yes', '-o', 'IdentityAgent=none',
    '-o', 'ClearAllForwardings=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'UpdateHostKeys=no',
    '-o', 'GlobalKnownHostsFile=none', '-o', 'UserKnownHostsFile="' + knownHosts + '"',
    '-o', 'ConnectTimeout=8', '-o', 'ServerAliveInterval=5', '-o', 'ServerAliveCountMax=2',
    'qq-group@' + config.host, forcedCommand];
}

function loadThread(scope, binding) {
  try {
    const state = JSON.parse(outboundFile(scope, 'thread.json.txt', 2048).buffer);
    if (!threadId(state.thread) || state.binding !== binding) throw Error('Group worker binding changed');
    return state.thread;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  }
}

function saveThread(scope, binding, thread) {
  if (!threadId(thread)) throw Error('Invalid group thread');
  const temp = path.join(scope, randomUUID() + '.tmp');
  try {
    writeFileSync(temp, JSON.stringify({ binding, thread }), { flag: 'wx', mode: 0o600 });
    renameSync(temp, path.join(scope, 'thread.json.txt'));
  } finally { rmSync(temp, { force: true }); }
}

function claimMessage(scope, id) {
  const file = path.join(managedDir(scope, 'accepted'), digest(id));
  let fd;
  try { fd = openSync(file, 'wx', 0o600); }
  catch (error) {
    if (error.code === 'EEXIST') return false;
    throw error;
  }
  try { fsyncSync(fd); } finally { closeSync(fd); }
  return true;
}

export function createGroupChat({ base, env, bots, launch, send, onError }) {
  const entries = new Map(), hosts = new Set(), queues = new Map();
  const enabled = env.QQ_GROUPS_ENABLED === '1' && env.CODEX_ENABLED === '1';
  const ssh = env.QQ_GROUP_SSH;
  if (enabled) {
    if (!ssh || !path.isAbsolute(ssh) || !lstatSync(ssh).isFile()) throw Error('Set an absolute group OpenSSH executable');
    const settings = JSON.parse(env.QQ_GROUPS_JSON || '[]');
    if (!Array.isArray(settings) || !settings.length || settings.length > 32) throw Error('Invalid group allowlist');
    for (const entry of settings) {
      const bot = bots.find(candidate => candidate.id === entry?.bot);
      if (!bot || !openid(entry.group) || !openid(entry.member) || !isIPv4(entry.host) || hosts.has(entry.host) ||
          !Number.isInteger(entry.port) || entry.port < 1 || entry.port > 65535 || !alias(entry.worker)) {
        throw Error('Invalid or reused group worker');
      }
      const key = JSON.stringify([bot.id, entry.group, entry.member]);
      if (entries.has(key) || [...entries.values()].some(existing => existing.worker === entry.worker)) {
        throw Error('Duplicate group scope');
      }
      hosts.add(entry.host);
      entries.set(key, { ...entry, appId: bot.appId });
    }
  }

  return {
    hasBot: id => [...entries.values()].some(entry => entry.bot === id),
    async accept(bot, event) {
      const group = event?.group_openid, member = event?.author?.member_openid, id = event?.id;
      if (!openid(group) || !openid(member) || typeof id !== 'string' || id.length < 1 || id.length > 256 ||
          (event.attachments != null && (!Array.isArray(event.attachments) || event.attachments.length))) return;
      const config = entries.get(JSON.stringify([bot.id, group, member]));
      if (!config || typeof event.content !== 'string') return;
      const prompt = event.content.trim().replace(/^<@!?[a-zA-Z0-9_-]+>\s*/, '').trim();
      if (!prompt || prompt.length > 4000 || bridgeCommand.test(prompt) || /^[/!]/.test(prompt)) return;
      const groupKey = JSON.stringify([bot.id, group]);
      const queue = queues.get(groupKey) || { count: 0, tail: Promise.resolve() };
      if (queue.count >= 8) return;

      const scope = managedDir(base, 'group-state', config.worker);
      const binding = digest([config.appId, bot.id, group, member, config.host, config.port]);
      // Claim before queueing. A crash after the claim drops that message, preventing replay.
      const bound = path.join(scope, 'binding.txt');
      try { writeFileSync(bound, binding, { flag: 'wx', mode: 0o600 }); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
      if (outboundFile(scope, 'binding.txt', 128).buffer.toString('utf8') !== binding) throw Error('Group scope binding mismatch');
      if (!claimMessage(scope, id)) return;

      queues.set(groupKey, queue);
      queue.count += 1;
      queue.tail = queue.tail.then(async () => {
        const args = workerArgs(scope, config);
        const result = await appServerTurn({
          executable: ssh, cwd: '/workspace', home: scope, timeoutMs: 45_000,
          launch: (executable, _args, options) => launch(executable, args, { ...options, cwd: scope }),
          resumeId: loadThread(scope, binding), finalOnly: true, prompt,
        });
        saveThread(scope, binding, result.thread);
        const reply = result.out.trim();
        // Do not render model-generated mentions or attachment directives as group actions.
        if (reply && !/<\/?qq(?:file|img|image|media)\b/i.test(reply)) {
          await send(bot, group, reply.replaceAll('<@', '＜@').replaceAll('@全体成员', '＠全体成员').slice(0, 1400), id, 1);
        }
      }).catch(onError).finally(() => {
        queue.count -= 1;
        if (!queue.count) queues.delete(groupKey);
      });
      await queue.tail;
    },
  };
}
