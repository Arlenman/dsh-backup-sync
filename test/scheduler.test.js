/**
 * Бэкап по расписанию运行时的провер. 
 *
 * 这里测的是「心跳到底会不会在该跑的时候跑, 不该跑的时候忍住」——
 * 这类 bug 的特点是**平时完全看不出来**(要么永远不跑, 要么Каждые 60 секунд打一个包), 
 * 只有把время与Результат都注入进来才测得动. 
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_SCHEDULE_STATE,
  createScheduler,
  loadScheduleState,
  removeArchiveSet,
  saveScheduleState,
  scheduleStatePathOf,
  scheduledModuleIds,
} from '../lib/scheduler.js';
import { normalizeSchedule } from '../lib/schedule.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const PROJECT = join(HERE, '..');

const HOUR = 3600_000;

/** 建一个受控环境: 真Папка(СтатусФайлы, 边车Удалить都走真 IO)+ 假打包.  */
async function harness(over = {}) {
  const dir = await mkdtemp(join(PROJECT, '.tmp-sched-'));
  const roots = { dshHome: dir };
  const outDir = join(dir, 'packs');
  await mkdir(outDir, { recursive: true });

  const clock = { t: new Date(2026, 9, 14, 12, 0, 0, 0).getTime() };
  const calls = { backup: [], listed: [], pruned: [] };

  const schedule = normalizeSchedule(
    over.schedule ?? { enabled: true, mode: 'interval', hours: 6, keep: 7, includeBaseline: true },
  );

  const settings = { outDir: null, syncDir: null, allowDelete: false, includeBaseline: true, schedule };
  // Облакопо умолчанию关着 —— расписани自动загруз是**附加动作**, по умолчанию不开
  settings.cloud = {
    kind: 'webdav',
    enabled: false,
    autoUpload: false,
    url: 'http://127.0.0.1:1/dav/',
    username: 'u',
    remoteDir: 'dsh-backup',
    ...(over.cloud ?? {}),
  };
  const loadSettings = async () => ({ ...settings, schedule });

  const runBackup =
    over.runBackup ??
    (async (r, opts) => {
      calls.backup.push(opts);
      const name = `dsh-sync-20261014-1200${String(calls.backup.length).padStart(2, '0')}.tar.gz`;
      const path = join(outDir, name);
      await writeFile(path, 'x');
      await writeFile(`${path}.sha256`, 'x');
      await writeFile(`${path}.meta.json`, '{}');
      return { ok: true, archive: { name, path, bytes: 10, bytesHuman: '10 B', totals: { files: 3 } }, credentials: [] };
    });

  const listArchiveDir =
    over.listArchiveDir ??
    (async () => {
      calls.listed.push(true);
      return [];
    });

  const sched = createScheduler({
    roots,
    loadSettings,
    runBackup,
    listArchiveDir,
    now: () => clock.t,
    log: () => {},
    ...(over.uploadArchive ? { uploadArchive: over.uploadArchive } : {}),
  });

  if (over.state !== undefined) await saveScheduleState(roots, over.state);

  return {
    dir,
    roots,
    outDir,
    clock,
    calls,
    sched,
    schedule,
    settings,
    async cleanup() {
      await rm(dir, { recursive: true, force: true });
    },
  };
}

// ───────────────────────── Закрыть / 锚点 ─────────────────────────

test('关着的时候心跳什么都不做', async () => {
  const h = await harness({ schedule: { enabled: false } });
  try {
    const r = await h.sched.tick();
    assert.equal(r.ran, false);
    assert.equal(r.reason, 'disabled');
    assert.equal(r.nextRunAt, null);
    assert.equal(h.calls.backup.length, 0);
  } finally {
    await h.cleanup();
  }
});

test('★ 第一次включ只落锚点, 不会在打开开关的瞬间打一个包', async () => {
  const h = await harness();
  try {
    const r = await h.sched.tick();
    assert.equal(r.ran, false);
    assert.equal(r.reason, 'anchored');
    assert.equal(h.calls.backup.length, 0, '首次心跳绝不能真打包');

    const st = await loadScheduleState(h.roots);
    assert.equal(st.lastPointAt, h.clock.t, '锚点必须落盘, 否则每次心跳都往后推 → 永远不跑');
    assert.equal(st.lastRunAt, null);
    assert.equal(r.nextRunAt, h.clock.t + 6 * HOUR);
  } finally {
    await h.cleanup();
  }
});

