/**
 * 业务层 + HTTP 层провер. 
 *
 * 这里最要紧的一条是「换机首次Импорт」: 基准留空才导得进去. 
 * 一旦有人"好心"把Базовая линия в пакете接成基准, 新机器上每个Файлы都会被判成
 * 「локальнУдалено → 保持Удалить」, 界面还показуспешн —— 静默失效, 比报错更糟. 
 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/**
 * 期望值必须过一遍 `resolve`. 
 *
 * 产品代码用 `path.resolve` 归一化Путь, 而 resolve 是**平台相关**的: Windows 上
 * `D:\bak` 是绝对Путь, Linux 上会被当成相对Путь拼到 cwd 下. 写死 Windows 字面量
 * 会让同一份断言只在 Windows Пройдена(Linux CI 实测 5 шт.红, 全部是这个причин). 
 */
const abs = (...parts) => resolve(...parts);

import { ROUTE_PREFIX, buildRoutes } from '../lib/routes.js';
import { resolveTar } from '../lib/archive.js';
import {
  applyImport,
  baselinePathOf,
  collectState,
  defaultArchiveDir,
  normalizeModuleIds,
  previewImport,
  runBackup,
  sanityOf,
  syncCopy,
  syncList,
  verifyArchiveFull,
} from '../lib/service.js';
import { loadSettings, saveSettings, settingsPathOf } from '../lib/settings.js';
import { makeFixture, withFixture, withTempDir } from './fixture.js';

/** 全新空机器: 只建出 profile 骨架, 好让 sanityOf 放行(模拟家里那台刚装好 DSH 的电脑).  */
async function emptyMachine() {
  const fx = await makeFixture({ empty: true });
  await mkdir(join(fx.roots.dshHome, 'profiles', fx.roots.profile), { recursive: true });
  return fx;
}

const MODULES = ['skills', 'config', 'memory', 'todo'];

// ───────────────────────── 纯函数

test('normalizeModuleIds: 缺省=по умолчанию勾选, 显式=过滤未知并去重', () => {
  assert.deepEqual(normalizeModuleIds(undefined), ['skills', 'plugins', 'config', 'memory', 'todo']);
  assert.deepEqual(normalizeModuleIds(null), ['skills', 'plugins', 'config', 'memory', 'todo']);
  assert.deepEqual(normalizeModuleIds([]), []);
  assert.deepEqual(normalizeModuleIds(['todo', 'skills']), ['todo', 'skills']);
  assert.deepEqual(normalizeModuleIds(['todo', 'todo', 'nope', '', '  ']), ['todo']);
  assert.deepEqual(normalizeModuleIds('skills, todo ,bogus'), ['skills', 'todo']);
  assert.equal(normalizeModuleIds(undefined).includes('sessions'), false, 'ДиалогиМодульпо умолчанию不勾选');
});

test('defaultArchiveDir: 显式覆盖优先, 否则Этот компьютер D 盘', () => {
  const roots = { dshHome: 'C:\\x\\.dsh', userHome: 'C:\\x', profile: 'desktop', agentsSkills: 'C:\\x\\s' };
  assert.equal(defaultArchiveDir(roots, 'D:\\somewhere'), abs('D:\\somewhere'));
  if (process.platform === 'win32' && existsSync('D:\\')) {
    assert.equal(defaultArchiveDir(roots), 'D:\\dsh-backups-sync');
  } else {
    assert.equal(defaultArchiveDir(roots), join('C:\\x', 'dsh-backups-sync'));
  }
});

test('★ defaultArchiveDir: 夹具 roots 绝不许落到整机共享的 D:\\dsh-backups-sync', () => {
  // 真实安装: DSH_HOME 在用户Папка之下 —— 保持 D 盘по умолчанию(Этот компьютер 2026-10-14 实测口径不变). 
  const real = { dshHome: 'C:\\Users\\me\\.dsh', userHome: 'C:\\Users\\me', profile: 'desktop', agentsSkills: 'C:\\Users\\me\\.agents\\skills' };
  // провер夹具: 临时Папка下的**兄弟**Папка(test/fixture.js 就是这种形状). 
  const fixture = { dshHome: 'D:\\tmp\\abc\\dsh', userHome: 'D:\\tmp\\abc\\home', profile: 'desktop', agentsSkills: 'D:\\tmp\\abc\\agents' };
  const fixtureOut = defaultArchiveDir(fixture);
  assert.equal(fixtureOut, join('D:\\tmp\\abc\\home', 'dsh-backups-sync'));
  assert.notEqual(fixtureOut, 'D:\\dsh-backups-sync', '夹具数据绝不能打进用户真实Папка бэкапов');
  // 显式覆盖仍然最高优先级(真实安装与夹具都一样). 
  assert.equal(defaultArchiveDir(fixture, 'D:\\work\\x'), abs('D:\\work\\x'));
  // 缺字段不能抛, 按不安全处理(退到 userHome 下). 
  assert.equal(defaultArchiveDir({ userHome: 'D:\\tmp\\abc\\home' }), join('D:\\tmp\\abc\\home', 'dsh-backups-sync'));
  if (process.platform === 'win32' && existsSync('D:\\')) {
    assert.equal(defaultArchiveDir(real), 'D:\\dsh-backups-sync', '真实安装口径不许变');
  }
});

