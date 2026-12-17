import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

const root = dirname(fileURLToPath(import.meta.url));
const worker = join(root, 'fixtures', 'group-worker-fixture.mjs');
const scopes = [
  { bot: 'fixture', group: 'group-a', member: 'alice', worker: 'a-alice', host: '192.0.2.1', port: 22 },
  { bot: 'fixture', group: 'group-a', member: 'bob', worker: 'a-bob', host: '192.0.2.2', port: 22 },
  { bot: 'fixture', group: 'group-b', member: 'alice', worker: 'b-alice', host: '192.0.2.3', port: 22 },
];

async function until(check) {
  for (let i = 0; i < 350; i++) {
    if (check()) return;
    await sleep(10);
  }
  assert.fail('Timed out waiting for the expected fake QQ reply');
}

if (process.argv[2] === 'child') {
  const dir = process.argv[3], mode = process.argv[4];
  const bridge = await import(pathToFileURL(join(dir, 'bridge.mjs')).href);
  const byHost = new Map(scopes.map(entry => ['qq-group@' + entry.host, entry.worker]));
  const calls = [], replies = [];
  bridge.useOfflineCodex((exe, args, options) => {
    const host = args.at(-2);
    const group = byHost.get(host);
    const scope = group || 'private';
    if (group) {
      assert.equal(exe, process.execPath);
      assert.equal(args.at(-1), 'qq-group-app-server');
      assert.deepEqual(args.slice(0, 3), ['-F', 'none', '-T']);
      assert.ok(args.includes('StrictHostKeyChecking=yes'));
      assert.ok(args.includes('IdentityAgent=none'));
      assert.ok(args.includes(join(options.cwd, 'identity')));
      assert.equal(options.env.CODEX_HOME, options.cwd);
      assert.match(options.cwd, /group-state/);
    } else {
      assert.deepEqual(args.slice(-3), ['app-server', '--listen', 'stdio://']);
      assert.match(options.env.CODEX_HOME, /public-codex/);
    }
    calls.push(scope);
    return spawn(process.execPath, [worker, scope, group ? host : ''], options);
  });
  const sockets = [];
  class FakeSocket {
    readyState = 1;
    constructor(url) { assert.equal(url, 'wss://api.bot.qq.com/ws'); sockets.push(this); }
    emit(op, data) { this.onmessage({ data: JSON.stringify({ op, ...data }) }); }
    send(raw) {
      const msg = JSON.parse(raw);
      if (msg.op === 2) {
        assert.equal(msg.d.intents, 1 << 25);
        this.emit(0, { t: 'READY', s: 1 });
      }
    }
    close() { this.readyState = 3; this.onclose(); }
  }
  globalThis.fetch = async (url, options) => {
    if (url === 'https://bots.qq.com/app/getAppAccessToken') return Response.json({ access_token: 'fixture', expires_in: 7200 });
    if (url === 'https://api.bot.qq.com/gateway/bot') return Response.json({ url: 'wss://api.bot.qq.com/ws' });
    assert.match(url, /^https:\/\/api\.bot\.qq\.com\/v2\/(?:groups\/group-[ab]|users\/alice)\/messages$/);
    replies.push({ url, ...JSON.parse(options.body) });
    return Response.json({ id: 'fixture' });
  };
  const controller = new AbortController();
  try {
    const [bot] = bridge.bots;
    await bridge.startQQGateway(bot, { Socket: FakeSocket, signal: controller.signal, initialDelay: 5, jitter: () => 0 });
    let socket = sockets[0], seq = 1;
    const hello = sock => sock.emit(10, { d: { heartbeat_interval: 45000 } });
    hello(socket);
    await until(() => bot.online);
    const group = (id, text, target = 'group-a', member = 'alice', extra = {}, sock = socket) =>
      sock.emit(0, { t: 'GROUP_AT_MESSAGE_CREATE', s: ++seq, d: {
        id, group_openid: target, author: { member_openid: member }, content: '<@!fixture> ' + text, ...extra
      } });
    const privateMessage = (id, content) => socket.emit(0, { t: 'C2C_MESSAGE_CREATE', s: ++seq, d: {
      id, content, author: { user_openid: 'alice' }
    } });
    const byId = id => replies.find(entry => entry.msg_id === id);
    const expectGroup = (id, target, text) => assert.deepEqual(byId(id), {
      url: 'https://api.bot.qq.com/v2/groups/' + target + '/messages', msg_id: id, msg_seq: 1, msg_type: 0, content: text
    });
    if (mode === 'off' || mode === 'invalid') {
      group('off', 'group-off');
      privateMessage('private-check', 'private-check');
      await until(() => byId('private-check'));
      assert.deepEqual(calls, ['private']);
      assert.equal(replies.some(reply => reply.url.includes('/groups/')), false);
      assert.equal((await readdir(dir)).includes('group-state'), false);
    } else if (mode === 'first') {
      privateMessage('private-first', 'PRIVATE_SENTINEL');
      await until(() => byId('private-first'));
      group('one', 'slow-first');
      group('one', 'duplicated');
      group('two', 'second', 'group-a', 'alice', { message_reference: { message_id: 'private-first' } });
      group('three', 'other-member', 'group-a', 'bob');
      group('four', 'other-group', 'group-b', 'alice');
      group('wrong-group', 'denied', 'group-c');
      group('wrong-member', 'denied', 'group-b', 'bob');
      group('legacy-author', 'denied', 'group-a', 'alice', { author: { user_openid: 'alice' } });
      group('file', 'denied', 'group-a', 'alice', { attachments: [{ url: 'https://example.invalid/data' }] });
      for (const command of ['话题', '文件', '余额', '用量', 'Dot status', '状态']) group('cmd-' + command, command);
      socket.close();
      await until(() => sockets[1]);
      group('stale', 'denied', 'group-a', 'alice', {}, socket);
      socket = sockets[1];
      hello(socket);
      await until(() => bot.online);
      group('one', 'reconnect replay');
      await until(() => byId('three') && byId('four'));
      expectGroup('one', 'group-a', 'slow-first | prior=empty');
      expectGroup('two', 'group-a', 'second | prior=slow-first');
      expectGroup('three', 'group-a', 'other-member | prior=empty');
      expectGroup('four', 'group-b', 'other-group | prior=empty');
      assert.deepEqual(replies.filter(r => r.url.includes('/groups/group-a/')).map(r => r.msg_id), ['one', 'two', 'three']);
      assert.equal(calls.length, 5);
      assert.equal(replies.length, 5);
      assert.doesNotMatch(JSON.stringify(replies.slice(1)), /PRIVATE_SENTINEL|INTERNAL_COMMENT/);
    } else {
      group('two', 'replay after restart');
      group('five', 'third');
      group('six', 'member-second', 'group-a', 'bob');
      group('seven', 'group-second', 'group-b');
      group('unmarked', 'unknown-phase', 'group-b');
      group('after-unmarked', 'confirmed-final', 'group-b');
      privateMessage('private-again', 'private-restart');
      await until(() => byId('five') && byId('six') && byId('after-unmarked') && byId('private-again'));
      expectGroup('five', 'group-a', 'third | prior=second');
      expectGroup('six', 'group-a', 'member-second | prior=other-member');
      expectGroup('seven', 'group-b', 'group-second | prior=other-group');
      expectGroup('after-unmarked', 'group-b', 'confirmed-final | prior=unknown-phase');
      assert.match(byId('private-again').markdown.content, /private-restart \| prior=PRIVATE_SENTINEL/);
      assert.equal(replies.length, 5);
      assert.equal(calls.length, 6);
    }
  } finally { controller.abort(); }
} else {
  test('group opt-in and independent workers preserve order, quotes, replay protection and restart isolation', async () => {
    const base = await mkdtemp(join(root, 'group-test-'));
    try {
      for (const mode of ['off', 'invalid', 'first', 'restart']) {
        const dir = join(base, mode === 'restart' ? 'first' : mode);
        const enabled = mode !== 'off';
        if (mode !== 'restart') {
          await mkdir(dir);
          for (const name of ['bridge.mjs', 'dot-local.mjs', 'qq-group.mjs', 'public-access.mjs', 'app-server.mjs',
            'live-qq.mjs', 'usage-tools.mjs', 'qq-models.mjs', 'panel.html']) await copyFile(join(root, name), join(dir, name));
          if (mode === 'first') {
            for (const { worker: alias } of scopes) {
              const scope = join(dir, 'group-state', alias);
              await mkdir(scope, { recursive: true });
              await writeFile(join(scope, 'identity'), 'fixture');
              await writeFile(join(scope, 'known_hosts'), 'fixture');
            }
          }
          const config = mode === 'invalid' ? [...scopes, { ...scopes[0], member: 'mallory', worker: 'reused-host' }] : scopes;
          await writeFile(join(dir, '.env'), [
            'QQBOTS_JSON=[{"accountId":"fixture","appId":"fixture-app","clientSecret":"fixture-only","adminOpenid":"alice"}]',
            'ALLOWED_OPENIDS=alice', 'CODEX_ENABLED=1', 'QQ_APP_SERVER=1', 'QQ_PING=text',
            'QQ_GROUPS_ENABLED=' + Number(enabled), 'QQ_GROUP_SSH=' + process.execPath,
            'QQ_GROUPS_JSON=' + JSON.stringify(config)
          ].join('\n'));
        }
        const child = spawn(process.execPath, [fileURLToPath(import.meta.url), 'child', dir, mode], {
          cwd: dir, stdio: ['ignore', 'pipe', 'pipe'],
        });
        let log = '';
        for (const channel of [child.stdout, child.stderr]) channel.setEncoding('utf8').on('data', data => { log += data; });
        const [code] = await once(child, 'close');
        assert.equal(code, 0, mode + '\n' + log);
      }
    } finally { await rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
  });
}