// ───────────────────────── 该跑的时候要跑 ─────────────────────────

test('到点就跑, 并把Результат与Имя пакета落盘', async () => {
  const h = await harness();
  try {
    // 锚点在 6 ч. 1 分钟前 → 调度点是 1 分钟前, 落在 10 分钟宽限内
    await saveScheduleState(h.roots, { lastPointAt: h.clock.t - (6 * HOUR + 60_000) });

    const r = await h.sched.tick();
    assert.equal(r.ran, true, `应触发, получен ${r.reason}`);
    assert.equal(h.calls.backup.length, 1);

    const st = await loadScheduleState(h.roots);
    assert.equal(st.lastRunAt, h.clock.t);
    assert.equal(st.runCount, 1);
    assert.equal(st.lastError, null);
    assert.match(st.lastArchive, /^dsh-sync-\d{8}-\d{6}\.tar\.gz$/);
    assert.equal(st.lastResult.totals.files, 3);
    assert.equal(st.lastPointAt, h.clock.t, '锚点重置到此刻, 界面预告的下次время才与实际一致');
  } finally {
    await h.cleanup();
  }
});

test('跑完立刻再来一拍不会重复跑', async () => {
  const h = await harness();
  try {
    await saveScheduleState(h.roots, { lastPointAt: h.clock.t - (6 * HOUR + 60_000) });
    await h.sched.tick();
    const second = await h.sched.tick();
    assert.equal(second.ran, false);
    assert.equal(second.reason, 'not-yet');
    assert.equal(h.calls.backup.length, 1, '一拍只许打一个包');
  } finally {
    await h.cleanup();
  }
});

test('★ 错过超过宽限 → 不补跑, 但必须重新计时(否则永久卡死再也不跑)', async () => {
  const h = await harness();
  try {
    // 锚点在 20 ч.前 → 调度点 14 ч.前, 远超 10 分钟宽限
    await saveScheduleState(h.roots, { lastPointAt: h.clock.t - 20 * HOUR });
    const r = await h.sched.tick();
    assert.equal(r.ran, false);
    assert.equal(r.reason, 'missed');
    assert.equal(h.calls.backup.length, 0);
    assert.equal(r.nextRunAt, h.clock.t + 6 * HOUR, '错过之后要从现在重新计时');

    const st = await loadScheduleState(h.roots);
    assert.equal(st.lastPointAt, h.clock.t, '锚点必须推进, 否则每一拍都还是「错过」→ 永远不跑');

    // 把时钟拨到下一个点: 必须真的跑起来
    h.clock.t += 6 * HOUR + 60_000;
    const later = await h.sched.tick();
    assert.equal(later.ran, true, `错过之后必须能восстанов运行, получен ${later.reason}`);
  } finally {
    await h.cleanup();
  }
});

test('★ daily 错过之后也重新计时, 第二天照常跑', async () => {
  const h = await harness({ schedule: { enabled: true, mode: 'daily', at: '03:00' } });
  try {
    // 锚点在昨天 03:00, 现在已经是今天 12:00 → 今天的点早过了
    await saveScheduleState(h.roots, { lastPointAt: new Date(2026, 9, 13, 3, 0, 0, 0).getTime() });
    const r = await h.sched.tick();
    assert.equal(r.ran, false);
    assert.equal(r.reason, 'missed');

    const st = await loadScheduleState(h.roots);
    assert.equal(st.lastPointAt, h.clock.t);

    // 下一拍不能还是 missed
    const again = await h.sched.tick();
    assert.equal(again.reason, 'already-ran', '锚点推进后应变成「今天已跑过」而不是继续错过');
    assert.equal(new Date(again.nextRunAt).getDate(), 15);
    assert.equal(new Date(again.nextRunAt).getHours(), 3);
  } finally {
    await h.cleanup();
  }
});

test('daily 模式: 今天Время ещё не наступило就不跑', async () => {
  const h = await harness({ schedule: { enabled: true, mode: 'daily', at: '23:30' } });
  try {
    await saveScheduleState(h.roots, { lastPointAt: h.clock.t - 20 * HOUR });
    const r = await h.sched.tick();
    assert.equal(r.ran, false);
    assert.equal(r.reason, 'not-yet');
    assert.equal(new Date(r.nextRunAt).getHours(), 23);
    assert.equal(new Date(r.nextRunAt).getMinutes(), 30);
  } finally {
    await h.cleanup();
  }
});

// ───────────────────────── не удалось处理 ─────────────────────────