test('sanityOf: profile Папка不在就отклон写操作', async () => {
  await withFixture(async (fx) => {
    const good = sanityOf(fx.roots);
    assert.equal(good.safe, true);
    assert.equal(good.warnings.length, 0);

    const bad = sanityOf({ ...fx.roots, dshHome: join(fx.root, 'nowhere') });
    assert.equal(bad.safe, false);
    assert.match(bad.warnings.join(' '), /Папка profile не существует/);
    await assert.rejects(() => runBackup({ ...fx.roots, dshHome: join(fx.root, 'nowhere') }, { outDir: fx.root }), /Бэкап отклонён/);
    await assert.rejects(
      () => applyImport({ ...fx.roots, dshHome: join(fx.root, 'nowhere') }, { archivePath: join(fx.root, 'x.tar.gz') }),
      /Импорт отклонён/,
    );
  });
});

// ───────────────────────── 首屏Статус

test('collectState: 六个Модуль, 空истори, 无Базовая линия', async () => {
  await withFixture(async (fx) => {
    await withTempDir('.tmp-out-', async (outDir) => {
      const state = await collectState(fx.roots, { outDir });
      assert.equal(state.ok, true);
      assert.equal(state.scan.modules.length, 6);
      assert.deepEqual(
        state.scan.modules.map((m) => m.id),
        ['skills', 'plugins', 'config', 'memory', 'todo', 'sessions'],
      );
      const skills = state.scan.modules.find((m) => m.id === 'skills');
      assert.equal(skills.count, 2, '两个СкиллыПапка');
      assert.equal(skills.exists, true);
      assert.ok(skills.entries.length > 0, '面板要能看到Скиллы里的Файлы');
      assert.equal(skills.entries.some((e) => e.relPath.includes('node_modules')), false, 'node_modules 必须被Пропустить');

      const sessions = state.scan.modules.find((m) => m.id === 'sessions');
      assert.equal(sessions.defaultChecked, false, 'ДиалогиМодульпо умолчанию不勾选');

      assert.deepEqual(state.archives, []);
      assert.equal(state.outDirExists, true, 'withTempDir 已经把Выходная папка建出来了');
      assert.equal(state.baseline.exists, false);
      assert.equal(state.sanity.safe, true);
      assert.deepEqual(state.defaults.moduleIds, ['skills', 'plugins', 'config', 'memory', 'todo']);
    });
  });
});

// ───────────────────────── Бэкап

test('runBackup: 产出время命名的包 + 两份边车, 并обновЭтот компьютерБазовая линия', async () => {
  await withFixture(async (fx) => {
    await withTempDir('.tmp-out-', async (outDir) => {
      const r = await runBackup(fx.roots, { moduleIds: MODULES, outDir });
      assert.equal(r.ok, true);
      assert.match(r.archive.name, /^dsh-sync-\d{8}-\d{6}\.tar\.gz$/);
      assert.ok(r.archive.bytes > 0);
      assert.match(r.archive.sha256, /^[0-9a-f]{64}$/);
      assert.equal(r.sidecar.checked, true);
      assert.equal(r.sidecar.ok, true);
      assert.deepEqual(r.archive.modules, MODULES);
      assert.equal(r.archive.baselineIncluded, true);

      assert.equal(existsSync(r.archive.path), true);
      assert.equal(existsSync(r.archive.sha256Path), true);
      assert.equal(existsSync(r.archive.metaPath), true);

      const files = await readdir(outDir);
      assert.equal(files.some((f) => f.startsWith('.staging-')), false, '不能留下暂存Папка');
      assert.equal(files.some((f) => f.includes('.part-')), false, '不能留下半截包');

      const baseline = JSON.parse(await readFile(baselinePathOf(fx.roots), 'utf8'));
      assert.equal(baseline.version, 1);
      assert.ok(Object.keys(baseline.files).length > 0);
      assert.equal(Object.keys(baseline.archives).length, 1);
      assert.equal(Object.keys(baseline.files).every((k) => MODULES.includes(k.slice(0, k.indexOf(':')))), true);
    });
  });
});

test('★ runBackup обновБазовая линия时只覆盖本次Модуль, 别把没参与的МодульБазовая линия抹掉', async () => {
  await withFixture(async (fx) => {
    await withTempDir('.tmp-out-', async (outDir) => {
      // 先Бэкап全部(含 plugins/sessions), Базовая линия里就有这两个Модуль的键
      const full = await runBackup(fx.roots, { moduleIds: ['skills', 'plugins', 'sessions'], outDir });
      const before = JSON.parse(await readFile(baselinePathOf(fx.roots), 'utf8'));
      const pluginKeys = Object.keys(before.files).filter((k) => k.startsWith('plugins:'));
      const sessionKeys = Object.keys(before.files).filter((k) => k.startsWith('sessions:'));
      assert.ok(pluginKeys.length > 0 && sessionKeys.length > 0, '前置条件: Базовая линия里得有这两个Модуль');

      // 再只БэкапСкиллы
      await runBackup(fx.roots, { moduleIds: ['skills'], outDir, name: 'only-skills' });
      const after = JSON.parse(await readFile(baselinePathOf(fx.roots), 'utf8'));

      for (const k of pluginKeys) assert.ok(k in after.files, `ПлагиныБазовая линия键被误删: ${k}`);
      for (const k of sessionKeys) assert.ok(k in after.files, `ДиалогиБазовая линия键被误删: ${k}`);
      assert.equal(Object.keys(after.files).filter((k) => k.startsWith('skills:')).length > 0, true);
      assert.equal(Object.keys(after.archives).length, 2, '两次Бэкап都要记进истори');
      assert.equal(full.ok, true);
    });
  });
});

