import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createCipheriv } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { weixinCommand } from './weixin.mjs';
import { weixinProfiles } from './public-access.mjs';
import { receiveMedia } from './weixin-channel.mjs';

const model = String.raw`
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const account = path.basename(process.env.CODEX_HOME);
const thread = 'thread-' + account;
const turn = 'turn-' + account;
let threadMethod;
const send = message => console.log(JSON.stringify(message));
const event = (method, params) => send({ method, params: { threadId: thread, turnId: turn, ...params } });
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialized') return;
  let result = {};
  if (method.startsWith('thread/')) {
    threadMethod = method;
    assert.equal(params.approvalPolicy, 'never');
    assert.equal(params.sandbox, 'read-only');
    if (method === 'thread/resume') assert.equal(params.threadId, thread);
    else assert.equal(method, 'thread/start');
    result = { thread: { id: thread } };
  }
  if (method === 'turn/start') {
    assert.equal(params.approvalPolicy, 'never');
    assert.deepEqual(params.sandboxPolicy, { type: 'readOnly', networkAccess: false });
    const prompt = params.input[0].text;
    assert.equal(threadMethod, prompt.endsWith('resumed') ? 'thread/resume' : 'thread/start');
    assert.match(prompt, new RegExp('^' + account + ' '));
    if (prompt.endsWith('attachment')) {
      assert.equal(params.input[1].type, 'localImage');
      assert.equal(path.dirname(params.input[1].path), process.cwd());
      assert.equal(fs.readFileSync(params.input[1].path).subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
      assert.match(params.input[2].text, /fixture attachment/);
    }
    result = { turn: { id: turn } };
    send({ id, result });
    event('item/completed', { item: { type: 'agentMessage', id: 'progress', phase: 'commentary', text: 'hidden' } });
    event('item/completed', { item: { type: 'agentMessage', id: 'response', phase: 'final_answer', text: account + ' reply ' + prompt } });
    event('turn/completed', { turn: { id: turn, status: 'completed' } });
    return;
  }
  send({ id, result });
});
`;

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGMAAQAABQABDQottAAAAABJRU5ErkJggg==', 'base64');
const key = Buffer.alloc(16, 5);
function encrypt(data) {
  const cipher = createCipheriv('aes-128-ecb', key, null);
  return Buffer.concat([cipher.update(data), cipher.final()]);
}

