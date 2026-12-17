import { readFile } from 'node:fs/promises';

const [action, first, second, ...textParts] = process.argv.slice(2);
const port = Number(process.env.DOT_BRIDGE_PORT || 17890);
const tokenFile = process.env.DOT_TOKEN_FILE;
const token = (process.env.DOT_TOKEN || (tokenFile ? await readFile(tokenFile, 'utf8').catch(() => '') : '')).trim();
const base = 'http://127.0.0.1:' + port + '/api/dot/jobs';
const id = /^[a-f0-9-]{36}$/i;
const alias = /^[a-zA-Z0-9_-]{1,64}$/;

async function request() {
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !/^[a-fA-F0-9]{64}$/.test(token)) throw Error('configuration');
  const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
  if (action === 'submit' && alias.test(first) && alias.test(second) && textParts.length === 0) {
    const parts = [];
    let size = 0;
    for await (const chunk of process.stdin) {
      size += chunk.length;
      if (size > 24000) throw Error('task exceeds limit');
      parts.push(chunk);
    }
    const text = Buffer.concat(parts).toString('utf8').trim();
    if (!text) throw Error('provide task text on stdin');
    return fetch(base, { method: 'POST', headers, body: JSON.stringify({ workspace: first, topic: second, text }),
      redirect: 'error', signal: AbortSignal.timeout(10_000) });
  }
  if (['status', 'cancel'].includes(action) && id.test(first) && !second) {
    return fetch(base + '/' + first, { method: action === 'cancel' ? 'DELETE' : 'GET', headers,
      redirect: 'error', signal: AbortSignal.timeout(10_000) });
  }
  throw Error('arguments');
}

try {
  const response = await request();
  const result = await response.json().catch(() => ({}));
  console.log(JSON.stringify({ httpStatus: response.status, ...result }, null, 2));
  if (!response.ok) process.exitCode = 1;
} catch {
  console.error('用法 · submit <工作区> <话题>（正文从标准输入读取）｜status <任务ID>｜cancel <任务ID>。请检查本机端口及令牌。');
  process.exitCode = 1;
}