test('★ 打包не удалось时记下причин, 消费掉这个点, 且不Каждые 60 секундПовторить', async () => {
  const h = await harness({
    runBackup: async () => {
      throw new Error('磁盘满了');
    },
  });
  try {
    await saveScheduleState(h.roots, { lastPointAt: h.clock.t - (6 * HOUR + 60_000), runCount: 4 });
    const r = await h.sched.tick();
    assert.equal(r.ran, false);
    assert.equal(r.reason, 'failed');
    assert.equal(r.error, '磁盘满了');

    const st = await loadScheduleState(h.roots);
    assert.equal(st.lastError, '磁盘满了');
    assert.equal(st.lastPointAt, h.clock.t, 'не удалось也要推进锚点, 否则会一直Повторить');
    assert.equal(st.lastRunAt, null, '没успешн就不该写 lastRunAt');
    assert.equal(st.runCount, 4, 'не удалось的尝试不算一次运行');

    const again = await h.sched.tick();
    assert.equal(again.reason, 'not-yet', '不该马上Повторить');
  } finally {
    await h.cleanup();
  }
});

test('Бэкап по расписанию里没有可打包的Модуль时直接не удалось, 不去调 runBackup', async () => {
  const h = await harness({ schedule: { enabled: true, mode: 'interval', hours: 6, moduleIds: ['sessions'] } });
  try {
    await saveScheduleState(h.roots, { lastPointAt: h.clock.t - (6 * HOUR + 60_000) });
    const r = await h.sched.tick();
    assert.equal(r.ran, false);
    assert.equal(r.reason, 'failed');
    assert.match(r.error, /нет модулей, которые можно упаковать/);
    assert.equal(h.calls.backup.length, 0);
  } finally {
    await h.cleanup();
  }
});

test('СтатусФайлы坏掉时当作「没跑过」, 重新锚点而不是崩', async () => {
  const h = await harness();
  try {
    const file = scheduleStatePathOf(h.roots);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, '{ 这不是 JSON', 'utf8');
    const st = await loadScheduleState(h.roots);
    assert.equal(st.corrupted, true);
    assert.equal(st.lastPointAt, null);

    const r = await h.sched.tick();
    assert.equal(r.reason, 'anchored');
    assert.equal(h.calls.backup.length, 0);
  } finally {
    await h.cleanup();
  }
});

// ───────────────────────── ДиалогиМодуль硬闸 ─────────────────────────

test('★ Бэкап по расписанию的Модуль清单里永远没有Диалоги, 哪怕настройк里写了', async () => {
  const h = await harness({
    schedule: { enabled: true, mode: 'interval', hours: 6, moduleIds: ['skills', 'sessions', 'memory'] },
  });
  try {
    await saveScheduleState(h.roots, { lastPointAt: h.clock.t - (6 * HOUR + 60_000) });
    await h.sched.tick();
    assert.equal(h.calls.backup.length, 1);
    assert.deepEqual(h.calls.backup[0].moduleIds, ['skills', 'memory']);
    assert.equal(h.calls.backup[0].moduleIds.includes('sessions'), false);
  } finally {
    await h.cleanup();
  }
});

test('scheduledModuleIds: 没配就用по умолчанию勾选(Диалоги本来就不在по умолчанию里)', () => {
  const ids = scheduledModuleIds({ moduleIds: null });
  assert.ok(ids.includes('skills'));
  assert.ok(ids.includes('config'));
  assert.equal(ids.includes('sessions'), false);
  assert.deepEqual(scheduledModuleIds({ moduleIds: ['sessions'] }), []);
});

// ───────────────────────── Очистка старых пакетов ─────────────────────────

