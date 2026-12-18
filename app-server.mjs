import { createInterface } from 'node:readline';
import { spawn } from 'node:child_process';
import { codexEnvironment, codexPolicy } from './public-access.mjs';
import { tokenUsage } from './usage-tools.mjs';

const identifier = value => typeof value === 'string' && value.length > 0 && value.length <= 128;
const textInput = text => [{ type: 'text', text }];

export function openAppServer({ executable, cwd, home, launch = spawn, onEvent = () => {}, onChild, requestMs = 15000 }) {
  const child = launch(executable, [...codexPolicy.slice(2), 'app-server', '--listen', 'stdio://'], {
    cwd, env: codexEnvironment(home), windowsHide: true, stdio: ['pipe', 'pipe', 'ignore']
  });
  const pending = new Map();
  let seq = 0, closed = false;
  let closeResolve;
  const exited = new Promise(resolve => { closeResolve = resolve; });

  function fail() {
    if (closed) return;
    closed = true;
    for (const request of pending.values()) {
      clearTimeout(request.timer);
      request.reject(Error('App-server disconnected'));
    }
    pending.clear();
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }

  function write(message) {
    if (closed || !child.stdin.writable) throw Error('App-server disconnected');
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  }

  function request(method, params, accept) {
    return new Promise((resolve, reject) => {
      if (closed) return reject(Error('App-server disconnected'));
      const id = ++seq;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(Error('App-server request timed out'));
      }, requestMs);
      pending.set(id, { resolve, reject, timer, accept });
      try { write({ id, method, ...(params === undefined ? {} : { params }) }); }
      catch { fail(); }
    });
  }

  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  let bytes = 0;
  child.stdout.on('data', chunk => {
    bytes += chunk.length;
    if (bytes > 8_000_000) fail();
  });
  lines.on('line', line => {
    if (closed) return;
    try {
      const msg = JSON.parse(line);
      if (typeof msg.method === 'string') {
        if (Object.hasOwn(msg, 'id')) {
          write({ id: msg.id, error: { code: -32601, message: 'Server requests are disabled' } });
        } else {
          onEvent(msg.method, msg.params);
        }
        return;
      }
      const operation = pending.get(msg.id);
      if (!operation) return;
      pending.delete(msg.id);
      clearTimeout(operation.timer);
      if (msg.error) operation.reject(Object.assign(Error('App-server rejected request'), { rejected: true }));
      else {
        try {
          operation.accept?.(msg.result);
          operation.resolve(msg.result);
        } catch (error) { operation.reject(error); }
      }
    } catch { fail(); }
  });
  child.on('error', fail);
  child.stdin.on('error', fail);
  child.stdout.on('error', fail);
  child.on('close', () => { fail(); closeResolve(); });
  onChild?.(child);
  async function initialize() {
    await request('initialize', { clientInfo: { name: 'qq-bot-bridge', version: '1.2.0-rc.6' },
      capabilities: { experimentalApi: false } });
    write({ method: 'initialized' });
  }
  async function close() {
    fail();
    await exited;
  }
  return { request, initialize, close, exited };
}

export async function appServerTurn(options) {
  let threadId, turnId, terminal, steerPending = false, starting = false;
  let completed, rejectTurn, usage = null, outputSize = 0;
  const items = new Map();
  const commentaryItems = new Set();
  const completedCommentary = new Set();
  const early = [];
  const finished = new Promise((resolve, reject) => { completed = resolve; rejectTurn = reject; });
  void finished.catch(() => {});
  const session = openAppServer({ ...options, onEvent });
  const stop = () => { void session.close(); };
  const lifetime = setTimeout(stop, options.timeoutMs);
  options.signal?.addEventListener('abort', stop, { once: true });
  if (options.signal?.aborted) stop();
  void session.exited.then(() => rejectTurn(Error('App-server ended before turn completion')));

  function onEvent(method, params) {
    if (!params || params.threadId !== threadId || terminal) return;
    if (!turnId) {
      if (starting && early.length < 1024) early.push([method, params]);
      return;
    }
    if ((params.turnId ?? params.turn?.id) !== turnId) return;
    if (method === 'item/started' && params.item?.type === 'agentMessage' &&
        params.item.phase === 'commentary' && identifier(params.item.id)) {
      commentaryItems.add(params.item.id);
    } else if (method === 'item/agentMessage/delta' && identifier(params.itemId) && typeof params.delta === 'string') {
      outputSize += params.delta.length;
      if (outputSize > 200000) { void session.close(); return; }
      if (commentaryItems.has(params.itemId)) return;
      if (options.finalOnly) return;
      items.set(params.itemId, (items.get(params.itemId) || '') + params.delta);
      options.onDelta?.(params.delta);
    } else if (method === 'item/completed' && params.item?.type === 'agentMessage' &&
      identifier(params.item.id) && typeof params.item.text === 'string') {
      if (params.item.phase === 'commentary' || commentaryItems.has(params.item.id)) {
        if (completedCommentary.has(params.item.id)) return;
        completedCommentary.add(params.item.id);
        commentaryItems.add(params.item.id);
        items.delete(params.item.id);
        options.onCommentary?.(params.item.text.slice(0, 1000));
      } else if (!options.finalOnly || params.item.phase === 'final_answer') {
        items.set(params.item.id, params.item.text.slice(0, 12000));
      }
    } else if (method === 'thread/tokenUsage/updated') {
      const last = params.tokenUsage?.last;
      usage = tokenUsage({ input_tokens: last?.inputTokens, cached_input_tokens: last?.cachedInputTokens,
        output_tokens: last?.outputTokens }) || usage;
    } else if (method === 'turn/completed') {
      terminal = true;
      if (params.turn.status !== 'completed') rejectTurn(Error('Codex turn failed or was interrupted'));
      else completed({ thread: threadId, out: [...items.values()].join('\n').slice(0, 12000), usage });
    }
  }

  async function steer(text) {
    if (terminal || !turnId || steerPending) throw Error('Turn unavailable for steer');
    steerPending = true;
    try {
      const result = await session.request('turn/steer', { threadId, expectedTurnId: turnId, input: textInput(text) });
      if (result?.turnId !== turnId) throw Error('Steer acknowledgement did not match the turn');
      return turnId;
    } finally { steerPending = false; }
  }

  try {
    await session.initialize();
    const common = { cwd: options.cwd, approvalPolicy: 'never', sandbox: 'read-only',
      ...(options.route ? { model: options.route.model } : {}) };
    const thread = await session.request(options.resumeId ? 'thread/resume' : 'thread/start',
      { ...common, ...(options.resumeId ? { threadId: options.resumeId } : {}) });
    threadId = thread?.thread?.id;
    if (!identifier(threadId) || (options.resumeId && threadId !== options.resumeId)) throw Error('Thread identity mismatch');
    starting = true;
    await session.request('turn/start', { threadId, input: options.input ?? textInput(options.prompt), approvalPolicy: 'never',
      sandboxPolicy: { type: 'readOnly', networkAccess: false },
      ...(options.route ? { effort: options.route.effort } : {}) }, result => {
      turnId = result?.turn?.id;
      if (!identifier(turnId)) throw Error('Turn identity missing');
      options.onReady?.({ threadId, turnId, steer });
      for (const [method, params] of early) onEvent(method, params);
      early.length = 0;
    });
    return await finished;
  } finally {
    terminal = true;
    clearTimeout(lifetime);
    options.signal?.removeEventListener('abort', stop);
    await session.close();
  }
}
