import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createInterface } from 'node:readline';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const [scope, host] = process.argv.slice(2);
const state = path.join(process.cwd(), 'fixture-' + scope + '.json');
const h = createHash('sha256').update(scope).digest('hex');
const thread = [h.slice(0, 8), h.slice(8, 12), h.slice(12, 16), h.slice(16, 20), h.slice(20, 32)].join('-');
let last = '';
const write = message => process.stdout.write(JSON.stringify(message) + '\n');
const event = (method, params) => write({ method, params });
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialized') continue;
  if (method === 'initialize') write({ id, result: {} });
  else if (method === 'thread/start' || method === 'thread/resume') {
    assert.equal(params.approvalPolicy, 'never');
    assert.equal(params.sandbox, 'read-only');
    if (host) assert.equal(params.cwd, '/workspace');
    if (method === 'thread/resume') {
      assert.equal(params.threadId, thread);
      last = JSON.parse(readFileSync(state, 'utf8')).last;
    } else assert.equal(existsSync(state), false);
    write({ id, result: { thread: { id: thread } } });
  } else if (method === 'turn/start') {
    assert.equal(params.threadId, thread);
    assert.deepEqual(params.sandboxPolicy, { type: 'readOnly', networkAccess: false });
    const turnId = 'fixture-turn';
    const text = params.input[0].text.split('\n').at(-1);
    write({ id, result: { turn: { id: turnId } } });
    if (text === 'slow-first') await new Promise(resolve => setTimeout(resolve, 220));
    if (text === 'unknown-phase') {
      event('item/completed', { threadId: thread, turnId, item: {
        id: 'unmarked', type: 'agentMessage', text: 'UNMARKED_OUTPUT'
      } });
    } else {
      event('item/completed', { threadId: thread, turnId, item: {
        id: 'comment', type: 'agentMessage', phase: 'commentary', text: 'INTERNAL_COMMENT'
      } });
      event('item/completed', { threadId: thread, turnId, item: {
        id: 'final', type: 'agentMessage', phase: 'final_answer', text: text + ' | prior=' + (last || 'empty')
      } });
    }
    writeFileSync(state, JSON.stringify({ last: text }));
    event('turn/completed', { threadId: thread, turn: { id: turnId, status: 'completed' } });
  } else assert.fail('unexpected RPC ' + method);
}
