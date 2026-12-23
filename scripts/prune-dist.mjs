import { readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// tsc 不删旧产物：源文件删掉或改名以后，dist 里的旧模块一直留着，会原样打进发行包。返回删掉的文件名。
export async function pruneDist(root) {
  const sources = new Set((await readdir(path.join(root, 'src'))).filter(name => name.endsWith('.ts')).map(name => name.slice(0, -3)));
  const stale = (await readdir(path.join(root, 'dist'))).filter(name => /\.js(\.map)?$/.test(name) && !sources.has(name.replace(/\.js(\.map)?$/, '')));
  for (const name of stale) await rm(path.join(root, 'dist', name));
  return stale;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const stale = await pruneDist(fileURLToPath(new URL('..', import.meta.url)));
  if (stale.length) console.log(`已删除源文件不在了的旧产物：${stale.join('、')}`);
}