test('runBackup: 一个Модуль都没选要报错, 不是打空包', async () => {
  await withFixture(async (fx) => {
    await withTempDir('.tmp-out-', async (outDir) => {
      await assert.rejects(() => runBackup(fx.roots, { moduleIds: [], outDir }), /Необходимо выбрать хотя бы один модуль/);
    });
  });
});

// ───────────────────────── 换机Импорт(核心)

test('★ 换机首次Импорт: 基准必须留空, 否则新机器一个Файлы都导不进去', async () => {
  await withFixture(async (fx) => {
    await withTempDir('.tmp-out-', async (outDir) => {
      const backup = await runBackup(fx.roots, { moduleIds: MODULES, outDir });

      const fresh = await emptyMachine();
      try {
        const preview = await previewImport(fresh.roots, { archivePath: backup.archive.path });
        assert.equal(preview.baseSource.used, 'none', 'Этот компьютер没Базовая линия, 基准必须是空的');
        assert.equal(preview.baseSource.packRead, true, 'Базовая линия в пакете仍要读出来, 供界面показ这包来自哪台机器');
        assert.equal(typeof preview.baseSource.packMachine, 'string');
        assert.ok(preview.baseSource.packMachine.length > 0);
        // 源机是第一次Бэкап, 那时它自己还没有Базовая линия, 所以包内这份 files 是空的 ——
        // 恰恰Примечание它没有资格当База сравнения. 
        assert.equal(preview.baseSource.packKeys, 0);

        assert.equal(preview.counts.keep, 0, '「Локально нет」绝不能被判成остав');
        assert.equal(preview.counts.conflict, 0, '空机器上不该有конфликт');
        assert.equal(preview.counts.same, 0);
        assert.equal(preview.counts.import, backup.archive.totals.files, '每一个Файлы都该Импорт');
        assert.equal(preview.canApply, true);

        const applied = await applyImport(fresh.roots, { archivePath: backup.archive.path });
        assert.equal(applied.ok, true);
        assert.deepEqual(applied.errors, []);
        assert.equal(applied.counts.failed, 0);
        assert.equal(applied.counts.import, backup.archive.totals.files);
        assert.equal(applied.verified.failed, 0);
        assert.equal(applied.snapshotFiles, 0, '空机器上没东西可快照');

        // содержим真的落地
        assert.equal(existsSync(join(fresh.roots.agentsSkills, 'cdp-browser-automation', 'SKILL.md')), true);
        assert.equal(existsSync(join(fresh.roots.dshHome, 'settings.yaml')), true);
        assert.equal(existsSync(join(fresh.roots.dshHome, 'profiles', 'desktop', 'cordis.patch.yml')), true);
        assert.equal(
          existsSync(join(fresh.roots.agentsSkills, 'cdp-browser-automation', 'node_modules')),
          false,
          'node_modules 不该进包',
        );

        // содержим一字不差
        const src = await readFile(join(fx.roots.dshHome, 'memories', 'daily', '2026-10-13.todo.md'), 'utf8');
        const dst = await readFile(join(fresh.roots.dshHome, 'memories', 'daily', '2026-10-13.todo.md'), 'utf8');
        assert.equal(dst, src);

        // 第二遍: 同一个包再导一次必须安静无事
        const again = await previewImport(fresh.roots, { archivePath: backup.archive.path });
        assert.equal(again.baseSource.used, 'local', '第二遍该用Этот компьютерБазовая линия了');
        assert.equal(again.counts.import, 0);
        assert.equal(again.counts.conflict, 0);
        assert.equal(again.counts.same, backup.archive.totals.files);
        assert.equal(again.canApply, false);
      } finally {
        await fresh.cleanup();
      }
    });
  });
});