test('offline iLink binding, attachment intake, context reply, replay and account isolation', async t => {
  const base = mkdtempSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'offline-weixin-'));
  const controllers = [];
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const accounts = ['alpha', 'beta'];
  const bindings = new Map();
  const replies = [];
  const calls = [];
  const batches = new Map();
  let issued = 0;
  const pinChecks = new Set();
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      const chunks = [];
      for await (const bytes of req) chunks.push(bytes);
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : undefined;
      const end = data => res.end(JSON.stringify(data));
      if (url.pathname === '/c2c/download') {
        assert.equal(req.headers.authorization, undefined);
        const payload = url.searchParams.get('encrypted_query_param') === 'picture' ? png : Buffer.from('fixture attachment');
        res.end(encrypt(payload));
        return;
      }
      assert.equal(req.headers['ilink-app-id'], 'bot');
      if (url.pathname.endsWith('/get_bot_qrcode')) {
        assert.equal(req.method, 'POST');
        assert.equal(url.searchParams.get('bot_type'), '3');
        assert.equal(req.headers.authorization, undefined);
        assert.deepEqual(body, { local_token_list: [] });
        const account = accounts[issued++];
        return end({ qrcode: account, qrcode_img_content: 'https://example.invalid/qr/' + account });
      }
      if (url.pathname.endsWith('/get_qrcode_status')) {
        const account = url.searchParams.get('qrcode');
        assert.equal(req.method, 'GET');
        assert.equal(req.headers.authorization, undefined);
        if (!pinChecks.has(account)) {
          pinChecks.add(account);
          return end({ status: 'need_verifycode' });
        }
        assert.equal(url.searchParams.get('verify_code'), '1234');
        bindings.set('Bearer fixture-' + account, account);
        return end({ status: 'confirmed', ilink_bot_id: 'bot-' + account, ilink_user_id: 'owner-' + account,
          bot_token: 'fixture-' + account, baseurl: 'https://ilinkai.weixin.qq.com' });
      }
      const account = bindings.get(req.headers.authorization);
      assert.ok(account);
      assert.equal(req.headers.authorizationtype, 'ilink_bot_token');
      assert.match(body.base_info.channel_version, /^3\.0\.0\//);
      const method = url.pathname.split('/').at(-1);
      calls.push({ account, method, cursor: body.get_updates_buf });
      if (method === 'getupdates') {
        const queue = batches.get(account);
        const batch = queue.shift();
        if (!batch) {
          await sleep(25);
          return end({ ret: 0, msgs: [] });
        }
        return end(batch);
      }
      if (method === 'sendmessage') replies.push({ account, msg: body.msg });
      end({ ret: 0 });
    } catch (error) { res.writeHead(500); res.end(); server.emit('fixtureError', error); }
  });
  const errors = [];
  server.on('fixtureError', error => errors.push(error));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { for (const controller of controllers) controller.abort(); server.closeAllConnections(); server.close(); });
  const request = (url, options) => {
    const parsed = new URL(url);
    assert.ok(['ilinkai.weixin.qq.com', 'novac2c.cdn.weixin.qq.com'].includes(parsed.hostname));
    assert.equal(options.redirect, 'error');
    return fetch('http://127.0.0.1:' + server.address().port + parsed.pathname + parsed.search, options);
  };
  for (const account of accounts) await weixinCommand({
    base, action: 'bind', account, name: 'Fixture ' + account, delay: 1, request,
    readPin: () => '1234', log: () => {},
    showQr: file => assert.match(readFileSync(file, 'utf8'), /<svg .*viewBox=/),
  });
  assert.deepEqual(weixinProfiles(base), accounts.map(account => ({ name: 'Fixture ' + account })));

  const create = (account, id, text, overrides = {}) => ({
    message_id: id, message_type: 1, from_user_id: 'owner-' + account, to_user_id: 'bot-' + account,
    create_time_ms: Date.now(), context_token: 'context-' + account + '-' + id,
    item_list: [{ type: 1, text_item: { text: account + ' ' + text } }], ...overrides,
  });
  const media = { aes_key: key.toString('base64') };
  const alpha = create('alpha', 7, 'attachment');
  alpha.item_list.push(
    { type: 2, image_item: { media: { ...media, encrypt_query_param: 'picture' } } },
    { type: 4, file_item: { file_name: '../ignored-basename.txt', media: { ...media, encrypt_query_param: 'note' } } },
  );
  batches.set('alpha', [{ get_updates_buf: 'a1', msgs: [
    create('alpha', 7, 'foreign', { from_user_id: 'owner-beta' }),
    create('alpha', 7, 'wrong bot', { to_user_id: 'bot-beta' }),
    create('alpha', 7, 'group', { group_id: 'fixture-group' }),
    alpha, alpha,
  ] }, { get_updates_buf: 'a2', msgs: [alpha] }]);
  batches.set('beta', [{ get_updates_buf: 'b1', msgs: [create('beta', 7, 'text')] }]);
  const launch = (_command, args, options) => {
    assert.ok(args.includes('features.shell_tool=false'));
    assert.ok(args.includes('features.apps=false'));
    assert.ok(args.includes('web_search="disabled"'));
    assert.match(options.env.CODEX_HOME, /public-codex[\\/]weixin[\\/](alpha|beta)$/);
    assert.match(options.cwd, /public-workspaces[\\/]weixin[\\/](alpha|beta)[\\/]/);
    return spawn(process.execPath, ['-e', model], options);
  };
  function run(account) {
    const controller = new AbortController();
    controllers.push(controller);
    return { controller, task: weixinCommand({ base, action: 'run', account, request, launch,
      signal: controller.signal, delay: 1, log: () => {} }) };
  }
  async function waitFor(condition) {
    for (let i = 0; i < 200; i++) {
      if (errors.length) throw errors[0];
      if (condition()) return;
      await sleep(20);
    }
    assert.fail('Offline fixture did not finish');
  }
  const runs = accounts.map(run);
  await waitFor(() => replies.length === 2 && calls.some(call => call.cursor === 'a2'));
  for (const entry of runs) entry.controller.abort();
  await Promise.all(runs.map(entry => entry.task));
  batches.set('alpha', [{ get_updates_buf: 'a3', msgs: [alpha, create('alpha', 8, 'resumed')] }]);
  const resumed = run('alpha');
  await waitFor(() => replies.length === 3 && calls.some(call => call.cursor === 'a3'));
  resumed.controller.abort();
  await resumed.task;
  assert.equal(calls.filter(call => call.method === 'notifystop').length, 3);
  assert.equal(calls.filter(call => call.method === 'notifystart').length, 3);
  for (const { account, msg } of replies) {
    assert.equal(msg.to_user_id, 'owner-' + account);
    assert.equal(msg.message_type, 2);
    assert.equal(msg.context_token, 'context-' + account + '-' + (msg.item_list[0].text_item.text.endsWith('resumed') ? 8 : 7));
    assert.match(msg.item_list[0].text_item.text, new RegExp('^' + account + ' reply ' + account));
  }
  assert.equal(new Set(replies.map(reply => reply.msg.client_id)).size, 3);
});

test('iLink media rejects foreign hosts and excessive response bodies before use', async () => {
  const image = full_url => ({ type: 2, image_item: { media: { full_url } } });
  await assert.rejects(receiveMedia(image('https://example.invalid/c2c/download'), () => {
    assert.fail('Foreign host must not be requested');
  }), /Unexpected iLink media URL/);
  await assert.rejects(receiveMedia(image('https://novac2c.cdn.weixin.qq.com/c2c/download'), () =>
    new Response('fixture', { headers: { 'content-length': '9000000' } })), /HTTP response rejected/);
});
