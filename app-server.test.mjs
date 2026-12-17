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
  assert.deepEqual(sent, [{ index: 1, text: 'partial', final: false }, { index: 2, text: '', final: true }]);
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

test('ordinary QQ handler sends deltas before completion and steers only the original turn', async () => {
  const dir = await mkdtemp(join(root, 'offline-live-'));
  const trace = join(dir, 'trace.jsonl');
  try {
    for (const name of ['bridge.mjs', 'dot-local.mjs', 'public-access.mjs', 'app-server.mjs', 'live-qq.mjs',
      'usage-tools.mjs', 'qq-models.mjs', 'panel.html']) await copyFile(join(root, name), join(dir, name));
    await writeFile(join(dir, '.env'), [
      'QQBOTS_JSON=[{"accountId":"demo","name":"Demo","appId":"fixture-app","clientSecret":"fixture-only"}]',
      'ALLOWED_OPENIDS=owner', 'CODEX_ENABLED=1', 'QQ_APP_SERVER=1', 'QQ_STREAM=1', 'QQ_PROGRESS=1',
      'CODEX_TIMEOUT_MS=10000'
    ].join('\n'));
    const bridge = await import(pathToFileURL(join(dir, 'bridge.mjs')).href);
    const replies = [];
    const prior = globalThis.fetch;
    globalThis.fetch = async (url, options) => {
      if (url === 'https://bots.qq.com/app/getAppAccessToken') {
        return Response.json({ access_token: 'fixture', expires_in: 7200 });
      }
      assert.match(url, /^https:\/\/api\.bot\.qq\.com\/v2\/users\/owner\//);
      replies.push({ ...JSON.parse(options.body), at: Date.now() });
      return Response.json({ id: 'fixture-stream' });
    };
    let launches = 0;
    bridge.useOfflineCodex((_, args, options) => {
      launches++;
      assert.deepEqual(args.slice(-3), ['app-server', '--listen', 'stdio://']);
      assert.equal(options.env.DEEPSEEK_API_KEY, undefined);
      return spawn(process.execPath, [fixture, trace], options);
    });
    try {
      const send = (id, content, owner = 'owner') => bridge.onChatMessage(bridge.bots[0],
        { id, content, author: { user_openid: owner } });
      const first = send('original', '请开始');
      for (let i = 0; i < 220 && !replies.some(r => r.content_raw?.includes('第一段')); i++) await sleep(10);
      const partial = replies.find(r => r.content_raw?.includes('第一段'));
      assert.equal(partial?.input_state, 1);
      assert.equal(replies.some(r => r.input_state === 10), false);
      await send('foreign', '追加 未授权', 'other');
      await send('reject', '追加 拒绝');
      await send('wrong', '追加 错误回合');
      await send('followup', '追加 在当前回合继续');
      await first;
      await send('ended', '追加 结束后追加');
      await send('usage', '查用量');
      const events = (await readFile(trace, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
      const start = events.find(e => e.method === 'turn/start');
      const finish = events.find(e => e.method === 'turn/completed');
      const steers = events.filter(e => e.method === 'turn/steer');
      assert.equal(launches, 1);
      assert.equal(steers.length, 3);
      assert.ok(steers.every(e => e.turnId === start.turnId && e.threadId === start.threadId));
      const second = replies.find(r => r.input_state === 1 && r.content_raw?.includes('同一回合'));
      assert.ok(start.at <= partial.at && partial.at < second.at && second.at < finish.at);
      assert.ok(second.at - partial.at >= 700);
      assert.ok(replies.some(r => r.input_state === 10 && r.at >= finish.at));
      assert.equal(JSON.stringify(replies).includes('must never appear'), false);
      assert.equal(JSON.stringify(replies).includes('foreign thread'), false);
      for (const [id, text] of [['reject', '追加未确认'], ['wrong', '追加未确认'],
        ['followup', '已追加到当前回合'], ['ended', '没有可追加'], ['usage', '输入 19']]) {
        assert.ok(replies.some(r => r.msg_id === id && JSON.stringify(r).includes(text)), id);
      }
      assert.equal(replies.some(r => r.msg_id === 'foreign'), false);
      console.log('fixture timing ms from turn/start:', [partial.at, second.at, finish.at].map(at => at - start.at).join(', '));
    } finally { globalThis.fetch = prior; }
  } finally { await rm(dir, { recursive: true, force: true }); }
});
