import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { quotaViaAppServer } from './quota-live.mjs';
import { liveTextFilter, pacedQQ } from './live-qq.mjs';

const root = fileURLToPath(new URL('.', import.meta.url));
const fixture = join(root, 'fixtures', 'app-server-fixture.mjs');

test('delta filter handles an attachment tag split over chunks', () => {
  const filter = liveTextFilter();
  assert.equal(filter('abc<qqfi'), 'abc');
  assert.equal(filter('le>private data</qq'), '');
  assert.equal(filter('file>xyz'), 'xyz');
});

test('stream rejection keeps the completed reply available as ordinary text', async () => {
  const sent = [];
  const output = pacedQQ({ interval: 10, send: async (index, text, final) => {
    sent.push({ index, text, final });
    return final;
  } });
  output.push('partial');
  while (!sent.length) await sleep(5);
  assert.equal(await output.finish('partial and final'), 'partial and final');
  assert.deepEqual(sent, [{ index: 1, text: 'partial', final: false }]);
});

test('healthy stream rotation closes the original quote and resets fragment index', async () => {
  const wire = [];
  const sender = quote => async (index, text, final) => { wire.push({ quote, index, text, final }); return true; };
  const output = pacedQQ({ send: sender('original'), interval: 10 });
  output.push('A');
  while (!wire.length) await sleep(5);
  assert.equal(await output.rotate(async () => sender('follow-up')), true);
  output.push('B');
  while (wire.length < 3) await sleep(5);
  assert.equal(await output.finish('ABC'), '');
  assert.deepEqual(wire, [
    { quote: 'original', index: 1, text: 'A', final: false },
    { quote: 'original', index: 2, text: '', final: true },
    { quote: 'follow-up', index: 1, text: 'B', final: false },
    { quote: 'follow-up', index: 2, text: 'C', final: true }
  ]);
});

test('when a final stream packet is rejected, fallback excludes confirmed prefix', async () => {
  let attempted = false;
  const output = pacedQQ({ interval: 10, send: async (_index, _text, final) => { attempted = true; return !final; } });
  output.push('confirmed ');
  while (!attempted) await sleep(5);
  assert.equal(await output.finish('confirmed remainder'), 'remainder');
});

test('official quota RPC distinguishes a supported snapshot from a missing live account', async () => {
  const result = await quotaViaAppServer({ executable: process.execPath, home: root, cwd: root,
    launch: (_, __, options) => spawn(process.execPath, [fixture], options) });
  assert.deepEqual(result, { kind: 'quota_snapshot', status: 'available',
    windows: [{ minutes: 300, usedPercent: 18, resetUnixSeconds: null }] });
  const unknown = await quotaViaAppServer({ executable: process.execPath, home: root, cwd: root,
    launch: (_, __, options) => spawn(process.execPath, ['-e', 'process.exit(1)'], options) });
  assert.equal(unknown.status, 'unavailable');
});