test('★ 归档里带着учётн类Файлы时只报不写(老Версия打的包, 别人给的包)', async () => {
  // 真机教训(2026-10-14, WSL 换机Импорт实测): Windows 那台的
  // `profiles/<profile>/.npmrc` 里写着 `store-dir=C:\Users\…\pnpm\store\v11`, 
  // 随包Импорт到 Linux 那台之后, 那个 profile 的 pnpm 直接
  // `ERR_PNPM_UNEXPECTED_STORE` —— 连Плагины都装不上了. 
  // 扫描侧(guard)已经不会把它打进**新**包; 这里钉住Импорт侧的第二道闸: 
  // 老Версия打的包, 别人给的包里带着它时, 只报「Пропустить」, 绝不落盘. 
  await withFixture(async (fx) => {
    await withTempDir('.tmp-creds-', async (dir) => {
      const body = 'store-dir=C:\\Users\\someone\\AppData\\Local\\pnpm\\store\\v11\n';
      const sha = createHash('sha256').update(body, 'utf8').digest('hex');
      const staging = join(dir, 'staging');
      await mkdir(join(staging, 'dsh', 'profiles', fx.roots.profile), { recursive: true });
      await writeFile(join(staging, 'dsh', 'profiles', fx.roots.profile, '.npmrc'), body);
      await writeFile(
        join(staging, 'manifest.json'),
        JSON.stringify({
          format: 'dsh-backup-sync',
          version: 1,
          createdAt: new Date(0).toISOString(),
          createdAtLocal: '2026-10-14 17:00:00',
          machine: 'old-machine',
          profile: fx.roots.profile,
          modules: ['plugins'],
          counts: {},
          totals: { files: 1, bytes: Buffer.byteLength(body) },
          roots: { dsh: 'dsh', agents: 'agents' },
          baselineIncluded: false,
          files: [
            {
              key: `plugins:profiles/${fx.roots.profile}/.npmrc`,
              path: `dsh/profiles/${fx.roots.profile}/.npmrc`,
              moduleId: 'plugins',
              size: Buffer.byteLength(body),
              mtimeMs: 0,
              sha256: sha,
            },
          ],
          blocked: [],
          tool: { name: 'dsh-backup-sync', version: '0.0.9' },
        }),
      );
      const archivePath = join(dir, 'hand-made.tar.gz');
      await execFileAsync(await resolveTar(), ['-czf', archivePath, '-C', staging, '.']);

      const preview = await previewImport(fx.roots, { archivePath });
      assert.equal(preview.blocked.length, 1, '归档里的учётн类Файлы必须被点名');
      assert.equal(preview.blocked[0].relPath, `profiles/${fx.roots.profile}/.npmrc`);
      assert.match(preview.blocked[0].reason, /Учётные данные/);
      const act = preview.actions.find((a) => a.relPath === `profiles/${fx.roots.profile}/.npmrc`);
      assert.equal(act.action, 'skip', '不能判成Импорт');
      assert.match(act.reason, /Защита учётных данных заблокировала/);
      assert.equal(preview.counts.import, 0, '一个Файлы都不该被判成Импорт');
      assert.equal(preview.counts.skip, 1);
      assert.equal(preview.canApply, false, '没东西可写就不该让用户点执行');

      const applied = await applyImport(fx.roots, { archivePath });
      assert.equal(applied.ok, true);
      assert.equal(applied.counts.import, 0);
      assert.equal(applied.counts.failed, 0);
      assert.equal(applied.blocked.length, 1);
      // 夹具的 profile 里本来就有一个 `.npmrc`(`registry=…`)—— 注意它对扫描是
      // **不可见的**(扫描侧也被Проверка имени файла拦下), 所以归档里那份会被判成「归档新增」, 
      // 没有Импорт侧的这道闸就会直接覆盖Этот компьютер同名Файлы. 这里钉住содержим一字未动. 
      const onDisk = await readFile(join(fx.roots.dshHome, 'profiles', fx.roots.profile, '.npmrc'), 'utf8');
      assert.equal(onDisk, 'registry=https://registry.npmjs.org/\n', '★ 归档里的учётн类Файлы绝不能覆盖Этот компьютер同名Файлы');
      assert.equal(onDisk.includes('store-dir'), false, '归档里那行绝不该出现在Этот компьютер');
    });
  });
});

test('★ 源机已Синхронизация过(Базовая линия в пакете非空)时, 新机器依然必须全部Импорт', async () => {
  await withFixture(async (fx) => {
    await withTempDir('.tmp-out-', async (outDir) => {
      // 第一次Бэкап: 源机此时还没Базовая линия, Базовая линия в пакете是空的
      await runBackup(fx.roots, { moduleIds: MODULES, outDir, name: 'warmup' });
      // 第二次Бэкап: 源机已经有Базовая линия了, Базовая линия в пакете这次是满的
      const backup = await runBackup(fx.roots, { moduleIds: MODULES, outDir, name: 'warm' });

      const fresh = await emptyMachine();
      try {
        const preview = await previewImport(fresh.roots, { archivePath: backup.archive.path });
        assert.equal(preview.baseSource.packRead, true);
        assert.ok(preview.baseSource.packKeys > 0, '前置条件: Базовая линия в пакете这次必须非空, 否则测不到点子上');
        assert.equal(preview.baseSource.used, 'none', 'Этот компьютер没Синхронизация过, 基准仍然是空的');

        // 如果谁把Базовая линия в пакете接成了基准, 下面两条立刻炸: 
        // keep 会等于总Файлы数(「локальнУдалено → 保持Удалить」), import 会变成 0. 
        assert.equal(preview.counts.keep, 0);
        assert.equal(preview.counts.import, backup.archive.totals.files);
        assert.equal(preview.counts.conflict, 0);
      } finally {
        await fresh.cleanup();
      }
    });
  });
});