test('★ 按остав份数清掉最旧的包, 主包与两个边车一起删', async () => {
  const h = await harness({
    schedule: { enabled: true, mode: 'interval', hours: 6, keep: 2 },
    listArchiveDir: async () => [
      { name: 'dsh-sync-20261011-030000.tar.gz', mtimeMs: 100 },
      { name: 'dsh-sync-20261012-030000.tar.gz', mtimeMs: 200 },
      { name: 'dsh-sync-20261013-030000.tar.gz', mtimeMs: 300 },
      { name: 'dsh-sync-20261014-030000.tar.gz', mtimeMs: 400 },
    ],
  });
  try {
    // 先造出这四个包的真Файлы
    for (const n of [
      'dsh-sync-20261011-030000.tar.gz',
      'dsh-sync-20261012-030000.tar.gz',
      'dsh-sync-20261013-030000.tar.gz',
      'dsh-sync-20261014-030000.tar.gz',
    ]) {
      await writeFile(join(h.outDir, n), 'x');
      await writeFile(join(h.outDir, `${n}.sha256`), 'x');
      await writeFile(join(h.outDir, `${n}.meta.json`), '{}');
    }
    // 让 runBackup 把包打在同一个Папка里
    h.settings.outDir = h.outDir;
    await saveScheduleState(h.roots, { lastPointAt: h.clock.t - (6 * HOUR + 60_000) });

    const r = await h.sched.tick();
    assert.equal(r.ran, true);
    assert.deepEqual(r.pruned, ['dsh-sync-20261012-030000.tar.gz', 'dsh-sync-20261011-030000.tar.gz']);

    const st = await loadScheduleState(h.roots);
    assert.equal(st.lastPruned.length, 2);
    // 主包与边车都没了
    await assert.rejects(() => readFile(join(h.outDir, 'dsh-sync-20261011-030000.tar.gz'), 'utf8'));
    await assert.rejects(() => readFile(join(h.outDir, 'dsh-sync-20261011-030000.tar.gz.sha256'), 'utf8'));
    await assert.rejects(() => readFile(join(h.outDir, 'dsh-sync-20261011-030000.tar.gz.meta.json'), 'utf8'));
    // 该留的还在
    await readFile(join(h.outDir, 'dsh-sync-20261014-030000.tar.gz'), 'utf8');
  } finally {
    await h.cleanup();
  }
});

test('★ 别人的 tar.gz 一个都不许删(Папка бэкапов可能被填成通用Файлы夹)', async () => {
  const h = await harness({
    schedule: { enabled: true, mode: 'interval', hours: 6, keep: 1 },
    listArchiveDir: async () => [
      { name: 'mysql-dump.tar.gz', mtimeMs: 10 },
      { name: 'photos-backup.tar.gz', mtimeMs: 20 },
      { name: 'dsh-sync-20261014-030000.tar.gz', mtimeMs: 400 },
    ],
  });
  try {
    for (const n of ['mysql-dump.tar.gz', 'photos-backup.tar.gz', 'dsh-sync-20261014-030000.tar.gz']) {
      await writeFile(join(h.outDir, n), 'x');
    }
    h.settings.outDir = h.outDir;
    await saveScheduleState(h.roots, { lastPointAt: h.clock.t - (6 * HOUR + 60_000) });

    const r = await h.sched.tick();
    assert.equal(r.ran, true);
    assert.deepEqual(r.pruned, [], '只有 1 шт.自己的包, keep=1, 不该删任何东西');
    await readFile(join(h.outDir, 'mysql-dump.tar.gz'), 'utf8');
    await readFile(join(h.outDir, 'photos-backup.tar.gz'), 'utf8');
  } finally {
    await h.cleanup();
  }
});

test('keep=0 表示Не очищать(配错一个 0 不该把Бэкап清空)', async () => {
  const h = await harness({
    schedule: { enabled: true, mode: 'interval', hours: 6, keep: 0 },
    listArchiveDir: async () => [
      { name: 'dsh-sync-20261011-030000.tar.gz', mtimeMs: 100 },
      { name: 'dsh-sync-20261012-030000.tar.gz', mtimeMs: 200 },
    ],
  });
  try {
    for (const n of ['dsh-sync-20261011-030000.tar.gz', 'dsh-sync-20261012-030000.tar.gz']) {
      await writeFile(join(h.outDir, n), 'x');
    }
    h.settings.outDir = h.outDir;
    await saveScheduleState(h.roots, { lastPointAt: h.clock.t - (6 * HOUR + 60_000) });
    const r = await h.sched.tick();
    assert.deepEqual(r.pruned, []);
    await readFile(join(h.outDir, 'dsh-sync-20261011-030000.tar.gz'), 'utf8');
  } finally {
    await h.cleanup();
  }
});

test('★ 刚打出来的那份包永远不会被自己清掉(keep=1 也不删)', async () => {
  const h = await harness({
    schedule: { enabled: true, mode: 'interval', hours: 6, keep: 1 },
    // Папка里已有一份「обнов的」别人的包, 让刚打的那份排第二
    listArchiveDir: async () => [
      { name: 'dsh-sync-20261014-120000.tar.gz', mtimeMs: 9e15 },
      { name: 'dsh-sync-20261014-120001.tar.gz', mtimeMs: 1 },
    ],
  });
  try {
    h.settings.outDir = h.outDir;
    await saveScheduleState(h.roots, { lastPointAt: h.clock.t - (6 * HOUR + 60_000) });
    const r = await h.sched.tick();
    assert.equal(r.ran, true);
    const justMade = r.archive.name;
    assert.equal(r.pruned.includes(justMade), false, '不能把自己刚打出来的包删了');
    await readFile(join(h.outDir, justMade), 'utf8');
  } finally {
    await h.cleanup();
  }
});

