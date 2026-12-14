/**
 * baseline.js 的провер. 
 *
 * 最要紧的一条: **损坏的Базовая линия不能被静默当成空Базовая линия**. 
 * 若静默处理, 用户换机后第一次Импорт会把所有差异判成конфликт却毫无提示. 
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BASELINE_VERSION,
  emptyBaseline,
  filesFromEntries,
  keyOf,
  loadBaseline,
  saveBaseline,
} from '../lib/baseline.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const PROJECT = join(HERE, '..');

async function tmpdir() {
  return mkdtemp(join(PROJECT, '.tmp-baseline-'));
}

test('keyOf 统一成正斜杠', () => {
  assert.equal(keyOf('skills', 'foo\\SKILL.md'), 'skills:foo/SKILL.md');
  assert.equal(keyOf('todo', 'daily/2026-10-13.todo.md'), 'todo:daily/2026-10-13.todo.md');
});

test('Файлыне существует → 正常返回空Базовая линия, 不是Ошибка', async () => {
  const dir = await tmpdir();
  try {
    const r = await loadBaseline(join(dir, 'nope.json'));
    assert.equal(r.ok, true);
    assert.equal(r.exists, false);
    assert.equal(r.corrupted, false);
    assert.deepEqual(r.data.files, {});
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('JSON 损坏 → ok=false 且 corrupted=true(绝不静默)', async () => {
  const dir = await tmpdir();
  try {
    const f = join(dir, 'state.json');
    await writeFile(f, '{ 这不是 JSON', 'utf8');
    const r = await loadBaseline(f);
    assert.equal(r.ok, false);
    assert.equal(r.corrupted, true);
    assert.equal(r.exists, true);
    assert.match(r.error, /Ошибка разбора JSON/);
    // 仍然给出一份可用的空Базовая линия, 方便调用方降级运行
    assert.deepEqual(r.data.files, {});
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('结构不对(缺 files)→ corrupted', async () => {
  const dir = await tmpdir();
  try {
    const f = join(dir, 'state.json');
    await writeFile(f, JSON.stringify({ version: 1 }), 'utf8');
    const r = await loadBaseline(f);
    assert.equal(r.corrupted, true);
    assert.match(r.error, /files/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('Версия高于本Плагины支持 → corrupted(不猜测未来格式)', async () => {
  const dir = await tmpdir();
  try {
    const f = join(dir, 'state.json');
    await writeFile(f, JSON.stringify({ version: 99, files: {} }), 'utf8');
    const r = await loadBaseline(f);
    assert.equal(r.corrupted, true);
    assert.match(r.error, /99/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('正常往返: запис后读回содержим一致', async () => {
  const dir = await tmpdir();
  try {
    const f = join(dir, 'state.json');
    const data = emptyBaseline('провер机');
    data.files['skills:a/SKILL.md'] = { sha256: 'deadbeef', size: 10, mtimeMs: 123 };
    data.lastSyncAt = 456;
    await saveBaseline(f, data);

    const r = await loadBaseline(f);
    assert.equal(r.ok, true);
    assert.equal(r.exists, true);
    assert.equal(r.corrupted, false);
    assert.equal(r.data.machine, 'провер机');
    assert.equal(r.data.lastSyncAt, 456);
    assert.deepEqual(r.data.files['skills:a/SKILL.md'], { sha256: 'deadbeef', size: 10, mtimeMs: 123 });
    assert.equal(r.data.version, BASELINE_VERSION);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('原子写: не удалось不留半截Файлы, успешн不留 tmp 残留', async () => {
  const dir = await tmpdir();
  try {
    const f = join(dir, 'nested', 'state.json');
    await saveBaseline(f, emptyBaseline());
    await saveBaseline(f, emptyBaseline('第二次')); // 覆盖已存在的Файлы
    const leftovers = (await readdir(join(dir, 'nested'))).filter((n) => n.includes('.tmp-'));
    assert.deepEqual(leftovers, [], `残留临时Файлы: ${leftovers.join(', ')}`);
    const r = await loadBaseline(f);
    assert.equal(r.data.machine, '第二次');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('saveBaseline 自动建父Папка', async () => {
  const dir = await tmpdir();
  try {
    const f = join(dir, 'a', 'b', 'c', 'state.json');
    await saveBaseline(f, emptyBaseline());
    const raw = await readFile(f, 'utf8');
    assert.match(raw, /"version": 1/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('filesFromEntries 按键归并', () => {
  const files = filesFromEntries([
    { moduleId: 'skills', relPath: 'a/SKILL.md', sha256: '11', size: 1, mtimeMs: 1 },
    { moduleId: 'todo', relPath: 'daily/2026-10-13.todo.md', sha256: '22', size: 2, mtimeMs: 2 },
  ]);
  assert.deepEqual(Object.keys(files).sort(), ['skills:a/SKILL.md', 'todo:daily/2026-10-13.todo.md']);
});

test('★ Базовая линия带 UTF-8 BOM 时必须照常读出来, 不能当成损坏(真机踩过)', async () => {
  // Windows 的记事本 / PowerShell 5.1 的 Set-Content -Encoding UTF8 会给Файлы加 BOM, 
  // 而 JSON.parse("\uFEFF{…}") 直接抛 → Базовая линия被误判 corrupted → 用户看到
  // 「首次Синхронизация将按无Базовая линия处理」, 所有差异变成конфликт. 
  const dir = await tmpdir();
  try {
    const f = join(dir, 'state.json');
    const data = emptyBaseline('demo-pc');
    data.files = filesFromEntries([{ moduleId: 'skills', relPath: 'a/SKILL.md', sha256: '11', size: 1, mtimeMs: 1 }]);
    await writeFile(f, `\uFEFF${JSON.stringify(data, null, 2)}`, 'utf8');

    const loaded = await loadBaseline(f);
    assert.equal(loaded.ok, true, `不该判не удалось: ${loaded.error ?? ''}`);
    assert.equal(loaded.corrupted, false, '带 BOM 不算损坏');
    assert.equal(loaded.exists, true);
    assert.deepEqual(Object.keys(loaded.data.files), ['skills:a/SKILL.md'], 'содержим要完整读出来');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('Базовая линия真损坏(不是 BOM)时仍然如实报 corrupted', async () => {
  const dir = await tmpdir();
  try {
    const f = join(dir, 'state.json');
    await writeFile(f, '\uFEFF{ 这不是 JSON', 'utf8');
    const loaded = await loadBaseline(f);
    assert.equal(loaded.corrupted, true, 'BOM 之外的真损坏必须报出来');
    assert.equal(loaded.ok, false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
