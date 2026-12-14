/**
 * scan.js 的провер. 
 *
 * 用 `mkdtemp` 造一棵**仿真 fixture 树**, 根Путь整体注入 —— 绝不碰真实用户数据. 
 * 仿真点: Скиллы在 `~/.dsh` 之外; Память与Задачи在同一棵树里交错; Диалоги是两层Папка. 
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { scan, summarize } from '../lib/scan.js';
import { makeFixture, withFixture as withFixtureRaw } from './fixture.js';

/** 在夹具上跑一次扫描: 让每个断言都拿到「扫完的Результат + roots」.  */
const withFixture = (fn) => withFixtureRaw(async ({ roots }) => fn(await scan(roots), roots));

test('Скиллы从 ~/.agents/skills 扫到, 且按СкиллыПапка计数', async () => {
  await withFixture((r) => {
    const s = r.modules.skills;
    assert.equal(s.count, 2, '两个СкиллыПапка');
    assert.equal(s.files, 3, 'SKILL.md ×2 + scripts/run.mjs, node_modules 被Пропустить');
    assert.ok(s.entries.every((e) => !e.relPath.includes('node_modules')));
  });
});

test('Память与Задачи被正确分开(同一棵树, 靠Файлы名切)', async () => {
  await withFixture((r) => {
    const mem = r.modules.memory;
    const todo = r.modules.todo;

    const memPaths = mem.entries.map((e) => e.relPath).sort();
    const todoPaths = todo.entries.map((e) => e.relPath).sort();

    assert.deepEqual(todoPaths, [
      'TODOS-life.md',
      'daily/2026-09-30.todo.md',
      'daily/2026-10-13.todo.md',
      'projects/0c4f6561d62a/TODOS.md',
    ]);
    assert.deepEqual(memPaths, [
      'MEMORY.md',
      'SUGGESTIONS.jsonl',
      'USER.md',
      'advisor/instructions/a.md',
      'daily/2026-10-13.md',
      'projects/0c4f6561d62a/KEY.md',
      'projects/0c4f6561d62a/MEMORY.md',
      'skills-state.json',
    ]);

    // 交集必须为空
    const overlap = memPaths.filter((p) => todoPaths.includes(p));
    assert.deepEqual(overlap, [], `Память与Задачи切重了: ${overlap.join(', ')}`);
  });
});

test('Задачи按条目数计, 并给出四轨分布', async () => {
  await withFixture((r) => {
    const t = r.modules.todo;
    assert.equal(t.count, 8, '4Файлы × 每个 2 шт.');
    assert.equal(t.countKind, 'entry');
    assert.deepEqual(t.tracks, { life: 2, project: 2, daily: 4 });
  });
});

test('Плагины与Конфиг分开计数', async () => {
  await withFixture((r) => {
    // `.npmrc` 不在里面: 它被Защита учётных данных的Проверка имени файла拦下了(机器локальнПуть + 可能藏令牌, 
    // 见下面的守卫用例). 夹具里那个Файлы仍然躺在磁盘上, 只是不进计划. 
    assert.deepEqual(
      r.modules.plugins.entries.map((e) => e.relPath).sort(),
      ['package.json', 'pnpm-lock.yaml'],
    );
    assert.deepEqual(
      r.modules.config.entries.map((e) => e.relPath).sort(),
      ['AGENTS.md', 'cordis.patch.yml', 'settings.yaml'],
    );
  });
});

test('Диалоги按会话Папка计(两层深度), 不是按Файлы', async () => {
  await withFixture((r) => {
    assert.equal(r.modules.sessions.count, 2, '两个会话Папка');
    assert.equal(r.modules.sessions.files, 2);
  });
});

test('每个条目都带 sha256 / size / mtimeMs, 哈希稳定可复现', async () => {
  await withFixture(async (r, roots) => {
    for (const mod of Object.values(r.modules)) {
      for (const e of mod.entries) {
        assert.match(e.sha256, /^[0-9a-f]{64}$/, `${e.relPath} 的哈希不合法`);
        assert.ok(Number.isInteger(e.size));
        assert.ok(Number.isInteger(e.mtimeMs));
      }
    }
    // 同一棵树扫两次, 哈希必须一致
    const again = await scan(roots);
    const a = r.modules.config.entries.map((e) => `${e.relPath}=${e.sha256}`).sort();
    const b = again.modules.config.entries.map((e) => `${e.relPath}=${e.sha256}`).sort();
    assert.deepEqual(a, b);
  });
});

test('扫描不产生警告(fixture 全部可读)', async () => {
  await withFixture((r) => assert.deepEqual(r.warnings, []));
});

