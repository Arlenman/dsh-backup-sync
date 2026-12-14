/**
 * diff.js 的провер. 
 *
 * 这是全项目最容易出错的地方, 所以**十三种组合逐个断言, 一种不漏**, 
 * 外加一条专门堵「выбор性Бэкап被误判成Удалить」的护栏провер. 
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ACTIONS, describePlan, diffFiles, parseKey } from '../lib/diff.js';

const KEY = 'skills:a/SKILL.md';

/** 造一份「单键」比较, 返回该键的动作.  */
function one({ base = null, ours = null, theirs = null, modules = ['skills'], allowDelete = false }) {
  const pack = (v) => (v === null ? {} : { [KEY]: { sha256: v } });
  const r = diffFiles({
    baseline: pack(base),
    current: pack(ours),
    incoming: pack(theirs),
    modules,
    allowDelete,
  });
  assert.equal(r.actions.length, 1);
  return r.actions[0];
}

// ─────────────────────────────────────────── 十三种组合

test('① Базовая линия无 / локальн无 / 归档有 → Импорт(归档新增)', () => {
  const a = one({ base: null, ours: null, theirs: 't1' });
  assert.equal(a.action, 'import');
});

test('② Базовая линия无 / локальн有 / 归档无 → Оставить локальную версию(локальн新增)', () => {
  const a = one({ base: null, ours: 'o1', theirs: null });
  assert.equal(a.action, 'keep');
});

test('③ Базовая линия无 / локальн有 / 归档有 / содержим相同 → Без изменений', () => {
  const a = one({ base: null, ours: 'x', theirs: 'x' });
  assert.equal(a.action, 'same');
});

test('④ Базовая линия无 / локальн有 / 归档有 / содержим不同 → конфликт', () => {
  const a = one({ base: null, ours: 'o1', theirs: 't1' });
  assert.equal(a.action, 'conflict');
});

test('⑤ 三方完全相同 → Без изменений', () => {
  const a = one({ base: 'b1', ours: 'b1', theirs: 'b1' });
  assert.equal(a.action, 'same');
});

test('⑥ Базовая линия有 / локальн未改 / 归档改了 → Импорт', () => {
  const a = one({ base: 'b1', ours: 'b1', theirs: 't1' });
  assert.equal(a.action, 'import');
});

test('⑦ Базовая линия有 / локальн改了 / 归档未改 → Оставить локальную версию', () => {
  const a = one({ base: 'b1', ours: 'o1', theirs: 'b1' });
  assert.equal(a.action, 'keep');
});

test('⑧ Базовая линия有 / 双方都改且不同 → конфликт', () => {
  const a = one({ base: 'b1', ours: 'o1', theirs: 't1' });
  assert.equal(a.action, 'conflict');
});

test('⑨ Базовая линия有 / 双方都改但Результат相同 → Без изменений(不该报конфликт)', () => {
  const a = one({ base: 'b1', ours: 'o1', theirs: 'o1' });
  assert.equal(a.action, 'same');
});

test('⑩ локальн删了 / 归档未改 → 保持Удалить', () => {
  const a = one({ base: 'b1', ours: null, theirs: 'b1' });
  assert.equal(a.action, 'keep');
});

test('⑪ локальн删了 / 归档改了 → конфликт', () => {
  const a = one({ base: 'b1', ours: null, theirs: 't1' });
  assert.equal(a.action, 'conflict');
});

test('⑫ 双方都删了 → Без изменений', () => {
  const a = one({ base: 'b1', ours: null, theirs: null });
  assert.equal(a.action, 'same');
});

test('⑬ 归档删了 / локальн未改 → по умолчанию保守остав, 不删локальн', () => {
  const a = one({ base: 'b1', ours: 'b1', theirs: null });
  assert.equal(a.action, 'keep', 'по умолчанию allowDelete=false 时必须остав');
  assert.match(a.reason, /удаление не включено/);
});

test('⑬-b 归档删了 / локальн未改 / 显式开Удалить → 才跟随Удалить', () => {
  const a = one({ base: 'b1', ours: 'b1', theirs: null, allowDelete: true });
  assert.equal(a.action, 'delete');
});