test('removeArchiveSet: 非自己命名的Файлы直接отклон, 不碰', async () => {
  const h = await harness();
  try {
    await writeFile(join(h.outDir, 'someone-else.tar.gz'), 'x');
    const r = await removeArchiveSet(h.outDir, 'someone-else.tar.gz');
    assert.equal(r.removed, false);
    await readFile(join(h.outDir, 'someone-else.tar.gz'), 'utf8');
  } finally {
    await h.cleanup();
  }
});

// ───────────────────────── Запустить один раз сейчас / 重入 / Статус ─────────────────────────

test('Запустить один раз сейчас: 无视调度点直接跑, 并把该点消费掉', async () => {
  const h = await harness();
  try {
    await saveScheduleState(h.roots, { lastPointAt: h.clock.t }); // 刚锚点, 离到点还早
    const r = await h.sched.runNow();
    assert.equal(r.ran, true);
    assert.equal(h.calls.backup.length, 1);
    const st = await loadScheduleState(h.roots);
    assert.equal(st.lastRunAt, h.clock.t);
    assert.equal(st.lastPointAt, h.clock.t, '刚锚点过, 被消费的点就是锚点本身');
  } finally {
    await h.cleanup();
  }
});

test('★ загрузк跑的时候再来一拍只会拿到 busy, 不会叠第二个包', async () => {
  let release;
  const gate = new Promise((res) => {
    release = res;
  });
  const h = await harness({
    runBackup: async () => {
      await gate;
      return { ok: true, archive: { name: 'dsh-sync-20261014-120000.tar.gz', path: join(h_out(), 'x.tar.gz'), bytes: 1, bytesHuman: '1 B' }, credentials: [] };
    },
  });
  function h_out() {
    return h.outDir;
  }
  try {
    h.settings.outDir = h.outDir;
    await saveScheduleState(h.roots, { lastPointAt: h.clock.t - (6 * HOUR + 60_000) });
    const first = h.sched.tick();
    await new Promise((r) => setTimeout(r, 20));
    const second = await h.sched.tick();
    assert.equal(second.ran, false);
    assert.equal(second.reason, 'busy');
    release();
    const done = await first;
    assert.equal(done.ran, true);
  } finally {
    await h.cleanup();
  }
});

test('status() 给出界面要的: 调度, Статус, 下次运行, 以及为什么现在不跑', async () => {
  const h = await harness();
  try {
    await saveScheduleState(h.roots, { lastPointAt: h.clock.t - (6 * HOUR + 60_000), lastRunAt: h.clock.t - 6 * HOUR });
    const s = await h.sched.status();
    assert.equal(s.schedule.enabled, true);
    assert.equal(s.reason, 'due');
    assert.equal(s.due, true);
    assert.equal(s.nextRunAt, h.clock.t + 6 * HOUR, '与跑完之后算出来的下次время必须一致');
    assert.equal(s.state.lastRunAt, h.clock.t - 6 * HOUR);
    assert.ok(s.statePath.endsWith('schedule.json'));
  } finally {
    await h.cleanup();
  }
});

test('start/stop 幂等, 且重复 start 不会挂两个心跳', async () => {
  const h = await harness({ schedule: { enabled: false } });
  try {
    assert.equal(h.sched.start(), true);
    assert.equal(h.sched.start(), false, '第二次 start 应该是空操作');
    assert.equal(h.sched.stop(), true);
    assert.equal(h.sched.stop(), true);
    assert.equal(h.sched.start(), true, '停掉之后还能再起');
    h.sched.stop();
  } finally {
    await h.cleanup();
  }
});

test('по умолчаниюСтатус对象是「什么都没跑过」, 不是 undefined', () => {
  assert.equal(DEFAULT_SCHEDULE_STATE.lastPointAt, null);
  assert.equal(DEFAULT_SCHEDULE_STATE.lastRunAt, null);
  assert.equal(DEFAULT_SCHEDULE_STATE.runCount, 0);
  assert.equal(DEFAULT_SCHEDULE_STATE.lastError, null);
});