test('★ 双方都改了同一个Файлы → конфликт, 裁决 archive 才覆盖локальн', async () => {
  await withFixture(async (fx) => {
    await withTempDir('.tmp-out-', async (outDir) => {
      const first = await runBackup(fx.roots, { moduleIds: MODULES, outDir, name: 'first' });
      const fresh = await emptyMachine();
      try {
        await applyImport(fresh.roots, { archivePath: first.archive.path });

        // Этот компьютер改一下 settings.yaml
        const localFile = join(fresh.roots.dshHome, 'settings.yaml');
        await writeFile(localFile, 'a: 2   # 家里改的\n', 'utf8');

        // 源机也改一下同一个Файлы, 再打一个包
        await writeFile(join(fx.roots.dshHome, 'settings.yaml'), 'a: 3   # 公司改的\n', 'utf8');
        const second = await runBackup(fx.roots, { moduleIds: MODULES, outDir, name: 'second' });

        const preview = await previewImport(fresh.roots, { archivePath: second.archive.path });
        assert.equal(preview.counts.conflict, 1, '两边都改了同一个Файлы, 必须报конфликт');
        assert.equal(preview.conflicts[0].relPath, 'settings.yaml');
        assert.equal(preview.canApply, true);
        assert.equal(preview.counts.keep, 0);

        // 不裁决 = 安全по умолчанию(Оставить локальную версию)
        const noResolve = await applyImport(fresh.roots, { archivePath: second.archive.path });
        assert.equal(noResolve.counts.import, 0);
        assert.deepEqual(noResolve.conflictsUnresolved, ['config:settings.yaml']);
        assert.equal(await readFile(localFile, 'utf8'), 'a: 2   # 家里改的\n');

        // 裁决 archive → 覆盖成公司那版, 且旧содержим进了快照
        const resolved = await applyImport(fresh.roots, {
          archivePath: second.archive.path,
          resolutions: { 'config:settings.yaml': 'archive' },
        });
        assert.equal(resolved.counts.import, 1);
        assert.deepEqual(resolved.conflictsUnresolved, []);
        assert.equal(await readFile(localFile, 'utf8'), 'a: 3   # 公司改的\n');
        assert.ok(resolved.snapshotFiles > 0, '写之前必须留快照');
        assert.notEqual(resolved.snapshotDir, null);
        const snap = await readdir(resolved.snapshotDir, { recursive: true });
        assert.equal(snap.some((p) => String(p).endsWith('settings.yaml')), true, '被覆盖的旧Версия要能在快照里找到');
      } finally {
        await fresh.cleanup();
      }
    });
  });
});

test('★ 裁决 local 之后再导同一个包, 不能把用户刚选的Версия冲掉', async () => {
  await withFixture(async (fx) => {
    await withTempDir('.tmp-out-', async (outDir) => {
      const first = await runBackup(fx.roots, { moduleIds: MODULES, outDir, name: 'first' });
      const fresh = await emptyMachine();
      try {
        await applyImport(fresh.roots, { archivePath: first.archive.path });
        const localFile = join(fresh.roots.dshHome, 'settings.yaml');
        await writeFile(localFile, 'a: 2   # 家里改的\n', 'utf8');
        await writeFile(join(fx.roots.dshHome, 'settings.yaml'), 'a: 3   # 公司改的\n', 'utf8');
        const second = await runBackup(fx.roots, { moduleIds: MODULES, outDir, name: 'second' });

        await applyImport(fresh.roots, {
          archivePath: second.archive.path,
          resolutions: { 'config:settings.yaml': 'local' },
        });
        assert.equal(await readFile(localFile, 'utf8'), 'a: 2   # 家里改的\n');

        const again = await previewImport(fresh.roots, { archivePath: second.archive.path });
        assert.equal(again.counts.import, 0, '不能又冒出「Изменено только в архиве → импорт」');
        assert.equal(again.counts.keep, 1);
        assert.equal(again.counts.conflict, 0, '裁决过一次就不该反复问');
      } finally {
        await fresh.cleanup();
      }
    });
  });
});

test('previewImport 只读: 跑完不动Этот компьютер任何Файлы', async () => {
  await withFixture(async (fx) => {
    await withTempDir('.tmp-out-', async (outDir) => {
      const backup = await runBackup(fx.roots, { moduleIds: MODULES, outDir });
      const fresh = await emptyMachine();
      try {
        await previewImport(fresh.roots, { archivePath: backup.archive.path });
        const listing = (await readdir(fresh.roots.dshHome, { recursive: true })).map((p) => String(p).replace(/\\/g, '/'));
        assert.deepEqual([...listing].sort(), ['profiles', 'profiles/desktop'], '预览阶段除了本来就有的 profiles 骨架, 不该多出任何东西');
      } finally {
        await fresh.cleanup();
      }
    });
  });
});

test('applyImport: dryRun 不写盘, 不动Базовая линия', async () => {
  await withFixture(async (fx) => {
    await withTempDir('.tmp-out-', async (outDir) => {
      const backup = await runBackup(fx.roots, { moduleIds: MODULES, outDir });
      const fresh = await emptyMachine();
      try {
        const dry = await applyImport(fresh.roots, { archivePath: backup.archive.path, dryRun: true });
        assert.equal(dry.dryRun, true);
        assert.equal(dry.baselinePath, null);
        assert.equal(existsSync(join(fresh.roots.agentsSkills, 'cdp-browser-automation', 'SKILL.md')), false);
        assert.equal(existsSync(baselinePathOf(fresh.roots)), false);
      } finally {
        await fresh.cleanup();
      }
    });
  });
});

