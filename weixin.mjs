import { createHash, randomUUID } from 'node:crypto';
import { closeSync, existsSync, lstatSync, openSync, readFileSync, renameSync,
  unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import qrcode from './vendor/qrcode.cjs';
import { appServerTurn } from './app-server.mjs';
import { validWeixinAccount, weixinDisplayName, managedDir } from './public-access.mjs';
import { bindWeixin, pollWeixin, receiveMedia, validateBinding } from './weixin-channel.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));

function readJson(file) {
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 512_000) throw Error('Unsafe WeChat state file');
  return JSON.parse(readFileSync(file, 'utf8'));
}

function saveJson(file, value) {
  const temporary = file + '.' + randomUUID();
  writeFileSync(temporary, JSON.stringify(value), { flag: 'wx', mode: 0o600 });
  try { renameSync(temporary, file); }
  finally { if (existsSync(temporary)) unlinkSync(temporary); }
}

export async function weixinCommand({ base = root, action, account, name, showQr, readPin,
  request = fetch, signal, delay, launch, executable = process.env.CODEX_CLI_PATH || 'codex', log = console.log }) {
  if (!validWeixinAccount(account) || !['bind', 'run'].includes(action)) throw Error('Invalid WeChat command');
  const label = weixinDisplayName(name);
  if (action === 'bind' && !label) throw Error('A WeChat display name is required');
  const dir = managedDir(base, 'data', 'weixin', account);
  const bindingFile = path.join(dir, 'binding.json');
  if (action === 'run' && !existsSync(bindingFile)) throw Error('Bind this account first');
  const lock = path.join(dir, 'active.lock');
  const fd = openSync(lock, 'wx', 0o600);
  try {
    if (action === 'bind') {
      if (existsSync(bindingFile)) throw Error('This local alias already has a binding');
      let image;
      try {
        const binding = await bindWeixin({ request, signal, delay, readPin, showQr: async content => {
          if (image) unlinkSync(image);
          const qr = qrcode(0, 'M');
          qr.addData(content);
          qr.make();
          image = path.join(dir, 'scan-' + randomUUID() + '.svg');
          writeFileSync(image, qr.createSvgTag(6, 24), { flag: 'wx', mode: 0o600 });
          await showQr(image);
        } });
        saveJson(path.join(dir, 'profile.json'), { name: label });
        saveJson(bindingFile, binding);
        log('WeChat binding and owner authorization saved.');
      } finally { if (image && existsSync(image)) unlinkSync(image); }
      return;
    }
    const binding = validateBinding(readJson(bindingFile));
    const fingerprint = createHash('sha256').update(JSON.stringify([binding.bot, binding.owner])).digest('hex');
    const workspace = managedDir(base, 'public-workspaces', 'weixin', account, fingerprint);
    const home = managedDir(base, 'public-codex', 'weixin', account);
    const stateFile = path.join(dir, 'poll-' + fingerprint + '.json');
    const state = existsSync(stateFile) ? readJson(stateFile) : { cursor: '', seen: [], thread: null };
    await pollWeixin({ binding, state, save: data => saveJson(stateFile, data), request, signal, log, delay,
      run: async (message, resumeId) => {
        const input = [{ type: 'text', text: message.text || '请处理随消息发送的附件。' }];
        const files = [];
        let skipped = 0;
        try {
          for (const item of message.media) {
            try {
              const attachment = await receiveMedia(item, request);
              if (attachment.extension) {
                const image = path.join(workspace, randomUUID() + '.' + attachment.extension);
                writeFileSync(image, attachment.data, { flag: 'wx', mode: 0o600 });
                files.push(image);
                input.push({ type: 'localImage', path: image });
              } else {
                input.push({ type: 'text', text: '用户上传的文本附件内容：\n' + attachment.text });
              }
            } catch { skipped++; }
          }
          const warning = skipped ? '部分附件无法处理。' : '';
          if (input.length === 1 && !message.text) return { thread: resumeId, text: warning };
          if (signal?.aborted) throw Error('WeChat adapter stopped');
          const result = await appServerTurn({ executable, cwd: workspace, home, launch, signal, input,
            resumeId, timeoutMs: 120_000, finalOnly: true });
          return { thread: result.thread, text: [result.out.trim(), warning].filter(Boolean).join('\n\n') };
        } finally { for (const file of files) unlinkSync(file); }
      },
    });
  } finally {
    closeSync(fd);
    unlinkSync(lock);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const [action, account, name, ...extra] = process.argv.slice(2);
  const controller = new AbortController();
  for (const event of ['SIGINT', 'SIGTERM']) process.once(event, () => controller.abort());
  if (!account || extra.length || (action === 'bind' ? !name : action !== 'run' || name !== undefined)) {
    console.error('Usage: node weixin.mjs bind <local-alias> "<display name>" | node weixin.mjs run <local-alias>');
    process.exitCode = 1;
  } else {
    await weixinCommand({ action, account, name, signal: controller.signal, showQr: file => console.log(file),
      readPin: async signal => {
        const terminal = createInterface({ input: process.stdin, output: process.stdout });
        try { return (await terminal.question('WeChat PIN: ', { signal })).trim(); }
        finally { terminal.close(); }
      },
    }).catch(error => {
      if (!controller.signal.aborted) {
        if (error.code === 'EEXIST') console.error('WeChat alias is already in use. Check active.lock if it was stopped forcibly.');
        else console.error('WeChat command failed. Check the alias, local binding, and network.');
        process.exitCode = 1;
      }
    });
  }
}