// ───────────────────────── Бэкап по расписанию后自动загрузОблако ─────────────────────────

test('расписани自动загруз: 两个开关任一没开都不调用загруз', async () => {
  for (const cloud of [
    { enabled: false, autoUpload: true },
    { enabled: true, autoUpload: false },
  ]) {
    const uploads = [];
    const h = await harness({
      cloud,
      uploadArchive: async (roots, opts) => {
        uploads.push(opts);
        return { ok: true, files: [] };
      },
    });
    try {
      const r = await h.sched.runNow();
      assert.equal(r.ran, true, 'Бэкап该照跑');
      assert.equal(uploads.length, 0, `enabled=${cloud.enabled} autoUpload=${cloud.autoUpload} 时不该загруз`);
      const st = await loadScheduleState(h.roots);
      assert.equal(st.cloudUpload, null);
      assert.equal(st.cloudError, null);
    } finally {
      await h.cleanup();
    }
  }
});

test('★ расписани自动загруз: 开着就传**刚打好的那一份**, 并把Результат记进Статус', async () => {
  const uploads = [];
  const h = await harness({
    cloud: { enabled: true, autoUpload: true },
    uploadArchive: async (roots, opts) => {
      uploads.push({ roots, opts });
      return {
        ok: true,
        files: [{ name: opts.name }, { name: `${opts.name}.sha256` }, { name: `${opts.name}.meta.json` }],
        remoteDir: 'dsh-backup',
        remoteUrl: 'http://127.0.0.1:1/dav/dsh-backup/',
      };
    },
  });
  try {
    const r = await h.sched.runNow();
    assert.equal(r.ran, true);
    assert.equal(uploads.length, 1, '一次Бэкап只загруз一次');
    const made = (await loadScheduleState(h.roots)).lastResult.name;
    assert.equal(uploads[0].opts.name, made, '要传的就是本次刚создан的那份包, 不能是别的最新包');
    assert.equal(uploads[0].opts.outDir, h.outDir);
    assert.equal(uploads[0].roots, h.roots);

    assert.equal(r.cloudError, null);
    const st = await loadScheduleState(h.roots);
    assert.equal(st.cloudUpload.name, made);
    assert.equal(st.cloudUpload.files, 3);
    assert.equal(st.cloudUpload.remoteDir, 'dsh-backup');
    assert.equal(st.cloudError, null);
    assert.equal(st.lastError, null);
  } finally {
    await h.cleanup();
  }
});

test('★ 自动загрузне удалось: Бэкап仍然算успешн, 只记 cloudError', async () => {
  const h = await harness({
    cloud: { enabled: true, autoUpload: true },
    uploadArchive: async () => {
      const err = new Error('удалотклон(403): Папка只读');
      err.status = 403;
      throw err;
    },
  });
  try {
    const r = await h.sched.runNow();
    assert.equal(r.ran, true, '「Бэкапуспешн」这个事实不能被загрузне удалось改写');
    assert.match(r.cloudError, /403/);

    const st = await loadScheduleState(h.roots);
    assert.equal(st.lastError, null, 'Бэкап本身没有не удалось');
    assert.ok(st.lastResult !== null, 'lastResult 必须是这次успешн的Бэкап');
    assert.equal(st.cloudUpload, null);
    assert.match(st.cloudError, /只读/);
    // 包确实在локальн, 用户还能手动Повторитьзагруз
    await readFile(join(h.outDir, st.lastResult.name), 'utf8');
  } finally {
    await h.cleanup();
  }
});

test('★ загрузне удалось留下的 cloudError 不该粘在下一轮успешн的Результат上', async () => {
  let fail = true;
  const h = await harness({
    cloud: { enabled: true, autoUpload: true },
    uploadArchive: async (roots, opts) => {
      if (fail) throw new Error('网络不通');
      return { ok: true, files: [{ name: opts.name }], remoteDir: 'dsh-backup' };
    },
  });
  try {
    await h.sched.runNow();
    assert.match((await loadScheduleState(h.roots)).cloudError, /网络不通/);

    fail = false;
    h.clock.t += 60_000;
    await h.sched.runNow();
    const st = await loadScheduleState(h.roots);
    assert.equal(st.cloudError, null, '上一轮的не удалосьпричин必须在下一轮被清掉');
    assert.equal(st.cloudUpload.name, st.lastResult.name);
  } finally {
    await h.cleanup();
  }
});
