// Strip protocol tags incrementally so partial attachment declarations never appear in a live bubble.
export function liveTextFilter() {
  let incomplete = '', hidden = '';
  return value => {
    let input = incomplete + value, result = '';
    incomplete = '';
    while (input) {
      if (hidden) {
        const closing = '</' + hidden + '>';
        const index = input.toLowerCase().indexOf(closing);
        if (index < 0) { incomplete = input.slice(-(closing.length - 1)); break; }
        input = input.slice(index + closing.length);
        hidden = '';
        continue;
      }
      const index = input.indexOf('<');
      if (index < 0) { result += input; break; }
      result += input.slice(0, index);
      input = input.slice(index);
      const end = input.indexOf('>');
      if (end < 0) {
        if (input.length < 20) incomplete = input;
        else result += input;
        break;
      }
      const tag = input.slice(1, end).toLowerCase();
      if (/^qq(?:file|img|image|media)$/.test(tag)) hidden = tag;
      else result += input.slice(0, end + 1);
      input = input.slice(end + 1);
    }
    return result;
  };
}

export function pacedQQ({ send, interval = 850, chunkSize = 420, cap = 1700 }) {
  const filter = liveTextFilter();
  let pending = '', delivered = '', index = 0, timer = null, working = null, closing = false, rotating = false;
  let windowStart = 0;
  function schedule() {
    if (timer || working || closing || rotating || !send || !pending) return;
    timer = setTimeout(() => { timer = null; pump(); }, interval);
  }
  function safeSlice(text, size) {
    const part = text.slice(0, size);
    return /[\uD800-\uDBFF]$/.test(part) ? part.slice(0, -1) : part;
  }
  async function transmit(chunk, final) {
    try { return Boolean(send && await send(++index, chunk, final)); } catch { return false; }
  }
  function pump() {
    const chunk = safeSlice(pending, chunkSize);
    if (!chunk) return;
    pending = pending.slice(chunk.length);
    working = transmit(chunk, false).then(ok => {
      if (ok) delivered += chunk;
      else { pending = chunk + pending; send = null; }
    }).finally(() => { working = null; schedule(); });
  }
  async function drainProgress() {
    await working;
    while (send && pending) {
      pump();
      await working;
    }
  }
  return {
    push(delta) {
      if (closing) return;
      const part = filter(delta);
      // In-flight text is bounded by one chunk in addition to pending text.
      const remaining = cap - (delivered.length - windowStart) - pending.length - (working ? chunkSize : 0);
      if (remaining > 0) pending += safeSlice(part, remaining);
      schedule();
    },
    async rotate(open, drain = false) {
      if (closing || rotating) return false;
      rotating = true;
      clearTimeout(timer);
      timer = null;
      if (drain) await drainProgress();
      else await working;
      if (send) await transmit('', true);
      send = await open().catch(() => null);
      index = 0;
      windowStart = delivered.length;
      rotating = false;
      schedule();
      return Boolean(send);
    },
    async finishProgress() {
      closing = true;
      clearTimeout(timer);
      await drainProgress();
      await transmit('', true);
    },
    async abort(status) {
      closing = true;
      clearTimeout(timer);
      await working;
      return transmit(status ? '\n\n' + status : '', true);
    },
    async finish(text) {
      closing = true;
      clearTimeout(timer);
      await working;
      const consistent = text.startsWith(delivered);
      const rest = consistent ? text.slice(delivered.length) : '';
      // Long replies continue in regular messages rather than overflowing the stream.
      const final = send && consistent && rest.length <= chunkSize && text.length - windowStart <= cap ? rest : '';
      const closed = await transmit(final, true);
      return consistent ? rest.slice(closed ? final.length : 0) : text;
    }
  };
}