// ───────────────────────── Защита учётных данных(承重) ─────────────────────────

/**
 * ★ 这条是「учётн永不进包」真正的落点. 
 *
 * 光有 guard.js 的单测不够: 守卫要**真的接在扫描链路上**才算数
 * (真机验收时就是在包里看到了 `profiles/desktop/.npmrc`, 才回头确认这道闸的). 
 * `.npmrc` 现在由**Проверка имени файла**无条件拦下(机器локальнПуть + 可能藏令牌), 
 * 所以содержим闸的覆盖改用别的Файлы名来钉 —— содержим闸必须独立生效, 
 * 不能因为「名字看着人畜无害」就放行带令牌的Файлы. 
 */
test('★ 带 _authToken 的Файлы被содержим闸剔除, 并如实记录причин(绝不静默Пропустить)', async () => {
  await withFixture(async (fx) => {
    const memDir = join(fx.roots.dshHome, 'memories');
    await mkdir(memDir, { recursive: true });
    await writeFile(
      join(memDir, 'notes.md'),
      '# 随手记\n//registry.npmjs.org/:_authToken=npm_AbCdEfGhIjKlMnOpQrStUvWx\n',
      'utf8',
    );
    const r = await scan(fx.roots);

    const paths = r.modules.memory.entries.map((e) => e.relPath);
    assert.ok(!paths.includes('notes.md'), '带令牌的Файлы绝不能进计划');
    assert.ok(paths.includes('MEMORY.md'), '同Модуль的其他Файлы不受影响');

    const hit = r.credentials.find((c) => c.relPath === 'notes.md');
    assert.ok(hit !== undefined, '被剔除的Файлы必须出现在 credentials 里');
    assert.equal(hit.moduleId, 'memory');
    assert.match(hit.reason, /Токен аутентификации npm/);
    assert.ok(!hit.reason.includes('npm_AbCdEfGhIjKlMnOpQrStUvWx'), 'причин里不许复述完整令牌');
    assert.match(hit.reason, /_authT…Wx/, '要给出打码片段(留头 6 尾 2), 用户才判得出是不是误报');
  });
});

test('★ .npmrc 一律不进包(机器локальнПуть + 可能藏令牌), 并如实记录причин', async () => {
  await withFixture(async (fx) => {
    await writeFile(join(fx.roots.dshHome, 'profiles', fx.roots.profile, '.npmrc'), 'store-dir=D:\\pnpm-store\n', 'utf8');
    const r = await scan(fx.roots);
    assert.ok(!r.modules.plugins.entries.map((e) => e.relPath).includes('.npmrc'), '.npmrc 不该进计划');
    const hit = r.credentials.find((c) => c.relPath === '.npmrc');
    assert.ok(hit !== undefined, '被剔除的Файлы必须出现在 credentials 里');
    assert.equal(hit.moduleId, 'plugins');
    assert.match(hit.reason, /Учётные данные/);
  });
});

test('某个根не существует时记 exists=false 而不是报错', async () => {
  const { root, roots } = await makeFixture();
  try {
    await rm(roots.agentsSkills, { recursive: true, force: true });
    const r = await scan(roots);
    assert.equal(r.modules.skills.count, 0);
    assert.equal(r.modules.skills.files, 0);
    assert.equal(r.modules.skills.bases[0].exists, false);
    assert.deepEqual(r.warnings, [], '根не существует是正常情况, 不该产生警告');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('moduleIds 过滤生效', async () => {
  const { root, roots } = await makeFixture();
  try {
    const r = await scan(roots, { moduleIds: ['config', 'todo'] });
    assert.deepEqual(Object.keys(r.modules).sort(), ['config', 'todo']);
    assert.equal(r.totals.files, r.modules.config.files + r.modules.todo.files);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('summarize 输出界面直接可用的结构', async () => {
  await withFixture((r) => {
    const s = summarize(r);
    assert.equal(s.length, 6);
    const todo = s.find((m) => m.id === 'todo');
    assert.equal(todo.label, 'Задачи');
    assert.equal(todo.count, 8);
    assert.equal(todo.countKind, 'entry');
    const sessions = s.find((m) => m.id === 'sessions');
    assert.equal(sessions.defaultChecked, false);
    assert.match(sessions.note, /в облако не загружается/);
  });
});

test('totals 汇总全部Модуль', async () => {
  await withFixture((r) => {
    const sum = Object.values(r.modules).reduce((n, m) => n + m.files, 0);
    assert.equal(r.totals.files, sum);
    assert.ok(r.totals.bytes > 0);
  });
});