test('previewImport: отклон非 .tar.gz 与не существует的包', async () => {
  await withFixture(async (fx) => {
    await withTempDir('.tmp-out-', async (outDir) => {
      await writeFile(join(outDir, 'not-a-pack.zip'), 'x', 'utf8');
      await assert.rejects(() => previewImport(fx.roots, { archivePath: join(outDir, 'not-a-pack.zip') }), /Это не бэкап-пакет \.tar\.gz/);
      await assert.rejects(() => previewImport(fx.roots, { archivePath: join(outDir, 'missing.tar.gz') }), /не существует/);
      await assert.rejects(() => previewImport(fx.roots, { archiveName: 'nope.tar.gz', outDir }), /не существует/);
      await assert.rejects(() => previewImport(fx.roots, {}), /Необходимо указать бэкап-пакет/);
    });
  });
});

// ───────────────────────── Проверить与Синхронизация

test('verifyArchiveFull: 逐Файлы重算哈希', async () => {
  await withFixture(async (fx) => {
    await withTempDir('.tmp-out-', async (outDir) => {
      const backup = await runBackup(fx.roots, { moduleIds: MODULES, outDir });
      const v = await verifyArchiveFull(fx.roots, { archiveName: backup.archive.name, outDir });
      assert.equal(v.ok, true);
      assert.equal(v.checked, backup.archive.totals.files);
      assert.deepEqual(v.bad, []);
      assert.equal(v.sidecar.ok, true);
    });
  });
});

test('syncCopy / syncList: 把最新包推到Папка синхронизации, 也能列回来', async () => {
  await withFixture(async (fx) => {
    await withTempDir('.tmp-out-', async (outDir) => {
      await withTempDir('.tmp-sync-', async (syncDir) => {
        const backup = await runBackup(fx.roots, { moduleIds: MODULES, outDir });
        const pushed = await syncCopy(fx.roots, { outDir, targetDir: syncDir });
        assert.equal(pushed.ok, true);
        assert.equal(pushed.archive, backup.archive.name);
        assert.equal(pushed.copied.length, 3, '包 + sha256 + meta 三件都要过去');

        const listed = await syncList(fx.roots, { targetDir: syncDir });
        assert.equal(listed.archives.length, 1);
        assert.equal(listed.archives[0].name, backup.archive.name);
        assert.equal(listed.archives[0].hasSha256, true);

        await assert.rejects(() => syncCopy(fx.roots, { outDir, targetDir: outDir }), /Цель синхронизации не может быть самой папкой бэкапов/);
        await assert.rejects(() => syncCopy(fx.roots, { outDir, targetDir: '' }), /Необходимо указать папку назначения синхронизации/);
      });
    });
  });
});

test('syncCopy: Папка бэкапов空的时候要说清楚, 而不是копир个空', async () => {
  await withFixture(async (fx) => {
    await withTempDir('.tmp-out-', async (outDir) => {
      await withTempDir('.tmp-sync-', async (syncDir) => {
        await assert.rejects(() => syncCopy(fx.roots, { outDir, targetDir: syncDir }), /В папке бэкапов пока нет бэкап-пакетов/);
      });
    });
  });
});

// ───────────────────────── настройк

test('настройк: по умолчанию值, 落盘, 坏Файлы回по умолчанию值', async () => {
  await withFixture(async (fx) => {
    const initial = await loadSettings(fx.roots);
    assert.deepEqual(initial, {
      version: 1,
      outDir: null,
      syncDir: null,
      allowDelete: false,
      includeBaseline: true,
      schedule: {
        enabled: false,
        mode: 'daily',
        at: '03:00',
        hours: 24,
        keep: 7,
        moduleIds: null,
        includeBaseline: true,
      },
      // Облакопо умолчанию全关, Адрес留空 —— 云是外部依赖, 不能替用户по умолчанию打开
      cloud: {
        kind: 'webdav',
        enabled: false,
        url: null,
        username: null,
        remoteDir: 'dsh-backup',
        insecureTLS: false,
        autoUpload: false,
        lastUpload: null,
        lastCheck: null,
      },
    });

    const saved = await saveSettings(fx.roots, { outDir: 'D:\\x', syncDir: 'D:\\y' });
    assert.equal(saved.outDir, 'D:\\x');
    assert.equal(existsSync(settingsPathOf(fx.roots)), true);

    const reloaded = await loadSettings(fx.roots);
    assert.equal(reloaded.outDir, 'D:\\x');
    assert.equal(reloaded.syncDir, 'D:\\y');

    await writeFile(settingsPathOf(fx.roots), '{oops', 'utf8');
    const broken = await loadSettings(fx.roots);
    assert.equal(broken.corrupted, true);
    assert.equal(broken.outDir, null, '坏了就回по умолчанию值, 别挡住Бэкап');
  });
});

// ───────────────────────── HTTP 层