test('⑬-c 归档删了 / локальн改了 → 无论是否允许Удалить, 都是конфликт', () => {
  assert.equal(one({ base: 'b1', ours: 'o1', theirs: null, allowDelete: true }).action, 'conflict');
  assert.equal(one({ base: 'b1', ours: 'o1', theirs: null, allowDelete: false }).action, 'conflict');
});

test('十三种存在性组合的动作逐行核对', () => {
  const rows = [
    [null, null, 't1', 'import'],
    [null, 'o1', null, 'keep'],
    [null, 'x', 'x', 'same'],
    [null, 'o1', 't1', 'conflict'],
    ['b1', 'b1', 'b1', 'same'],
    ['b1', 'b1', 't1', 'import'],
    ['b1', 'o1', 'b1', 'keep'],
    ['b1', 'o1', 't1', 'conflict'],
    ['b1', 'o1', 'o1', 'same'],
    ['b1', null, 'b1', 'keep'],
    ['b1', null, 't1', 'conflict'],
    ['b1', null, null, 'same'],
    ['b1', 'b1', null, 'keep'],
  ];
  for (const [base, ours, theirs, expected] of rows) {
    assert.equal(
      one({ base, ours, theirs }).action,
      expected,
      `base=${base} ours=${ours} theirs=${theirs}`,
    );
  }
});

test('真конфликт恰好四种, 缺一不可, 多一不可', () => {
  const conflictCases = [
    ['双方各自新增且содержим不同', null, 'o1', 't1'],
    ['双方都改且Результат不同', 'b1', 'o1', 't1'],
    ['локальн删了, 归档改了它', 'b1', null, 't1'],
    ['归档删了, локальн改了它', 'b1', 'o1', null],
  ];
  for (const [name, base, ours, theirs] of conflictCases) {
    assert.equal(one({ base, ours, theirs, allowDelete: true }).action, 'conflict', name);
  }

  // 每一种конфликт都有「只差一点点」的邻居, 必须落到别的动作上
  const nearMisses = [
    ['双方各自新增但содержим相同', null, 'x', 'x', 'same'],
    ['双方都改但Результат相同', 'b1', 'o1', 'o1', 'same'],
    ['локальн删了, 归档没动', 'b1', null, 'b1', 'keep'],
    ['归档删了, локальн没动', 'b1', 'b1', null, 'delete'],
  ];
  for (const [name, base, ours, theirs, expected] of nearMisses) {
    assert.equal(one({ base, ours, theirs, allowDelete: true }).action, expected, name);
  }
});

// ─────────────────────────────────────────── 护栏: выбор性Бэкап

test('★ 归档未包含的Модуль, 无论локальн怎样都不许删(выбор性Бэкап陷阱)', () => {
  const baseline = { 'sessions:s1/a.jsonl': { sha256: 'b1' } };
  const current = { 'sessions:s1/a.jsonl': { sha256: 'b1' } };
  const incoming = {}; // 归档里只有 skills, 没有 sessions

  const r = diffFiles({ baseline, current, incoming, modules: ['skills'], allowDelete: true });

  assert.equal(r.counts.delete, 0, '绝不能因为归档没含 sessions 就删локальн会话');
  assert.equal(r.counts.skip, 1);
  assert.equal(r.actions[0].action, 'skip');
  assert.match(r.actions[0].reason, /sessions/);
});

test('★ Память与Задачи同树时, 只勾了Задачи不会碰Память', () => {
  const baseline = { 'memory:MEMORY.md': { sha256: 'm1' }, 'todo:TODOS.md': { sha256: 't1' } };
  const current = { 'memory:MEMORY.md': { sha256: 'm2' }, 'todo:TODOS.md': { sha256: 't1' } };
  const incoming = { 'todo:TODOS.md': { sha256: 't2' } };

  const r = diffFiles({ baseline, current, incoming, modules: ['todo'] });
  const byKey = Object.fromEntries(r.actions.map((a) => [a.key, a.action]));
  assert.equal(byKey['memory:MEMORY.md'], 'skip');
  assert.equal(byKey['todo:TODOS.md'], 'import');
});