test('QQ gateway reconnect, quoted stream rotation, ordered remainder, and steer isolation', async () => {
  const dir = await mkdtemp(join(root, 'offline-live-'));
  const trace = join(dir, 'trace.jsonl');
  const abort = new AbortController();
  try {
    for (const name of ['bridge.mjs', 'dot-local.mjs', 'qq-group.mjs', 'public-access.mjs', 'app-server.mjs', 'live-qq.mjs',
      'usage-tools.mjs', 'qq-models.mjs', 'panel.html']) await copyFile(join(root, name), join(dir, name));
    await writeFile(join(dir, '.env'), [
      'QQBOTS_JSON=[{"accountId":"demo","name":"Demo","appId":"fixture-app","clientSecret":"fixture-only","adminOpenid":"owner"},{"accountId":"second","name":"Second","appId":"second-app","clientSecret":"fixture-only","adminOpenid":"other"}]',
      'ALLOWED_OPENIDS=owner,other', 'CODEX_ENABLED=1', 'QQ_APP_SERVER=1', 'QQ_STREAM=1', 'QQ_PROGRESS=1',
      'CODEX_TIMEOUT_MS=12000'
    ].join('\n'));
    const bridge = await import(pathToFileURL(join(dir, 'bridge.mjs')).href);
    const replies = [], sockets = [];
    let gateways = 0, failedPart = false, streamCount = 0;
    class FakeQQ {
      readyState = 1;
      constructor(url) { assert.equal(url, 'wss://api.bot.qq.com/ws'); sockets.push(this); }
      receive(op, fields) { this.onmessage({ data: JSON.stringify({ op, ...fields }) }); }
      send(raw) {
        const message = JSON.parse(raw);
        if (message.op === 2) this.receive(0, { t: 'READY', s: 1 });
      }
      close() { this.readyState = 3; this.onclose(); }
    }
    const prior = globalThis.fetch;
    globalThis.fetch = async (url, options) => {
      if (url.endsWith('/getAppAccessToken')) return Response.json({ access_token: 'fixture', expires_in: 7200 });
      if (url.endsWith('/gateway/bot')) {
        if (++gateways === 3) return Response.json({}, { status: 503 });
        return Response.json({ url: 'wss://api.bot.qq.com/ws' });
      }
      assert.match(url, /^https:\/\/api\.bot\.qq\.com\/v2\/users\/(?:owner|other)\//);
      const data = JSON.parse(options.body);
      const failed = !failedPart && data.msg_id === 'original' && data.content_raw?.includes('待续接');
      replies.push({ ...data, failed, at: Date.now() });
      if (failed) { failedPart = true; return Response.json({ code: 40034020 }, { status: 400 }); }
      return Response.json({ id: data.index === 0 ? 'stream-' + ++streamCount : 'fixture-reply' });
    };
    let launches = 0;
    bridge.useOfflineCodex((_, args, options) => {
      launches++;
      assert.deepEqual(args.slice(-3), ['app-server', '--listen', 'stdio://']);
      assert.equal(options.env.DEEPSEEK_API_KEY, undefined);
      return spawn(process.execPath, [fixture, trace], options);
    });
    async function until(check) {
      for (let i = 0; i < 450; i++) {
        const value = check();
        if (value) return value;
        await sleep(10);
      }
      assert.fail('Expected a gateway event or QQ reply');
    }
    try {
      for (const bot of bridge.bots) {
        await bridge.startQQGateway(bot, { Socket: FakeQQ, signal: abort.signal, initialDelay: 10, maxDelay: 30, jitter: () => 0 });
        sockets.at(-1).receive(10, { d: { heartbeat_interval: 45000 } });
      }
      let seq = 1;
      function emit(socket, id, content, owner = 'owner', reference) {
        socket.receive(0, { t: 'C2C_MESSAGE_CREATE', s: ++seq, d: {
          id, content, author: { user_openid: owner }, message_reference: reference
        } });
      }
      const firstSocket = sockets[0];
      emit(firstSocket, 'original', '请开始');
      const partial = await until(() => replies.find(r => r.content_raw?.includes('第一段')));
      assert.equal(partial.input_state, 1);
      firstSocket.close();
      await until(() => sockets[2]);
      assert.equal(gateways, 4);
      const replacement = sockets[2];
      replacement.receive(10, { d: { heartbeat_interval: 45000 } });
      emit(firstSocket, 'stale', '过期连接');
      emit(replacement, 'original', '重复事件');
      emit(replacement, 'foreign', '冒用追加', 'other');
      replacement.receive(0, { t: 'GROUP_AT_MESSAGE_CREATE', s: ++seq, d: {
        id: 'group-at', group_openid: 'fixture-group', content: '群聊任务', author: { member_openid: 'owner' }
      } });
      emit(sockets[1], 'isolated', '追加 另一个机器人', 'other');
      await until(() => failedPart);
      emit(replacement, 'reject', '拒绝');
      await until(() => replies.find(r => r.msg_id === 'reject' && JSON.stringify(r).includes('已排队')));
      emit(replacement, 'wrong', '错误回合');
      await until(() => replies.find(r => r.msg_id === 'wrong' && JSON.stringify(r).includes('追加未确认')));
      emit(replacement, 'followup', '在当前回合继续', 'owner', { message_id: 'untrusted-reference' });
      const rotated = await until(() => replies.find(r => r.msg_id === 'followup' && r.index === 0));
      assert.equal(rotated.stream_msg_id, undefined);
      const second = await until(() => replies.find(r => r.msg_id === 'followup' && r.input_state === 1 &&
        r.content_raw?.includes('同一回合')));
      assert.equal(second.index, 1);
      assert.match(second.content_raw, /待续接的正文/);
      assert.doesNotMatch(second.content_raw, /第一段/);
      await until(() => replies.find(r => r.msg_id === 'followup' && r.input_state === 10));
      await until(() => replies.find(r => r.msg_id === 'reject' && JSON.stringify(r).includes('排队续接完成')));
      assert.equal(launches, 2);
      const events = (await readFile(trace, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
      const starts = events.filter(e => e.method === 'turn/start');
      const finish = events.find(e => e.method === 'turn/completed');
      const steers = events.filter(e => e.method === 'turn/steer');
      assert.equal(starts.length, 2);
      assert.equal(steers.length, 3);
      assert.ok(steers.every(e => e.turnId === starts[0].turnId && e.threadId === starts[0].threadId));
      assert.ok(starts[0].at <= partial.at && partial.at < rotated.at && rotated.at < second.at && second.at < finish.at);
      assert.ok(replies.some(r => r.msg_id === 'isolated' && JSON.stringify(r).includes('没有可追加')));
      assert.equal(replies.some(r => ['foreign', 'group-at', 'stale', 'untrusted-reference'].includes(r.msg_id)), false);
      assert.equal(JSON.stringify(replies).includes('must never appear'), false);
      const delivered = replies.filter(r => !r.failed).map(r => r.content_raw || r.markdown?.content || r.content || '').join('');
      assert.equal(delivered.split('第一段').length - 1, 1);
      assert.equal(delivered.split('待续接的正文').length - 1, 1);
      console.log('fixture ms from turn/start (first delta, rotation, recovered delta, completion):',
        [partial.at, rotated.at, second.at, finish.at].map(at => at - starts[0].at).join(', '));
    } finally { abort.abort(); globalThis.fetch = prior; }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('QQ simple progress selects per bot, rotates on ordinary steer, and delivers a separate final reply', async () => {
  const dir = await mkdtemp(join(root, 'offline-narration-'));
  const trace = join(dir, 'trace.jsonl');
  const prior = globalThis.fetch;
  try {
    for (const name of ['bridge.mjs', 'dot-local.mjs', 'qq-group.mjs', 'public-access.mjs', 'app-server.mjs',
      'live-qq.mjs', 'usage-tools.mjs', 'qq-models.mjs', 'panel.html']) await copyFile(join(root, name), join(dir, name));
    const app = { accountId: 'demo', appId: 'fixture-app', clientSecret: 'fixture-only', adminOpenid: 'owner' };
    await writeFile(join(dir, '.env'), [
      'QQBOTS_JSON=' + JSON.stringify([{ ...app, qqNarration: true },
        { ...app, accountId: 'off', appId: 'fixture-second', qqNarration: false }]),
      'ALLOWED_OPENIDS=owner', 'CODEX_ENABLED=1', 'QQ_APP_SERVER=1', 'QQ_PROGRESS=1',
      'QQ_NARRATION=0', 'QQ_STREAM=0', 'CODEX_TIMEOUT_MS=10000'
    ].join('\n'));
    const bridge = await import(pathToFileURL(join(dir, 'bridge.mjs')).href);
    const [bot, off] = bridge.bots;
    bridge.useOfflineCodex((_, __, options) => spawn(process.execPath, [fixture, trace], options));
    const wire = [];
    let streamCount = 0;
    globalThis.fetch = async (url, options) => {
      if (url.endsWith('/getAppAccessToken')) return Response.json({ access_token: 'fixture', expires_in: 7200 });
      assert.match(url, /^https:\/\/api\.bot\.qq\.com\/v2\/users\/owner\//);
      const packet = JSON.parse(options.body);
      wire.push(packet);
      if (packet.msg_id === 'failed' && packet.index === 1) return Response.json({}, { status: 400 });
      return Response.json({ id: packet.index === 0 ? 'stream-' + ++streamCount : 'fixture-reply' });
    };
    const send = (target, id, content, fields = {}) => bridge.onChatMessage(target,
      { id, content, author: { user_openid: 'owner' }, ...fields });
    await send(bot, 'group', 'GROUP_FIXTURE', { group_openid: 'group-fixture' });
    assert.equal(wire.length, 0);
    const task = send(bot, 'original', 'NARRATION_FIXTURE');
    for (let i = 0; i < 240 && !wire.some(r => r.content_raw?.includes('首条精简播报')); i++) await sleep(10);
    assert.ok(wire.some(r => r.msg_id === 'original' && r.index === 1 && r.content_raw?.includes('首条精简播报。')));
    await send(bot, 'followup', '普通追问');
    await task;
    const second = wire.filter(r => r.msg_id === 'followup');
    assert.deepEqual(second.map(r => r.index), [0, 1, 2]);
    assert.equal(second[0].content_raw, '梳理当前问题');
    assert.match(second[1].content_raw, /追问后的精简播报/);
    assert.equal(second[2].input_state, 10);
    const initialClose = wire.findIndex(r => r.msg_id === 'original' && r.input_state === 10);
    const final = wire.findIndex(r => r.markdown?.content === '完整正式答复。');
    assert.ok(initialClose > 0 && initialClose < wire.indexOf(second[0]) && wire.indexOf(second[2]) < final);
    assert.equal(wire[final].msg_id, 'original');
    const raw = JSON.stringify(wire);
    assert.doesNotMatch(raw, /未完成的播报|未完成的正文|隐藏工具输出|隐藏路径|Codex 已开始处理/);
    assert.equal(raw.split('首条精简播报').length, 2);
    assert.equal(raw.split('完整正式答复').length, 2);
    const events = (await readFile(trace, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    assert.equal(events.length, 2);
    assert.deepEqual(events.map(e => e.method), ['turn/start', 'turn/steer']);
    assert.equal(events[0].turnId, events[1].turnId);
    assert.equal(events[0].threadId, events[1].threadId);

    await send(bot, 'failed', 'NARRATION_FIXTURE FINISH_WITHOUT_STEER');
    assert.ok(wire.some(r => r.msg_id === 'failed' && r.index === 1));
    assert.ok(wire.some(r => r.msg_id === 'failed' && r.markdown?.content === '单独完成正文。'));
    await send(off, 'off', 'NARRATION_FIXTURE FINISH_WITHOUT_STEER');
    assert.equal(wire.some(r => r.msg_id === 'off' && r.index !== undefined), false);
    assert.ok(wire.some(r => r.msg_id === 'off' && r.markdown?.content === '单独完成正文。'));
  } finally {
    globalThis.fetch = prior;
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
