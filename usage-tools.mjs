import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

const count = value => Number.isSafeInteger(value) && value >= 0;
const threadId = value => typeof value === 'string' && /^[a-f0-9-]{36}$/i.test(value);

export function tokenUsage(value) {
  if (!value || !count(value.input_tokens) || !count(value.output_tokens)) return null;
  const cached = count(value.cached_input_tokens) && value.cached_input_tokens <= value.input_tokens ? value.cached_input_tokens : null;
  return { kind: 'observed_tokens', input: value.input_tokens, cachedInput: cached, output: value.output_tokens };
}

export function usageWarning(topic, threshold) {
  if (!Number.isSafeInteger(threshold) || threshold < 1 || topic?.latestUsage?.kind !== 'observed_tokens') return '';
  if (topic.latestUsage.input < threshold) {
    topic.inputWarning = false;
    return '';
  }
  if (topic.inputWarning) return '';
  topic.inputWarning = true;
  return '本轮实际输入 token 达到配置的提醒阈值。此数值属于模型用量，并非余额或账单。';
}

export function estimateCost(usage, prices) {
  const rates = [prices?.inputPerMillion, prices?.cachedInputPerMillion, prices?.outputPerMillion];
  if (usage?.kind !== 'observed_tokens' || usage.cachedInput === null ||
      typeof prices?.currency !== 'string' || !/^[A-Z]{3}$/.test(prices.currency) ||
      rates.some(rate => typeof rate !== 'number' || !Number.isFinite(rate) || rate < 0)) return null;
  const amount = ((usage.input - usage.cachedInput) * rates[0] + usage.cachedInput * rates[1] + usage.output * rates[2]) / 1e6;
  return Number.isFinite(amount) ? { kind: 'estimate', currency: prices.currency, amount } : null;
}

export function quotaSnapshot(payload) {
  const rate = payload?.result?.rateLimits || payload?.rateLimits;
  const windows = [rate?.primary, rate?.secondary].filter(x =>
    [300, 10080].includes(x?.windowDurationMins) && typeof x.usedPercent === 'number' &&
    x.usedPercent >= 0 && x.usedPercent <= 100).map(x => ({
    minutes: x.windowDurationMins, usedPercent: x.usedPercent, resetUnixSeconds: count(x.resetsAt) ? x.resetsAt : null
  }));
  return { kind: 'quota_snapshot', windows, status: windows.length ? 'available' : 'unavailable' };
}

export async function readUsage(file, expected) {
  if (!threadId(expected)) return null;
  let matched = false, latest = null;
  // Read only the operator-selected file. A matching session header must precede usage.
  const lines = createInterface({ input: createReadStream(file), crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      let event;
      try { event = JSON.parse(line); } catch { continue; }
      if (event.type === 'session_meta' || event.type === 'thread.started') {
        const id = event.payload?.id ?? event.thread_id;
        if (id !== expected) return null;
        matched = true;
      }
      if (!matched) continue;
      const payload = event.payload;
      if (event.type === 'turn.completed') latest = tokenUsage(event.usage) || latest;
      if (event.type === 'event_msg' && payload?.type === 'token_count') {
        latest = tokenUsage(payload.info?.last_token_usage) || latest;
      }
    }
  } catch { return null; }
  finally { lines.close(); }
  return latest;
}

export async function deepseekBalance(token, request = fetch) {
  if (!token || !/^[\x21-\x7e]{8,512}$/.test(token)) return { kind: 'account_balance', status: 'not_configured' };
  try {
    const response = await request('https://api.deepseek.com/user/balance', {
      redirect: 'error', signal: AbortSignal.timeout(10_000), headers: { Authorization: 'Bearer ' + token }
    });
    if (!response.ok) return { kind: 'account_balance', status: 'http_error', httpStatus: response.status };
    const data = await response.json();
    const amount = value => typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value) ? value : null;
    const balances = Array.isArray(data.balance_infos) ? data.balance_infos.filter(item =>
      typeof item?.currency === 'string' && /^[A-Z]{3}$/.test(item.currency) && amount(item.total_balance) !== null)
      .map(item => ({ currency: item.currency, total: amount(item.total_balance), granted: amount(item.granted_balance),
        toppedUp: amount(item.topped_up_balance) })) : [];
    return { kind: 'account_balance', status: balances.length ? 'available' : 'unavailable',
      usable: typeof data.is_available === 'boolean' ? data.is_available : null, balances };
  } catch { return { kind: 'account_balance', status: 'unavailable' }; }
}

async function main([action, file, thread]) {
  if (action === 'balance') return deepseekBalance(process.env.DEEPSEEK_API_KEY);
  if (action === 'tokens' && file && thread) return await readUsage(file, thread) || { kind: 'observed_tokens', status: 'unavailable' };
  if (action === 'quota' && file) {
    try {
      const { readFile } = await import('node:fs/promises');
      return quotaSnapshot(JSON.parse(await readFile(file, 'utf8')));
    } catch { return { kind: 'quota_snapshot', status: 'unavailable' }; }
  }
  return { status: 'usage', commands: ['balance', 'tokens <jsonl> <thread-id>', 'quota <snapshot.json>'] };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  console.log(JSON.stringify(await main(process.argv.slice(2)), null, 2));
}