test('modules 传 null 时不做范围限制(全量归档)', () => {
  const r = diffFiles({
    baseline: {},
    current: { 'sessions:s1/a': { sha256: 'o1' } },
    incoming: {},
    modules: null,
  });
  assert.equal(r.counts.skip, 0);
  assert.equal(r.actions[0].action, 'keep');
});

// ─────────────────────────────────────────── 键与汇总

test('parseKey 只切第一个冒号(Путь里可能有冒号)', () => {
  assert.deepEqual(parseKey('skills:a/SKILL.md'), { moduleId: 'skills', relPath: 'a/SKILL.md' });
  assert.deepEqual(parseKey('config:profiles/desktop/cordis.patch.yml'), {
    moduleId: 'config',
    relPath: 'profiles/desktop/cordis.patch.yml',
  });
});

test('counts 覆盖全部动作且总数等于键数', () => {
  const r = diffFiles({
    baseline: { 'skills:a': { sha256: 'b' } },
    current: { 'skills:a': { sha256: 'b' }, 'skills:new': { sha256: 'n' } },
    incoming: { 'skills:a': { sha256: 't' }, 'skills:b': { sha256: 'x' } },
    modules: ['skills'],
  });
  assert.deepEqual(Object.keys(r.counts).sort(), [...ACTIONS].sort());
  const total = ACTIONS.reduce((n, k) => n + r.counts[k], 0);
  assert.equal(total, 3);
  assert.deepEqual(r.counts, { import: 2, keep: 1, delete: 0, conflict: 0, same: 0, skip: 0 });
});

test('conflicts 与 pending 只挑对应动作', () => {
  const r = diffFiles({
    baseline: { 'skills:a': { sha256: 'b1' }, 'skills:z': { sha256: 'b9' } },
    current: { 'skills:a': { sha256: 'o1' }, 'skills:z': { sha256: 'b9' } },
    incoming: { 'skills:a': { sha256: 't1' }, 'skills:z': { sha256: 'b9' } },
    modules: ['skills'],
  });
  assert.deepEqual(r.conflicts.map((a) => a.key), ['skills:a']);
  assert.deepEqual(r.pending, []);
});

test('describePlan 给出一行摘要', () => {
  const r = diffFiles({
    baseline: {},
    current: { 'skills:a': { sha256: 'o' } },
    incoming: { 'skills:b': { sha256: 't' } },
    modules: ['skills'],
  });
  assert.equal(describePlan(r), 'Импортировано 1 · Оставить локальную версию 1');
  assert.equal(describePlan(diffFiles({ modules: ['skills'] })), 'Различий нет');
});

test('空ввод不炸', () => {
  const r = diffFiles();
  assert.deepEqual(r.actions, []);
  assert.equal(describePlan(r), 'Различий нет');
});

test('★ 传裸哈希串({key: "sha"})与传对象走同一套规则', () => {
  const asObjects = diffFiles({
    baseline: { 'skills:a': { sha256: 'b' } },
    current: { 'skills:a': { sha256: 'o' } },
    incoming: { 'skills:a': { sha256: 'b' } },
  });
  const asStrings = diffFiles({
    baseline: { 'skills:a': 'b' },
    current: { 'skills:a': 'o' },
    incoming: { 'skills:a': 'b' },
  });
  assert.deepEqual(asStrings.counts, asObjects.counts);
  assert.equal(asStrings.counts.keep, 1, '裸串写法也该得出「只有локальн改了」');
  assert.equal(asStrings.actions[0].reason, asObjects.actions[0].reason);

  // 反面对照: 只认对象写法的话, 裸串会被读成「这个键не существует」→ 判成「локальнУдалено」
  const mixed = diffFiles({
    baseline: { 'skills:a': { sha256: 'b' } },
    current: { 'skills:a': 'o' },
    incoming: { 'skills:a': { sha256: 'o' } },
  });
  assert.equal(mixed.counts.same, 1, '裸串里的哈希要被读出来, 不能当成缺失');
  assert.equal(mixed.counts.conflict, 0);
});
