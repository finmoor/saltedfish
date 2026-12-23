import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { testDirectory } from './helpers.js';

const { pruneDist } = await import(new URL('../scripts/prune-dist.mjs', import.meta.url).href);

test('构建清掉源文件已删除的旧模块，其余产物不动', async () => {
  const { directory, cleanup } = await testDirectory();
  try {
    await mkdir(path.join(directory, 'src')); await mkdir(path.join(directory, 'dist', 'extension'), { recursive: true });
    for (const name of ['src/cli.ts', 'dist/cli.js', 'dist/cli.js.map', 'dist/removed.js', 'dist/removed.js.map', 'dist/notes.txt', 'dist/extension/removed.js']) await writeFile(path.join(directory, name), '');
    assert.deepEqual((await pruneDist(directory)).sort(), ['removed.js', 'removed.js.map']);
    assert.deepEqual((await readdir(path.join(directory, 'dist'))).sort(), ['cli.js', 'cli.js.map', 'extension', 'notes.txt']);
    assert.deepEqual(await readdir(path.join(directory, 'dist', 'extension')), ['removed.js']);
    assert.deepEqual(await pruneDist(directory), []);
  } finally { await cleanup(); }
});