test('★ /state 必须回传Сохранён的 settings —— 客户端靠它回填「СинхронизацияПапка」ввод框', async () => {
  await withFixture(async (fx) => {
    const routes = buildRoutes({ get: () => undefined }, { resolveRoots: () => fx.roots });
    const state = routes.find((r) => r.path === `${ROUTE_PREFIX}/state`);
    const get = async () => {
      const res = await state.fetch(new Request('http://x/api/dsh-backup-sync/state', { method: 'GET' }));
      assert.equal(res.status, 200);
      return await res.json();
    };

    const before = await get();
    assert.ok(before.settings !== undefined, '/state 必须带 settings');
    assert.equal(before.settings.syncDir, null, '没存过就是 null');
    assert.ok(typeof before.settings.defaultOutDir === 'string' && before.settings.defaultOutDir !== '');

    await saveSettings(fx.roots, { syncDir: 'D:\\OneDrive\\dsh-sync', outDir: 'D:\\bak' });
    const after = await get();
    assert.equal(after.settings.syncDir, 'D:\\OneDrive\\dsh-sync', '存过的СинхронизацияПапка必须回传');
    // settings.outDir 是「生效值」(настройк与по умолчанию合并后的Результат), 必须和顶层 outDir 一致
    assert.equal(after.settings.outDir, abs('D:\\bak'));
    assert.equal(after.outDir, abs('D:\\bak'));
    assert.equal(after.settings.allowDelete, false);
    assert.equal(after.settings.includeBaseline, true);
  });
});

test('collectState 也自带 settings(服务层直接调用时不依赖路由补字段)', async () => {
  await withFixture(async (fx) => {
    const s = await collectState(fx.roots);
    assert.ok(s.settings !== undefined, 'collectState 应自带 settings');
    assert.equal(s.settings.syncDir, null);
    assert.equal(s.settings.corrupted, false);
    assert.ok(s.settings.path.endsWith('settings.json'));

    await saveSettings(fx.roots, { syncDir: 'D:\\y' });
    assert.equal((await collectState(fx.roots)).settings.syncDir, 'D:\\y');
  });
});

test('★ collectState 回传被Защита учётных данных拦下的Файлы(界面要显著提示)', async () => {
  await withFixture(async (fx) => {
    // fixture 里塞一个содержим含令牌的ПамятьФайлы
    const memDir = join(fx.roots.dshHome, 'memories');
    await mkdir(memDir, { recursive: true });
    await writeFile(join(memDir, 'MEMORY.md'), '# 正常\n', 'utf8');
    await writeFile(join(memDir, 'leak.md'), 'token = ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghij\n', 'utf8');

    const state = await collectState(fx.roots);
    // 夹具的 profile 里还有一个 `.npmrc`(机器локальнПуть, 且可能藏 `_authToken`), 
    // 它也会被Проверка имени файлаЗаблокировано —— 所以这里不钉总数, 只钉「该拦的都在, 理由都在」. 
    const leak = state.scan.credentials.find((c) => c.relPath === 'leak.md');
    assert.ok(leak !== undefined, '被拦的Файлы要出现在 scan.credentials 里');
    assert.match(leak.reason, /Содержимое совпало с правилом/);
    assert.ok(
      state.scan.credentials.every((c) => typeof c.reason === 'string' && c.reason.length > 0),
      '每个被拦的Файлы都要给出理由, 绝不静默Пропустить',
    );
    const names = state.scan.modules.find((m) => m.id === 'memory').entries.map((e) => e.relPath);
    assert.ok(!names.includes('leak.md'), '被拦的Файлы不能出现在清单里');
  });
});

test('路由表: Путь合法, 方法不重复, Путь不重复', async () => {
  await withFixture(async (fx) => {
    const routes = buildRoutes({ get: () => undefined }, { resolveRoots: () => fx.roots });
    assert.ok(routes.length >= 8, `路由太少: ${routes.length}`);
    const seen = new Set();
    for (const r of routes) {
      // 内核 assertFetchRoute 的硬约束
      assert.match(r.path, /^\/api\/[A-Za-z0-9_$.-]+(\/[A-Za-z0-9_$.-]+)*$/, `Путь不合法: ${r.path}`);
      assert.ok(r.methods.length > 0, `没声明方法: ${r.path}`);
      assert.equal(new Set(r.methods).size, r.methods.length, `方法重复: ${r.path}`);
      assert.equal(seen.has(r.path), false, `Путь重复: ${r.path}`);
      assert.equal(r.requestBody, 'buffered');
      assert.equal(typeof r.fetch, 'function');
      seen.add(r.path);
    }
    assert.ok(seen.has(`${ROUTE_PREFIX}/state`));
    assert.ok(seen.has(`${ROUTE_PREFIX}/backup`));
    assert.ok(seen.has(`${ROUTE_PREFIX}/import/preview`));
    assert.ok(seen.has(`${ROUTE_PREFIX}/import/apply`));
  });
});

test('路由派发: state 返回完整首屏, 坏请求体返回 JSON Ошибка而不是抛出', async () => {
  await withFixture(async (fx) => {
    await withTempDir('.tmp-out-', async (outDir) => {
      const routes = buildRoutes({ get: () => undefined }, { resolveRoots: () => fx.roots });
      const find = (p) => routes.find((r) => r.path === `${ROUTE_PREFIX}${p}`);

      const res = await find('/state').fetch(new Request('http://x/api/dsh-backup-sync/state', { method: 'POST', body: JSON.stringify({ outDir }) }));
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.ok, true);
      assert.equal(body.scan.modules.length, 6);
      assert.equal(body.outDir, outDir);
      assert.equal(body.settings.outDir, outDir);
      assert.equal(body.settings.syncDir, null);

      const bad = await find('/backup').fetch(new Request('http://x/api/dsh-backup-sync/backup', { method: 'POST', body: '{oops' }));
      assert.equal(bad.status, 400);
      const badBody = await bad.json();
      assert.equal(badBody.ok, false);
      assert.match(badBody.error, /JSON/);

      // 业务Ошибка也要变成 ok:false, 而不是 500 或者抛出去
      const noModule = await find('/backup').fetch(
        new Request('http://x/api/dsh-backup-sync/backup', { method: 'POST', body: JSON.stringify({ moduleIds: [], outDir }) }),
      );
      assert.equal(noModule.status, 400);
      assert.match((await noModule.json()).error, /Необходимо выбрать хотя бы один модуль/);
    });
  });
});

