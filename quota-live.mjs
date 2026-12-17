import { realpath } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { openAppServer } from './app-server.mjs';
import { quotaSnapshot } from './usage-tools.mjs';

export async function quotaViaAppServer(options) {
  const rpc = openAppServer(options);
  try {
    await rpc.initialize();
    return quotaSnapshot(await rpc.request('account/rateLimits/read'));
  } catch {
    return { kind: 'quota_snapshot', status: 'unavailable', windows: [] };
  } finally { await rpc.close(); }
}

if (process.argv[1] && import.meta.url === (await import('node:url')).pathToFileURL(process.argv[1]).href) {
  const [executable, home, ...rest] = process.argv.slice(2);
  try {
    if (rest.length || !executable || !home || !isAbsolute(executable) || !isAbsolute(home)) throw Error('arguments');
    const dedicatedHome = await realpath(home);
    const result = await quotaViaAppServer({ executable: await realpath(executable), home: dedicatedHome, cwd: dedicatedHome });
    console.log(JSON.stringify(result, null, 2));
    if (result.status !== 'available') process.exitCode = 1;
  } catch {
    console.error('用法 · node quota-live.mjs <Codex 原生可执行文件绝对路径> <已有专用 CODEX_HOME 绝对路径>');
    process.exitCode = 1;
  }
}
