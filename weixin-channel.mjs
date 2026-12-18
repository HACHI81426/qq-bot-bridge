import { createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

const API = 'https://ilinkai.weixin.qq.com';
const CDN = 'https://novac2c.cdn.weixin.qq.com';
const APP = { 'iLink-App-Id': 'bot', 'iLink-App-ClientVersion': '196608' };
const nonempty = value => typeof value === 'string' && value.length > 0;
const identity = value => nonempty(value) && /^[a-z0-9_.@:-]{1,256}$/i.test(value);

function origin(raw) {
  const url = new URL(raw);
  if (!/^https:\/\/ilinkai(?:-[a-z0-9-]+)?\.weixin\.qq\.com$/.test(url.origin) ||
      url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw Error('Unexpected iLink API origin');
  }
  return url.origin;
}

export function validateBinding(binding) {
  if (!identity(binding?.bot) || !identity(binding.owner) ||
      !nonempty(binding.token) || binding.token.length > 4096 ||
      !/^[\x21-\x7e]+$/.test(binding.token) || !Number.isSafeInteger(binding.since)) {
    throw Error('Invalid WeChat binding');
  }
  return { ...binding, base: origin(binding.base) };
}

async function bodyBytes(response, limit) {
  if (!response.ok || !response.body || Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel();
    throw Error('iLink HTTP response rejected');
  }
  const reader = response.body.getReader();
  const parts = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(parts, size);
      size += value.byteLength;
      if (size > limit) throw Error('iLink response too large');
      parts.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

function transport(request, signal) {
  return async (url, { fields, token, ms = 12_000 } = {}) => {
    const headers = { ...APP };
    if (fields) {
      headers['Content-Type'] = 'application/json';
      headers.AuthorizationType = 'ilink_bot_token';
      headers['X-WECHAT-UIN'] = Buffer.from(String(randomBytes(4).readUInt32BE())).toString('base64');
    }
    if (token) headers.Authorization = 'Bearer ' + token;
    const timeout = AbortSignal.timeout(ms);
    const response = await request(url, { headers, redirect: 'error',
      method: fields ? 'POST' : 'GET', body: fields ? JSON.stringify(fields) : undefined,
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
    const data = JSON.parse(await bodyBytes(response, 4 * 1024 * 1024));
    if (!data || typeof data !== 'object' || Array.isArray(data) ||
        (data.ret ?? 0) !== 0 || (data.errcode ?? 0) !== 0) {
      throw Object.assign(Error('iLink rejected the request'), { expired: data?.ret === -14 || data?.errcode === -14 });
    }
    return data;
  };
}

export async function bindWeixin({ showQr, readPin, request = fetch, signal, delay = 500 }) {
  const deadline = Date.now() + 5 * 60_000;
  const cancel = AbortSignal.timeout(5 * 60_000);
  signal = signal ? AbortSignal.any([signal, cancel]) : cancel;
  const call = transport(request, signal);
  for (let attempt = 0; attempt < 3 && Date.now() < deadline; attempt++) {
    const qr = await call(API + '/ilink/bot/get_bot_qrcode?bot_type=3', { fields: { local_token_list: [] } });
    if (!nonempty(qr.qrcode) || qr.qrcode.length > 8192 ||
        !nonempty(qr.qrcode_img_content) || qr.qrcode_img_content.length > 2000) throw Error('Invalid binding QR');
    await showQr(qr.qrcode_img_content);
    let base = API;
    let pin = '';
    while (Date.now() < deadline) {
      const query = new URLSearchParams({ qrcode: qr.qrcode });
      if (pin) query.set('verify_code', pin);
      const result = await call(base + '/ilink/bot/get_qrcode_status?' + query, { ms: 35_000 }).catch(error => {
        if (signal.aborted) throw error;
        return { status: 'wait' };
      });
      const status = result.status;
      if (status === 'confirmed') {
        return validateBinding({ bot: result.ilink_bot_id, owner: result.ilink_user_id,
          token: result.bot_token, base: result.baseurl, since: Date.now() - 2000 });
      }
      if (status === 'expired' || status === 'verify_code_blocked') break;
      if (status === 'binded_redirect') throw Error('This bot already has a binding');
      if (status === 'scaned_but_redirect') base = origin('https://' + result.redirect_host);
      else if (status === 'scaned') pin = '';
      else if (typeof status === 'string' && status.includes('need_verifycode')) {
        pin = await readPin?.(signal);
        if (!/^\d{1,12}$/.test(pin || '')) throw Error('WeChat PIN required');
      } else if (status !== 'wait') throw Error('Unknown iLink bind status');
      await sleep(delay, undefined, { signal });
    }
  }
  throw Error('WeChat binding timed out or QR refresh limit reached');
}

function incoming(message, binding) {
  if (message?.message_type !== 1 || message.from_user_id !== binding.owner ||
      (message.to_user_id && message.to_user_id !== binding.bot) || message.group_id ||
      message.delete_time_ms || !nonempty(message.context_token) || message.context_token.length > 8192 ||
      !Number.isSafeInteger(message.create_time_ms) || message.create_time_ms < binding.since ||
      message.create_time_ms > Date.now() + 60_000 || !Array.isArray(message.item_list)) return;
  const id = message.message_id ?? message.seq;
  if (!(Number.isSafeInteger(id) || identity(id))) return;
  const items = message.item_list.slice(0, 16);
  const text = items.filter(item => item?.type === 1 && typeof item.text_item?.text === 'string')
    .map(item => item.text_item.text).join('\n').trim();
  const media = items.filter(item => item?.type === 2 || item?.type === 4).slice(0, 2);
  if ((!text && !media.length) || text.length > 16_000) return;
  return { id: String(id), text, media, context: message.context_token };
}

const MEDIA_LIMIT = 4 * 1024 * 1024;
export async function receiveMedia(item, request = fetch) {
  const image = item.type === 2;
  const payload = image ? item.image_item : item.file_item;
  if (!image && !/\.txt$/i.test(payload?.file_name || '')) throw Error('Only text files are supported');
  const media = payload?.media;
  const url = new URL(media?.full_url || '/c2c/download', CDN);
  if (url.origin !== CDN || url.username || url.password || url.hash || url.pathname !== '/c2c/download') {
    throw Error('Unexpected iLink media URL');
  }
  if (!media?.full_url) {
    if (!nonempty(media?.encrypt_query_param)) throw Error('Missing media reference');
    url.searchParams.set('encrypted_query_param', media.encrypt_query_param);
  }
  const bytes = await bodyBytes(await request(url.href, { redirect: 'error', signal: AbortSignal.timeout(20_000) }), MEDIA_LIMIT + 16);
  let key;
  if (image && /^[0-9a-f]{32}$/i.test(payload.aeskey || '')) key = Buffer.from(payload.aeskey, 'hex');
  else if (nonempty(media.aes_key)) {
    key = Buffer.from(media.aes_key, 'base64');
    if (key.length === 32 && /^[0-9a-f]{32}$/i.test(key.toString('ascii'))) key = Buffer.from(key.toString('ascii'), 'hex');
    if (key.length !== 16) throw Error('Invalid iLink media key');
  } else if (!image) throw Error('Missing iLink media key');
  let data = bytes;
  if (key) {
    const decipher = createDecipheriv('aes-128-ecb', key, null);
    data = Buffer.concat([decipher.update(bytes), decipher.final()]);
  }
  if (data.length > MEDIA_LIMIT) throw Error('Attachment too large');
  if (!image) {
    if (data.length > 32_768) throw Error('Text attachment too large');
    const text = new TextDecoder('utf-8', { fatal: true }).decode(data);
    if (/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(text)) throw Error('Invalid text attachment');
    return { text };
  }
  if (data.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return { data, extension: 'png' };
  if (data.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))) return { data, extension: 'jpg' };
  throw Error('Unsupported image format');
}

export async function pollWeixin({ binding, state, save, run, request = fetch, signal, log = () => {}, delay = 400 }) {
  binding = validateBinding(binding);
  const call = (operation, fields, ms, stop = false) => transport(request, stop ? undefined : signal)(
    binding.base + '/ilink/bot/' + operation, { fields: { ...fields,
      base_info: { channel_version: '3.0.0/QQBridge-1.2.0-rc.6', bot_agent: 'QQBridge/1.2.0-rc.6' } },
    token: binding.token, ms });
  const seen = new Set(state.seen);
  let failures = 0;
  await call('msg/notifystart', {}, 5000).catch(() => log('WeChat start notification unavailable'));
  try {
    while (!signal?.aborted) {
      let updates;
      try {
        updates = await call('getupdates', { get_updates_buf: state.cursor }, 45_000);
        failures = 0;
      } catch (error) {
        if (signal?.aborted) break;
        if (error.expired) throw Error('WeChat binding expired');
        if (error.name === 'TimeoutError') continue;
        if (++failures === 1) log('WeChat polling interrupted');
        await sleep(Math.min(30_000, 2000 * failures), undefined, { signal }).catch(() => {});
        continue;
      }
      for (const message of Array.isArray(updates.msgs) ? updates.msgs : []) {
        if (signal?.aborted) break;
        const input = incoming(message, binding);
        if (!input || seen.has(input.id)) continue;
        seen.add(input.id);
        if (seen.size > 2048) seen.delete(seen.values().next().value);
        state.seen = [...seen];
        // Record acceptance before executing so a reconnect cannot run the same turn again.
        save(state);
        let text;
        try {
          const result = await run(input, state.thread);
          state.thread = result.thread;
          text = result.text || '没有可发送的正文。';
        } catch {
          text = '本轮处理失败，请重新发送。';
        }
        save(state);
        if (signal?.aborted) break;
        const points = Array.from(text.slice(0, 12_000));
        try {
          for (let offset = 0; offset < points.length; offset += 1200) {
            await call('sendmessage', { msg: {
              from_user_id: '', to_user_id: binding.owner, client_id: randomUUID().replaceAll('-', ''),
              message_type: 2, message_state: 2, context_token: input.context,
              item_list: [{ type: 1, text_item: { text: points.slice(offset, offset + 1200).join('') } }],
            } });
          }
        } catch { if (!signal?.aborted) log('WeChat reply failed'); }
      }
      if (signal?.aborted) break;
      if (nonempty(updates.get_updates_buf) && updates.get_updates_buf !== state.cursor) {
        state.cursor = updates.get_updates_buf;
        save(state);
      }
      await sleep(delay, undefined, { signal }).catch(() => {});
    }
  } finally {
    await call('msg/notifystop', {}, 3000, true).catch(() => {});
  }
}