test('路由派发: Бэкап → 预览 → Импорт 全链路走 HTTP 也能跑通', async () => {
  await withFixture(async (fx) => {
    await withTempDir('.tmp-out-', async (outDir) => {
      const fresh = await emptyMachine();
      try {
        const srcRoutes = buildRoutes({ get: () => undefined }, { resolveRoots: () => fx.roots });
        const dstRoutes = buildRoutes({ get: () => undefined }, { resolveRoots: () => fresh.roots });
        const call = async (routes, p, payload) => {
          const r = routes.find((x) => x.path === `${ROUTE_PREFIX}${p}`);
          const res = await r.fetch(
            new Request(`http://x${r.path}`, { method: 'POST', body: JSON.stringify(payload) }),
          );
          return await res.json();
        };

        const backup = await call(srcRoutes, '/backup', { moduleIds: MODULES, outDir });
        assert.equal(backup.ok, true);

        const preview = await call(dstRoutes, '/import/preview', { archivePath: backup.archive.path });
        assert.equal(preview.ok, true);
        assert.ok(preview.counts.import > 0);
        assert.equal(preview.counts.keep, 0);

        const applied = await call(dstRoutes, '/import/apply', { archivePath: backup.archive.path });
        assert.equal(applied.ok, true);
        assert.equal(applied.counts.failed, 0);

        const verify = await call(srcRoutes, '/verify', { archiveName: backup.archive.name, outDir });
        assert.equal(verify.ok, true);
        assert.deepEqual(verify.bad, []);
      } finally {
        await fresh.cleanup();
      }
    });
  });
});

test('★ Бэкап到自定义Папка后必须记住它 —— 否则Обновить页面「История версий」就空了(真机缺陷回归)', async () => {
  await withFixture(async (fx) => {
    await withTempDir('.tmp-out-', async (outDir) => {
      const routes = buildRoutes({ get: () => undefined }, { resolveRoots: () => fx.roots });
      const call = async (p, payload, method = 'POST') => {
        const r = routes.find((x) => x.path === `${ROUTE_PREFIX}${p}`);
        const res = await r.fetch(
          method === 'GET'
            ? new Request(`http://x${r.path}`)
            : new Request(`http://x${r.path}`, { method: 'POST', body: JSON.stringify(payload) }),
        );
        return await res.json();
      };

      // 1) 用户把「Папка бэкапов」填成自定义Папка并Бэкап
      const backup = await call('/backup', { moduleIds: MODULES, outDir });
      assert.equal(backup.ok, true);
      assert.equal(backup.archive.path.startsWith(outDir), true);

      // 2) Обновить页面: 客户端会重新 GET /state(不带 outDir)—— 必须仍指向那个自定义Папка, 
      //    否则用户刚打完包, 切到「История версий」却是空的, 会以为Бэкап丢了. 
      const state = await call('/state', undefined, 'GET');
      assert.equal(state.outDir, outDir);
      assert.equal(state.settings.outDir, outDir);
      assert.deepEqual(
        state.archives.map((a) => a.name),
        [backup.archive.name],
      );

      // 3) 落盘的настройк里也要有(重启 DSH 后仍然记得)
      assert.equal((await loadSettings(fx.roots)).outDir, outDir);
    });
  });
});

test('★ 没显式指定Папка时, Бэкап不许往 settings 里写东西(по умолчанию值不该被固化)', async () => {
  await withFixture(async (fx) => {
    await withTempDir('.tmp-out-', async (outDir) => {
      const routes = buildRoutes({ get: () => undefined }, { resolveRoots: () => fx.roots });
      const backupRoute = routes.find((x) => x.path === `${ROUTE_PREFIX}/backup`);
      const res = await backupRoute.fetch(
        new Request(`http://x${backupRoute.path}`, {
          method: 'POST',
          body: JSON.stringify({ moduleIds: MODULES, outDir }),
        }),
      );
      assert.equal((await res.json()).ok, true);

      // 再走一次不带 outDir 的(走по умолчаниюПапка), settings 里的 outDir 不该被по умолчанию值覆盖成别的
      const settingsBefore = (await loadSettings(fx.roots)).outDir;
      const again = await backupRoute.fetch(
        new Request(`http://x${backupRoute.path}`, {
          method: 'POST',
          body: JSON.stringify({ moduleIds: MODULES }),
        }),
      );
      const r2 = await again.json();
      assert.equal(r2.ok, true);
      // 上一步显式传过 outDir, 所以这里应当沿用Память下来的Папка, 而不是弹回 D:\dsh-backups-sync
      assert.equal(r2.archive.path.startsWith(settingsBefore), true);
    });
  });
});
