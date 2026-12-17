import { createInterface } from 'node:readline';
import assert from 'node:assert/strict';
import { appendFileSync } from 'node:fs';

const threadId = '12345678-1234-1234-1234-123456789abc';
const turnId = 'fixture-turn-distinct-from-thread';
const itemId = 'fixture-agent-item';
const first = '第一段提前到达';
const interrupted = '，待续接的正文';
const next = '，追加已经由同一回合接受。';
const send = msg => process.stdout.write(JSON.stringify(msg) + '\n');
const note = (method, params) => send({ method, params });
const answer = (id, result) => send({ id, result });
const trace = (method, ids = {}) => {
  if (process.argv[2]) appendFileSync(process.argv[2], JSON.stringify({ method, ...ids, at: Date.now() }) + '\n');
};
let submitted = false, steered = false, simple = false;
function commentary(id, text) {
  const item = { id, type: 'agentMessage', phase: 'commentary', text };
  note('item/started', { threadId, turnId, item });
  note('item/agentMessage/delta', { threadId, turnId, itemId: id, delta: '未完成的播报' });
  for (let i = 0; i < 2; i++) note('item/completed', { threadId, turnId, item });
}
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  switch (method) {
    case 'initialize': answer(id, {}); break;
    case 'initialized': break;
    case 'account/rateLimits/read':
      answer(id, { rateLimits: { primary: { windowDurationMins: 300, usedPercent: 18 } } });
      break;
    case 'thread/start':
      assert.equal(params.sandbox, 'read-only');
      assert.equal(params.approvalPolicy, 'never');
      answer(id, { thread: { id: threadId } });
      break;
    case 'thread/resume':
      assert.equal(params.threadId, threadId);
      answer(id, { thread: { id: threadId } });
      break;
    case 'turn/start':
      assert.equal(submitted, false);
      assert.equal(params.threadId, threadId);
      assert.deepEqual(params.sandboxPolicy, { type: 'readOnly', networkAccess: false });
      submitted = true;
      trace(method, { threadId, turnId });
      if (params.input[0].text.includes('拒绝')) {
        answer(id, { turn: { id: turnId, status: 'inProgress' } });
        note('item/completed', { threadId, turnId, item: { id: itemId, type: 'agentMessage', text: '排队续接完成' } });
        note('turn/completed', { threadId, turn: { id: turnId, status: 'completed' } });
        break;
      }
      simple = params.input[0].text.includes('NARRATION_FIXTURE');
      if (simple) {
        answer(id, { turn: { id: turnId, status: 'inProgress' } });
        commentary('description', '首条精简播报<qqfile>隐藏路径</qqfile>。');
        note('item/completed', { threadId, turnId,
          item: { id: 'command', type: 'commandExecution', aggregatedOutput: '隐藏工具输出' } });
        note('item/agentMessage/delta', { threadId, turnId, itemId, delta: '未完成的正文' });
        if (params.input[0].text.includes('FINISH_WITHOUT_STEER')) {
          setTimeout(() => {
            note('item/completed', { threadId, turnId, item: { id: itemId, type: 'agentMessage', text: '单独完成正文。' } });
            note('turn/completed', { threadId, turn: { id: turnId, status: 'completed' } });
          }, 1100);
        }
        break;
      }
      note('turn/started', { threadId, turn: { id: turnId, status: 'inProgress' } });
      note('item/agentMessage/delta', { threadId, turnId, itemId, delta: first });
      answer(id, { turn: { id: turnId, status: 'inProgress' } });
      note('item/agentMessage/delta', { threadId, turnId: 'wrong-turn', itemId, delta: 'must never appear' });
      note('item/agentMessage/delta', { threadId: 'wrong-thread', turnId, itemId, delta: 'foreign thread' });
      setTimeout(() => note('item/agentMessage/delta', { threadId, turnId, itemId, delta: interrupted }), 950);
      break;
    case 'turn/steer': {
      assert.equal(submitted, true);
      assert.equal(params.expectedTurnId, turnId);
      assert.equal(params.threadId, threadId);
      trace(method, { threadId: params.threadId, turnId: params.expectedTurnId });
      if (params.input[0].text.startsWith('拒绝')) {
        send({ id, error: { code: -32000, message: 'Turn no longer steerable' } });
        break;
      }
      if (params.input[0].text.startsWith('错误回合')) {
        answer(id, { turnId: 'wrong-turn' });
        break;
      }
      assert.equal(steered, false);
      steered = true;
      if (simple) {
        answer(id, { turnId });
        setTimeout(() => {
          commentary('follow-up-description', '追问后的精简播报。');
          note('thread/tokenUsage/updated', { threadId, turnId,
            tokenUsage: { last: { inputTokens: 19, cachedInputTokens: 4, outputTokens: 7 } } });
          note('item/completed', { threadId, turnId, item: { id: itemId, type: 'agentMessage', text: '完整正式答复。' } });
          note('turn/completed', { threadId, turn: { id: turnId, status: 'completed' } });
        }, 150);
        break;
      }
      note('item/agentMessage/delta', { threadId, turnId, itemId, delta: next });
      answer(id, { turnId });
      setTimeout(() => {
        trace('turn/completed', { threadId, turnId });
        note('thread/tokenUsage/updated', { threadId, turnId,
          tokenUsage: { last: { inputTokens: 19, cachedInputTokens: 4, outputTokens: 7 } } });
        note('item/completed', { threadId, turnId, item: { id: itemId, type: 'agentMessage', text: first + interrupted + next } });
        note('turn/completed', { threadId, turn: { id: turnId, status: 'completed' } });
      }, 1400);
      break;
    }
    default: assert.fail('Unexpected protocol method ' + method);
  }
}
