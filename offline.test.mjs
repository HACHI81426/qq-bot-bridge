import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { copyFile, mkdtemp, mkdir, readFile, rm, writeFile, link } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { createDotLocal } from './dot-local.mjs';
import { downloadBytes, localRequest, outboundFile, ownerDirectory, qqAssetUrl, qqIdentity } from './public-access.mjs';
import { deepseekBalance, estimateCost, quotaSnapshot, readUsage, tokenUsage } from './usage-tools.mjs';
import { qqModelMenu } from './qq-models.mjs';

const root = dirname(fileURLToPath(import.meta.url));
const thread = '12345678-1234-1234-1234-123456789abc';

async function temp(t) {
  const dir = await mkdtemp(join(root, 'offline-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function until(check) {
  for (let i = 0; i < 140; i++) {
    const value = await check();
    if (value) return value;
    await sleep(20);
  }
  assert.fail('Condition not reached');
}

test('identity, attachment directory, hardlink, filename, host and bounded body', async t => {
  const dir = await temp(t);
  const one = ownerDirectory(dir, 'demo', 'owner-one');
  const two = ownerDirectory(dir, 'demo', 'owner-two');
  const sample = join(one, 'sample.txt');
  await writeFile(sample, 'safe');
  assert.equal(outboundFile(one, 'sample.txt', 20).buffer.toString(), 'safe');
  assert.throws(() => outboundFile(two, sample, 20));
  assert.throws(() => outboundFile(one, '../sample.txt', 20));
  await link(sample, join(two, 'link.txt'));
  assert.throws(() => outboundFile(two, 'link.txt', 20));
  assert.throws(() => qqAssetUrl('https://qq.com.example.invalid/a'));
  assert.throws(() => qqAssetUrl('https://me@multimedia.nt.qq.com.cn/a'));
  await assert.rejects(downloadBytes('https://multimedia.nt.qq.com.cn/a', 3, async (_url, options) => {
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers, undefined);
    return new Response('oversized');
  }));
  assert.equal(qqIdentity('owner-one', { id: 'fixture', author: { user_openid: 'owner-two' } }), false);
  assert.equal(qqIdentity('owner-one', { id: 'fixture', group_openid: 'fixture', author: { user_openid: 'owner-one' } }), false);
});

test('numeric models, identity/topic separation and expiry', () => {
  let now = 0;
  const menu = qqModelMenu([{ id: 'demo', efforts: ['low', 'high'] }], () => now);
  assert.match(menu.pick('a', 'first', '选模').text, /编号/);
  assert.equal(menu.pick('b', 'first', '1'), undefined);
  assert.equal(menu.pick('a', 'other', '1'), undefined);
  menu.pick('a', 'first', '选模');
  assert.match(menu.pick('a', 'first', '1').text, /1\. 低/);
  assert.deepEqual(menu.pick('a', 'first', '2').route, { model: 'demo', effort: 'high' });
  menu.pick('a', 'first', '选模');
  now = 600001;
  assert.equal(menu.pick('a', 'first', '1'), undefined);
});

test('local Dot authorization, owner isolation, queue limits, cancellation and timeout', async t => {
  const one = 'a'.repeat(64), two = 'b'.repeat(64);
  const pending = [];
  const dot = createDotLocal({
    enabled: true, keys: { a: { token: one, workspaces: ['allowed'] }, b: { token: two, workspaces: ['allowed'] } },
    workspaces: { allowed: 'allowed' }, timeoutMs: 1000,
    run: info => new Promise((resolve, reject) => {
      pending.push({ info, resolve });
      info.signal.addEventListener('abort', () => setTimeout(() => reject(Error('stopped')), 50), { once: true });
    }),
  });
  const server = createServer((req, res) => {
    if (!localRequest(req, server.address().port)) { res.writeHead(403); res.end(); return; }
    void dot(req, res, req.url);
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = 'http://127.0.0.1:' + server.address().port + '/api/dot/jobs';
  async function request(method, token, suffix = '', data) {
    const response = await fetch(base + suffix, { method, headers: {
      authorization: 'Bearer ' + token, 'content-type': 'application/json'
    }, body: data ? JSON.stringify(data) : undefined });
    return [response.status, await response.json()];
  }
  const task = { workspace: 'allowed', topic: 'one', text: 'hello' };
  assert.equal((await request('POST', 'wrong', '', task))[0], 403);
  assert.equal((await request('POST', one, '', { ...task, workspace: '../denied' }))[0], 400);
  const [started, a] = await request('POST', one, '', task);
  assert.equal(started, 202);
  assert.equal((await request('POST', one, '', task))[0], 409);
  const [second, b] = await request('POST', two, '', task);
  assert.equal(second, 202);
  assert.equal((await request('POST', one, '', { ...task, topic: 'next' }))[0], 409);
  assert.equal((await request('GET', two, '/' + a.id))[0], 404);
  assert.equal((await request('DELETE', two, '/' + a.id))[0], 404);
  assert.equal((await request('DELETE', one, '/' + a.id))[0], 202);
  assert.equal((await request('POST', one, '', task))[0], 409);
  await until(async () => (await request('GET', one, '/' + a.id))[1].state === 'cancelled');
  await until(async () => (await request('GET', two, '/' + b.id))[1].state === 'timed_out');
  assert.deepEqual(pending.map(item => item.info.owner), ['a', 'b']);
});

test('actual versus unknown token data, estimated cost, quota snapshot and balance errors', async t => {
  const dir = await temp(t);
  const file = join(dir, 'sample.jsonl');
  await writeFile(file, [
    { type: 'thread.started', thread_id: thread },
    { type: 'turn.completed', usage: { input_tokens: 100, output_tokens: 10, cached_input_tokens: 60 } }
  ].map(x => JSON.stringify(x)).join('\n'));
  const used = await readUsage(file, thread);
  assert.equal(used.input, 100);
  assert.equal(used.cachedInput, 60);
  assert.equal(await readUsage(file, 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'), null);
  assert.equal(tokenUsage({ input_tokens: 1 }), null);
  assert.equal(estimateCost(used, {}), null);
  assert.equal(estimateCost(used, { currency: 'USD', inputPerMillion: 1, cachedInputPerMillion: 0.5, outputPerMillion: 2 }).kind, 'estimate');
  assert.equal(quotaSnapshot({}).status, 'unavailable');
  assert.deepEqual(quotaSnapshot({ result: { rateLimits: { primary: { windowDurationMins: 300, usedPercent: 18 } } } }).windows,
    [{ minutes: 300, usedPercent: 18, resetUnixSeconds: null }]);
  assert.equal((await deepseekBalance('', async () => assert.fail())).status, 'not_configured');
  const credential = 'fixture-only';
  const result = await deepseekBalance(credential, async (url, opts) => {
    assert.equal(url, 'https://api.deepseek.com/user/balance');
    assert.equal(opts.redirect, 'error');
    return Response.json({ diagnostic: credential }, { status: 401 });
  });
  assert.deepEqual(result, { kind: 'account_balance', status: 'http_error', httpStatus: 401 });
  assert.equal((await deepseekBalance(credential, async () => Response.json({}))).status, 'unavailable');
});

async function copyBridge(t) {
  const dir = await temp(t);
  for (const name of ['bridge.mjs', 'dot-local.mjs', 'qq-models.mjs', 'public-access.mjs', 'usage-tools.mjs', 'panel.html']) {
    await copyFile(join(root, name), join(dir, name));
  }
  return dir;
}

async function child(dir, args) {
  const process = spawn(processExec, args, { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
  const done = once(process, 'exit');
  const stdout = [], stderr = [];
  process.stdout.on('data', slice => stdout.push(slice));
  process.stderr.on('data', slice => stderr.push(slice));
  return { process, done, output: () => Buffer.concat(stdout).toString(), errors: () => Buffer.concat(stderr).toString() };
}

const processExec = process.execPath;

test('default entry only exposes redacted tray probe; Dot and admin routes closed', async t => {
  const dir = await copyBridge(t);
  const finder = createServer().listen(0, '127.0.0.1');
  await once(finder, 'listening');
  const port = finder.address().port;
  await new Promise(resolve => finder.close(resolve));
  await writeFile(join(dir, '.env'), 'PANEL_PORT=' + port + '\n');
  const started = await child(dir, ['bridge.mjs']);
  try {
    const base = 'http://127.0.0.1:' + port;
    await until(() => fetch(base + '/api/bots').catch(() => null));
    assert.deepEqual(await (await fetch(base + '/api/bots')).json(), []);
    assert.equal((await fetch(base + '/')).status, 403);
    assert.equal((await fetch(base + '/api/dot/jobs', { method: 'POST' })).status, 404);
    assert.equal((await fetch(base + '/api/notify', { method: 'POST' })).status, 404);
  } finally {
    if (started.process.exitCode === null) started.process.kill();
    await started.done;
  }
});

test('QQ production handler: streamed text, progress, follow-up queue and restart resume', async t => {
  const dir = await copyBridge(t);
  const app = { accountId: 'demo', name: 'Demo', appId: 'fixture-app', clientSecret: 'fixture-only' };
  await writeFile(join(dir, '.env'), [
    'QQBOTS_JSON=' + JSON.stringify([app]), 'ALLOWED_OPENIDS=owner', 'OWNER=owner',
    'CODEX_ENABLED=1', 'QQ_STREAM=1', 'QQ_PROGRESS=1', 'QQ_ATTACHMENTS=1',
    'QQ_MODELS_JSON=[{"id":"demo","efforts":["low","high"]}]',
    'CHAT_LOG_ROOT=' + join(dir, 'chat')
  ].join('\n'));
  const runner = [
    "import assert from 'node:assert/strict';",
    "import {spawn} from 'node:child_process';",
    "import {readdir} from 'node:fs/promises';",
    "import {ownerDirectory} from './public-access.mjs';",
    "import {setTimeout as sleep} from 'node:timers/promises';",
    "import {onChatMessage,bots,useOfflineCodex} from './bridge.mjs';",
    "const seen=[], events=[]; let downloadCount=0, uploadCount=0, output='fixture final text';",
    "const thread=" + JSON.stringify(thread) + ";",
    "globalThis.fetch=async (url,opts)=>{",
    " if(url==='https://bots.qq.com/app/getAppAccessToken') return Response.json({access_token:'fixture',expires_in:7200});",
    " if(url==='https://multimedia.nt.qq.com.cn/fixture'){ assert.equal(opts.headers,undefined); downloadCount++; return new Response('text'); }",
    " if(url==='https://sample.myqcloud.com/fixture'){ uploadCount++; assert.equal(opts.body.toString(),'text'); return Response.json({}); }",
    " assert.match(url,/^https:\\/\\/api\\.bot\\.qq\\.com\\/v2\\/users\\/owner\\//);",
    " const data=JSON.parse(opts.body); events.push(data);",
    " if(url.endsWith('/upload_prepare')) return Response.json({upload_id:'fixture',parts:[{index:1,block_size:4,presigned_url:'https://sample.myqcloud.com/fixture'}]});",
    " if(url.endsWith('/files')) return Response.json({file_info:'fixture-file',ttl:60});",
    " return Response.json({id:'fixture-stream'});",
    "};",
    "useOfflineCodex((binary,args,opts)=>{",
    " seen.push(args); assert.ok(args.includes('sandbox_mode=\"read-only\"'));",
    " assert.ok(args.includes('features.shell_tool=false'));",
    " assert.equal(opts.env.DEEPSEEK_API_KEY, undefined);",
    " const script='process.stdin.resume();process.stdin.once(\"end\",()=>{'+",
    "   'console.log(JSON.stringify({type:\"thread.started\",thread_id:'+JSON.stringify(thread)+'}));'+",
    "   'console.log(JSON.stringify({type:\"turn.started\"}));'+",
    "   'setTimeout(()=>{console.log(JSON.stringify({type:\"item.completed\",item:{type:\"agent_message\",text:'+JSON.stringify(output)+'}}));'+",
    "   'console.log(JSON.stringify({type:\"turn.completed\",usage:{input_tokens:11,output_tokens:5}}));},90);});';",
    " return spawn(process.execPath,['-e',script],opts);",
    "});",
    "const send=(id,content,owner='owner')=>onChatMessage(bots[0],{id,content,author:{user_openid:owner}});",
    "await send('denied','hi','other');assert.equal(events.length,0);",
    "if(process.argv[2]==='first'){",
    " await send('model','选模'); await send('number','1'); await send('effort','2');",
    " const first=send('first','hello');",
    " for(let i=0;i<100&&!seen.length;i++) await sleep(5);",
    " await send('plus','追加 继续'); await first;",
    " for(let i=0;i<200&&!events.some(e=>e.msg_id==='plus'&&e.input_state===10);i++) await sleep(10);",
    " assert.equal(seen.length,2); assert.ok(seen[0].includes('model_reasoning_effort=\"high\"'));",
    " assert.ok(seen[1].includes(thread));",
    " assert.ok(events.some(e=>e.msg_id==='first'&&e.input_state===1&&e.index===0));",
    " assert.ok(events.some(e=>e.msg_id==='first'&&e.input_state===1&&e.index===1));",
    " assert.ok(events.some(e=>e.msg_id==='first'&&e.input_state===10&&e.content_raw.includes('fixture final text')));",
    " assert.ok(events.some(e=>e.msg_id==='plus'&&e.input_state===10));",
    " await send('usage','查用量'); assert.ok(events.some(e=>JSON.stringify(e).includes('输入 11')));",
    "}else{",
    " const incoming=(id,owner,url)=>onChatMessage(bots[0],{id,author:{user_openid:owner},attachments:[{url,filename:'fixture.txt'}]});",
    " await incoming('unauthorized','other','https://multimedia.nt.qq.com.cn/fixture');",
    " await incoming('wrong-url','owner','https://example.invalid/fixture'); assert.equal(downloadCount,0);",
    " await incoming('attachment','owner','https://multimedia.nt.qq.com.cn/fixture'); assert.equal(downloadCount,1);",
    " const files=await readdir(ownerDirectory(process.cwd(),'demo','owner')); assert.equal(files.length,1);",
    " output='file <qqfile>'+files[0]+'</qqfile> <qqfile>../private.txt</qqfile>';",
    " await send('resume','again'); assert.equal(seen.length,1); assert.ok(seen[0].includes(thread));",
    " assert.equal(uploadCount,1); assert.ok(events.some(e=>e.msg_type===7&&e.media.file_info==='fixture-file'));",
    "}",
    "console.log('fixture OK');",
  ].join('\n');
  await writeFile(join(dir, 'fixture.mjs'), runner);
  for (const mode of ['first', 'restart']) {
    const started = await child(dir, ['fixture.mjs', mode]);
    const [code] = await started.done;
    assert.equal(code, 0, started.errors() + started.output());
    assert.match(started.output(), /fixture OK/);
  }
  assert.equal((await readFile(join(dir, 'data', 'topics.json'), 'utf8')).includes(thread), true);
});
