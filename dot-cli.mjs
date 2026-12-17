import { open, readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { alias, secretOk } from './public-access.mjs';

const help = [
  'submit <workspace> <topic> (read task text from stdin)',
  'status | cancel | usage <job-id>',
  'status | usage --id <job-id> --port <candidate-port>',
  'dispatch --port <candidate-port> --project <workspace> --request-id <id> [--topic <alias>] --message-file <file>',
  'Set DOT_TOKEN or DOT_TOKEN_FILE. The candidate port can also be set with DOT_BRIDGE_PORT.',
].join('\n');
const id = /^[a-f0-9-]{36}$/i;
const [action, ...args] = process.argv.slice(2);

async function readText(stream) {
  const parts = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > 24000) throw Error('task exceeds byte limit');
    parts.push(chunk);
  }
  const text = Buffer.concat(parts).toString('utf8').trim();
  if (!text || text.length > 8000) throw Error('task must contain 1–8000 characters');
  return text;
}

async function options() {
  if (action === 'dispatch') {
    const { values } = parseArgs({ args, options: {
      port: { type: 'string' }, project: { type: 'string' }, topic: { type: 'string' },
      'request-id': { type: 'string' }, 'message-file': { type: 'string' },
    } });
    const requestId = values['request-id'];
    const topic = values.topic ?? requestId;
    if (!alias(values.project) || !alias(topic) || !alias(requestId) || !values['message-file']) {
      throw Error('dispatch requires a project, request ID and message file');
    }
    if (!values.port && !process.env.DOT_BRIDGE_PORT) throw Error('set the candidate port explicitly');
    return { port: values.port, method: 'POST', suffix: '', workspace: values.project, topic, requestId, file: values['message-file'] };
  }
  if (action === 'submit' && args.length === 2 && args.every(alias)) {
    return { method: 'POST', suffix: '', workspace: args[0], topic: args[1] };
  }
  if (['status', 'usage', 'cancel'].includes(action)) {
    const flags = action !== 'cancel' && args[0]?.startsWith('--');
    const values = flags ? parseArgs({ args, options: { port: { type: 'string' }, id: { type: 'string' } } }).values
      : { id: args.length === 1 ? args[0] : undefined };
    if (!id.test(values.id ?? '')) throw Error('invalid job ID');
    if (flags && !values.port && !process.env.DOT_BRIDGE_PORT) throw Error('set the candidate port explicitly');
    return { port: values.port, method: action === 'cancel' ? 'DELETE' : 'GET', suffix: '/' + values.id };
  }
  throw Error('invalid command');
}

async function request() {
  const { port: explicitPort, method, suffix, workspace, topic, requestId, file } = await options();
  const port = Number(explicitPort ?? process.env.DOT_BRIDGE_PORT ?? 17890);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('invalid port');
  const tokenFile = process.env.DOT_TOKEN_FILE;
  const token = (process.env.DOT_TOKEN || (tokenFile ? await readFile(tokenFile, 'utf8').catch(() => '') : '')).trim();
  if (!secretOk(token)) throw Error('configure the candidate Dot token');
  const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
  let body;
  if (method === 'POST') {
    let text;
    if (file) {
      const handle = await open(file, 'r').catch(() => { throw Error('message file unavailable'); });
      try {
        if (!(await handle.stat()).isFile()) throw Error('a regular message file is required');
        text = await readText(handle.createReadStream({ autoClose: false }));
      } finally { await handle.close(); }
    } else text = await readText(process.stdin);
    body = JSON.stringify({ workspace, topic, text, requestId });
  }
  try {
    return await fetch('http://127.0.0.1:' + port + '/api/dot/jobs' + suffix, { method, headers, body,
      redirect: 'error', signal: AbortSignal.timeout(10_000) });
  } catch { throw Error(method === 'GET' ? 'bridge connection failed' : 'write outcome unknown'); }
}

try {
  if (!action || ['--help', 'help'].includes(action)) console.log(help);
  else {
    const response = await request();
    let result = await response.json().catch(() => ({}));
    if (response.ok && action === 'usage') {
      result = { id: result.id, state: result.state, usage: result.usage ?? null,
        usageStatus: result.usage ? 'available' : result.state === 'running' ? 'pending' : 'unavailable' };
    }
    console.log(JSON.stringify({ httpStatus: response.status, ...result }, null, 2));
    if (!response.ok) process.exitCode = 1;
  }
} catch (error) {
  console.error(error instanceof TypeError ? help : error.message + '\n' + help);
  process.exitCode = 1;
}
