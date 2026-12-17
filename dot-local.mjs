import { createHash, randomUUID } from 'node:crypto';
import { alias, authenticated, secretOk } from './public-access.mjs';

function reply(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

async function json(req) {
  if (req.headers['content-type'] !== 'application/json') throw Error('Expected JSON');
  const parts = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 32_768) throw Error('Too large');
    parts.push(chunk);
  }
  return JSON.parse(Buffer.concat(parts));
}

export function createDotLocal({ enabled, keys, workspaces, timeoutMs = 120_000, run }) {
  if (!enabled) return async (req, res) => reply(res, 404, {});
  if (!Object.keys(keys).length || !Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 900_000) throw Error('Dot config');
  const tokens = new Set();
  for (const [actor, entry] of Object.entries(keys)) {
    if (!alias(actor) || !secretOk(entry?.token) || tokens.has(entry.token.toLowerCase()) ||
        !Array.isArray(entry.workspaces) || !entry.workspaces.length ||
        entry.workspaces.some(name => !alias(name) || !Object.hasOwn(workspaces, name))) throw Error('Dot principal');
    tokens.add(entry.token.toLowerCase());
  }
  const jobs = new Map(), locked = new Set(), sessions = new Map(), requests = new Map();

  return async (req, res, pathname) => {
    const owner = Object.keys(keys).find(name => authenticated(req, keys[name].token));
    if (!owner) return reply(res, 403, {});
    if (req.method === 'POST' && pathname === '/api/dot/jobs') {
      let data;
      try { data = await json(req); } catch { if (!res.destroyed) reply(res, 400, {}); return; }
      if (!data || !alias(data.workspace) || !keys[owner].workspaces.includes(data.workspace) ||
          !alias(data.topic) || typeof data.text !== 'string' || !data.text.trim() || data.text.length > 8000) return reply(res, 400, {});
      if (data.requestId !== undefined && !alias(data.requestId)) return reply(res, 400, {});
      const requestKey = data.requestId === undefined ? null : JSON.stringify([owner, data.requestId]);
      const signature = requestKey && createHash('sha256')
        .update(JSON.stringify([data.workspace, data.topic, data.text])).digest('hex');
      const prior = requestKey && requests.get(requestKey);
      if (prior) {
        if (prior.signature !== signature) return reply(res, 409, { error: 'request_id_conflict' });
        return reply(res, 200, jobs.get(prior.id).job);
      }
      const key = JSON.stringify([owner, data.workspace, data.topic]);
      if (locked.has(key) || locked.size >= 2 || (!sessions.has(key) && sessions.size >= 256)) return reply(res, 409, { error: 'busy' });
      const id = randomUUID();
      const abort = new AbortController();
      const timer = setTimeout(() => abort.abort('timeout'), timeoutMs);
      const job = { id, state: 'running' };
      if (!sessions.has(key)) sessions.set(key, null);
      jobs.set(id, { job, owner, abort, requestKey });
      if (requestKey) requests.set(requestKey, { id, signature });
      locked.add(key);
      reply(res, 202, job);
      void (async () => {
        try {
          const result = await run({ text: data.text, owner, workspace: workspaces[data.workspace], thread: sessions.get(key), signal: abort.signal });
          if (!abort.signal.aborted) {
            if (result.thread) sessions.set(key, result.thread);
            job.reply = result.out;
            if (result.usage) job.usage = result.usage;
            job.state = 'succeeded';
          }
        } catch { if (!abort.signal.aborted) job.state = 'failed'; }
        finally {
          if (abort.signal.aborted) job.state = abort.signal.reason === 'timeout' ? 'timed_out' : 'cancelled';
          clearTimeout(timer);
          locked.delete(key);
          if (jobs.size > 128) {
            const finished = [...jobs].find(([, entry]) => entry.job.state !== 'running');
            if (finished) {
              const [finishedId, entry] = finished;
              jobs.delete(finishedId);
              if (entry.requestKey) requests.delete(entry.requestKey);
            }
          }
        }
      })();
      return;
    }
    const id = /^\/api\/dot\/jobs\/([a-f0-9-]{36})$/.exec(pathname)?.[1];
    const entry = jobs.get(id);
    if (!entry || entry.owner !== owner) return reply(res, 404, {});
    if (req.method === 'GET') return reply(res, 200, entry.job);
    if (req.method === 'DELETE') {
      if (entry.job.state === 'running' && !entry.abort.signal.aborted) entry.abort.abort('cancelled');
      return reply(res, 202, entry.job);
    }
    return reply(res, 405, {});
  };
}
