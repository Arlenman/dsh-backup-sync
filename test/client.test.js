/**
 * lib/client.js 的离线契约провер. 
 *
 * на этом компьютере нет打包器, 客户端 bundle 是手写的, 所以「写错 id / require 了не существует的Модуль /
 * inject 了не существует的服务」这类Ошибка**不会在构建期暴露**, 只会在真机Обновить页面时表现为
 * 「条目 pending」→ `web boot: N entries did not activate` → 「应用无法使用」致命восстанов框
 * (第三个кнопк会Бэкап并重置用户的 cordis.patch.yml 与 dsh.profile.bundles). 
 *
 * 所以这里用 node:vm 造一个假的 window.__ModuleLoader__, 把 bundle 原样跑一遍, 
 * 在没有安装任何Плагины的情况下就把契约违反项挡在提交之前. 
 *
 * 契约出处: docs/notes/module-loader-contract.md
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const PROJECT = join(dirname(fileURLToPath(import.meta.url)), '..');
const BUNDLE = join(PROJECT, 'lib', 'client.js');
const PKG = JSON.parse(readFileSync(join(PROJECT, 'package.json'), 'utf8'));

/** 平台种子表(内核 `dsh-web-frontend` 的 `function rM()`, 共 9 项).  */
const SEED = [
  'react',
  'react/jsx-runtime',
  'react-dom',
  'react-dom/client',
  '@deepseek-ai/cordis',
  '@deepseek-ai/dsh-client-store',
  '@deepseek-ai/dsh-client-ui-slots',
  '@deepseek-ai/dsh-client-ui-primitives',
  '@deepseek-ai/dsh-client-ui-dockkit',
];

/** Этот компьютер 0.2.0-rc.2 已知的客户端服务名. inject 里出现这些Примечание混淆了「Модуль id」与「服务名」.  */
const SERVICE_NAMES = [
  'slots',
  'layout',
  'uiWorkspace',
  'locale',
  'shortcuts',
  'remote',
  'configForms',
  'connection',
  'theme',
  'sessions',
  'conversation',
];

/**
 * 极简 React 替身: 只记录树, 不渲染. 
 *
 * 钩子也必须给: 面板组件在渲染函数外被直接调用时, 任何缺失的钩子都会立刻抛
 * 「Invalid hook call」或 undefined is not a function. 这里给的是「只跑一次初始值」
 * 的替身 —— 足够验证首屏结构, 交互逻辑走 renderPanel 纯函数测. 
 */
function makeFakeReact() {
  const createElement = (type, props, ...children) => ({
    type,
    props: props ?? {},
    children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false),
  });
  const useState = (init) => [typeof init === 'function' ? init() : init, () => {}];
  const useEffect = () => {};
  const useCallback = (fn) => fn;
  const useMemo = (fn) => (typeof fn === 'function' ? fn() : fn);
  const useRef = (init) => ({ current: init });
  return { createElement, useState, useEffect, useCallback, useMemo, useRef };
}

/** 把渲染树里的可见文本拼起来.  */
function textOf(node) {
  if (typeof node === 'string') return node;
  if (typeof node === 'number') return String(node);
  if (!node || typeof node !== 'object') return '';
  return (node.children ?? []).map(textOf).join(' ');
}

/** 按 type 收集节点.  */
function findAll(node, predicate, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (predicate(node)) out.push(node);
  for (const child of node.children ?? []) findAll(child, predicate, out);
  return out;
}

/**
 * 递归展开函数组件 —— 等价于 React 渲染, 但不含Статус与副作用. 
 *
 * 不展开的话, `h(Button, ...)`, `h(KeyValues, {pairs})` 这类节点在树里只是个
 * 「type 是函数」的壳, props 里的содержим(pairs/entries/counts)根本不在 children 上, 
 * 断言会全部落空 —— 这是最容易写出「假绿灯」的地方. 
 */
function expand(node) {
  if (Array.isArray(node)) return node.flatMap(expand);
  if (node === null || node === undefined || typeof node !== 'object') return node;
  if (typeof node.type === 'function') {
    return expand(node.type({ ...node.props, children: node.children }));
  }
  return { ...node, children: (node.children ?? []).flatMap(expand) };
}

/** 渲染整个面板并展开到最终 DOM 形状.  */
function renderFull(ui, actions = {}) {
  const { module } = loadBundle();
  return expand(module.__internals.renderPanel(ui, actions));
}

/** 展开后的原生 button 元素.  */
function nativeButtons(tree) {
  return findAll(tree, (n) => n.type === 'button');
}

function buttonByText(tree, label) {
  return nativeButtons(tree).filter((b) => textOf(b).includes(label));
}

/** bundle экспорт的纯函数集合.  */
function internals() {
  return loadBundle().module.__internals;
}

/** 首屏 UI Статус, 可覆盖任意字段.  */
function initialUi(over = {}) {
  return { ...internals().createInitialUiState(), ...over };
}

/** 一份「宿主已经答过话」的 scan Результат, 六个Модуль齐全.  */
function sampleScan() {
  return {
    modules: [
      {
        id: 'skills',
        countKind: 'dir',
        count: 10,
        files: 24,
        bytes: 133_120,
        bytesHuman: '130.0 KB',
        exists: true,
        entries: [
          { relPath: 'cdp-browser-automation/SKILL.md', size: 2048, sizeHuman: '2.0 KB' },
          { relPath: 'cdp-browser-automation/scripts/run.mjs', size: 1024, sizeHuman: '1.0 KB' },
          { relPath: 'win-disk-cleaner/SKILL.md', size: 512, sizeHuman: '512 B' },
        ],
      },
      {
        id: 'plugins',
        countKind: 'file',
        count: 3,
        files: 3,
        bytes: 13_000,
        bytesHuman: '12.7 KB',
        exists: true,
        entries: [
          { relPath: 'package.json', size: 919, sizeHuman: '919 B' },
          { relPath: 'pnpm-lock.yaml', size: 11_800, sizeHuman: '11.5 KB' },
        ],
      },
      {
        id: 'config',
        countKind: 'file',
        count: 2,
        files: 2,
        bytes: 8_700,
        bytesHuman: '8.5 KB',
        exists: true,
        entries: [
          { relPath: 'settings.yaml', size: 5, sizeHuman: '5 B' },
          { relPath: 'AGENTS.md', size: 1400, sizeHuman: '1.4 KB' },
        ],
      },
      { id: 'memory', countKind: 'file', count: 8, files: 8, bytes: 230_000, bytesHuman: '224.6 KB', exists: true, entries: [] },
      { id: 'todo', countKind: 'entry', count: 2, files: 2, bytes: 1_800, bytesHuman: '1.8 KB', exists: true, entries: [] },
      { id: 'sessions', countKind: 'dir', count: 48, files: 48, bytes: 23_700_000, bytesHuman: '22.60 MB', exists: true, entries: [] },
    ],
  };
}

/** 一份 /skills 应答(三个Скиллы, 覆盖「有описан / 只有标题 / Отсутствует SKILL.md」).  */
function sampleSkills() {
  return [
    {
      id: 'cdp-browser-automation',
      name: 'cdp-browser-automation',
      dir: 'cdp-browser-automation',
      path: 'C:\\Users\\x\\.agents\\skills\\cdp-browser-automation',
      description: 'Управляет уже запущенным Chrome по протоколу DevTools.',
      descriptionSource: 'frontmatter',
      hasSkillMd: true,
      files: 2,
      bytes: 3072,
      bytesHuman: '3.0 KB',
      mtimeMs: 1_760_000_000_000,
    },
    {
      id: 'win-disk-cleaner',
      name: 'cleaner',
      dir: 'win-disk-cleaner',
      path: 'C:\\Users\\x\\.agents\\skills\\win-disk-cleaner',
      description: 'cleaner',
      descriptionSource: 'heading',
      hasSkillMd: true,
      files: 1,
      bytes: 512,
      bytesHuman: '512 B',
      mtimeMs: null,
    },
    {
      id: 'loose-notes',
      name: 'loose-notes',
      dir: 'loose-notes',
      path: 'C:\\Users\\x\\.agents\\skills\\loose-notes',
      description: null,
      descriptionSource: 'none',
      hasSkillMd: false,
      files: 1,
      bytes: 128,
      bytesHuman: '128 B',
      mtimeMs: null,
    },
  ];
}

/** 一份 /state 应答里的 scheduleView.  */
function sampleScheduleView(over = {}) {
  return {
    description: 'Ежедневно в 03:00 · Хранить 7 шт.',
    due: false,
    reason: 'not-yet',
    scheduledAt: null,
    nextRunAt: 1_760_500_000_000,
    state: {
      lastPointAt: 1_760_000_000_000,
      lastRunAt: null,
      lastResult: null,
      lastError: null,
      lastArchive: null,
      lastPruned: [],
      runCount: 0,
    },
    statePath: 'C:\\Users\\x\\.dsh\\backup-sync\\schedule.json',
    ...over,
  };
}

/** 一份完整的 /state 应答.  */
function sampleState(over = {}) {
  return {
    ok: true,
    outDir: 'D:\\dsh-backups-sync',
    outDirExists: true,
    archives: [],
    baseline: { path: 'C:\\Users\\x\\.dsh\\backup-sync\\state.json', exists: true, corrupted: false, files: 49, lastSyncAtLocal: '2026-10-13 18:06:57', machine: 'demo-pc', archives: {} },
    sanity: { safe: true, warnings: [] },
    scan: sampleScan(),
    defaults: { moduleIds: ['skills', 'plugins', 'config', 'memory', 'todo'], allModuleIds: ['skills', 'plugins', 'config', 'memory', 'todo', 'sessions'], allowDelete: false, includeBaseline: true },
    settings: {
      outDir: null,
      syncDir: null,
      allowDelete: false,
      includeBaseline: true,
      schedule: { enabled: false, mode: 'daily', at: '03:00', hours: 24, keep: 7, moduleIds: null, includeBaseline: true },
    },
    scheduleView: sampleScheduleView(),
    ...over,
  };
}

/** 一份 /import/preview 应答.  */
function samplePreview(over = {}) {
  return {
    ok: true,
    archive: {
      name: 'dsh-sync-20261013-180657.tar.gz',
      createdAtLocal: '2026-10-13 18:06:57',
      machine: 'demo-pc',
      modules: ['skills', 'plugins', 'config', 'memory', 'todo'],
      totals: { files: 49, bytes: 426_800 },
    },
    baseSource: { used: 'none', localKeys: 0, packKeys: 0, packRead: true, packMachine: 'demo-pc', packLastSyncAt: 0 },
    counts: { import: 49, keep: 0, delete: 0, same: 0, skip: 0, conflict: 0 },
    conflicts: [],
    pending: [],
    actions: [
      { key: 'skills:cdp/SKILL.md', moduleId: 'skills', relPath: 'cdp/SKILL.md', action: 'import', reason: 'Новое в архиве, локально отсутствует' },
      { key: 'config:AGENTS.md', moduleId: 'config', relPath: 'AGENTS.md', action: 'same', reason: 'С обеих сторон без изменений' },
    ],
    canApply: true,
    ...over,
  };
}

/**
 * 在假 window 里执行 bundle, 返回注册信息与「物化后的Модуль」. 
 * @param {{ requireStrict?: boolean, globals?: Record<string, unknown> }} [opts]
 */
function loadBundle(opts = {}) {
  const code = readFileSync(BUNDLE, 'utf8');
  const box = {};
  const context = vm.createContext({
    window: {
      __ModuleLoader__: {
        load(registration) {
          box.registration = registration;
        },
      },
    },
    console,
    ...(opts.globals ?? {}),
  });
  vm.runInContext(code, context, { filename: BUNDLE });

  assert.ok(box.registration, 'bundle 必须调用 window.__ModuleLoader__.load({...})');
  const registration = box.registration;

  const allowed = new Set([...SEED, ...(PKG.dsh?.client?.inject ?? [])]);
  const required = [];
  const fakeReact = makeFakeReact();
  const require = (spec) => {
    required.push(spec);
    if (spec === 'react') return fakeReact;
    if (opts.requireStrict !== false && !allowed.has(spec)) {
      throw new Error(`require("${spec}") missed the module table`);
    }
    return {};
  };

  const module = registration.factory(require);
  return { registration, module, required, fakeReact };
}

/** 造一个记录调用的假 ctx.slots.  */
function makeFakeCtx() {
  const calls = { inject: [], register: [] };
  const ctx = {
    slots: {
      inject(key, callback) {
        calls.inject.push(key);
        // 真实现是「等槽位被声明后再跑 callback」; 这里立刻跑, 等价于槽位已声明. 
        return callback();
      },
      register(options, component) {
        calls.register.push({ options, component });
        return () => {};
      },
    },
  };
  return { ctx, calls };
}

test('bundle 注册的 id 严格等于 package.json 的 name(否则报 loaded without registering)', () => {
  const { registration } = loadBundle();
  assert.equal(registration.id, PKG.name);
  assert.equal(registration.id, 'dsh-backup-sync');
});

test('bundle 只 require 平台种子词或已声明的 boot шт.目', () => {
  const { required } = loadBundle();
  const allowed = new Set([...SEED, ...(PKG.dsh?.client?.inject ?? [])]);
  const offenders = required.filter((spec) => !allowed.has(spec));
  assert.deepEqual(offenders, [], `这些 specifier 不在种子表也不在 dsh.client.inject 里: ${offenders.join(', ')}`);
  assert.ok(required.includes('react'), '应当 require react');
});

test('dsh.client 声明合法: platform 是字符串, inject 是字符串数组且不是服务名', () => {
  const client = PKG.dsh?.client;
  assert.ok(client, 'package.json 必须有 dsh.client');
  assert.equal(typeof client.platform, 'string');
  assert.equal(client.platform, 'web');
  assert.ok(Array.isArray(client.inject), 'dsh.client.inject 必须是数组');
  for (const id of client.inject) {
    assert.equal(typeof id, 'string', `inject 项必须是字符串, получен ${typeof id}`);
    assert.ok(
      !SERVICE_NAMES.includes(id),
      `inject 里写的是Модуль id, 不是 Cordis 服务名; "${id}" 是服务名(服务名要写在 lib/client.js 的 inject 数组里)`,
    );
  }
  // M6 起入口搬进настройк, 客户端只剩「注册 settings.section」这一件事: 
  // bundle 里唯一的 require 是平台种子词 react, 所以 inject 必须为空 ——
  // 留着侧边栏/布局Модуль id 会白送一层跨Версия耦合(新内核若改了Модуль id, 
  // 这个Плагины就会 did not activate, 进而触发「应用无法使用」致命восстанов). 
  assert.deepEqual(client.inject, [], 'dsh.client.inject 必须为空: bundle 只 require react');
  assert.ok(
    !client.inject.some((id) => /sidebar|layout/u.test(id)),
    '入口已搬进настройк, 不许再声明侧边栏/布局Модуль依赖',
  );
});

test('package.json 用 exports["./client"] 暴露客户端 bundle', () => {
  assert.equal(PKG.exports?.['./client'], './lib/client.js');
});

test('Модульэкспорт inject 是 ["slots"], 且不包含任何не существует的服务名', () => {
  const { module } = loadBundle();
  // Внимание:module 是在 vm realm 里создан的, 它的数组原型与宿主不同, 
  // 直接 deepStrictEqual 会因原型不等而Ошибок —— 先展开成宿主数组再比. 
  assert.deepEqual([...module.inject], ['slots']);
  assert.equal(typeof module.apply, 'function');
});

test('★ apply 只注册 settings.section 一个槽位(入口从侧边栏搬进настройк里)', () => {
  const { module } = loadBundle();
  const { ctx, calls } = makeFakeCtx();
  module.apply(ctx);

  assert.deepEqual(calls.inject, ['settings.section']);
  assert.equal(calls.register.length, 1);
  assert.equal(calls.register[0].options.name, 'settings.section');
});

test('★ 侧边栏那一格必须腾出来: 不许再注册 sidebar.panellist / main', () => {
  // 用户明确要求: Синхронизация бэкапов不是高频操作, 占着左侧菜单最上面那一格是浪费, 
  // 那一格要留给以后高频使用的Плагины入口. 
  const { module } = loadBundle();
  const { ctx, calls } = makeFakeCtx();
  module.apply(ctx);

  const names = calls.register.map((r) => r.options.name);
  assert.ok(!names.includes('sidebar.panellist'), '不能再注册侧边栏条目');
  assert.ok(!names.includes('main'), '不能再占用中栏面板位');
  assert.ok(!calls.inject.includes('sidebar.panellist'), '也不该再去等侧边栏槽位');
  assert.ok(!calls.inject.includes('main'), '也不该再去等中栏槽位');
});

test('settings.section 用 list 槽位的必需字段 id, label 是普通字符串', () => {
  const { module } = loadBundle();
  const { ctx, calls } = makeFakeCtx();
  module.apply(ctx);

  const entry = calls.register.find((r) => r.options.name === 'settings.section');
  assert.ok(entry, '必须注册 settings.section');
  assert.equal(typeof entry.options.id, 'string', 'list 槽位必须给 id, 否则 register 直接抛错');
  assert.equal(entry.options.id, 'backup-sync');
  assert.equal(typeof entry.options.order, 'number');
  assert.equal(entry.options.label, 'Синхронизация бэкапов');
  assert.equal(entry.options.locale, undefined, '不传 locale: 没有注册对应字典时标签可能解析不到');
  assert.equal(typeof entry.component, 'function');
});

test('★ 分区排在所有内核分区之后(低频入口不跟Учётная запись/模型/Плагины抢前面的位置)', () => {
  const { module } = loadBundle();
  const { ctx, calls } = makeFakeCtx();
  module.apply(ctx);

  const entry = calls.register.find((r) => r.options.name === 'settings.section');
  // 内核自带: account -10 / general 0 / models 10 / plugins 15 / agent-presets 20. 
  // настройк左栏只有 188px 宽, 9分区已经排满, 新的低频入口应当排在后面. 
  assert.ok(entry.options.order >= 21, `order=${entry.options.order} 排得太靠前`);
});

test('分区组件收到 { close } 也照常渲染(настройк外壳会传 close 进来)', () => {
  const { module } = loadBundle();
  const { ctx, calls } = makeFakeCtx();
  module.apply(ctx);

  const section = calls.register.find((r) => r.options.name === 'settings.section').component;
  for (const props of [{ close: () => {} }, { close: undefined }, {}]) {
    const tree = section(props);
    assert.equal(tree.props['data-dsh-backup-sync'], 'panel');
  }
});

test('面板渲染出六个Модуль卡片, Диалоги卡片标注「Только на этом компьютере · в облако не загружается」', () => {
  const { module } = loadBundle();
  const { ctx, calls } = makeFakeCtx();
  module.apply(ctx);

  const page = calls.register.find((r) => r.options.name === 'settings.section').component;
  const tree = page({});
  const text = textOf(tree);

  for (const label of ['Скиллы', 'Плагины', 'Конфиг', 'Память', 'Задачи', 'Диалоги']) {
    assert.ok(text.includes(label), `面板应包含「${label}」卡片, 实得文本: ${text}`);
  }
  assert.ok(text.includes('Только на этом компьютере · в облако не загружается'), 'Диалоги卡片必须标注「Только на этом компьютере · в облако не загружается」');
  assert.ok(text.includes('Синхронизация бэкапов'), '面板标题应为「Синхронизация бэкапов」');

  // 卡片靠 data-dbs-module 区分 —— 不要再数 borderRadius, 面板里圆角容器不止六处. 
  const cards = findAll(tree, (n) => typeof n.props?.['data-dbs-module'] === 'string');
  assert.equal(cards.length, 6, `应有 6 张Модуль卡片, получен ${cards.length}`);
  assert.deepEqual(
    cards.map((c) => c.props['data-dbs-module']),
    ['skills', 'plugins', 'config', 'memory', 'todo', 'sessions'],
  );
});

test('面板有四个页签, 首屏停在「Бэкап」, 每个页签都能独立渲染而不抛错', () => {
  const { module } = loadBundle();
  const { ctx, calls } = makeFakeCtx();
  module.apply(ctx);
  const page = calls.register.find((r) => r.options.name === 'settings.section').component;
  const I = module.__internals;

  const tree = page({});
  const tabs = findAll(tree, (n) => typeof n.props?.['data-dbs-tab'] === 'string');
  assert.deepEqual(
    tabs.map((t) => t.props['data-dbs-tab']),
    ['backup', 'history', 'import', 'sync'],
  );
  assert.deepEqual(
    tabs.map((t) => textOf(t)),
    ['Бэкап', 'История версий', 'Импорт', 'Синхронизация'],
  );
  assert.equal(
    tabs.find((t) => t.props['data-on'] === '1').props['data-dbs-tab'],
    'backup',
    '首屏应停在「Бэкап」页签',
  );

  for (const tab of ['backup', 'history', 'import', 'sync']) {
    const ui = { ...I.createInitialUiState(), tab };
    assert.doesNotThrow(() => I.renderPanel(ui, {}), `「${tab}」页签渲染不应抛错`);
    const body = findAll(I.renderPanel(ui, {}), (n) => n.props?.['data-dbs-tabbody'] === tab);
    assert.equal(body.length, 1, `「${tab}」页签应有且只有一个содержим容器`);
  }
});

test('★ 未拿到宿主数据时面板也必须完整可读(不能白屏, 不能出现 undefined/NaN)', () => {
  const tree = renderFull(initialUi());
  const text = textOf(tree);

  assert.ok(text.includes('Чтение состояния этого компьютера'), 'загрузк中应有明确提示');
  for (const bad of ['undefined', 'NaN', 'null', '[object Object]']) {
    assert.ok(!text.includes(bad), `首屏不应出现「${bad}」, 实得: ${text}`);
  }
  // 六张卡片仍要在(计数показ为「—」). 
  assert.equal(findAll(tree, (n) => typeof n.props?.['data-dbs-module'] === 'string').length, 6);
});

test('宿主不可用时渲染出Ошибка横幅, 而不是抛错', () => {
  const ui = { ...initialUi(), loading: false, error: 'Не удалось соединиться с хостом' };
  const text = textOf(renderFull(ui));
  assert.ok(text.includes('Произошла ошибка'), '应有Ошибка标题');
  assert.ok(text.includes('Не удалось соединиться с хостом'), '应带上宿主返回的причин');
});

test('★ Путь体检不Пройдена时停用写操作, 并把причин摊开给用户看', () => {
  const ui = {
    ...initialUi(),
    loading: false,
    state: {
      outDir: 'D:\\x',
      outDirExists: false,
      archives: [],
      sanity: { safe: false, warnings: ['Не найдена папка профиля: C:\\nope\\desktop'] },
      scan: { modules: [] },
      defaults: { moduleIds: ['skills'] },
    },
  };
  const tree = renderFull(ui);
  const text = textOf(tree);
  assert.ok(text.includes('Проверка путей не пройдена'), '必须明确告知写操作已停用');
  assert.ok(text.includes('Не найдена папка профиля'), '必须把具体причин列出来');

  const start = buttonByText(tree, 'Начать бэкап');
  assert.equal(start.length, 1);
  assert.equal(start[0].props.disabled, true, '体检不Пройдена时「Начать бэкап」必须отключ');
});

test('Модуль体没有顶层副作用: load() 之外不碰 document', () => {
  const code = readFileSync(BUNDLE, 'utf8');
  // 副作用(含 CSS 注入)必须写在 factory 闭包内, 物化时才跑. 
  // 这里用一个「没有 document 的 window」跑一遍: 只要不抛错, 就Примечание顶层没碰 DOM. 
  const box = {};
  const context = vm.createContext({
    window: { __ModuleLoader__: { load: (r) => { box.registration = r; } } },
    console,
  });
  assert.doesNotThrow(() => vm.runInContext(code, context, { filename: BUNDLE }));
  assert.ok(box.registration, '顶层不应抛错, 且应当完成注册');
});

// ─────────────────────────── 面板 UI 的纯函数与渲染(不需要 React 渲染器)

test('formatBytes 与宿主的 human() 同口径, 且对非法ввод不吐 NaN', () => {
  const I = internals();
  assert.equal(I.formatBytes(0), '0 B');
  assert.equal(I.formatBytes(1023), '1023 B');
  assert.equal(I.formatBytes(1024), '1.0 KB');
  assert.equal(I.formatBytes(426_800), '416.8 KB');
  assert.equal(I.formatBytes(1024 * 1024), '1.00 MB');
  assert.equal(I.formatBytes(23_700_000), '22.60 MB');
  for (const bad of [undefined, null, Number.NaN, -1, '12', {}]) {
    assert.equal(I.formatBytes(bad), '—', `formatBytes(${String(bad)}) 应回退到破折号`);
  }
});

test('formatCount 按 countKind 选单位, 未知количествпоказ破折号而不是 0', () => {
  const I = internals();
  assert.equal(I.formatCount(12, 'entry'), '12 записей');
  assert.equal(I.formatCount(10, 'dir'), '10 шт.');
  assert.equal(I.formatCount(3, 'file'), '3 шт.');
  assert.equal(I.formatCount(null, 'entry'), '— записей');
  assert.equal(I.formatCount(undefined, 'dir'), '— шт.');
  // 未知количеств绝不能показ成 0 —— 那会让用户以为没东西可Бэкап. 
  assert.ok(!I.formatCount(null, 'entry').includes('0'));
});

test('★ по умолчанию勾选: 五个Модуль勾上, 「Диалоги」不勾(локальн专用)', () => {
  const I = internals();
  const selected = I.effectiveSelection(I.createInitialUiState());
  assert.deepEqual([...selected], ['skills', 'plugins', 'config', 'memory', 'todo']);
  assert.ok(!selected.includes('sessions'), 'Диалогипо умолчанию不勾选');
  assert.deepEqual([...I.DEFAULT_SELECTED], ['skills', 'plugins', 'config', 'memory', 'todo']);
});

test('effectiveSelection 优先级: 用户手选 > 宿主по умолчанию > Встроенныйпо умолчанию', () => {
  const I = internals();
  const base = I.createInitialUiState();

  // 宿主有по умолчанию → 用宿主的
  const withHost = { ...base, state: { defaults: { moduleIds: ['skills'] } } };
  assert.deepEqual([...I.effectiveSelection(withHost)], ['skills']);

  // 用户手选 → 压过宿主
  const withUser = { ...withHost, selected: ['memory'] };
  assert.deepEqual([...I.effectiveSelection(withUser)], ['memory']);

  // 宿主也没有 → Встроенныйпо умолчанию
  assert.deepEqual([...I.effectiveSelection(base)], ['skills', 'plugins', 'config', 'memory', 'todo']);

  // 用户显式清空 → 空就是空, 不能悄悄回退到по умолчанию(否则「Отмена全选」按了没用)
  assert.deepEqual([...I.effectiveSelection({ ...withHost, selected: [] })], []);
});

test('requestOutDir: ввод框空就不带Папка(让宿主用настройк/по умолчанию值), 有содержим就去掉首尾空白', () => {
  const I = internals();
  assert.equal(I.requestOutDir(I.createInitialUiState()), undefined);
  assert.equal(I.requestOutDir({ outDir: '   ' }), undefined);
  assert.equal(I.requestOutDir({ outDir: '' }), undefined);
  assert.equal(I.requestOutDir({ outDir: '  D:\\bak  ' }), 'D:\\bak');
  assert.equal(I.requestOutDir({}), undefined);
  assert.equal(I.requestOutDir(null), undefined);
});

test('★ 每个请求Папка的地方都必须走 requestOutDir —— 「История версий」Обновить漏过(真机缺陷回归)', async () => {
  const I = internals();
  const { readFile } = await import('node:fs/promises');
  const src = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8');
  // 别处再出现手写的三元表达式, 就Примечание又有人漏改了一处
  const handWritten = src.split('\n').filter((l) => /ui\.outDir\.trim\(\)\s*===\s*''/.test(l));
  assert.deepEqual(handWritten, [], `仍有手写的Папка三元表达式: \n${handWritten.join('\n')}`);
  assert.equal(I.requestOutDir({ outDir: 'X' }), 'X');
});

test('toggleSelection 不改原数组(React Статус必须换新引用才会重渲染)', () => {
  const I = internals();
  const before = ['skills', 'memory'];
  const after = I.toggleSelection(before, 'todo');
  assert.deepEqual([...before], ['skills', 'memory'], '原数组必须保持不动');
  assert.deepEqual([...after], ['skills', 'memory', 'todo']);
  assert.deepEqual([...I.toggleSelection(after, 'skills')], ['memory', 'todo']);
});

test('computeSelectionSummary 只统计勾选的Модуль, 计数未知时降级而不算成 0', () => {
  const I = internals();
  const modules = I.moduleRows(sampleState());

  const all5 = I.computeSelectionSummary(modules, ['skills', 'plugins', 'config', 'memory', 'todo']);
  assert.equal(all5.modules, 5);
  assert.equal(all5.files, 24 + 3 + 2 + 8 + 2);
  assert.equal(all5.bytes, 133_120 + 13_000 + 8_700 + 230_000 + 1_800);
  assert.equal(all5.bytesHuman, '377.6 KB');
  assert.equal(all5.unknown, 0);

  const onlySkills = I.computeSelectionSummary(modules, ['skills']);
  assert.equal(onlySkills.files, 24);
  assert.deepEqual([...onlySkills.moduleIds], ['skills']);

  const none = I.computeSelectionSummary(modules, []);
  assert.equal(none.modules, 0);
  assert.equal(none.files, 0);

  // 宿主还没答话 → 计数是 null, 必须记进 unknown, 不能当成 0Файлы. 
  const pending = I.computeSelectionSummary(I.fallbackModules(), ['skills', 'plugins']);
  assert.equal(pending.unknown, 2);
  assert.equal(pending.files, 0);
});

test('moduleRows 保持固定показ顺序, 宿主多给的Модуль不会冒出来', () => {
  const I = internals();
  const rows = I.moduleRows({ scan: { modules: [...sampleScan().modules, { id: 'bogus', count: 1, files: 1, bytes: 1 }] } });
  // Внимание:rows 是 vm realm 里造的数组, 先展开成宿主数组再比, 否则 deepStrictEqual 会因原型不等而не удалось. 
  assert.deepEqual(
    [...rows.map((r) => r.id)],
    ['skills', 'plugins', 'config', 'memory', 'todo', 'sessions'],
  );
  // 宿主漏报的Модуль仍要占位(показ「Ещё не подсчитано」), 否则界面会莫名其妙少一张卡片. 
  const partial = I.moduleRows({ scan: { modules: [{ id: 'skills', count: 1, files: 1, bytes: 1 }] } });
  assert.equal(partial.length, 6);
  assert.equal(partial.find((r) => r.id === 'memory').pending, true);
});

test('describeCounts 措辞与宿主一致, 全零时明说「Различий нет」', () => {
  const I = internals();
  assert.equal(I.describeCounts({ import: 49, keep: 0, delete: 0, same: 0, skip: 0, conflict: 0 }), 'Импорт 49');
  assert.equal(
    I.describeCounts({ import: 3, keep: 2, delete: 1, same: 5, skip: 0, conflict: 1 }),
    'Импорт 3 · Оставить локальную версию 2 · Удалить локальную версию 1 · Без изменений 5 · Ожидает решения 1',
  );
  assert.equal(I.describeCounts({ import: 0, keep: 0, delete: 0, same: 0, skip: 0, conflict: 0 }), 'Различий нет');
  assert.equal(I.describeCounts(undefined), 'Различий нет');
});

test('★ конфликтпо умолчанию「未裁决」, 绝不预选任何一侧(预选 = 替用户做决定)', () => {
  const I = internals();
  const conflicts = [
    { key: 'config:AGENTS.md' },
    { key: 'memory:MEMORY.md' },
  ];
  const empty = I.emptyResolutions();
  assert.deepEqual({ ...empty }, {}, '初始裁决表必须是空的');
  assert.equal(I.unresolvedCount(conflicts, empty), 2);

  const allLocal = I.setAllResolutions(conflicts, 'local');
  assert.equal(I.unresolvedCount(conflicts, allLocal), 0);
  assert.deepEqual({ ...allLocal }, { 'config:AGENTS.md': 'local', 'memory:MEMORY.md': 'local' });

  const partial = { 'config:AGENTS.md': 'archive' };
  assert.equal(I.unresolvedCount(conflicts, partial), 1);
});

test('groupActions 按「конфликт→Импорт→Удалить→остав→Пропустить→Без изменений」排, 空组不出现', () => {
  const I = internals();
  const groups = I.groupActions([
    { action: 'same', key: 'a' },
    { action: 'import', key: 'b' },
    { action: 'conflict', key: 'c' },
    { action: 'import', key: 'd' },
  ]);
  assert.deepEqual([...groups.map((g) => g.action)], ['conflict', 'import', 'same']);
  assert.equal(groups.find((g) => g.action === 'import').items.length, 2);
  assert.deepEqual([...I.groupActions([])], []);
  assert.deepEqual([...I.groupActions(undefined)], []);
});

test('shortHash 只截前 12 位, 空值给破折号', () => {
  const I = internals();
  assert.equal(I.shortHash('77ba47961b3d362d969e056eb3d7c257329c4453c9a223ff16e5aaa900b22b3f'), '77ba47961b3d');
  assert.equal(I.shortHash(''), '—');
  assert.equal(I.shortHash(undefined), '—');
});

test('★ joinHint 按 Host 的实际分隔符拼Путь提示(Windows 反斜杠 / Linux 正斜杠)', () => {
  // 真实教训: 同一个 client.js 同时发给 Windows 与 Linux 的 Host. 
  // 原先占位符硬编码 `${outDir}\\dsh-sync-…`, 在 WSL 那台机器上渲染成
  // `/home/allen/dsh-backups-sync\dsh-sync-…` —— 混合分隔符, 用户照着粘贴必не удалось. 
  const I = internals();
  // Windows 风格Папка → 反斜杠
  assert.equal(I.joinHint('D:\\dsh-backups-sync', 'a.tar.gz'), 'D:\\dsh-backups-sync\\a.tar.gz');
  // Linux 风格Папка → 正斜杠
  assert.equal(I.joinHint('/home/allen/dsh-backups-sync', 'a.tar.gz'), '/home/allen/dsh-backups-sync/a.tar.gz');
  // 结尾多余的分隔符先剥掉再拼, 避免出现 `//` 或 `\\`
  assert.equal(I.joinHint('/home/allen/out/', 'a.tar.gz'), '/home/allen/out/a.tar.gz');
  assert.equal(I.joinHint('D:\\out\\', 'a.tar.gz'), 'D:\\out\\a.tar.gz');
  // 有Папка但两种风格都像(UNC `\\wsl$\\…`)→ 按反斜杠
  assert.equal(I.joinHint('\\\\wsl$\\Ubuntu\\home', 'a.tar.gz'), '\\\\wsl$\\Ubuntu\\home\\a.tar.gz');
  // Host 还没回答时不能拼出一个假的根Путь, 只给裸Файлы名
  assert.equal(I.joinHint(undefined, 'a.tar.gz'), 'a.tar.gz');
  assert.equal(I.joinHint('', 'a.tar.gz'), 'a.tar.gz');
  assert.equal(I.joinHint('   ', 'a.tar.gz'), 'a.tar.gz');
});

test('★ 注入的面板 CSS 花括号必须配平(少一个 } 会让其后所有规则静默失效)', () => {
  // 真实教训: dsh-memory-evolve 的 styles.css 在 .mt-pager-info 后多了一个孤立的 }, 
  // 导致该Файлы 113выбор器全部失效, 整个面板「变丑」, 而构建与运行都不报任何错. 
  const css = internals().PANEL_CSS;
  let depth = 0;
  let min = 0;
  for (const ch of css) {
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth < min) min = depth;
    }
  }
  assert.equal(min, 0, 'CSS 里出现了多余的 }(其后的规则会全部失效)');
  assert.equal(depth, 0, `CSS 的 { 与 } количеств不等, 差 ${depth}`);
  assert.ok(css.includes('.dbs-root'), 'CSS 应当定义面板根类');
});

test('ensureStyles 幂等: 注入一次; 没有 document 时不抛错', () => {
  const I = internals();
  assert.doesNotThrow(() => I.ensureStyles(), '没有 document 时应当安静返回');

  const head = { children: [], appendChild(el) { this.children.push(el); } };
  const doc = {
    head,
    createElement: (tag) => ({ tag, id: '', textContent: '' }),
    getElementById: (id) => head.children.find((c) => c.id === id) ?? null,
  };
  const { module } = loadBundle({ globals: { document: doc } });
  module.__internals.ensureStyles();
  module.__internals.ensureStyles();
  assert.equal(head.children.length, 1, '样式只应注入一次');
  assert.equal(head.children[0].id, 'dsh-backup-sync-styles');
  assert.ok(head.children[0].textContent.includes('.dbs-root'), '注入的应当是面板样式');
});

test('apply 会顺带注入样式, 且仍然只注册那一个槽位', () => {
  const head = { children: [], appendChild(el) { this.children.push(el); } };
  const doc = {
    head,
    createElement: (tag) => ({ tag, id: '', textContent: '' }),
    getElementById: (id) => head.children.find((c) => c.id === id) ?? null,
  };
  const { module } = loadBundle({ globals: { document: doc } });
  const { ctx, calls } = makeFakeCtx();
  module.apply(ctx);
  assert.equal(head.children.length, 1, 'apply 应注入样式表');
  assert.deepEqual(calls.register.map((r) => r.options.name), ['settings.section']);
});

test('★ Модуль卡一列到底(настройк分区只有 564px, 两列会把Примечание文字挤成逐字换行)', () => {
  // 2026-10-15 用户实测后要求: **一列就好, 不要两列**. 
  // 真实数字: настройк弹窗固定 800px 宽, 左栏 188px, 分区左右各 24px 内边距
  // → содержим宽 564px(实测面板 559px). 两列时每列约 268px, 
  // 「Манифест зависимостей profile (package.json / lock / .npmrc)」这种长Примечание会被折断成 `.npmr c`. 
  // 一列之后卡片独占整行, Примечание文字按自然断点换行. 
  const css = internals().PANEL_CSS;
  // 先把注释剥掉: 注释里为了讲清причин会写出 @media/@container 字样, 直接匹配原文会误判成规则. 
  const rules = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const grid = rules.match(/\.dbs-grid\{[^}]*\}/)?.[0];
  assert.ok(grid, '应当有 .dbs-grid 规则');
  assert.ok(
    /grid-template-columns:\s*(1fr|repeat\(1\s*,)/.test(grid),
    `网格必须是一列: ${grid}`,
  );
  assert.ok(!/repeat\(\s*[2-9]/.test(grid), `不许再出现多列模板: ${grid}`);
  assert.ok(!/minmax\(/.test(grid), `一列不需要 minmax 自适应列宽: ${grid}`);

  // 一列与宽度无关, 所以**整条容器查询链路一并撤掉**: 
  // 留着 container-type 只会白送一个 `contain:layout` 陷阱(见下一条провер). 
  assert.ok(!/@container/.test(rules), '一列布局不该再用容器查询');
  assert.ok(!/container-type/.test(rules), '一列布局不该再声明查询容器');

  // истори事故: 折行一度写成视口媒体查询, 而视口是 1920px, 永远不命中. 
  const viewportRules = rules.match(/@media[^{]*\{[^@]*\.dbs-grid/g) ?? [];
  assert.deepEqual(viewportRules, [], `网格不许依赖视口宽度折行: ${viewportRules.join(' | ')}`);
});

test('★ настройк分区自己滚(外壳 .options 已是 overflow-y:auto), 面板不能再套一层高度/滚动', () => {
  const css = internals().PANEL_CSS;
  const root = css.match(/\.dbs-root\{[^}]*\}/)?.[0];
  assert.ok(root, '应当有 .dbs-root 规则');
  assert.ok(!/height:\s*100%/.test(root), `height:100% 会在настройк分区里套出第二层滚动条: ${root}`);
  assert.ok(!/overflow-y:\s*auto/.test(root), `面板自己滚动会和外壳的滚动打架: ${root}`);
});

test('★ 浮层必须留在页签容器外面(将来若再引入容器查询, contain:layout 会把 position:fixed 变成相对容器定位)', () => {
  const I = internals();
  const css = I.PANEL_CSS;

  // ① 这是**保险**而不是当下生效的约束: 一列布局已经把 container-type 撤了, 
  //    但结构上「浮层不能塞进页签容器」要一直成立 —— 一旦有人把 container-type
  //    加回页签容器, 塞进去的浮层就会跟着содержим滚, 只盖住面板那一块. 
  //    顺带把最危险的位置钉死: `.dbs-root` 上绝对不能有 container-type. 
  const rootRule = css.match(/\.dbs-root\{[^}]*\}/)?.[0] ?? '';
  assert.ok(rootRule !== '', '应当有 .dbs-root 规则');
  assert.ok(!/container-type/.test(rootRule), `container-type 不能放在 .dbs-root 上: ${rootRule}`);

  // ② 结构上也要成立: 浮层是页签容器的兄弟, 不是子孙. 
  //    必须先展开函数组件 —— Overlay 的 className 写在组件内部, 
  //    不展开的话整棵树里根本找不到 .dbs-overlay(假绿灯高发区). 
  const ui = { ...I.createInitialUiState(), confirmingBackup: true };
  const tree = expand(I.renderPanel(ui, {}));

  const overlays = findAll(tree, (n) => String(n.props?.className ?? '').includes('dbs-overlay'));
  assert.ok(overlays.length > 0, '前提: 确认框应当渲染出一个浮层');

  const bodies = findAll(tree, (n) => n.props?.['data-dbs-tabbody'] !== undefined);
  assert.equal(bodies.length, 1, '应当只有一个页签содержим容器');
  const inside = findAll(bodies[0], (n) => String(n.props?.className ?? '').includes('dbs-overlay'));
  assert.equal(inside.length, 0, '浮层不能放进页签容器里, 否则 position:fixed 会相对它定位');
});

test('★ 弹框配色不许硬编码深色 —— Этот компьютер应用是浅色主题, 深底深字等于不可读', () => {
  // 真实事故: .dbs-dialog 原来写 background:var(--dsh-surface,#1b1b1d), 
  // 而 0.2.0-rc.2 全应用只有一个 --dsh* 变量(--dsh-onboarding-border-angle), 
  // 于是回退色 #1b1b1d 生效 → 浅色主题下弹框变成深底 + 深字, содержим几乎看不见. 
  const css = internals().PANEL_CSS;
  const dialog = css.match(/\.dbs-dialog\{[^}]*\}/)?.[0];
  assert.ok(dialog, '应当有 .dbs-dialog 规则');
  assert.ok(!/#1b1b1d|#1c1c1e|#000\b/.test(dialog), `弹框背景不得回退到硬编码深色: ${dialog}`);
  assert.ok(/var\(--dbs-surface/.test(dialog), '弹框背景应使用运行时解析出的 --dbs-surface');
  assert.ok(/CanvasText/.test(dialog), '应Сохранено CanvasText 作为最后兜底');
  assert.ok(/color-scheme/.test(dialog), '应声明 color-scheme, 让系统色跟随主题');
  // 面板自身也不该出现任何 --dsh-* 变量依赖(应用根本没定义)
  assert.ok(!/var\(--dsh-/.test(css), '不要依赖应用未定义的主题变量');
  assert.ok(/\.dbs-root\{[^}]*color:var\(--dbs-text/.test(css), '面板文字色应来自运行时解析');
});

test('syncTheme 从 body 的实际配色推出 --dbs-surface / --dbs-text', () => {
  const props = {};
  const doc = {
    body: {},
    documentElement: { style: { setProperty: (k, v) => { props[k] = v; } } },
  };
  const { module } = loadBundle({
    globals: {
      document: doc,
      getComputedStyle: () => ({ backgroundColor: 'rgb(255, 255, 255)', color: 'rgb(15, 17, 21)' }),
    },
  });
  module.__internals.syncTheme();
  assert.equal(props['--dbs-surface'], 'rgb(255, 255, 255)');
  assert.equal(props['--dbs-text'], 'rgb(15, 17, 21)');
});

test('syncTheme 遇到透明背景时不写死颜色(交给 Canvas 兜底), 也不抛错', () => {
  const props = {};
  const doc = {
    body: {},
    documentElement: { style: { setProperty: (k, v) => { props[k] = v; } } },
  };
  const { module } = loadBundle({
    globals: {
      document: doc,
      getComputedStyle: () => ({ backgroundColor: 'rgba(0, 0, 0, 0)', color: 'transparent' }),
    },
  });
  assert.doesNotThrow(() => module.__internals.syncTheme());
  assert.deepEqual({ ...props }, {}, '透明色不该被写成具体值');

  // 没有 document 时也必须安静返回
  assert.doesNotThrow(() => internals().syncTheme());
});

// ───────────────────────────────────────── Бэкап页签

test('Бэкап页签: 汇总条只算勾选的Модуль, 六张卡片都有勾选框', () => {
  const ui = { ...initialUi(), loading: false, state: sampleState() };
  const tree = renderFull(ui);
  const text = textOf(tree);

  assert.ok(text.includes('Выбрано модулей: 5'), `汇总条应报告已选Модуль数, 实得: ${text}`);
  assert.ok(text.includes('39 файлов'), '应汇总Файлы数(24+3+2+8+2)');
  assert.ok(text.includes('377.6 KB'), '应汇总Исходный размер');

  // 每张Модуль卡片内部恰好一个勾选框(页面上还有「Базовая линия进包」等其它勾选框, 不能全局数). 
  const cards = findAll(tree, (n) => typeof n.props?.['data-dbs-module'] === 'string');
  assert.equal(cards.length, 6);
  for (const card of cards) {
    const boxes = findAll(card, (n) => n.type === 'input' && n.props.type === 'checkbox');
    assert.equal(boxes.length, 1, `卡片「${card.props['data-dbs-module']}」应恰好一个勾选框, получен ${boxes.length}`);
  }

  const sessionsCard = cards.find((c) => c.props['data-dbs-module'] === 'sessions');
  assert.equal(sessionsCard.props['data-on'], '0', 'Диалоги卡片по умолчанию不选中');
  assert.ok(textOf(sessionsCard).includes('Только на этом компьютере · в облако не загружается'));
  assert.ok(textOf(sessionsCard).includes('48'), 'Диалоги应показ自己的条目数');
  assert.equal(findAll(sessionsCard, (n) => n.type === 'input')[0].props.checked, false, 'Диалогипо умолчанию不勾');

  const skillsCard = cards.find((c) => c.props['data-dbs-module'] === 'skills');
  assert.equal(findAll(skillsCard, (n) => n.type === 'input')[0].props.checked, true, 'Скиллыпо умолчанию勾上');
});

test('★ 一个Модуль都没勾时「Начать бэкап」必须отключ(否则会打出空包)', () => {
  const ui = { ...initialUi(), loading: false, state: sampleState(), selected: [] };
  const tree = renderFull(ui);
  const start = buttonByText(tree, 'Начать бэкап');
  assert.equal(start.length, 1);
  assert.equal(start[0].props.disabled, true);
  assert.ok(textOf(tree).includes('Выбрано модулей: 0'));
});

test('宿主还没答话时「Начать бэкап」也是отключ的(不能拿未知清单去打包)', () => {
  const tree = renderFull(initialUi());
  const start = buttonByText(tree, 'Начать бэкап');
  assert.equal(start[0].props.disabled, true);
});

test('★ Бэкап页签必须有「Пересчитать」кнопк —— 面板只在挂载时取一次数, 否则计数永远是旧的', () => {
  // 用户的工作流: 改完磁盘上的Скиллы/Конфиг → 切回「Синхронизация бэкапов」想看清有几条要Бэкап. 
  // 面板此时不会重新请求, 若没有手动Обновить入口, 汇总条показ的就是改之前的数字 ——
  // 而汇总条的整个意义就是「Бэкап前看清有几条」. 真机截图核对时发现缺这个入口. 
  const ui = { ...initialUi(), loading: false, state: sampleState() };
  let called = 0;
  const tree = renderFull(ui, { refresh: () => { called += 1; } });
  const btn = buttonByText(tree, 'Пересчитать');
  assert.equal(btn.length, 1, 'Бэкап页签应恰好一个「Пересчитать」кнопк');
  btn[0].props.onClick();
  assert.equal(called, 1, '点「Пересчитать」必须真的触发Обновить');
});

test('忙碌时「Пересчитать」也要отключ(避免并发请求互相盖掉Результат)', () => {
  const ui = { ...initialUi(), loading: false, state: sampleState(), busy: 'backup' };
  const tree = renderFull(ui, { refresh: () => {} });
  const btn = buttonByText(tree, 'Пересчитать');
  assert.equal(btn[0].props.disabled, true);
  assert.equal(buttonByText(tree, 'Начать бэкап')[0].props.disabled, true);
});

test('★ Бэкап二次确认把「要备什么, 多大, 放哪, 叫什么名字」一次说清', () => {
  const ui = { ...initialUi(), loading: false, state: sampleState(), confirmingBackup: true };
  const tree = renderFull(ui);
  const text = textOf(tree);

  assert.ok(text.includes('Подтвердить бэкап'), '应弹出二次确认');
  assert.ok(text.includes('5 шт.: Скиллы, Плагины, Конфиг, Память, Задачи'), `应列出Модуль名, 实得: ${text}`);
  assert.ok(text.includes('39'), '应列出Файлы数');
  assert.ok(text.includes('377.6 KB'), '应列出Исходный размер');
  assert.ok(text.includes('D:\\dsh-backups-sync'), '应列出Выходная папка');
  assert.ok(text.includes('dsh-sync-'), '应ПримечаниеИмя пакета按время自动создан');
  assert.ok(text.includes('именуется по времени бэкапа'), '应明确命名规则');
  // 二次确认必须给出「Отмена」与「Подтвердить бэкап」两条出路
  assert.equal(buttonByText(tree, 'Отмена').length, 1);
  assert.equal(buttonByText(tree, 'Подтвердить бэкап').length, 1);
});

test('★ 勾了「Диалоги」时二次确认要明确警告содержим会随包外流', () => {
  const ui = {
    ...initialUi(),
    loading: false,
    state: sampleState(),
    selected: ['skills', 'sessions'],
    confirmingBackup: true,
  };
  const text = textOf(renderFull(ui));
  assert.ok(text.includes('Внимание'), '勾了Диалоги必须给警告');
  assert.ok(text.includes('Диалоги'), '警告要点名是哪个Модуль');
  assert.ok(text.includes('исходные тексты рабочих диалогов'), '要说清风险到底是什么');
});

test('Папка бэкаповввод框: 空值时用宿主的Папка做占位提示', () => {
  const ui = { ...initialUi(), loading: false, state: sampleState() };
  const tree = renderFull(ui);
  const input = findAll(tree, (n) => n.type === 'input' && n.props.id === 'dbs-outdir')[0];
  assert.ok(input, '应有Папка бэкаповввод框');
  assert.equal(input.props.value, '');
  assert.equal(input.props.placeholder, 'D:\\dsh-backups-sync');
});

test('Бэкап завершён后把Имя пакета, Размер, Путь, sha256, Проверка sidecar-файлаРезультат都摆出来', () => {
  const ui = {
    ...initialUi(),
    loading: false,
    state: sampleState(),
    backupResult: {
      ok: true,
      archive: {
        name: 'dsh-sync-20261013-180657.tar.gz',
        path: 'D:\\dsh-backups-sync\\dsh-sync-20261013-180657.tar.gz',
        bytesHuman: '181.9 KB',
        sha256: '77ba47961b3d362d969e056eb3d7c257329c4453c9a223ff16e5aaa900b22b3f',
        modules: ['skills', 'plugins', 'config', 'memory', 'todo'],
        totals: { files: 49, bytes: 426_800 },
      },
      sidecar: { ok: true },
    },
  };
  const text = textOf(renderFull(ui));
  assert.ok(text.includes('Бэкап завершён'));
  assert.ok(text.includes('dsh-sync-20261013-180657.tar.gz'));
  assert.ok(text.includes('181.9 KB'));
  assert.ok(text.includes('77ba47961b3d362d969e056eb3d7c257329c4453c9a223ff16e5aaa900b22b3f'), 'sha256 要完整展示, 方便和边车Файлы对');
  assert.ok(text.includes('Пройдена'), 'Проверка sidecar-файлаРезультат要показ');
  assert.ok(text.includes('49'), 'Файлы数要показ');
});

test('展开某个Модуль能看到逐Файлы清单(含相对Путь与体积), 并且每一行都能点开看содержим', () => {
  // Плагины卡的「Плагины清单」与「Файлы清单」是两条独立链接, 这里测的是后者. 
  const ui = { ...initialUi(), loading: false, state: sampleState(), expanded: { 'plugins:files': true } };
  const opened = [];
  const tree = renderFull(ui, { openFile: (moduleId, relPath) => opened.push([moduleId, relPath]) });
  const text = textOf(tree);
  assert.ok(text.includes('Свернуть файлы'), '展开后кнопк文案应变成「Свернуть файлы」');
  assert.ok(text.includes('package.json'), '应列出相对Путь');
  assert.ok(text.includes('919 B'), '应列出体积');

  const rows = findAll(tree, (n) => n.type === 'li' && n.props['data-dbs-file'] === '1');
  assert.equal(rows.length, 2, '两行都要标成可点');
  assert.equal(rows[0].props.title, 'Нажмите, чтобы посмотреть содержимое: package.json', '悬停要提示这一行能点');
  rows[0].props.onClick();
  assert.deepStrictEqual(
    opened.map((x) => Array.from(x)),
    [['plugins', 'package.json']],
    '点击要把「哪个Модуль的哪个Файлы」原样传出去 —— 宿主的 /file 就是按这两个参数定位的',
  );
});

// ───────────────────────────────────────── Скиллы清单(展开Скиллы卡)

/** 假расписани器版的 clickGate: 可以Синхронизация「让время过去」, 不用真的等 240ms.  */
function fakeGate(delayMs = 240) {
  const timers = [];
  const gate = internals().clickGate(delayMs, {
    setTimeout: (fn, ms) => {
      timers.push({ fn, ms, cleared: false });
      return timers.length;
    },
    clearTimeout: (id) => {
      if (timers[id - 1] !== undefined) timers[id - 1].cleared = true;
    },
  });
  const run = (t) => {
    if (t.cleared !== true) t.fn();
  };
  return { gate, timers, run };
}

test('Скиллы卡展开后按「Скиллы」分行: 一行一个Скиллы, показФайлы数与体积, 不再铺Файлы清单', () => {
  const ui = { ...initialUi(), loading: false, state: sampleState(), expanded: { skills: true }, skills: sampleSkills() };
  const text = textOf(renderFull(ui));
  assert.ok(text.includes('Свернуть скиллы'), 'Скиллы卡的展开кнопк文案要说「Скиллы」, 不能说「Файлы」');
  assert.ok(text.includes('Показать 10 скиллов') === false, '展开后不该还写着「查看」');
  assert.ok(text.includes('cdp-browser-automation'), '要列出имя скилла');
  assert.ok(text.includes('2 файлов · 3.0 KB'), 'Файлы数与体积要一起给');
  assert.ok(text.includes('Наведите курсор, чтобы увидеть описание · Щёлкните, чтобы открыть подробности · Двойной щелчок — скопировать имя скилла'), '三种操作要教给用户');
  assert.ok(!text.includes('scripts/run.mjs'), 'Файлы明细要收进弹窗, 不铺在卡片上');
});

test('Скиллы卡未展开时只给一个「Показать NСкиллы」入口, 且不主动去取清单', () => {
  const ui = { ...initialUi(), loading: false, state: sampleState() };
  const text = textOf(renderFull(ui));
  assert.ok(text.includes('Показать 10 скиллов'), '计数要用宿主给的Скиллы数(10), 不是Файлы数');
  assert.ok(!text.includes('Наведите курсор'), '没展开就不该有清单');
});

test('Скиллы卡: 清单还没取到 / загрузк取 / 取Ошибок 三种Статус都要说清楚', () => {
  const base = { ...initialUi(), loading: false, state: sampleState(), expanded: { skills: true } };
  const idle = renderFull(base);
  assert.equal(findAll(idle, (n) => n.props?.['data-dbs-skills'] === 'idle').length, 1);
  assert.ok(textOf(idle).includes('читается только после раскрытия'));
  assert.equal(findAll(renderFull({ ...base, skillsLoading: true }), (n) => n.props?.['data-dbs-skills'] === 'loading').length, 1);
  const failedTree = renderFull({ ...base, skillsError: 'HTTP 500' });
  assert.equal(findAll(failedTree, (n) => n.props?.['data-dbs-skills'] === 'error').length, 1, 'не удалосьСтатус也要能被定位到');
  const failed = textOf(failedTree);
  assert.ok(failed.includes('Не удалось прочитать список скиллов'), 'не удалось要有标题');
  assert.ok(failed.includes('HTTP 500'), '要带上宿主给的причин');
  assert.ok(failed.includes('будут упакованы как обычно'), 'не удалось要Примечание不影响Бэкап本身');
});

test('Скиллы行: 悬停出описан(title); 没有описан也不留空白', () => {
  const ui = { ...initialUi(), loading: false, state: sampleState(), expanded: { skills: true }, skills: sampleSkills() };
  const rows = findAll(renderFull(ui), (n) => typeof n.props?.['data-dbs-skill'] === 'string');
  assert.equal(rows.length, 3, '三个Скиллы三行');
  assert.equal(rows[0].props.title, 'Управляет уже запущенным Chrome по протоколу DevTools.');
  assert.equal(rows[1].props.title, 'cleaner', '只有标题的Скиллы, 悬停показ标题');
  assert.equal(rows[2].props.title, '(у этого скилла нет описания)', '没有описан要明说, 不能是空 tooltip');
  assert.equal(rows[2].props.className, 'dbs-skill');
});

test('Скиллы行: Отсутствует SKILL.md 要有徽标', () => {
  const ui = { ...initialUi(), loading: false, state: sampleState(), expanded: { skills: true }, skills: sampleSkills() };
  const text = textOf(renderFull(ui));
  assert.ok(text.includes('Отсутствует SKILL.md'), '缺Входной файл的Скиллы要能被一眼看出来');
});

test('Скиллы行: 单击延迟 240ms 才开弹窗(不延迟的话双击копир会先弹一个窗)', () => {
  const { gate, timers, run } = fakeGate();
  const fired = [];
  gate.click(() => fired.push('open'));
  assert.deepStrictEqual(fired, [], '单击不能立刻开弹窗');
  assert.equal(timers.length, 1);
  assert.equal(timers[0].ms, 240);
  assert.equal(gate.pending(), true);
  run(timers[0]);
  assert.deepStrictEqual(fired, ['open']);
  assert.equal(gate.pending(), false, 'расписани器烧完要把句柄清掉, 否则下一行就点不动了');
});

test('Скиллы行: 双击Копировать имя скилла, 不会顺带开弹窗, 之后还能正常单击', () => {
  const { gate, timers, run } = fakeGate();
  const fired = [];
  gate.click(() => fired.push('open')); // 第一次 click
  gate.click(() => fired.push('open')); // 第二次 click —— Отмена待执行的单击
  gate.dblclick(); // 兜底
  timers.forEach(run);
  assert.deepStrictEqual(fired, [], '双击不该开弹窗');
  assert.equal(timers[0].cleared, true, '待执行的单击必须被Отмена');

  // 双击之后门要回到干净Статус
  gate.click(() => fired.push('open'));
  timers.forEach(run);
  assert.deepStrictEqual(fired, ['open'], '双击之后再单击要能正常开弹窗');
});

test('Скиллы行的 onClick / onDoubleClick 分别接到 skillClick / skillDblClick', () => {
  const ui = { ...initialUi(), loading: false, state: sampleState(), expanded: { skills: true }, skills: sampleSkills() };
  const calls = [];
  const tree = renderFull(ui, {
    skillClick: (s) => calls.push(`click:${s.id}`),
    skillDblClick: (s) => calls.push(`dbl:${s.id}`),
  });
  const row = findAll(tree, (n) => n.props?.['data-dbs-skill'] === 'win-disk-cleaner')[0];
  row.props.onClick();
  row.props.onDoubleClick();
  assert.deepStrictEqual(calls, ['click:win-disk-cleaner', 'dbl:win-disk-cleaner']);
});

test('Скиллы弹窗: 给全名字/Папка/Файлы数/Входной файл/описан, 并只列这个Скиллы的Файлы', () => {
  const ui = { ...initialUi(), loading: false, state: sampleState(), skill: sampleSkills()[0] };
  const text = textOf(renderFull(ui));
  assert.ok(text.includes('Скилл: cdp-browser-automation'));
  assert.ok(text.includes('C:\\Users\\x\\.agents\\skills\\cdp-browser-automation'), 'Папка要给绝对Путь');
  assert.ok(text.includes('2 файлов · 3.0 KB'));
  assert.ok(text.includes('Есть SKILL.md'));
  assert.ok(text.includes('Управляет уже запущенным Chrome по протоколу DevTools.'));
  assert.ok(text.includes('Детализация файлов (2 шт.)'));
  assert.ok(text.includes('cdp-browser-automation/scripts/run.mjs'), '要列本Скиллы的Файлы');
  assert.ok(!text.includes('win-disk-cleaner/SKILL.md'), '别的Скиллы的Файлы不能混进来');
  assert.ok(text.includes('Копировать имя скилла'), '弹窗里也要能Копировать имя скилла');
});

test('Скиллы弹窗: Копировать имя скилла的反馈只出现在Скиллы区, 不串到Файлы弹窗', () => {
  const ui = {
    ...initialUi(),
    loading: false,
    state: sampleState(),
    skill: sampleSkills()[0],
    copyFeed: { skill: { ok: true, how: 'clipboard', label: 'cdp-browser-automation' } },
  };
  const tree = renderFull(ui);
  const feeds = findAll(tree, (n) => n.props?.['data-dbs-copyfeed'] === 'skill');
  assert.equal(feeds.length, 1);
  assert.ok(textOf(feeds[0]).includes('Скопировано имя скилла: cdp-browser-automation'));
  assert.equal(findAll(tree, (n) => n.props?.['data-dbs-copyfeed'] === 'file').length, 0);
});

// ───────────────────────────────────────── Плагины清单(Показать плагины, 不是只列清单Файлы)

/** 一份 /plugins 应答里的 plugins: 五行覆盖「Включён / Встроенный / Только зависимость / Не установлен / Локальная папка」.  */
function samplePlugins() {
  return [
    {
      name: 'dsh-notify-me',
      title: 'Уведомления',
      titleSource: 'zh',
      version: '1.5.3',
      spec: '^1.5.3',
      description: 'Системные уведомления при одобрении, вопросах и завершении ответов',
      kind: 'third-party',
      bundled: true,
      installed: true,
      local: false,
      dir: 'C:\\Users\\x\\.dsh\\profiles\\desktop\\node_modules\\dsh-notify-me',
    },
    {
      name: '@deepseek-ai/dsh-base',
      title: 'Base bundle',
      titleSource: 'en',
      version: '0.2.0-rc.2',
      spec: null,
      description: null,
      kind: 'builtin',
      bundled: true,
      installed: false,
      local: false,
      dir: 'C:\\Users\\x\\.dsh\\profiles\\desktop\\node_modules\\@deepseek-ai\\dsh-base',
    },
    {
      name: 'dsh-backup-sync',
      title: 'dsh-backup-sync',
      titleSource: 'name',
      version: '0.2.0',
      spec: 'link:D:/dsh-work/dsh-backup-sync',
      description: 'Синхронизация настроек и скиллов DSH на другой компьютер',
      kind: 'third-party',
      bundled: true,
      installed: true,
      local: true,
      dir: 'C:\\Users\\x\\.dsh\\profiles\\desktop\\node_modules\\dsh-backup-sync',
    },
    {
      name: 'cosmokit',
      title: 'cosmokit',
      titleSource: 'name',
      version: '4.0.4',
      spec: '^4.0.4',
      description: null,
      kind: 'third-party',
      bundled: false,
      installed: true,
      local: false,
      dir: 'C:\\Users\\x\\.dsh\\profiles\\desktop\\node_modules\\cosmokit',
    },
    {
      name: 'dsh-gone',
      title: 'dsh-gone',
      titleSource: 'name',
      version: null,
      spec: '^1.0.0',
      description: null,
      kind: 'third-party',
      bundled: true,
      installed: false,
      local: false,
      dir: 'C:\\Users\\x\\.dsh\\profiles\\desktop\\node_modules\\dsh-gone',
    },
  ];
}

/** 一份 /plugins 应答里的元信息.  */
function samplePluginsMeta(over = {}) {
  return {
    profile: 'desktop',
    profileDir: 'C:\\Users\\x\\.dsh\\profiles\\desktop',
    bundles: ['@deepseek-ai/dsh-base', 'dsh-notify-me', 'dsh-backup-sync', 'dsh-gone'],
    totals: { all: 5, enabled: 4, thirdParty: 4, standalone: 3, missing: 1 },
    dependencyOnly: ['cosmokit'],
    orphans: [],
    ...over,
  };
}

/** Плагины卡展开, 清清单已取到的界面.  */
function pluginUi(over = {}) {
  return {
    ...initialUi(),
    loading: false,
    state: sampleState(),
    expanded: { plugins: true },
    plugins: samplePlugins(),
    pluginsMeta: samplePluginsMeta(),
    ...over,
  };
}

test('★ Плагины卡展开后列的是Плагины本身(名字 + Версия + Статус), 不是三个清单Файлы', () => {
  const text = textOf(renderFull(pluginUi()));
  assert.ok(text.includes('Свернуть плагины'), '展开кнопк要换成「Свернуть плагины」');
  assert.ok(text.includes('Уведомления'), '要能看到Плагины在настройк里показ的那个名字');
  assert.ok(text.includes('v1.5.3'), 'Версия要能看到');
  assert.ok(text.includes('Наведите курсор, чтобы увидеть описание · Щёлкните, чтобы открыть подробности · Двойной щелчок — скопировать имя плагина'), '三种操作要教给用户');
  assert.ok(text.includes('Показать 2 файлов'), 'Файлы清单是另一条链接, 不能因为列了Плагины就消失');
  assert.ok(!text.includes('Свернуть файлы'), 'Файлы清单没展开就不该показ它的收起кнопк');
  assert.ok(!text.includes('pnpm-workspace.yaml'), '清单Файлы明细要留在Файлы链接里, 不铺在Плагины行下面');
});

test('Плагины卡: 清单还没取到时кнопк说「Показать плагины」, 不编一个数字出来', () => {
  const text = textOf(renderFull({ ...initialUi(), loading: false, state: sampleState() }));
  assert.ok(text.includes('Показать плагины'), '没取到清单时只能说「Показать плагины」');
  assert.ok(!/Показать \d+ плагинов/.test(text), '数字要等真取到了才写');
  assert.ok(!text.includes('Наведите курсор'), '没展开就不该有清单');
});

test('Плагины卡: 清单取到后收起, кнопк要带上真正的количеств', () => {
  const text = textOf(renderFull({ ...pluginUi(), expanded: {} }));
  assert.ok(text.includes('Показать 5 плагинов'), 'количеств取宿主给的Плагины行数, 不是Файлы数');
  assert.ok(!text.includes('Свернуть плагины'));
});

test('Плагины卡: 三种Статус都说清楚(没取 / загрузк取 / 取не удалось), не удалось要能Повторить', () => {
  const base = { ...pluginUi(), plugins: null, pluginsMeta: null };
  const idle = renderFull(base);
  assert.equal(findAll(idle, (n) => n.props?.['data-dbs-plugins'] === 'idle').length, 1);
  assert.ok(textOf(idle).includes('читается только после раскрытия'));

  const loading = renderFull({ ...base, pluginsLoading: true });
  assert.equal(findAll(loading, (n) => n.props?.['data-dbs-plugins'] === 'loading').length, 1);
  assert.ok(textOf(loading).includes('Чтение списка плагинов'));

  const failedTree = renderFull({ ...base, pluginsError: 'HTTP 500' });
  assert.equal(findAll(failedTree, (n) => n.props?.['data-dbs-plugins'] === 'error').length, 1);
  const failed = textOf(failedTree);
  assert.ok(failed.includes('Не удалось прочитать список плагинов'), 'не удалось要有标题');
  assert.ok(failed.includes('HTTP 500'), '要带上宿主给的причин');
  assert.ok(failed.includes('будут упакованы как обычно'), 'не удалось要Примечание不影响Бэкап本身');
  assert.ok(buttonByText(failedTree, 'Повторить') !== null, 'не удалось要能当场Повторить');
});

test('Плагины行: 徽标要能一眼分出「Включён / Только зависимость / Не установлен / Встроенный / Локальная папка」', () => {
  const tree = renderFull(pluginUi());
  const rows = findAll(tree, (n) => typeof n.props?.['data-dbs-plugin'] === 'string');
  assert.equal(rows.length, 5, '五行Плагины');
  const byName = (name) => textOf(rows.find((r) => r.props['data-dbs-plugin'] === name));

  const notify = byName('dsh-notify-me');
  assert.ok(notify.includes('Уведомления'));
  assert.ok(notify.includes('dsh-notify-me'), '标题来自语言Файлы时要同时给出Имя пакета, 用户才能和 npm / 清单对上');
  assert.ok(notify.includes('v1.5.3'));
  assert.ok(notify.includes('Включён'));
  assert.ok(!notify.includes('Только зависимость') && !notify.includes('Не установлен'));

  assert.ok(byName('@deepseek-ai/dsh-base').includes('Встроенный'), 'Встроенный bundle 要标出来(它不在 profile 的 node_modules 里)');
  assert.ok(
    byName('@deepseek-ai/dsh-base').includes('Поставляется с ядром'),
    'Встроенный bundle не удалось прочитатьВерсия是正常的, 要说「Поставляется с ядром」, 不能说「Не установлен」',
  );
  assert.ok(
    !byName('@deepseek-ai/dsh-base').includes('Не установлен'),
    'Встроенный bundle 本来就不在 profile 的 node_modules 里 —— 标成「Не установлен」会让每一台好机器都像坏了',
  );

  assert.ok(byName('cosmokit').includes('Только зависимость'), '只在 dependencies 里的包宿主不会挂载');
  assert.ok(byName('dsh-backup-sync').includes('Локальная папка'), 'link: 装的是Этот компьютерПапка, 换机不能照搬');
  assert.ok(byName('dsh-gone').includes('Не установлен'), 'bundles 里声明了但没装上');
});

test('Плагины行: 悬停出Примечание; 没有Примечание也不留空白', () => {
  const tree = renderFull(pluginUi());
  const rows = findAll(tree, (n) => typeof n.props?.['data-dbs-plugin'] === 'string');
  const tip = (name) => rows.find((r) => r.props['data-dbs-plugin'] === name).props.title;
  assert.equal(tip('dsh-notify-me'), 'Системные уведомления при одобрении, вопросах и завершении ответов');
  assert.equal(tip('dsh-gone'), '(у этого плагина нет описания)', '没有Примечание要明说, 不能是空 tooltip');
  assert.equal(rows.find((r) => r.props['data-dbs-plugin'] === 'cosmokit').props.className, 'dbs-skill');
});

test('Плагины卡: 合计与两条提醒(Только зависимость / 装了但没写进清单)都要给', () => {
  const text = textOf(renderFull(pluginUi()));
  assert.ok(text.includes('4 включено'), '合计取 totals.enabled');
  assert.ok(text.includes('всего 5'));
  assert.ok(text.includes('1 объявлено, но не установлено'), '缺包количеств要说出来(只数第三方, Встроенный bundle 不算缺)');
  assert.ok(text.includes('C:\\Users\\x\\.dsh\\profiles\\desktop'), 'КонфигПапка要给绝对Путь, 方便对照');
  assert.ok(text.includes('Ещё 1 пакетов являются только зависимостями'), '仅在 dependencies 里的要单独提一句');
  assert.ok(text.includes('cosmokit'));

  const orphan = textOf(
    renderFull(pluginUi({ pluginsMeta: samplePluginsMeta({ orphans: ['dsh-leftover'] }) })),
  );
  assert.ok(orphan.includes('В node_modules есть 1 плагинов DSH, не указанных в списке'), '装了但清单里没声明的要点名');
  assert.ok(orphan.includes('dsh-leftover'));
});

test('Плагины行的 onClick / onDoubleClick 分别接到 pluginClick / pluginDblClick', () => {
  const calls = [];
  const tree = renderFull(pluginUi(), {
    pluginClick: (p) => calls.push(`click:${p.name}`),
    pluginDblClick: (p) => calls.push(`dbl:${p.name}`),
  });
  const row = findAll(tree, (n) => n.props?.['data-dbs-plugin'] === 'dsh-notify-me')[0];
  row.props.onClick();
  row.props.onDoubleClick();
  assert.deepStrictEqual(calls, ['click:dsh-notify-me', 'dbl:dsh-notify-me']);
});

test('Плагины弹窗: Имя пакета / Версия / источник / 是否включ / 装在哪 / Примечание, 并只列这个Плагины的字段', () => {
  const ui = { ...initialUi(), loading: false, state: sampleState(), plugin: samplePlugins()[0] };
  const text = textOf(renderFull(ui));
  assert.ok(text.includes('Плагин: Уведомления'));
  assert.ok(text.includes('dsh-notify-me'));
  assert.ok(text.includes('1.5.3'));
  assert.ok(text.includes('^1.5.3'), '依赖里写的范围也要给, 方便对照清单');
  assert.ok(text.includes('Включён (есть в bundles в profile, хост его смонтирует)'));
  assert.ok(text.includes('C:\\Users\\x\\.dsh\\profiles\\desktop\\node_modules\\dsh-notify-me'), 'Место установки要给绝对Путь');
  assert.ok(text.includes('Системные уведомления при одобрении, вопросах и завершении ответов'));
  assert.ok(text.includes('Копировать имя плагина'), '弹窗里也要能Копировать имя плагина');
  assert.ok(text.includes('Установлен из npm') === false, '不要写没根据的источник');
});

test('Плагины弹窗: 没装上的Плагины要说清后果, 不能只说一句「没装」', () => {
  const gone = samplePlugins().find((p) => p.name === 'dsh-gone');
  const text = textOf(renderFull({ ...initialUi(), loading: false, state: sampleState(), plugin: gone }));
  assert.ok(text.includes('Не установлен (объявлен в bundles, но на этом компьютере его нет)'));
  assert.ok(text.includes('Зависимость не установилась'), '要说清后果: 这个Плагины此刻是关着的');
});

test('Плагины弹窗: Встроенный bundle не удалось прочитатьВерсия不算异常, 别吓唬用户说「没装上」', () => {
  const base = samplePlugins().find((p) => p.name === '@deepseek-ai/dsh-base');
  const text = textOf(renderFull({ ...initialUi(), loading: false, state: sampleState(), plugin: base }));
  assert.ok(text.includes('Поставляется с ядром'), 'Статус要Примечание它由内核挂载');
  assert.ok(text.includes('Встроенный bundle DSH (идёт с ядром)'), 'Тип一行照旧');
  assert.ok(!text.includes('Зависимость не установилась'), 'Встроенный bundle 不在 node_modules 是设计如此, 不能报成依赖没装上');
  assert.ok(!text.includes('Не установлен (объявлен в bundles'));
});

test('Плагины弹窗: Копировать имя плагина的反馈只出现在Плагины区, 不串到Скиллы / Файлы弹窗', () => {
  const ui = {
    ...initialUi(),
    loading: false,
    state: sampleState(),
    plugin: samplePlugins()[0],
    copyFeed: { plugin: { ok: true, how: 'clipboard', label: 'dsh-notify-me' } },
  };
  const tree = renderFull(ui);
  const feeds = findAll(tree, (n) => n.props?.['data-dbs-copyfeed'] === 'plugin');
  assert.equal(feeds.length, 1);
  assert.ok(textOf(feeds[0]).includes('Скопировано имя плагина: dsh-notify-me'));
  assert.equal(findAll(tree, (n) => n.props?.['data-dbs-copyfeed'] === 'skill').length, 0);
});

test('Плагины卡: Файлы清单是独立的一条链接, 能单独展开(Плагины行与Файлы行互不遮挡)', () => {
  const text = textOf(renderFull({ ...pluginUi(), expanded: { 'plugins:files': true } }));
  assert.ok(text.includes('Свернуть файлы'), 'Файлы清单自己也有展开态');
  assert.ok(text.includes('Показать 5 плагинов'), 'Файлы清单展开时Плагины清单仍是收起的');
  assert.ok(text.includes('pnpm-lock.yaml'), 'Файлы明细还在原处, 能逐条点开');
  assert.ok(!text.includes('Наведите курсор'), '两个清单不互相带出');
});

// ───────────────────────────────────────── Содержимое файла弹窗

const FILE_VIEW_OK = {
  viewable: true,
  reason: null,
  guard: null,
  moduleId: 'config',
  relPath: 'settings.yaml',
  absPath: 'C:\\Users\\x\\.dsh\\settings.yaml',
  bytes: 5,
  mtimeMs: 1_760_000_000_000,
  text: 'a: 1\n',
  truncated: false,
  binary: false,
};

test('Файлы弹窗: 能看就показсодержим, 并给「Копировать содержимое」кнопк', () => {
  const ui = { ...initialUi(), loading: false, state: sampleState(), file: { moduleId: 'config', relPath: 'settings.yaml' }, fileView: FILE_VIEW_OK };
  const tree = renderFull(ui);
  const text = textOf(tree);
  assert.ok(text.includes('Посмотреть файл'));
  assert.ok(text.includes('C:\\Users\\x\\.dsh\\settings.yaml'), '要показ真实绝对Путь');
  assert.ok(text.includes('5 B (5 байт)'), '字节数要给, 方便判断是不是读全了');
  const pre = findAll(tree, (n) => n.props?.['data-dbs-filetext'] === '1');
  assert.equal(pre.length, 1);
  assert.deepStrictEqual(Array.from(pre[0].children), ['a: 1\n'], 'содержим要原样渲染');
  assert.ok(buttonByText(tree, 'Копировать содержимое').length === 1);
});

test('Файлы弹窗: 被Защитный барьер拦下时不показсодержим, 只给причин和脱敏片段', () => {
  const ui = {
    ...initialUi(),
    loading: false,
    state: sampleState(),
    file: { moduleId: 'plugins', relPath: '.npmrc' },
    fileView: {
      viewable: false,
      reason: 'Содержимое похоже на учётные данные (предположительно npm token), показ отклонён.',
      guard: { id: 'Защитный барьер', excerpt: 'npm_Ab…UV' },
      moduleId: 'plugins',
      relPath: '.npmrc',
      absPath: 'C:\\Users\\x\\.dsh\\profiles\\desktop\\.npmrc',
      bytes: 54,
      mtimeMs: null,
      text: null,
      truncated: false,
      binary: false,
    },
  };
  const tree = renderFull(ui);
  const text = textOf(tree);
  assert.ok(text.includes('Этот файл нельзя посмотреть здесь'));
  assert.ok(text.includes('похоже на учётные данные'), '要给出宿主的причин');
  assert.ok(text.includes('Защитный барьер') && text.includes('npm_Ab…UV'), '要给脱敏后的片段');
  assert.equal(findAll(tree, (n) => n.props?.['data-dbs-filetext'] === '1').length, 0, '被拦下时绝不能渲染содержим');
  assert.equal(buttonByText(tree, 'Копировать содержимое').length, 0, '被拦下时不给копиркнопк');
  assert.equal(buttonByText(tree, 'Закрыть').length, 1, '但一定要能关掉');
});

test('Файлы弹窗: 截断要明说, 别让用户以为Файлы就这么长', () => {
  const ui = {
    ...initialUi(),
    loading: false,
    state: sampleState(),
    file: { moduleId: 'config', relPath: 'AGENTS.md' },
    fileView: { ...FILE_VIEW_OK, relPath: 'AGENTS.md', bytes: 900_000, truncated: true, text: '# 全局约定\n' },
  };
  const text = textOf(renderFull(ui));
  assert.ok(text.includes('Файл слишком большой, показана только часть в начале'));
  assert.ok(text.includes('не более 512 KB'));
  assert.ok(text.includes('878.9 KB'), '要报出完整Файлы多大');
});

test('Файлы弹窗: 二进制Файлы要提醒содержим可能没意义', () => {
  const ui = {
    ...initialUi(),
    loading: false,
    state: sampleState(),
    file: { moduleId: 'skills', relPath: 'x/blob.bin' },
    fileView: { ...FILE_VIEW_OK, moduleId: 'skills', relPath: 'x/blob.bin', binary: true, text: 'PK\u0003\u0004' },
  };
  assert.ok(textOf(renderFull(ui)).includes('Похоже, этот файл бинарный'));
});

test('Файлы弹窗: 还没答话时показ「Чтение…」, не удалось时把причин留在弹窗里', () => {
  const base = { ...initialUi(), loading: false, state: sampleState(), file: { moduleId: 'config', relPath: 'settings.yaml' } };
  assert.ok(textOf(renderFull(base)).includes('Чтение…'));
  const failed = textOf(renderFull({ ...base, fileError: 'Сеанс истёк (HTTP 401)' }));
  assert.ok(failed.includes('Не удалось прочитать'));
  assert.ok(failed.includes('Сеанс истёк'));
});

test('Файлы弹窗: Копировать содержимое的反馈只出现在Файлы弹窗', () => {
  const ui = {
    ...initialUi(),
    loading: false,
    state: sampleState(),
    file: { moduleId: 'config', relPath: 'settings.yaml' },
    fileView: FILE_VIEW_OK,
    copyFeed: { file: { ok: true, how: 'clipboard', label: '5 символов' } },
  };
  const tree = renderFull(ui);
  const feeds = findAll(tree, (n) => n.props?.['data-dbs-copyfeed'] === 'file');
  assert.equal(feeds.length, 1);
  assert.ok(textOf(feeds[0]).includes('Скопировано Содержимое файла: 5 символов'));
});

// ───────────────────────────────────────── Бэкап по расписанию

test('Бэкап по расписанию: по умолчаниюЗакрыть, 只给开关和一行摘要, 不铺表单', () => {
  const ui = { ...initialUi(), loading: false, state: sampleState() };
  const tree = renderFull(ui);
  const card = findAll(tree, (n) => n.props?.['data-dbs-sched'] === '1');
  assert.equal(card.length, 1, 'Бэкап页要有Бэкап по расписанию卡片');
  const text = textOf(card[0]);
  assert.ok(text.includes('Бэкап по расписанию'));
  assert.ok(text.includes('Выключено · Хранить 7 шт.'), '摘要要说清当前是关的, остав几份');
  assert.ok(!text.includes('Следующий запуск:'), '没开就不该показ下次运行время');
  assert.equal(findAll(tree, (n) => n.props?.id === 'dbs-sched-enabled').length, 1);
  assert.equal(findAll(tree, (n) => n.props?.id === 'dbs-sched-mode').length, 0);
});

test('Бэкап по расписанию: 开关по умолчанию不勾选', () => {
  const tree = renderFull({ ...initialUi(), loading: false, state: sampleState() });
  const box = findAll(tree, (n) => n.props?.id === 'dbs-sched-enabled')[0];
  assert.equal(box.props.type, 'checkbox');
  assert.equal(box.props.checked, false, 'Бэкап по расписанию必须по умолчаниюЗакрыть —— 无人值守地自动写盘不能是по умолчанию行为');
});

test('Бэкап по расписанию: 开启后给Частота/время/остав份数/下次运行/上次Результат/两个кнопк', () => {
  const ui = {
    ...initialUi(),
    loading: false,
    state: sampleState(),
    sched: { enabled: true, mode: 'daily', at: '03:00', hours: 24, keep: 7 },
    schedView: sampleScheduleView({ nextRunAt: new Date(2026, 9, 15, 3, 0, 0).getTime() }),
  };
  const tree = renderFull(ui);
  const text = textOf(tree);
  assert.ok(text.includes('Ежедневно в 03:00 · Хранить 7 шт.'));
  assert.ok(text.includes('Следующий запуск:') && text.includes('2026-10-15 03:00'), '开启后必须показ下次运行время');
  assert.ok(text.includes('Предыдущий запуск: Ещё не запускался'));
  assert.equal(findAll(tree, (n) => n.props?.id === 'dbs-sched-mode').length, 1);
  const at = findAll(tree, (n) => n.props?.id === 'dbs-sched-at')[0];
  assert.equal(at.props.type, 'time');
  assert.equal(at.props.value, '03:00');
  assert.equal(findAll(tree, (n) => n.props?.id === 'dbs-sched-keep').length, 1);
  assert.equal(buttonByText(tree, 'Сохранить настройки расписания').length, 1);
  assert.equal(buttonByText(tree, 'Запустить один раз сейчас').length, 1);
});

test('★ Бэкап по расписанию: Отмена勾选后仍然给得出「Сохранить настройки расписания」——否则「关掉」这件事根本存不下去', () => {
  // 真机驱动 step15 抓到的: Закрыть态原来只渲染一句Примечание, сохранкнопк在开启分支里, 
  // 于是一Отмена勾选, 表单连同сохранкнопк一起消失, 用户点不到任何кнопк. 
  const ui = {
    ...initialUi(),
    loading: false,
    state: sampleState(),
    sched: { enabled: false, mode: 'interval', at: '03:00', hours: 6, keep: 3, moduleIds: null },
    schedDirty: true,
  };
  const tree = renderFull(ui);
  assert.equal(buttonByText(tree, 'Сохранить настройки расписания').length, 1, 'Закрыть + 有Не сохранён改动时必须给сохранкнопк');
  assert.equal(buttonByText(tree, 'Запустить один раз сейчас').length, 0, '关着的时候不铺「Запустить один раз сейчас」, 免得和Бэкап页签的кнопк重复');
  assert.ok(textOf(tree).includes('Есть несохранённые изменения'));
  assert.equal(findAll(tree, (n) => n.props?.['data-dbs-sched-dirty'] === '1').length, 1);
});

test('Бэкап по расписанию: Закрыть且无改动时不铺кнопк(по умолчаниюСтатус保持干净)', () => {
  const tree = renderFull({ ...initialUi(), loading: false, state: sampleState() });
  assert.equal(buttonByText(tree, 'Сохранить настройки расписания').length, 0);
  assert.equal(findAll(tree, (n) => n.props?.['data-dbs-sched-dirty'] === '1').length, 0);
});

test('★ Бэкап选项: Базовая линия开关与Выходная папка必须有稳定定位(否则验收脚本会点到Бэкап по расписанию开关上)', () => {
  // 2026-10-14 真机上踩到: 验收脚本按「Модуль卡之外的第一个勾选框」找Базовая линия开关, 
  // M5 加了Бэкап по расписанию卡片之后抓到的是 #dbs-sched-enabled, 于是Базовая линия从没被关掉, 
  // 包里的 baselineIncluded 一直是 true. 凡是「脚本要点的控件」都必须能唯一定位. 
  const tree = renderFull({ ...initialUi(), loading: false, state: sampleState() });
  const baseline = findAll(tree, (n) => n.props?.id === 'dbs-include-baseline');
  assert.equal(baseline.length, 1, 'Базовая линия开关要有 id=dbs-include-baseline');
  assert.equal(baseline[0].props['data-dbs-baseline'], '1', '并带 data-dbs-baseline 便于定位');
  assert.equal(baseline[0].props.type, 'checkbox');
  assert.equal(findAll(tree, (n) => n.props?.id === 'dbs-outdir').length, 1, 'Выходная папкаввод框要有 id');
});

test('Бэкап по расписанию: 改成「Каждые」时给小时выбор, 并如实показ间隔', () => {
  const ui = {
    ...initialUi(),
    loading: false,
    state: sampleState(),
    sched: { enabled: true, mode: 'interval', at: '03:00', hours: 6, keep: 3 },
  };
  const tree = renderFull(ui);
  assert.ok(textOf(tree).includes('Каждые 6 ч. · Хранить 3 шт.'));
  const hours = findAll(tree, (n) => n.props?.id === 'dbs-sched-hours')[0];
  assert.equal(hours.props.value, '6');
  assert.equal(findAll(tree, (n) => n.props?.id === 'dbs-sched-at').length, 0, '按间隔跑就不该再要一个время点');
});

test('Бэкап по расписанию: Бэкап范围要照实说 —— 不固расписани用的是各Модульпо умолчанию勾选, 不是上面手动的勾选', () => {
  const ui = { ...initialUi(), loading: false, state: sampleState(), sched: { enabled: true, mode: 'daily', at: '03:00', keep: 7, moduleIds: null } };
  const tree = renderFull(ui);
  const text = textOf(tree);
  assert.ok(text.includes('Скиллы, плагины, конфиг, память, задачи (выборы по умолчанию для каждого модуля)'), '要说清по умолчанию范围是哪几个Модуль');
  assert.ok(text.includes('Всегда использовать модули, отмеченные выше'), '要给一个把范围钉死的开关');
  const pin = findAll(tree, (n) => n.props?.id === 'dbs-sched-pin')[0];
  assert.equal(pin.props.checked, false, 'по умолчанию不固定');
  assert.ok(text.includes('«Диалоги» никогда не попадают в пакеты по расписанию'), '这是无人值守场景的硬闸, 必须在界面上写明');
  assert.ok(text.includes('без наверстывания'), '要写明不做补跑');
  assert.ok(text.includes('Удаляются только собственные пакеты'), 'Очистка старых пакетов的边界要说清');
});

test('Бэкап по расписанию: 固定范围后按勾选列出Модуль, 并允许Отмена固定', () => {
  const ui = {
    ...initialUi(),
    loading: false,
    state: sampleState(),
    sched: { enabled: true, mode: 'daily', at: '03:00', keep: 7, moduleIds: ['skills', 'memory'] },
  };
  const tree = renderFull(ui);
  assert.ok(textOf(tree).includes('Скиллы, Память'), '固定的范围要按名字列出来');
  assert.equal(findAll(tree, (n) => n.props?.id === 'dbs-sched-pin')[0].props.checked, true);
  const none = renderFull({ ...ui, sched: { ...ui.sched, moduleIds: [] } });
  assert.ok(textOf(none).includes('Не выбран ни один модуль'), '空范围要如实预警, 而不是假装会打包');
});

test('scheduleScopeText: 三种形态', () => {
  const f = internals().scheduleScopeText;
  assert.ok(f({ moduleIds: null }).includes('выборы по умолчанию для каждого модуля'));
  assert.equal(f({ moduleIds: ['skills', 'todo'] }), 'Скиллы, Задачи');
  assert.ok(f({ moduleIds: [] }).includes('Не выбран ни один модуль'));
  assert.equal(f({ moduleIds: ['weird'] }), 'weird', '认不出的 id 也要показ出来, 不能悄悄吞掉');
});

test('★ schedulePatch: 只发改动过的键(否则「只改остав份数」会被当成改了Частота, 锚点被推到现在)', () => {
  const f = internals().schedulePatch;
  const saved = {
    enabled: true,
    mode: 'daily',
    at: '03:00',
    hours: 24,
    keep: 7,
    moduleIds: null,
    includeBaseline: true,
  };

  // ① 只改остав份数 → body 里**只能有 keep**(一个计时键都不许出现)
  const keepOnly = f(saved, { ...saved, keep: 3 });
  assert.deepStrictEqual({ ...keepOnly }, { keep: 3 });

  // ② 计时字段变了就要发出去
  const timing = f(saved, { ...saved, mode: 'interval', hours: 6 });
  assert.deepStrictEqual({ ...timing }, { mode: 'interval', hours: 6 });

  // ③ 关掉расписани: enabled 是计时键, 必须发
  assert.deepStrictEqual({ ...f(saved, { ...saved, enabled: false }) }, { enabled: false });

  // ④ 完全没改 → 空对象(调用方据此直接清掉「Не сохранён」提示, 不发请求)
  assert.deepStrictEqual({ ...f(saved, { ...saved }) }, {});

  // ⑤ moduleIds 是数组, 要按содержим比(引用不同但содержим相同 = 没改)
  assert.deepStrictEqual({ ...f(saved, { ...saved, moduleIds: null }) }, {});
  assert.deepStrictEqual({ ...f({ ...saved, moduleIds: ['skills'] }, { ...saved, moduleIds: ['skills'] }) }, {});
  assert.deepStrictEqual({ ...f({ ...saved, moduleIds: ['skills'] }, { ...saved, moduleIds: ['todo'] }) }, { moduleIds: ['todo'] });

  // ⑥ includeBaseline 缺省视为 true(与 normalizeSchedule 同口径), 不许因为 undefined 就误发
  assert.deepStrictEqual({ ...f({ ...saved, includeBaseline: undefined }, { ...saved, includeBaseline: true }) }, {});
  assert.deepStrictEqual({ ...f(saved, { ...saved, includeBaseline: false }) }, { includeBaseline: false });

  // ⑦ 宿主还没给出 schedule(旧宿主/未重启)时, 以по умолчанию表单为Базовая линия, 改动照样发得出去
  assert.deepStrictEqual({ ...f(internals().DEFAULT_SCHEDULE_FORM, { ...internals().DEFAULT_SCHEDULE_FORM, keep: 5 }) }, { keep: 5 });
});

test('Бэкап по расписанию: 表单有改动没сохран要提示', () => {
  const base = { ...initialUi(), loading: false, state: sampleState(), sched: { enabled: true, mode: 'daily', at: '03:00', keep: 7 } };
  assert.equal(findAll(renderFull(base), (n) => n.props?.['data-dbs-sched-dirty'] === '1').length, 0);
  const dirty = renderFull({ ...base, schedDirty: true });
  assert.ok(textOf(dirty).includes('Есть несохранённые изменения'));
});

test('Бэкап по расписанию: Сохранено 0 шт.要说「Не очищать」, 不能показ「Сохранено 0 шт.」', () => {
  const ui = { ...initialUi(), loading: false, state: sampleState(), sched: { enabled: true, mode: 'daily', at: '03:00', keep: 0 } };
  const tree = renderFull(ui);
  assert.ok(textOf(tree).includes('старые пакеты не очищаются'));
  const keep = findAll(tree, (n) => n.props?.id === 'dbs-sched-keep')[0];
  const labels = (keep.children ?? []).map((o) => textOf(o));
  assert.ok(labels.includes('Не очищать'), '0 要показ成「Не очищать」');
});

test('Бэкап по расписанию: 「Запустить один раз сейчас」的Результат分「跑успешн」和「没打包」两种说法', () => {
  const base = { ...initialUi(), loading: false, state: sampleState(), sched: { enabled: true, mode: 'daily', at: '03:00', keep: 7 } };
  const ok = textOf(
    renderFull({
      ...base,
      schedRun: {
        ran: true,
        archive: { name: 'dsh-sync-20261014-100000.tar.gz', bytesHuman: '190.0 KB', totals: { files: 50 } },
        pruned: ['dsh-sync-20261001-030000.tar.gz'],
      },
    }),
  );
  assert.ok(ok.includes('Бэкап по расписанию выполнен'));
  assert.ok(ok.includes('dsh-sync-20261014-100000.tar.gz'));
  assert.ok(ok.includes('1 шт.'), '清理了几份要说出来');

  const no = textOf(renderFull({ ...base, schedRun: { ran: false, reason: 'failed', error: 'Для бэкапа по расписанию нет модулей, которые можно упаковать' } }));
  assert.ok(no.includes('На этот раз пакет не был собран'));
  assert.ok(no.includes('Для бэкапа по расписанию нет модулей, которые можно упаковать'));
});

test('Бэкап по расписанию: 宿主还没答话时卡片不空白', () => {
  const ui = { ...initialUi(), loading: true, state: null };
  const text = textOf(renderFull(ui));
  assert.ok(text.includes('Бэкап по расписанию') && text.includes('Чтение…'));
});

test('Бэкап по расписанию: 宿主是老Версия(settings 里没有 schedule)也要能渲染出可用的表单', () => {
  // Плагины升级后, DSH 还没重启时就是这个Статус: 宿主半边还是旧的. 
  // 卡在「Чтение…」会让人以为功能坏了; 给по умолчанию表单 + сохран时照实报错才是诚实的. 
  const ui = { ...initialUi(), loading: false, state: sampleState({ settings: { outDir: null, syncDir: null, allowDelete: false, includeBaseline: true } }) };
  const text = textOf(renderFull(ui));
  assert.ok(!text.includes('Чтение…'), '不能卡在чтен中');
  assert.ok(text.includes('Выключено · Хранить 7 шт.'), '要用客户端по умолчанию值渲染出摘要');
  const box = findAll(renderFull(ui), (n) => n.props?.id === 'dbs-sched-enabled')[0];
  assert.equal(box.props.checked, false, '兜底表单也必须是ЗакрытьСтатус');
});

// ───────────────────────────────────────── 新纯函数

test('formatWhen: 固定локальн格式, 无效值给破折号', () => {
  assert.equal(internals().formatWhen(new Date(2026, 9, 13, 18, 6, 57).getTime()), '2026-10-13 18:06');
  assert.equal(internals().formatWhen(new Date(2026, 0, 5, 3, 0, 0).getTime()), '2026-01-05 03:00');
  assert.equal(internals().formatWhen(null), '—');
  assert.equal(internals().formatWhen(0), '—');
  assert.equal(internals().formatWhen('2026-10-13'), '—');
});

test('scheduleSummary: 四种形态', () => {
  const f = internals().scheduleSummary;
  assert.equal(f({ enabled: false, keep: 7 }), 'Выключено · Хранить 7 шт.');
  assert.equal(f({ enabled: true, mode: 'daily', at: '03:00', keep: 7 }), 'Ежедневно в 03:00 · Хранить 7 шт.');
  assert.equal(f({ enabled: true, mode: 'interval', hours: 6, keep: 3 }), 'Каждые 6 ч. · Хранить 3 шт.');
  assert.equal(f({ enabled: true, mode: 'interval', hours: 48, keep: 0 }), 'Каждые 2 дн. · старые пакеты не очищаются');
  assert.equal(f(null), 'Не настроено');
});

test('scheduleReasonText: 把人话给全, 不要甩机器码', () => {
  const f = internals().scheduleReasonText;
  assert.ok(f({ due: true, reason: 'due' }).includes('Время наступило'));
  assert.equal(f({ due: false, reason: 'disabled' }), 'Бэкап по расписанию отключён');
  assert.equal(f({ due: false, reason: 'not-yet' }), 'Время ещё не наступило');
  assert.equal(f({ due: false, reason: 'already-ran' }), 'Этот запуск уже выполнялся');
  assert.ok(f({ due: false, reason: 'missed' }).includes('без наверстывания'));
  assert.ok(f({ due: false, reason: 'anchored' }).includes('повторный отсчёт'));
  assert.equal(f(null), '');
  assert.equal(f({ due: false, reason: 'weird' }), 'weird');
});

test('scheduleLastText: 没跑过 / 跑过 / не удалось', () => {
  const f = internals().scheduleLastText;
  assert.equal(f({ state: {} }), 'Ещё не запускался');
  assert.equal(f(null), 'Ещё не запускался');
  const ran = f({
    state: {
      lastRunAt: new Date(2026, 9, 14, 3, 0, 0).getTime(),
      lastArchive: 'dsh-sync-20261014-030000.tar.gz',
      lastResult: { totals: { files: 50 }, bytesHuman: '190.0 KB' },
    },
  });
  assert.equal(ran, '2026-10-14 03:00 · dsh-sync-20261014-030000.tar.gz · 50 файлов · 190.0 KB');
  assert.ok(f({ state: { lastError: 'Диск переполнен' } }).includes('Ошибка в прошлый раз: Диск переполнен'));
});

test('copyLine: успешн / 空содержим / 剪贴板被拒 三种说法分开', () => {
  const f = internals().copyLine;
  assert.equal(f(null, 'имя скилла'), null);
  const ok = f({ ok: true, how: 'clipboard', label: 'cdp' }, 'имя скилла');
  assert.equal(ok.tone, 'good');
  assert.equal(ok.text, 'Скопировано имя скилла: cdp ');
  assert.ok(f({ ok: true, how: 'execCommand', label: 'cdp' }, 'имя скилла').text.includes('запасной канал'));
  assert.ok(f({ ok: false, how: 'empty' }, 'имя скилла').text.includes('Содержимое пустое'));
  assert.ok(f({ ok: false, how: 'failed' }, 'имя скилла').text.includes('отклонил запись в буфер обмена'));
  assert.ok(f({ ok: false, how: 'failed' }, 'имя скилла').text.includes('Ctrl+C'), 'не удалось要给出下一步动作');
});

test('skillFiles: 只筛这个СкиллыПапка下的Файлы', () => {
  const f = internals().skillFiles;
  const ui = { state: sampleState() };
  assert.deepStrictEqual(
    Array.from(f(ui, { id: 'cdp-browser-automation' })).map((e) => e.relPath),
    ['cdp-browser-automation/SKILL.md', 'cdp-browser-automation/scripts/run.mjs'],
  );
  assert.equal(f(ui, { id: 'win-disk-cleaner' }).length, 1);
  assert.equal(f(ui, { id: 'nope' }).length, 0, 'не существует的Скиллы不能退化成「全部Файлы」');
  assert.equal(f({ state: null }, { id: 'x' }).length, 0);
});

test('skillMeta / skillTooltip / fileSizeText 的兜底', () => {
  const I = internals();
  assert.equal(I.skillMeta({ files: 3, bytesHuman: '1.0 KB' }), '3 файлов · 1.0 KB');
  assert.equal(I.skillMeta({ files: 3, bytes: 2048 }), '3 файлов · 2.0 KB', '没有 bytesHuman 就自己算');
  assert.equal(I.skillMeta(null), '0 файлов · —');
  assert.equal(I.skillTooltip({ description: '  описание  ' }), 'описание');
  assert.equal(I.skillTooltip({ description: '   ' }), '(у этого скилла нет описания)');
  assert.equal(I.skillMissingBadge({ hasSkillMd: true }), null);
  assert.equal(I.skillMissingBadge({ hasSkillMd: false }), 'Отсутствует SKILL.md');
  assert.equal(I.fileSizeText({ bytes: 1536 }), '1.5 KB (1536 байт)');
  assert.equal(I.fileSizeText({}), '—');
});

test('fileRowLabel: Путь缺失时不渲染成空白行', () => {
  assert.equal(internals().fileRowLabel({ relPath: 'package.json' }), 'package.json');
  assert.equal(internals().fileRowLabel({}), '(путь неизвестен)');
});

// ───────────────────────────────────────── История версий页签

test('История версий: 空Папка给出下一步指引, 而不是一片空白', () => {
  const ui = { ...initialUi(), loading: false, state: sampleState(), tab: 'history' };
  const text = textOf(renderFull(ui));
  assert.ok(text.includes('пока нет ни одного пакета бэкапа'), '空态要有提示');
  assert.ok(text.includes('Перейдите на вкладку «Бэкап»'), '要告诉用户下一步做什么');
});

test('История версий: 列出每份包的имя/время/Размер/机器/Файлы数, 并给出Проверить, Импорт, Копировать путь', () => {
  const ui = {
    ...initialUi(),
    loading: false,
    tab: 'history',
    state: sampleState({
      archives: [
        {
          name: 'dsh-sync-20261013-180657.tar.gz',
          path: 'D:\\dsh-backups-sync\\dsh-sync-20261013-180657.tar.gz',
          bytesHuman: '181.9 KB',
          mtimeLocal: '2026-10-13 18:06:57',
          machine: 'demo-pc',
          modules: ['skills', 'plugins', 'config', 'memory', 'todo'],
          totals: { files: 49 },
        },
      ],
    }),
  };
  const tree = renderFull(ui);
  const text = textOf(tree);
  assert.ok(text.includes('dsh-sync-20261013-180657.tar.gz'));
  assert.ok(text.includes('181.9 KB'));
  assert.ok(text.includes('demo-pc'));
  assert.ok(text.includes('49 файлов'));
  assert.ok(text.includes('5 модулей'));
  // 页签栏里也有一个叫「Импорт」的кнопк, 所以要限定在История версий的список行里找. 
  const row = findAll(tree, (n) => typeof n.props?.className === 'string' && n.props.className === 'dbs-row')[0];
  assert.ok(row, '应有一行История версий');
  for (const label of ['Проверить', 'Импорт', 'Копировать путь']) {
    assert.equal(buttonByText(row, label).length, 1, `每份包应有「${label}」кнопк`);
  }
});

test('История версий: ПроверитьРезультат如实报数, 不符项逐条列出', () => {
  const ui = {
    ...initialUi(),
    loading: false,
    tab: 'history',
    state: sampleState({ archives: [{ name: 'a.tar.gz', path: 'D:\\a.tar.gz', bytesHuman: '1.0 KB', mtimeLocal: 'x', machine: 'm', modules: [], totals: { files: 3 } }] }),
    verifyResult: { ok: false, archive: { name: 'a.tar.gz' }, checked: 3, bad: [{ path: 'dsh/x.md', reason: 'Хеш не совпал' }] },
  };
  const text = textOf(renderFull(ui));
  assert.ok(text.includes('Проверка не пройдена'));
  assert.ok(text.includes('хеши пересчитаны по каждому файлу: 3'));
  assert.ok(text.includes('dsh/x.md: Хеш не совпал'));
});

// ───────────────────────────────────────── Импорт页签

test('★ Импорт: 没选包时「Анализ различий」отключ(不能拿空источник去分析)', () => {
  const ui = { ...initialUi(), loading: false, state: sampleState(), tab: 'import' };
  const tree = renderFull(ui);
  const go = buttonByText(tree, 'Анализ различий');
  assert.equal(go.length, 1);
  assert.equal(go[0].props.disabled, true);
});

test('Импорт: 从История версий点「Импорт」后自动跳到Импорт页签并带上Имя пакета', () => {
  const archives = [
    {
      name: 'dsh-sync-20261013-180657.tar.gz',
      path: 'D:\\dsh-backups-sync\\dsh-sync-20261013-180657.tar.gz',
      bytesHuman: '181.9 KB',
      mtimeLocal: '2026-10-13 18:06:57',
      machine: 'demo-pc',
      modules: ['skills'],
      totals: { files: 49 },
    },
  ];
  const ui = { ...initialUi(), loading: false, state: sampleState({ archives }), tab: 'import', importSource: archives[0].name };
  const tree = renderFull(ui);
  const go = buttonByText(tree, 'Анализ различий');
  assert.equal(go[0].props.disabled, false, '选了包就应可点');
  const select = findAll(tree, (n) => n.type === 'select')[0];
  assert.ok(select, '有истори包时应当给下拉выбор');
  assert.equal(select.props.value, archives[0].name);
  // 下拉里除了占位项, 应当能选到这份包
  const options = findAll(select, (n) => n.type === 'option');
  assert.equal(options.length, 2);
  assert.ok(textOf(options[1]).includes(archives[0].name));
});

test('Импорт: Переключатель удаленияпо умолчаниюЗакрыть, 并明确写出「по умолчанию不删任何локальнФайлы」', () => {
  const ui = { ...initialUi(), loading: false, state: sampleState(), tab: 'import' };
  const text = textOf(renderFull(ui));
  assert.ok(text.includes('По умолчанию локальные файлы не удаляются'));
  assert.ok(!text.includes('Удаление включено'));

  const on = textOf(renderFull({ ...ui, allowDelete: true }));
  assert.ok(on.includes('Удаление включено'), '打开Удалить后必须换成警告文案');
  assert.ok(on.includes('изменившиеся локально будут помечены как конфликт'), '要说清Удалить的边界');
});

test('★ Импорт预览: 计数网格 + 基准источникПримечание(Этот компьютер没Синхронизация过必须说清是「全部按新增」)', () => {
  const ui = {
    ...initialUi(),
    loading: false,
    state: sampleState(),
    tab: 'import',
    importSource: 'dsh-sync-20261013-180657.tar.gz',
    preview: samplePreview(),
  };
  const tree = renderFull(ui);
  const text = textOf(tree);

  assert.ok(text.includes('База сравнения'), '要показБаза сравнения');
  assert.ok(text.includes('Нет — на этом компьютере ещё не было синхронизации, всё считается новым'), `首次Импорт必须讲清基准, 实得: ${text}`);
  assert.ok(text.includes('только для справки, в сравнении не участвует'), 'Базовая линия в пакете要说清它不参与比较');
  assert.ok(text.includes('dsh-sync-20261013-180657.tar.gz'));
  assert.ok(text.includes('49'), '计数网格要показИмпорт数');

  // 计数网格的六个格子(零值也показ, 避免用户以为漏了一格)
  const counts = findAll(tree, (n) => typeof n.props?.className === 'string' && n.props.className === 'dbs-count');
  assert.equal(counts.length, 6, '六格计数都应показ, 包括 0');
});

test('★ 有конфликт时逐条列出, по умолчанию两侧都不选, 并如实报「还有几处没选」', () => {
  const conflicts = [
    { key: 'config:AGENTS.md', moduleId: 'config', relPath: 'AGENTS.md', base: 'aa'.repeat(32), ours: 'bb'.repeat(32), theirs: 'cc'.repeat(32), reason: 'Изменено с обеих сторон → нужно решение' },
    { key: 'memory:MEMORY.md', moduleId: 'memory', relPath: 'MEMORY.md', base: 'dd'.repeat(32), ours: 'ee'.repeat(32), theirs: 'ff'.repeat(32), reason: 'Изменено с обеих сторон → нужно решение' },
  ];
  const ui = {
    ...initialUi(),
    loading: false,
    state: sampleState(),
    tab: 'import',
    importSource: 'a.tar.gz',
    preview: samplePreview({ conflicts, counts: { import: 47, keep: 0, delete: 0, same: 0, skip: 0, conflict: 2 } }),
  };
  const tree = renderFull(ui);
  const text = textOf(tree);

  assert.ok(text.includes('Требуется ваше решение: конфликтов — 2'));
  assert.ok(text.includes('Осталось выбрать: 2'));
  assert.ok(text.includes('config · AGENTS.md'), '要показМодуль与相对Путь');
  assert.ok(text.includes('Локальная: bbbbbbbbbbbb'), '要给出локальн哈希前缀');
  assert.ok(text.includes('Архив: cccccccccccc'), '要给出归档哈希前缀');
  assert.ok(text.includes('Базовая линия: aaaaaaaaaaaa'), '要给出共同祖先哈希前缀');

  const radios = findAll(tree, (n) => n.type === 'input' && n.props.type === 'radio');
  assert.equal(radios.length, 4, '每条конфликт两个选项');
  assert.equal(radios.filter((r) => r.props.checked === true).length, 0, 'по умолчанию一个都不预选');

  // 裁决完之后不再提示未裁决
  const resolved = textOf(
    renderFull({ ...ui, resolutions: { 'config:AGENTS.md': 'archive', 'memory:MEMORY.md': 'local' } }),
  );
  assert.ok(resolved.includes('Все решения приняты.'));
  assert.ok(!resolved.includes('Осталось выбрать: 2'));
});

// ───────────────────────── конфликт裁决必须折算进计数
//
// 真机踩到的缺陷: 点了「Все взять из архива」, 界面还写着「Ожидает решения 1 · Импорт 0」, 
// 二次确认甚至说「Различий нет」—— 而实际上会写 1Файлы. 裁决是локальнСтатус, 
// 宿主给的 counts 是裁决前的原始差异, 必须在客户端折算, 否则数字与行为矛盾. 

/** 把 CountGrid 的格子读成 { 标签: 数值 }.  */
function countCells(tree) {
  const out = {};
  for (const cell of findAll(tree, (n) => n.props?.className === 'dbs-count')) {
    const value = cell.children?.[0]?.children?.[0];
    const label = cell.children?.[1]?.children?.[0];
    if (typeof label === 'string') out[label] = String(value);
  }
  return out;
}

/** 一条真конфликт的预览.  */
function conflictPreview(over = {}) {
  const conflicts = [
    { key: 'skills:SKILL.md', moduleId: 'skills', relPath: 'SKILL.md', base: 'a'.repeat(64), ours: 'b'.repeat(64), theirs: 'c'.repeat(64), reason: 'Изменено с обеих сторон → нужно решение' },
  ];
  return samplePreview({
    conflicts,
    counts: { import: 0, keep: 0, delete: 0, same: 19, skip: 31, conflict: 1 },
    ...over,
  });
}

test('effectiveCounts: 裁决折算规则(归档→Импорт, локальн→остав, 未裁决→Ожидает решения)', () => {
  const I = internals();
  const p = conflictPreview();
  assert.deepEqual({ ...I.effectiveCounts(p, {}) }, { import: 0, keep: 0, delete: 0, same: 19, skip: 31, conflict: 1 });
  assert.deepEqual({ ...I.effectiveCounts(p, { 'skills:SKILL.md': 'archive' }) }, { import: 1, keep: 0, delete: 0, same: 19, skip: 31, conflict: 0 });
  assert.deepEqual({ ...I.effectiveCounts(p, { 'skills:SKILL.md': 'local' }) }, { import: 0, keep: 1, delete: 0, same: 19, skip: 31, conflict: 0 });
  // 折算不得改动宿主给的原始对象
  assert.equal(p.counts.conflict, 1, '不能就地改宿主的 counts');
  assert.equal(p.counts.import, 0);
  // 没有预览 / 没有конфликт时也不能炸: 一律回「запис 0」, 确认框就不会谎报要写东西
  assert.deepEqual({ ...I.effectiveCounts(null, {}) }, { import: 0, keep: 0, conflict: 0 });
  assert.equal(I.effectiveCounts({ counts: { import: 2 } }, {}).import, 2);
  assert.equal(I.effectiveWriteCount({ import: 3, delete: 2 }), 5);
  assert.equal(I.effectiveWriteCount(null), 0);
});

test('★ 裁决后差异区的数字必须跟着动(真机缺陷回归)', () => {
  const base = { ...initialUi(), loading: false, state: sampleState(), tab: 'import', importSource: 'a.tar.gz', preview: conflictPreview() };

  const unresolved = countCells(renderFull(base));
  assert.equal(unresolved['Ожидает решения'], '1');
  assert.equal(unresolved['Импорт'], '0');

  const toArchive = countCells(renderFull({ ...base, resolutions: { 'skills:SKILL.md': 'archive' } }));
  assert.equal(toArchive['Ожидает решения'], '0', '裁决完就不该再报Ожидает решения');
  assert.equal(toArchive['Импорт'], '1', '采用归档必须计入「Импорт」');

  const toLocal = countCells(renderFull({ ...base, resolutions: { 'skills:SKILL.md': 'local' } }));
  assert.equal(toLocal['Ожидает решения'], '0');
  assert.equal(toLocal['Оставить локальную версию'], '1');
  assert.equal(toLocal['Импорт'], '0');
});

test('★ 未裁决时「Выполнить импорт」应отключ, 并让用户先去裁决(而不是点进去看到「没有差异」)', () => {
  const tree = renderFull({ ...initialUi(), loading: false, state: sampleState(), tab: 'import', importSource: 'a.tar.gz', preview: conflictPreview() });
  const go = buttonByText(tree, 'Выполнить импорт');
  assert.equal(go[0].props.disabled, true);
  const text = textOf(tree);
  assert.ok(text.includes('Осталось разрешить конфликтов: 1'), `要说清为什么不能点: ${text.slice(-300)}`);
  assert.ok(text.includes('только если выбрать «взять версию из архива»'));
});

test('★ 裁决为「采用归档」后「Выполнить импорт」才可点', () => {
  const tree = renderFull({
    ...initialUi(), loading: false, state: sampleState(), tab: 'import', importSource: 'a.tar.gz',
    preview: conflictPreview(), resolutions: { 'skills:SKILL.md': 'archive' },
  });
  assert.equal(buttonByText(tree, 'Выполнить импорт')[0].props.disabled, false);
});

test('★ 裁决为「Оставить локальную версию」时отключ, 并Примечание不会запис任何东西', () => {
  const tree = renderFull({
    ...initialUi(), loading: false, state: sampleState(), tab: 'import', importSource: 'a.tar.gz',
    preview: conflictPreview(), resolutions: { 'skills:SKILL.md': 'local' },
  });
  assert.equal(buttonByText(tree, 'Выполнить импорт')[0].props.disabled, true);
  assert.ok(textOf(tree).includes('Решение: «оставить локальную версию»'));
});

test('★ 宿主说不能Импорт时, 客户端不许自己放开(canApply 是上限)', () => {
  const tree = renderFull({
    ...initialUi(), loading: false, state: sampleState(), tab: 'import', importSource: 'a.tar.gz',
    preview: conflictPreview({ canApply: false }), resolutions: { 'skills:SKILL.md': 'archive' },
  });
  assert.equal(buttonByText(tree, 'Выполнить импорт')[0].props.disabled, true, '折算后能写也不行, 宿主说不行就是不行');
});

test('★ 二次确认的「Будет записано」必须与页面数字一致(不再出现「Различий нет」而实际запис)', () => {
  const base = {
    ...initialUi(), loading: false, state: sampleState(), tab: 'import', importSource: 'a.tar.gz',
    preview: conflictPreview(), confirmingApply: true,
  };

  const toArchive = textOf(renderFull({ ...base, resolutions: { 'skills:SKILL.md': 'archive' } }));
  assert.ok(toArchive.includes('Импорт 1'), `确认框应写「Импорт 1」: ${toArchive.slice(-400)}`);
  assert.ok(!toArchive.includes('Различий нет'), '要запис时不能说没有差异');
  assert.ok(toArchive.includes('Нерешённые конфликты Нет'), '已裁决就不该报未裁决');

  const toLocal = textOf(renderFull({ ...base, resolutions: { 'skills:SKILL.md': 'local' } }));
  assert.ok(toLocal.includes('0 шт. (файлы не будут изменены)'), `Оставить локальную версию时应明说不会改Файлы: ${toLocal.slice(-400)}`);

  const unresolved = textOf(renderFull(base));
  assert.ok(unresolved.includes('1 шт. (трактуется как «оставить локальную версию»)'), '未裁决要在确认框里Примечание后果');
  assert.ok(unresolved.includes('0 шт. (файлы не будут изменены)'));
});

test('Импорт: 动作明细可展开, 按动作分组并写明每条的причин', () => {
  const ui = {
    ...initialUi(),
    loading: false,
    state: sampleState(),
    tab: 'import',
    importSource: 'a.tar.gz',
    preview: samplePreview(),
  };
  const text = textOf(renderFull(ui));
  assert.ok(text.includes('Детали действий (всего: 2)'));
  assert.ok(text.includes('Импорт: 1 шт.'));
  assert.ok(text.includes('Без изменений: 1 шт.'));
  assert.ok(text.includes('skills · cdp/SKILL.md'));
  assert.ok(text.includes('Новое в архиве, локально отсутствует'), '每条要带上宿主给的причин');
});

test('Импорт: 没有可записсодержим时отключ「Выполнить импорт」并Примечаниепричин', () => {
  const ui = {
    ...initialUi(),
    loading: false,
    state: sampleState(),
    tab: 'import',
    importSource: 'a.tar.gz',
    preview: samplePreview({
      counts: { import: 0, keep: 0, delete: 0, same: 49, skip: 0, conflict: 0 },
      actions: [{ key: 'k', moduleId: 'skills', relPath: 'a', action: 'same', reason: 'С обеих сторон без изменений' }],
      canApply: false,
    }),
  };
  const tree = renderFull(ui);
  const go = buttonByText(tree, 'Выполнить импорт');
  assert.equal(go.length, 1);
  assert.equal(go[0].props.disabled, true);
  assert.ok(textOf(tree).includes('Нет ничего, что нужно записать'));
});

test('★ Импорт二次确认必须写明「会写什么, 未裁决几处, 删不删」, 并Примечание有快照与回滚', () => {
  const conflicts = [{ key: 'config:AGENTS.md', moduleId: 'config', relPath: 'AGENTS.md', ours: 'b'.repeat(64), theirs: 'c'.repeat(64), base: 'a'.repeat(64), reason: 'r' }];
  const ui = {
    ...initialUi(),
    loading: false,
    state: sampleState(),
    tab: 'import',
    importSource: 'dsh-sync-20261013-180657.tar.gz',
    preview: samplePreview({ conflicts, counts: { import: 48, keep: 0, delete: 0, same: 0, skip: 0, conflict: 1 } }),
    confirmingApply: true,
  };
  const text = textOf(renderFull(ui));
  assert.ok(text.includes('Подтвердить импорт'));
  assert.ok(text.includes('Будет записано'));
  assert.ok(text.includes('Импорт 48'));
  assert.ok(text.includes('1 шт. (трактуется как «оставить локальную версию»)'), '未裁决的后果要说清楚');
  assert.ok(text.includes('Выключено (локальные файлы не будут удалены)'));
  assert.ok(text.includes('pre-restore-'), '要告诉用户有快照');
  assert.ok(text.includes('заново вычисляется sha256'), '要告诉用户写完会Проверить');
});

test('ИмпортРезультат: 报出запис数, Проверить数, 快照Папка与не удалось项', () => {
  const ui = {
    ...initialUi(),
    loading: false,
    state: sampleState(),
    tab: 'import',
    importSource: 'a.tar.gz',
    applyResult: {
      ok: true,
      counts: { import: 49, keep: 0, delete: 0, skip: 0, same: 0, failed: 0 },
      verified: { checked: 49, failed: 0 },
      snapshotDir: 'C:\\Users\\x\\.dsh\\backup-sync\\pre-restore-20261013-181500',
      snapshotFiles: 2,
      conflictsUnresolved: [],
      baselinePath: 'C:\\Users\\x\\.dsh\\backup-sync\\state.json',
      errors: [],
    },
  };
  const text = textOf(renderFull(ui));
  assert.ok(text.includes('Импорт завершён'));
  assert.ok(text.includes('Импорт 49'));
  assert.ok(text.includes('49 шт., ошибок: 0'));
  assert.ok(text.includes('pre-restore-20261013-181500'));
  assert.ok(text.includes('state.json'));
});

test('ИмпортРезультат: 有не удалось项时改成醒目提示, 并把每条Ошибка列出来', () => {
  const ui = {
    ...initialUi(),
    loading: false,
    state: sampleState(),
    tab: 'import',
    importSource: 'a.tar.gz',
    applyResult: {
      ok: false,
      counts: { import: 48, keep: 0, delete: 0, skip: 0, same: 0, failed: 1 },
      verified: { checked: 48, failed: 1 },
      snapshotDir: null,
      snapshotFiles: 0,
      conflictsUnresolved: [],
      baselinePath: null,
      errors: [{ key: 'skills:x/SKILL.md', message: 'Хеш после записи не совпал, выполнен откат' }],
    },
  };
  const text = textOf(renderFull(ui));
  assert.ok(text.includes('Импорт с ошибками'));
  assert.ok(text.includes('skills:x/SKILL.md: Хеш после записи не совпал, выполнен откат'));
  assert.ok(text.includes('Нет (в этот раз ни один существующий файл не был перезаписан)'), '没有快照要说清楚是为什么');
});

// ─────────────────────────── Импорт页签: 把Облако (WebDAV)的包也列进「Пакет бэкапа」

/** Облако列Папка的一份包 —— 形状与 `/cloud/list` 的 files 一致.  */
function sampleCloudFile(over = {}) {
  return {
    name: 'dsh-sync-20261015-210000.tar.gz',
    bytes: 181_900,
    bytesHuman: '177.6 KB',
    mtimeMs: 1_762_000_000_000,
    mtimeLocal: '2026-10-15 21:00:04',
    isOwn: true,
    localExists: false,
    localBytes: null,
    localSha256: null,
    remoteNewer: true,
    ...over,
  };
}

/** Импорт页签里那个「Пакет бэкапа」下拉.  */
function importSelect(tree) {
  return findAll(tree, (n) => n.type === 'select')[0];
}

test('★ Импорт下拉: Облако那几份也列出来, 分「Этот компьютер / Облако」两组, Облако项的值带 cloud: 前缀', () => {
  const local = [
    { name: 'dsh-sync-20261017-103937.tar.gz', path: 'D:\\b\\dsh-sync-20261017-103937.tar.gz', bytesHuman: '181 KB', mtimeLocal: '2026-10-17 10:39:37' },
  ];
  const ui = {
    ...initialUi(),
    loading: false,
    tab: 'import',
    state: sampleState({ archives: local }),
    importCloud: {
      ok: true,
      url: 'http://100.66.1.1:5005/',
      remoteDir: 'dsh-backup',
      dirMissing: false,
      files: [
        sampleCloudFile({ name: 'dsh-sync-20261015-180337.tar.gz', mtimeLocal: '2026-10-15 18:03:37', localExists: true }),
        sampleCloudFile({ name: 'dsh-sync-20261013-192512.tar.gz', mtimeLocal: '2026-10-13 19:25:12' }),
      ],
    },
  };
  const tree = renderFull(ui);
  const select = importSelect(tree);
  assert.ok(select, '有Облако包时必须有下拉');

  const groups = findAll(select, (n) => n.type === 'optgroup');
  assert.deepEqual(groups.map((g) => g.props.label), ['Этот компьютер', 'Облако (WebDAV)']);

  const byValue = new Map(
    findAll(select, (n) => n.type === 'option').map((o) => [o.props.value, textOf(o)]),
  );
  // Этот компьютер那组的值仍是裸Имя пакета —— История версий页的「Импорт」кнопк直接拿Имя пакета, 不能变. 
  assert.ok(byValue.has('dsh-sync-20261017-103937.tar.gz'), `Этот компьютер项的值要остав裸Имя пакета, 实得: ${[...byValue.keys()]}`);
  assert.ok(byValue.has('cloud:dsh-sync-20261015-180337.tar.gz'), 'Облако项要带 cloud: 前缀, 避免与Этот компьютер同名包撞值');
  assert.ok(byValue.get('cloud:dsh-sync-20261015-180337.tar.gz').includes('на этом компьютере уже есть'), 'Этот компьютер已经有一份要说清');
  assert.ok(byValue.get('cloud:dsh-sync-20261013-192512.tar.gz').includes('на этом компьютере нет'), 'на этом компьютере нет的也要说清');
  assert.ok(byValue.get('cloud:dsh-sync-20261013-192512.tar.gz').includes('2026-10-13 19:25:12'), 'время要показ');
});

test('★ Импорт下拉: Этот компьютер一份都没有时也要给下拉 —— 换机场景就是「локальн空, Облако有」', () => {
  const ui = {
    ...initialUi(),
    loading: false,
    tab: 'import',
    state: sampleState({ archives: [] }),
    importCloud: { ok: true, dirMissing: false, files: [sampleCloudFile()] },
  };
  const text = textOf(renderFull(ui));
  assert.ok(importSelect(renderFull(ui)), 'Облако有包就必须渲染下拉, 不能退化成「没有包」提示');
  assert.ok(text.includes('В локальной папке бэкапов пока нет пакетов'), `要说清Этот компьютер是空的, 实得: ${text}`);
  assert.ok(!text.includes('В папке бэкапов нет пакетов — ниже можно указать абсолютный путь к пакету.'), 'Облако有包时说「没有包」是错的');
});

test('Импорт下拉: 选了Облако那份, 「Анализ различий」就该能点', () => {
  const ui = {
    ...initialUi(),
    loading: false,
    tab: 'import',
    state: sampleState({ archives: [] }),
    importCloud: { ok: true, files: [sampleCloudFile()] },
    importSource: 'cloud:dsh-sync-20261015-210000.tar.gz',
  };
  const go = buttonByText(renderFull(ui), 'Анализ различий');
  assert.equal(go.length, 1);
  assert.equal(go[0].props.disabled, false);
});

test('★ Импорт下拉: Облако读不出来时如实说一句, Этот компьютер选项照常可用(不许整块消失)', () => {
  const ui = {
    ...initialUi(),
    loading: false,
    tab: 'import',
    state: sampleState({ archives: [{ name: 'a.tar.gz', bytesHuman: '1 KB', mtimeLocal: '2026-10-17 10:00:00' }] }),
    importCloud: null,
    importCloudError: 'Не удалось получить список из облака: аутентификация не удалась (HTTP 401)',
  };
  const tree = renderFull(ui);
  const text = textOf(tree);
  assert.ok(text.includes('Не удалось прочитать облачные бэкапы'), `要说清Облако这次没读到, 实得: ${text}`);
  assert.ok(text.includes('401'), 'причин要如实带上');
  assert.ok(text.includes('локальные бэкапы по-прежнему можно выбрать'), '要告诉用户Этот компьютер那部分没受影响');
  assert.ok(importSelect(tree), 'Этот компьютер有包时下拉必须还在');
});

test('Импорт下拉: загрузк读Облако时说清在等什么; 读回来几份要说清会自动Скачать', () => {
  const base = {
    ...initialUi(),
    loading: false,
    tab: 'import',
    state: sampleState({ archives: [{ name: 'a.tar.gz', bytesHuman: '1 KB', mtimeLocal: '2026-10-17 10:00:00' }] }),
  };
  const waiting = textOf(renderFull({ ...base, importCloudLoading: true }));
  assert.ok(waiting.includes('Чтение облачных бэкапов…'), `实得: ${waiting}`);

  const ready = textOf(
    renderFull({ ...base, importCloud: { ok: true, files: [sampleCloudFile(), sampleCloudFile({ name: 'b.tar.gz', localExists: true })] } }),
  );
  assert.ok(ready.includes('В облаке: 2 шт.'), `实得: ${ready}`);
  assert.ok(ready.includes('автоматически скачает его'), '要Примечаниена этом компьютере нет的会先自动Скачать');
});

test('★ 解析ИмпортНазначение: Облако那份на этом компьютере нет → 先Скачать, 再按裸Имя пакета分析(Выполнить импорт要用同一个名字)', async () => {
  const calls = [];
  const call = async (path, body) => {
    calls.push([path, body]);
    return { ok: true, name: 'x.tar.gz', path: 'D:\\dsh-backups-sync\\x.tar.gz', bytes: 1024, verified: true };
  };
  const seen = [];
  const ui = {
    ...initialUi(),
    loading: false,
    state: sampleState({ archives: [] }),
    importCloud: { ok: true, files: [sampleCloudFile({ name: 'x.tar.gz' })] },
    importSource: 'cloud:x.tar.gz',
  };
  const target = await internals().resolveImportTarget(ui, call, { onDownload: (name) => seen.push(name) });

  assert.equal(calls.length, 1, '只该发一次Скачать请求');
  assert.equal(calls[0][0], '/cloud/download');
  assert.equal(calls[0][1].name, 'x.tar.gz');
  assert.equal(target.archiveName, 'x.tar.gz', '分析阶段要用裸Имя пакета, 不能把 cloud: 前缀带下去');
  assert.equal(target.archivePath, undefined);
  assert.equal(target.download.path, 'D:\\dsh-backups-sync\\x.tar.gz');
  assert.equal(target.download.verified, true);
  assert.deepEqual(seen, ['x.tar.gz'], 'Скачать前要能切一次忙碌提示「загрузк从ОблакоСкачать」');
});

test('★ 解析ИмпортНазначение: Облако那份на этом компьютере уже есть → 不重复Скачать, 直接分析Этот компьютер那份', async () => {
  const calls = [];
  const call = async (path, body) => {
    calls.push([path, body]);
    return {};
  };
  const seen = [];
  const ui = {
    ...initialUi(),
    loading: false,
    state: sampleState({ archives: [{ name: 'x.tar.gz', bytesHuman: '1 KB', mtimeLocal: '2026-10-17 10:00:00' }] }),
    importCloud: { ok: true, files: [sampleCloudFile({ name: 'x.tar.gz', localExists: true })] },
    importSource: 'cloud:x.tar.gz',
  };
  const target = await internals().resolveImportTarget(ui, call, { onDownload: (name) => seen.push(name) });

  assert.deepEqual(calls, [], 'на этом компьютере уже есть就不该再下一遍(大包几百 MB)');
  assert.deepEqual(seen, []);
  assert.equal(target.archiveName, 'x.tar.gz');
  assert.equal(target.download, null);
});

test('解析ИмпортНазначение: Этот компьютер项与「или абсолютный путь」原样透传, 不碰Облако接口', async () => {
  const calls = [];
  const call = async (path, body) => {
    calls.push([path, body]);
    return {};
  };

  const local = await internals().resolveImportTarget(
    { ...initialUi(), importSource: 'a.tar.gz', importPath: '' },
    call,
  );
  assert.deepEqual(calls, []);
  assert.equal(local.archiveName, 'a.tar.gz');
  assert.equal(local.archivePath, undefined);
  assert.equal(local.download, null);

  const byPath = await internals().resolveImportTarget(
    { ...initialUi(), importSource: '', importPath: '  D:\\x\\y.tar.gz  ' },
    call,
  );
  assert.equal(byPath.archiveName, undefined);
  assert.equal(byPath.archivePath, 'D:\\x\\y.tar.gz', 'Путь要 trim, 但不要改写');
  assert.equal(byPath.download, null);

  const nothing = await internals().resolveImportTarget({ ...initialUi(), importSource: '', importPath: '' }, call);
  assert.equal(nothing.archiveName, undefined);
  assert.equal(nothing.archivePath, undefined);
});

test('★ ОблакоСкачать完要报出落在哪儿(并说清有没有核对哈希)', () => {
  const ui = {
    ...initialUi(),
    loading: false,
    state: sampleState(),
    tab: 'import',
    importSource: 'x.tar.gz',
    importFlight: { name: 'x.tar.gz', path: 'D:\\dsh-backups-sync\\x.tar.gz', bytes: 181_900, verified: true },
  };
  const text = textOf(renderFull(ui));
  assert.ok(text.includes('Скачано из облака:'), `实得: ${text}`);
  assert.ok(text.includes('D:\\dsh-backups-sync\\x.tar.gz'), '要给出落盘Путь');
  assert.ok(text.includes('Хеш совпал'), '核对过了就要说核对过了');

  const unverified = textOf(renderFull({ ...ui, importFlight: { name: 'y.tar.gz', path: 'D:\\b\\y.tar.gz', bytes: 1, verified: false } }));
  assert.ok(unverified.includes('У удалённой копии нет .sha256'), `没得核对时必须说出来, 实得: ${unverified}`);
});

test('Импорт下拉: 换包/换Путь要把上一次的Скачать结论与差异Результат一起清掉, 别让旧结论留在屏幕上', () => {
  const next = internals().importPickState({ importSource: 'a.tar.gz', importPath: '' });
  assert.equal(next.importSource, 'a.tar.gz');
  assert.equal(next.importFlight, null, '上一次「已从ОблакоСкачать」的结论必须清掉');
  assert.equal(next.preview, null);
  assert.equal(next.applyResult, null);
  // 用键数判断: bundle 跑在独立的 vm 上下文里, 跨 realm 的 {} 过不了 deepStrictEqual 的原型比对. 
  assert.equal(Object.keys(next.resolutions).length, 0);
});

// ───────────────────────────────────────── Синхронизация页签

test('Синхронизация页签: 说清这是「копир到Файлы夹」, WebDAV 也在这一屏', () => {
  const ui = { ...initialUi(), loading: false, state: sampleState(), tab: 'sync' };
  const tree = renderFull(ui);
  const text = textOf(tree);

  assert.ok(text.includes('простейший способ синхронизации'));
  assert.ok(text.includes('USB-накопитель, OneDrive или папка Nutstore'));
  assert.ok(text.includes('.sha256 и .meta.json'), '要说清边车也一起копир');
  assert.ok(!text.includes('в разработке'), 'WebDAV 已经做完了, 不能再写「二期的事」');
  assert.equal(
    findAll(tree, (n) => n.props?.['data-dbs-cloud'] === '1').length,
    1,
    'Синхронизация页签里要有Облако (WebDAV)卡片',
  );

  // 没填Папка时两个кнопк都отключ
  for (const label of ['Отправить последний бэкап', 'Показать бэкапы в папке']) {
    const b = buttonByText(tree, label);
    assert.equal(b.length, 1);
    assert.equal(b[0].props.disabled, true, `没填СинхронизацияПапка时「${label}」应отключ`);
  }
});

test('Синхронизация页签: Показать бэкапы в папке, 并给出「Импортировать」入口', () => {
  const ui = {
    ...initialUi(),
    loading: false,
    state: sampleState(),
    tab: 'sync',
    syncDir: 'D:\\OneDrive\\dsh-sync',
    syncListing: {
      ok: true,
      target: 'D:\\OneDrive\\dsh-sync',
      exists: true,
      archives: [
        { name: 'dsh-sync-20261013-180657.tar.gz', path: 'D:\\OneDrive\\dsh-sync\\dsh-sync-20261013-180657.tar.gz', bytesHuman: '181.9 KB', mtimeLocal: '2026-10-13 18:10:02', machine: 'demo-pc', totals: { files: 49 } },
      ],
    },
  };
  const tree = renderFull(ui);
  const text = textOf(tree);
  assert.ok(text.includes('dsh-sync-20261013-180657.tar.gz'));
  assert.ok(text.includes('181.9 KB'));
  assert.equal(buttonByText(tree, 'Импортировать').length, 1);
});

test('Синхронизация页签: Файлы夹не существует时明确报出来, 而不是假装列了个空表', () => {
  const ui = {
    ...initialUi(),
    loading: false,
    state: sampleState(),
    tab: 'sync',
    syncDir: 'Z:\\nope',
    syncListing: { ok: true, target: 'Z:\\nope', exists: false, archives: [] },
  };
  assert.ok(textOf(renderFull(ui)).includes('Папка не существует:'));
});

// ───────────────────────────────────────── Облако (WebDAV)

/** 宿主 `/cloud/state` 里那份 `cloud` 视图(Пароль只以 hasPassword 出现).  */
function sampleCloud(over = {}) {
  return {
    kind: 'webdav',
    enabled: false,
    url: 'http://192.168.3.9:5005/dav/',
    username: 'dsh',
    remoteDir: 'dsh-backup',
    insecureTLS: false,
    autoUpload: false,
    hasPassword: true,
    credentialsCorrupted: false,
    ready: true,
    lastUpload: null,
    lastCheck: { at: 1_762_000_000_000, atLocal: '2026-10-15 21:03:11', ok: true },
    settingsPath: 'C:\\Users\\x\\.dsh\\backup-sync\\settings.json',
    credentialsPath: 'C:\\Users\\x\\.dsh\\backup-sync\\cloud-credentials.json',
    remoteUrl: 'http://192.168.3.9:5005/dav/dsh-backup',
    ...over,
  };
}

/** удал一份包的список行.  */
function sampleRemoteRow(over = {}) {
  return {
    name: 'dsh-sync-20261015-210000.tar.gz',
    bytes: 181_900,
    bytesHuman: '177.6 KB',
    mtimeMs: 1_762_000_000_000,
    mtimeLocal: '2026-10-15 21:00:04',
    isOwn: true,
    localExists: false,
    localBytes: null,
    localSha256: null,
    remoteNewer: null,
    ...over,
  };
}

test('Облако: 七个控件与三个кнопк都在, Пароль框Тип必须是 password', () => {
  const ui = { ...initialUi(), loading: false, state: sampleState(), tab: 'sync', cloud: sampleCloud() };
  const tree = renderFull(ui);

  for (const id of [
    'dbs-cloud-enabled',
    'dbs-cloud-url',
    'dbs-cloud-user',
    'dbs-cloud-pass',
    'dbs-cloud-dir',
    'dbs-cloud-insecure',
    'dbs-cloud-autoupload',
  ]) {
    assert.equal(findAll(tree, (n) => n.props?.id === id).length, 1, `缺少控件 ${id}`);
  }
  assert.equal(findAll(tree, (n) => n.props?.id === 'dbs-cloud-pass')[0].props.type, 'password');

  for (const id of ['dbs-cloud-save', 'dbs-cloud-upload', 'dbs-cloud-refresh']) {
    const found = findAll(tree, (n) => n.type === 'button' && n.props?.id === id);
    assert.equal(found.length, 1, `缺少кнопк ${id}`);
    assert.equal(found[0].props.disabled, false);
  }

  // 三个开关的по умолчанию值: 都必须是关的 —— 自动загруз尤其不能по умолчанию打开. 
  for (const id of ['dbs-cloud-enabled', 'dbs-cloud-insecure', 'dbs-cloud-autoupload']) {
    assert.equal(findAll(tree, (n) => n.props?.id === id)[0].props.checked, false, `${id} 应по умолчаниюЗакрыть`);
  }
});

test('Облако: Адрес与Учётная запись回显自宿主, Пароль框永远不показ已存的Пароль', () => {
  const tree = renderFull({
    ...initialUi(),
    loading: false,
    state: sampleState(),
    tab: 'sync',
    cloud: sampleCloud(),
  });

  assert.equal(findAll(tree, (n) => n.props?.id === 'dbs-cloud-url')[0].props.value, 'http://192.168.3.9:5005/dav/');
  assert.equal(findAll(tree, (n) => n.props?.id === 'dbs-cloud-user')[0].props.value, 'dsh');
  assert.equal(findAll(tree, (n) => n.props?.id === 'dbs-cloud-dir')[0].props.value, 'dsh-backup');

  const pass = findAll(tree, (n) => n.props?.id === 'dbs-cloud-pass')[0];
  assert.equal(pass.props.value, '', 'Пароль框содержим必须始终为空');
  assert.equal(pass.props.placeholder, 'Сохранён, оставьте пустым, чтобы не менять');
  assert.ok(!textOf(tree).includes('secret'), '界面上不该出现任何Пароль字面量');
});

test('Облако: Статус文案把「缺Адрес / 缺Пароль / 没включ / Включён」分开说', () => {
  const { cloudStatusText } = internals();
  assert.match(cloudStatusText(null), /Чтение настроек из облака/);
  assert.equal(cloudStatusText(sampleCloud({ url: null, ready: false })), 'Адрес облака ещё не указан');
  assert.equal(cloudStatusText(sampleCloud({ hasPassword: false, ready: false })), 'Адрес указан, но пароль ещё не задан');
  assert.equal(cloudStatusText(sampleCloud()), 'Настроено (не включено): dsh-backup');
  assert.equal(cloudStatusText(sampleCloud({ enabled: true })), 'Включено: dsh-backup');
  assert.match(cloudStatusText(sampleCloud({ credentialsCorrupted: true })), /Не удалось прочитать файл учётных данных/);
});

test('Облако: 表单草稿只在用户改过时接管, 没改过就跟着宿主走', () => {
  const { cloudFormOf } = internals();

  // 没草稿: 由宿主实况派生, Пароль恒为空串(= 这次不改Пароль). 
  const derived = cloudFormOf({ cloud: sampleCloud() });
  assert.equal(derived.url, 'http://192.168.3.9:5005/dav/');
  assert.equal(derived.username, 'dsh');
  assert.equal(derived.remoteDir, 'dsh-backup');
  assert.equal(derived.password, '');
  assert.equal(derived.enabled, false);
  assert.equal(derived.autoUpload, false);

  // 宿主什么都没答(首屏): 不能崩, 也不能渲染出 undefined. 
  const empty = cloudFormOf({ cloud: null });
  assert.equal(empty.url, '');
  assert.equal(empty.remoteDir, '');
  assert.equal(empty.insecureTLS, false);

  // 有草稿: 草稿说了算, 宿主那边再变也不冲掉用户загрузк填的содержим. 
  const draft = cloudFormOf({ cloud: sampleCloud({ url: 'http://old/dav/' }), cloudForm: { ...empty, url: 'http://new/dav/' } });
  assert.equal(draft.url, 'http://new/dav/');
});

test('Облако: сохран请求里Пароль只在填了的时候才带上(留空 = 不改Пароль)', () => {
  const { cloudSaveBody, cloudFormOf } = internals();
  const base = cloudFormOf({ cloud: sampleCloud() });

  const blank = cloudSaveBody(base);
  assert.equal(blank.save, true, '必须带上 save:true —— 测的就是要存下来的那份Конфиг');
  assert.ok(!('password' in blank), '留空不能提交 password(否则会把已存的Пароль抹掉)');
  assert.equal(blank.url, 'http://192.168.3.9:5005/dav/');
  assert.equal(blank.remoteDir, 'dsh-backup');

  const typed = cloudSaveBody({ ...base, password: 'app-pass', url: '  http://192.168.3.9:5005/dav/  ' });
  assert.equal(typed.password, 'app-pass');
  assert.equal(typed.url, 'http://192.168.3.9:5005/dav/', 'Адрес两端空白要去掉');
});

test('Облако: соединенипроверне удалось要给出 HTTP Статус, 且同时落进红条', () => {
  const { cloudTestOutcome } = internals();
  const body = { url: 'http://192.168.3.9:5005/dav/', remoteDir: 'dsh-backup' };

  const bad = cloudTestOutcome({ ok: false, status: 401, error: 'Аутентификация не удалась (HTTP 401)' }, body);
  assert.equal(bad.cloudResult.ok, false);
  assert.equal(bad.cloudResult.status, 401, '401 要能从界面上看到');
  assert.equal(bad.cloudError, 'Аутентификация не удалась (HTTP 401)', 'не удалось必须同时进红条, 不能只写一句「Ошибка соединения」');
  assert.equal(bad.cloudResult.title, 'Соединение с облаком не удалось');

  const good = cloudTestOutcome({ ok: true, url: body.url, remoteDir: body.remoteDir, created: true }, body);
  assert.equal(good.cloudResult.created, true);
  assert.equal(good.cloudError, null);

  // 展开成провер侧的对象再比: bundle 跑在 vm 里, 跨 realm 的 deepStrictEqual 会因为
  // 原型不同而报「same structure but not reference-equal」. 
  assert.deepEqual({ ...cloudTestOutcome(null, body) }, { cloudResult: null, cloudError: null });
});

test('Облако: удалсписок每行带Имя пакета与Скачать/Удалитькнопк, Статус用徽标说清', () => {
  const remote = {
    ok: true,
    dirMissing: false,
    files: [
      sampleRemoteRow(),
      sampleRemoteRow({ name: 'dsh-sync-20261014-090000.tar.gz', localExists: true, remoteNewer: true }),
      sampleRemoteRow({ name: 'dsh-sync-20261013-090000.tar.gz', localExists: true, remoteNewer: false }),
    ],
  };
  const tree = renderFull({
    ...initialUi(),
    loading: false,
    state: sampleState(),
    tab: 'sync',
    cloud: sampleCloud(),
    cloudRemote: remote,
  });

  const rows = findAll(tree, (n) => typeof n.props?.['data-dbs-remote'] === 'string');
  assert.deepEqual(
    rows.map((r) => r.props['data-dbs-remote']),
    remote.files.map((f) => f.name),
  );

  // 每一行的两个кнопк都带着这一行的Имя пакета —— 一屏 N「Скачать」必须能分清是谁. 
  for (const f of remote.files) {
    const dl = findAll(tree, (n) => n.props?.['data-dbs-download'] === f.name);
    assert.equal(dl.length, 1, `缺少「Скачать」кнопк: ${f.name}`);
    const rm = findAll(tree, (n) => n.props?.['data-dbs-remove'] === f.name);
    assert.equal(rm.length, 1, `缺少「Удалить」кнопк: ${f.name}`);
  }

  const text = textOf(tree);
  assert.ok(text.includes('Локально нет'), 'удал有, Локально нет的包要标出来');
  assert.ok(text.includes('Есть обновление в облаке'));
  assert.ok(text.includes('Уже есть локально'));
  assert.ok(!text.includes('sha256 проверен'), 'список阶段不该出现СкачатьПроверить的措辞');
});

test('Облако: Удалить要二次确认, 确认前一个请求都不发', () => {
  const called = [];
  const actions = {
    cloudRemoveAsk: (name) => called.push(['ask', name]),
    cloudRemove: (name) => called.push(['remove', name]),
    cloudRemoveCancel: () => called.push(['cancel']),
    cloudDownload: (name) => called.push(['download', name]),
  };
  const base = {
    ...initialUi(),
    loading: false,
    state: sampleState(),
    tab: 'sync',
    cloud: sampleCloud(),
    cloudRemote: { ok: true, dirMissing: false, files: [sampleRemoteRow()] },
  };

  // 第一下点「Удалить」只是问一句, 绝不直接删. 
  const tree = renderFull(base, actions);
  findAll(tree, (n) => n.props?.['data-dbs-remove'] === sampleRemoteRow().name)[0].props.onClick();
  assert.deepEqual(called, [['ask', sampleRemoteRow().name]]);

  // 确认态: 只出现「Подтвердить удаление / Отмена」, Скачатькнопк先让位. 
  const confirming = renderFull({ ...base, cloudPendingRemove: sampleRemoteRow().name }, actions);
  assert.equal(findAll(confirming, (n) => n.props?.id === 'dbs-cloud-remove-yes').length, 1);
  assert.equal(findAll(confirming, (n) => n.props?.id === 'dbs-cloud-remove-no').length, 1);
  assert.equal(findAll(confirming, (n) => n.props?.['data-dbs-download'] === undefined).length > 0, true);
  assert.equal(findAll(confirming, (n) => n.props?.['data-dbs-download'] === sampleRemoteRow().name).length, 0);

  findAll(confirming, (n) => n.props?.id === 'dbs-cloud-remove-yes')[0].props.onClick();
  findAll(confirming, (n) => n.props?.id === 'dbs-cloud-remove-no')[0].props.onClick();
  assert.deepEqual(called, [['ask', sampleRemoteRow().name], ['remove', sampleRemoteRow().name], ['cancel']]);
});

test('Облако: Папка в облаке还没建时说清「第一次загруз会建」, 而不是假装список为空', () => {
  const ui = {
    ...initialUi(),
    loading: false,
    state: sampleState(),
    tab: 'sync',
    cloud: sampleCloud(),
    cloudRemote: { ok: true, dirMissing: true, files: [] },
  };
  const text = textOf(renderFull(ui));
  assert.ok(text.includes('В облаке ещё нет этой папки'));
  assert.ok(text.includes('при первой загрузке она будет создана автоматически'));

  const empty = textOf(renderFull({ ...ui, cloudRemote: { ok: true, dirMissing: false, files: [] } }));
  assert.ok(empty.includes('В папке в облаке пока нет бэкапов.'));

  const failed = textOf(renderFull({ ...ui, cloudRemote: { ok: false, error: 'Аутентификация не удалась (HTTP 401)' } }));
  assert.ok(failed.includes('Не удалось получить список из облака'));
  assert.ok(failed.includes('401'));
});

test('Облако: 卡片上说清「Загрузить последний бэкап」到底传哪一份', () => {
  const local = [{ name: 'dsh-sync-20261015-210000.tar.gz', bytesHuman: '177.6 KB', mtimeLocal: '2026-10-15 21:00:04' }];
  const withLocal = textOf(
    renderFull({ ...initialUi(), loading: false, state: sampleState(), tab: 'sync', cloud: sampleCloud(), cloudLocal: local }),
  );
  assert.ok(withLocal.includes('загрузит: dsh-sync-20261015-210000.tar.gz'));
  assert.ok(withLocal.includes('177.6 KB'));

  const none = textOf(
    renderFull({ ...initialUi(), loading: false, state: sampleState(), tab: 'sync', cloud: sampleCloud(), cloudLocal: [] }),
  );
  assert.ok(none.includes('В папке локальных бэкапов пока нет бэкапов'));
});

test('Облако: не удалось信息(含旧宿主 404)要在卡片里看得见', () => {
  const tree = renderFull({
    ...initialUi(),
    loading: false,
    state: sampleState(),
    tab: 'sync',
    cloud: null,
    cloudError: 'В текущем запущенном хосте этого интерфейса ещё нет (HTTP 404). Интерфейсная часть уже самая новая, а хост-часть заработает после перезапуска DSH — просто закройте и снова откройте DSH.',
  });
  const notices = findAll(tree, (n) => n.props?.['data-tone'] === 'bad' && String(n.props?.className ?? '').includes('dbs-notice'));
  assert.ok(notices.length >= 1, 'Облаконе удалось要有红色提示块');
  assert.ok(textOf(tree).includes('закройте и снова откройте DSH'));
});

test('Облако: 有改动没сохран, 以及Пароль提交后清空, 都要看得见', () => {
  const dirty = renderFull({
    ...initialUi(),
    loading: false,
    state: sampleState(),
    tab: 'sync',
    cloud: sampleCloud(),
    cloudDirty: true,
  });
  assert.equal(findAll(dirty, (n) => n.props?.['data-dbs-cloud-dirty'] === '1').length, 1);

  const clean = renderFull({ ...initialUi(), loading: false, state: sampleState(), tab: 'sync', cloud: sampleCloud() });
  assert.equal(findAll(clean, (n) => n.props?.['data-dbs-cloud-dirty'] === '1').length, 0);
});

test('Облако: загрузуспешн后卡片的「Последняя загрузка」跟着обнов', () => {
  const text = textOf(
    renderFull({
      ...initialUi(),
      loading: false,
      state: sampleState(),
      tab: 'sync',
      cloud: sampleCloud({
        lastUpload: {
          at: 1_762_000_180_000,
          atLocal: '2026-10-15 21:31:02',
          name: 'dsh-sync-20261015-210000.tar.gz',
          bytes: 181_900,
          remoteDir: 'dsh-backup',
        },
      }),
    }),
  );
  assert.ok(text.includes('dsh-sync-20261015-210000.tar.gz · 2026-10-15 21:31:02'));
});

test('★ Облако卡片的время一律是人话, 绝不许把 epoch 毫秒摆到脸上', () => {
  // 真机截图里出现过「Последняя проверка 1792204738211」「Последняя загрузка … · 1792204791660」——
  // 宿主写的 at 是 epoch 毫秒, 界面必须Не удалось прочитать package.json для atLocal. 
  const text = textOf(
    renderFull({
      ...initialUi(),
      loading: false,
      state: sampleState(),
      tab: 'sync',
      cloud: sampleCloud({
        lastCheck: { at: 1_792_204_738_211, atLocal: '2026-10-17 10:38:58', ok: true },
        lastUpload: {
          at: 1_792_204_791_660,
          atLocal: '2026-10-17 10:39:51',
          name: 'dsh-sync-20261017-103937.tar.gz',
          bytes: 483_956,
        },
      }),
    }),
  );
  assert.ok(text.includes('2026-10-17 10:38:58'), 'Последняя проверка要показ atLocal');
  assert.ok(text.includes('dsh-sync-20261017-103937.tar.gz · 2026-10-17 10:39:51'), 'Последняя загрузка要показ atLocal');
  assert.equal(/17\d{11}/.test(text), false, `界面上不该出现 epoch 毫秒: ${text.match(/\d{10,}/g)}`);
});

test('Облако卡片время: 老СтатусФайлы缺 atLocal 时按Этот компьютер时区补, 缺 at 时给兜底文案', () => {
  const { stampOf } = internals();
  const legacy = stampOf({ at: 1_792_204_738_211 }, 'Ещё не проверялось');
  assert.match(legacy, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/, `补出来的время要长得像время: ${legacy}`);
  assert.equal(legacy, stampOf({ at: 1_792_204_738_211, atLocal: '' }, 'Ещё не проверялось'), '空字符串不算有效 atLocal');
  assert.equal(stampOf(null, 'Ещё не проверялось'), 'Ещё не проверялось');
  assert.equal(stampOf(undefined, 'Ещё не проверялось'), 'Ещё не проверялось');
  assert.equal(stampOf({ at: '2026-10-15 21:03:11' }, 'время неизвестно'), 'время неизвестно', 'at 是字符串时不许原样吐出来');
  assert.equal(stampOf({}, 'время неизвестно'), 'время неизвестно');
  assert.equal(stampOf({ at: Number.NaN }, 'время неизвестно'), 'время неизвестно');
});

test('★ 整个面板不出现 undefined / NaN / [object Object](六种Статус全查一遍)', () => {
  const states = [
    initialUi(),
    { ...initialUi(), loading: false, state: sampleState() },
    { ...initialUi(), loading: false, state: sampleState(), tab: 'history' },
    { ...initialUi(), loading: false, state: sampleState(), tab: 'import', importSource: 'a', preview: samplePreview() },
    { ...initialUi(), loading: false, state: sampleState(), tab: 'sync', syncDir: 'D:\\x' },
    { ...initialUi(), loading: false, state: sampleState(), confirmingBackup: true },
  ];
  for (const [i, ui] of states.entries()) {
    const text = textOf(renderFull(ui));
    for (const bad of ['undefined', 'NaN', '[object Object]']) {
      assert.ok(!text.includes(bad), `第 ${i + 1} 种Статус出现了「${bad}」: ${text.slice(0, 400)}`);
    }
  }
});

// ───────────────────────── Защита учётных данных的界面呈现

/** 造一份「有Файлы被Защита учётных данных拦下」的 /state.  */
function stateWithBlocked(credentials) {
  const s = sampleState();
  return { ...s, scan: { ...s.scan, credentials } };
}

test('★ 有Файлы被Защита учётных данных拦下时, Бэкап页签必须显著提示, 并逐条列出причин', () => {
  const blocked = [
    { moduleId: 'memory', relPath: 'projects/abc/KEY.md', reason: 'Содержимое совпало с правилом «Git-адрес с токеном» (фрагмент https:…01)' },
    { moduleId: 'config', relPath: '.credentials.yaml', reason: 'Имя файла относится к учётным (.credentials.yaml)' },
  ];
  const text = textOf(renderFull({ ...initialUi(), loading: false, state: stateWithBlocked(blocked) }));

  assert.ok(text.includes('Защита учётных данных заблокировала 2 файлов'), `应报出拦截количеств: ${text.slice(0, 300)}`);
  assert.ok(text.includes('они не попадут в пакет'), '必须说清后果');
  assert.ok(text.includes('projects/abc/KEY.md'), '要列出ФайлыПуть');
  assert.ok(text.includes('Содержимое совпало с правилом «Git-адрес с токеном»'), '要列出命中причин');
  assert.ok(text.includes('.credentials.yaml'), 'Файлы名类拦截也要列出');
  assert.ok(text.includes('относится к учётным'), 'Файлы名类причин也要列出');
});

test('没有拦截时不出现учётн提示(避免天天喊狼来了)', () => {
  const text = textOf(renderFull({ ...initialUi(), loading: false, state: sampleState() }));
  assert.ok(!text.includes('заблокировала'), '没有拦截就不该出现红条');
});

test('拦截超过 8时折叠, 并给出剩余количеств', () => {
  const many = Array.from({ length: 11 }, (_, i) => ({
    moduleId: 'memory',
    relPath: `f${i}.md`,
    reason: 'Содержимое совпало с правилом «Ключ в стиле OpenAI」',
  }));
  const text = textOf(renderFull({ ...initialUi(), loading: false, state: stateWithBlocked(many) }));
  assert.ok(text.includes('Защита учётных данных заблокировала 11 файлов'), '总数要报全');
  assert.ok(text.includes('f0.md') && text.includes('f7.md'), '前 8要列出');
  assert.ok(!text.includes('f8.md'), '第 9起折叠');
  assert.ok(text.includes('И ещё 3 шт.'), '要Примечание折叠了几个');
});

test('★ Бэкап二次确认里要带上учётн拦截数(用户确认的是「这些содержим」, 不是全部)', () => {
  const blocked = [{ moduleId: 'memory', relPath: 'a.md', reason: 'Содержимое совпало с правилом «JWT」' }];
  const text = textOf(
    renderFull({ ...initialUi(), loading: false, state: stateWithBlocked(blocked), confirmingBackup: true }),
  );
  assert.ok(text.includes('Защита учётных данных'), '确认框要提一句');
  assert.ok(text.includes('Заблокировано 1 шт.; эти файлы не попадут в бэкап'), `要说清количеств与后果: ${text.slice(-400)}`);
});

test('★ 拦截字段缺失时(老宿主/接口裁剪)面板不得崩, 也不得показ undefined', () => {
  const s = sampleState();
  const noField = { ...s, scan: { ...s.scan } };
  delete noField.scan.credentials;
  const text = textOf(renderFull({ ...initialUi(), loading: false, state: noField }));
  assert.ok(!text.includes('заблокировала'), '字段缺失就当作没有拦截');
  assert.ok(!text.includes('undefined'), '不得показ undefined');
});

// ───────────────────────── callApi: 区分「调用не удалось」与「业务结论」

/** 造一个假 fetch, 按顺序返回给定的响应.  */
function fakeFetchOf(responses) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init });
    const r = responses.shift();
    if (r === undefined) throw new Error('假 fetch 没有更多响应了');
    return r;
  };
  fn.calls = calls;
  return fn;
}

/** 造一个「宿主正常应答」的 Response 替身.  */
function jsonResponse(status, payload) {
  return {
    status,
    ok: status >= 200 && status < 300,
    json: async () => payload,
  };
}

/** 造一个「应答不是 JSON」的 Response 替身.  */
function badJsonResponse(status) {
  return {
    status,
    ok: status >= 200 && status < 300,
    json: async () => {
      throw new SyntaxError('Unexpected token < in JSON');
    },
  };
}

test('★ Проверка не пройдена是「正常应答」, 不是调用Ошибок —— 不得被 callApi 抛成异常(真机缺陷回归)', async () => {
  // 真机症状: 面板顶部出现「Произошла ошибка:HTTP 200」, 而真正有用的 bad список被整个丢掉. 
  // 宿主 /verify 的не удалось形状是 {ok:false, sidecar:{ok:false,...}, bad:[...]}, HTTP 200, 没有 error 字段. 
  const payload = {
    ok: false,
    archive: { name: 'dsh-sync-20260101-000000.tar.gz' },
    sidecar: { ok: false, expected: 'aa'.repeat(32), actual: 'bb'.repeat(32), checked: true },
    checked: 3,
    bad: [],
  };
  const fetch = fakeFetchOf([jsonResponse(200, payload)]);
  const { callApi } = loadBundle({ globals: { fetch } }).module.__internals;

  const data = await callApi('/verify', { archiveName: 'x.tar.gz' });
  assert.equal(data.ok, false, '结论要原样交回调用方');
  assert.equal(data.checked, 3, '明细不能丢');
  assert.equal(data.sidecar.ok, false, '边车结论不能丢');
  assert.equal(fetch.calls.length, 1);
});

test('宿主用 jsonFail 报错时({ok:false, error})callApi 必须抛, 且抛的是那句人话', async () => {
  const fetch = fakeFetchOf([jsonResponse(400, { ok: false, error: 'Папка бэкапов не существует' })]);
  const { callApi } = loadBundle({ globals: { fetch } }).module.__internals;
  await assert.rejects(() => callApi('/backup', {}), /Папка бэкапов не существует/);
});

test('★ ok:false 且 error 是空串/非字符串时, 按「业务结论」处理而不是抛「HTTP 200」', async () => {
  const cases = [{ ok: false, error: '' }, { ok: false, error: null }, { ok: false }];
  for (const payload of cases) {
    const fetch = fakeFetchOf([jsonResponse(200, payload)]);
    const { callApi } = loadBundle({ globals: { fetch } }).module.__internals;
    const data = await callApi('/state');
    assert.equal(data.ok, false, `${JSON.stringify(payload)} 应原样返回`);
  }
});

test('应答不是 JSON 时报「接口返回的不是 JSON」并带上Статус码', async () => {
  const fetch = fakeFetchOf([badJsonResponse(502)]);
  const { callApi } = loadBundle({ globals: { fetch } }).module.__internals;
  await assert.rejects(() => callApi('/state'), /Интерфейс вернул не JSON \(HTTP 502\)/);
});

test('★ 401 要说「会话已过期」, 不能甩一句「不是 JSON」(真机踩过)', async () => {
  // 真机上 CDP 注入的签名 cookie 只有 1 ч.有效期, 过期后 /api/* 回的是**纯文本**
  // "authentication required". 原先统一报「Интерфейс вернул не JSON (HTTP 401)」, 
  // 排查时被引向 JSON 解析, 实际是会话过期 —— 这句话必须能让人直接去Обновить页面. 
  const fetch = fakeFetchOf([badJsonResponse(401), badJsonResponse(401)]);
  const { callApi } = loadBundle({ globals: { fetch } }).module.__internals;
  await assert.rejects(() => callApi('/state'), /Сеанс истёк \(HTTP 401\)/);
  await assert.rejects(() => callApi('/state'), /Обновите страницу/);
});

test('403 要说是источникАдрес不被信任', async () => {
  const fetch = fakeFetchOf([badJsonResponse(403), badJsonResponse(403)]);
  const { callApi } = loadBundle({ globals: { fetch } }).module.__internals;
  await assert.rejects(() => callApi('/state'), /HTTP 403/);
  await assert.rejects(() => callApi('/state'), /исходный адрес/);
});

test('authHint 只对 401/403/404 特判, 其余Статус码照旧', () => {
  const { authHint } = loadBundle().module.__internals;
  assert.match(authHint(401), /Сеанс истёк/);
  assert.match(authHint(403), /исходный адрес/);
  // ★ 404 必须给出「重启一次 DSH」这个动作. 
  //   界面半边是 link: 安装的(Обновить即生效), 宿主半边不会热загрузк ——
  //   新增接口在老宿主上就是 404. 只说「返回的不是 JSON」会让人以为是功能坏了. 
  assert.match(authHint(404), /перезапуска DSH/);
  assert.match(authHint(404), /HTTP 404/);
  assert.equal(authHint(500), 'Интерфейс вернул не JSON (HTTP 500)');
  assert.equal(authHint(0), 'Интерфейс вернул не JSON (HTTP 0)');
  assert.equal(authHint(undefined), 'Интерфейс вернул не JSON (HTTP undefined)');
});

/** 造一个假 document, 记录 textarea 的создан/移除与 execCommand 的返回值.  */
function fakeDocument({ execOk = true, hasExec = true } = {}) {
  const made = [];
  const removed = [];
  const doc = {
    body: {
      appendChild(el) { made.push(el); },
    },
    createElement(tag) {
      return {
        tag,
        value: '',
        style: {},
        selected: false,
        setAttribute() {},
        select() { this.selected = true; },
        remove() { removed.push(this); },
      };
    },
    execCommand(cmd) {
      doc.lastCommand = cmd;
      return execOk;
    },
  };
  if (!hasExec) delete doc.execCommand;
  return { doc, made, removed };
}

test('★ 剪贴板优先走 navigator.clipboard', async () => {
  const written = [];
  const { copyToClipboard } = loadBundle({
    globals: { navigator: { clipboard: { writeText: async (v) => { written.push(v); } } } },
  }).module.__internals;
  // ★ vm 域坑: copyToClipboard 在 vm 里造出来的对象带的是 vm 的 Object.prototype, 
  // 直接 deepStrictEqual 会报「Values have same structure but are not reference-equal」. 
  // 先摊成宿主域对象再比. 本项目已在数组上踩过一次, 这是第二次. 
  assert.deepEqual({ ...(await copyToClipboard('D:\\a\\b.tar.gz')) }, { ok: true, how: 'clipboard' });
  assert.deepEqual([...written], ['D:\\a\\b.tar.gz']);
});

test('★ 没有 navigator.clipboard 时必须退到 execCommand —— 桌面端 dsh-app:// 下就是这个情况', async () => {
  // 真机风险: 自定义协议只有被注册成 secure 才算安全上下文, 否则 navigator.clipboard
  // 直接是 undefined. 原先的 `navigator.clipboard?.writeText(...)` 连调用都不会发生, 
  // кнопк点了毫无反应 —— 用户只会以为「копир坏了」. 
  const { doc, made, removed } = fakeDocument();
  const { copyToClipboard } = loadBundle({ globals: { document: doc } }).module.__internals;
  assert.deepEqual({ ...(await copyToClipboard('D:\\x\\y.tar.gz')) }, { ok: true, how: 'execCommand' });
  assert.equal(made.length, 1, '应создан一个临时 textarea');
  assert.equal(made[0].value, 'D:\\x\\y.tar.gz');
  assert.equal(made[0].selected, true, '必须 select 后才有东西可копир');
  assert.equal(doc.lastCommand, 'copy');
  assert.equal(removed.length, 1, '临时元素必须移除, 不能落在页面上');
});

test('★ writeText 抛错时也要退到 execCommand, 而不是静默не удалось', async () => {
  const { doc, removed } = fakeDocument();
  const { copyToClipboard } = loadBundle({
    globals: {
      document: doc,
      navigator: { clipboard: { writeText: async () => { throw new Error('NotAllowedError'); } } },
    },
  }).module.__internals;
  assert.deepEqual({ ...(await copyToClipboard('D:\\p')) }, { ok: true, how: 'execCommand' });
  assert.equal(removed.length, 1);
});

test('两条路都不通时如实报 failed, 不谎报успешн', async () => {
  const { doc, removed } = fakeDocument({ execOk: false });
  const { copyToClipboard } = loadBundle({ globals: { document: doc } }).module.__internals;
  assert.deepEqual({ ...(await copyToClipboard('D:\\p')) }, { ok: false, how: 'failed' });
  assert.equal(removed.length, 1, '即使 execCommand не удалось也要移除临时元素');
});

test('连 document 都没有(宿主不给)时也是 failed, 不抛异常', async () => {
  const { copyToClipboard } = loadBundle().module.__internals;
  assert.deepEqual({ ...(await copyToClipboard('D:\\p')) }, { ok: false, how: 'failed' });
});

test('空文本直接判 empty, 不去碰剪贴板', async () => {
  let touched = 0;
  const { copyToClipboard } = loadBundle({
    globals: { navigator: { clipboard: { writeText: async () => { touched += 1; } } } },
  }).module.__internals;
  assert.deepEqual({ ...(await copyToClipboard('')) }, { ok: false, how: 'empty' });
  assert.deepEqual({ ...(await copyToClipboard(null)) }, { ok: false, how: 'empty' });
  assert.deepEqual({ ...(await copyToClipboard(undefined)) }, { ok: false, how: 'empty' });
  assert.equal(touched, 0);
  assert.equal(loadBundle().module.__internals.legacyCopy(''), false, '空串不必走老路');
});

test('★ копирне удалось时界面必须把Путь摊出来让人手动копир(不能只说一句не удалось)', () => {
  const ui = {
    ...initialUi(),
    loading: false,
    state: sampleState({ archives: [ONE_ARCHIVE] }),
    tab: 'history',
    copyResult: { ok: false, how: 'failed', text: 'D:\\dsh-backups-sync\\dsh-sync-20261013-180657.tar.gz' },
  };
  const text = textOf(renderFull(ui));
  assert.ok(text.includes('Не удалось записать в буфер обмена'), `应提示копирне удалось, 实得: ${text}`);
  assert.ok(text.includes('dsh-sync-20261013-180657.tar.gz'), 'не удалось时必须把Путь本身показ出来');
});

test('копируспешн时界面说清Скопировано , 并带上Путь', () => {
  const ui = {
    ...initialUi(),
    loading: false,
    state: sampleState({ archives: [ONE_ARCHIVE] }),
    tab: 'history',
    copyResult: { ok: true, how: 'clipboard', text: 'D:\\dsh-backups-sync\\dsh-sync-20261013-180657.tar.gz' },
  };
  const text = textOf(renderFull(ui));
  assert.ok(text.includes('Скопировано в буфер обмена'), `应提示копируспешн, 实得: ${text}`);
  assert.ok(!text.includes('Не удалось записать в буфер обмена'));
});

test('没点过копир时不показ任何копир提示', () => {
  const ui = { ...initialUi(), loading: false, state: sampleState({ archives: [ONE_ARCHIVE] }), tab: 'history' };
  const text = textOf(renderFull(ui));
  assert.ok(!text.includes('Скопировано в буфер обмена'));
  assert.ok(!text.includes('Не удалось записать в буфер обмена'));
});

test('HTTP 非 2xx 但 body 是 JSON 且没写 ok:false 时, 仍然要报错', async () => {
  const fetch = fakeFetchOf([jsonResponse(500, { message: 'Внутренняя ошибка' })]);
  const { callApi } = loadBundle({ globals: { fetch } }).module.__internals;
  await assert.rejects(() => callApi('/state'), /HTTP 500/);
});

test('★ HTTP 401 但 body 是合法 JSON 时也要走「会话已过期」', async () => {
  const fetch = fakeFetchOf([jsonResponse(401, { message: 'nope' })]);
  const { callApi } = loadBundle({ globals: { fetch } }).module.__internals;
  await assert.rejects(() => callApi('/state'), /Сеанс истёк \(HTTP 401\)/);
});

test('GET 不带 body, POST 带 JSON body 与 content-type', async () => {
  const fetch = fakeFetchOf([jsonResponse(200, { ok: true }), jsonResponse(200, { ok: true })]);
  const { callApi } = loadBundle({ globals: { fetch } }).module.__internals;
  await callApi('/state');
  await callApi('/backup', { moduleIds: ['skills'] });
  assert.equal(fetch.calls[0].init.method, 'GET');
  assert.equal(fetch.calls[0].init.body, undefined);
  assert.equal(fetch.calls[1].init.method, 'POST');
  assert.equal(fetch.calls[1].init.headers['content-type'], 'application/json');
  assert.deepEqual(JSON.parse(fetch.calls[1].init.body), { moduleIds: ['skills'] });
  assert.ok(fetch.calls[0].url.endsWith('/api/dsh-backup-sync/state'), fetch.calls[0].url);
});

// ───────────────────────── ПроверитьРезультат的文案

/** истори页在有包时才渲染ПроверитьРезультат块, 所以造一行包.  */
const ONE_ARCHIVE = {
  name: 'dsh-sync-20261013-180657.tar.gz',
  path: 'D:\\dsh-backups-sync\\dsh-sync-20261013-180657.tar.gz',
  bytesHuman: '191.9 KB',
  mtimeLocal: '2026-10-13 18:06:57',
  machine: 'demo-pc',
  modules: ['skills'],
  totals: { files: 50 },
};

test('★ 边车 sha256 不符时要说清「期望 vs 实得」, 不能只报「不符 0」(真机缺陷回归)', () => {
  const text = textOf(
    renderFull({
      ...initialUi(),
      loading: false,
      state: sampleState({ archives: [ONE_ARCHIVE] }),
      tab: 'history',
      verifyResult: {
        ok: false,
        archive: { name: 'dsh-sync-20260101-000000.tar.gz' },
        sidecar: { ok: false, expected: 'a1b2c3d4e5f6' + '0'.repeat(52), actual: 'ffeeddccbbaa' + '1'.repeat(52), checked: true },
        checked: 50,
        bad: [],
      },
    }),
  );
  assert.ok(text.includes('Проверка не пройдена'), '标题要说不Пройдена');
  assert.ok(text.includes('Хеш побочного файла не совпал'), `要解释не удалосьпричин: ${text.slice(-500)}`);
  assert.ok(text.includes('a1b2c3d4e5f6'), '要给出期望值前缀');
  assert.ok(text.includes('ffeeddccbbaa'), '要给出实得值前缀');
  assert.ok(text.includes('не совпадает: 0'), '逐Файлы不符数仍要如实показ');
});

test('逐Файлы哈希不符时逐条列出Путь与причин', () => {
  const text = textOf(
    renderFull({
      ...initialUi(),
      loading: false,
      state: sampleState({ archives: [ONE_ARCHIVE] }),
      tab: 'history',
      verifyResult: {
        ok: false,
        archive: { name: 'p.tar.gz' },
        sidecar: { ok: true, expected: 'x', actual: 'x', checked: true },
        checked: 2,
        bad: [{ path: 'dsh/skills/a/SKILL.md', reason: 'Хеш не совпадает (ожидается abc…, получен def…)' }],
      },
    }),
  );
  assert.ok(text.includes('dsh/skills/a/SKILL.md'), '要列出Путь');
  assert.ok(text.includes('Хеш не совпадает'), '要列出причин');
  assert.ok(!text.includes('Хеш побочного файла не совпал'), '边车没问题就不该提');
});

test('Проверка пройдена时不出现任何не удалось文案', () => {
  const text = textOf(
    renderFull({
      ...initialUi(),
      loading: false,
      state: sampleState({ archives: [ONE_ARCHIVE] }),
      tab: 'history',
      verifyResult: {
        ok: true,
        archive: { name: 'p.tar.gz' },
        sidecar: { ok: true, expected: 'x', actual: 'x', checked: true },
        checked: 50,
        bad: [],
      },
    }),
  );
  assert.ok(text.includes('Проверка пройдена'), '要有Пройдена提示');
  assert.ok(!text.includes('Проверка не пройдена'), '不该同时出现не удалось提示');
  assert.ok(!text.includes('Хеш побочного файла не совпал'));
  assert.ok(!text.includes('отправьте этот результат разработчику'));
});

test('★ 两个判据都解释不了 ok:false 时, 如实Примечание而不是留一个红框没有理由', () => {
  const text = textOf(
    renderFull({
      ...initialUi(),
      loading: false,
      state: sampleState({ archives: [ONE_ARCHIVE] }),
      tab: 'history',
      verifyResult: { ok: false, archive: { name: 'p.tar.gz' }, sidecar: { ok: true }, checked: 0, bad: [] },
    }),
  );
  assert.ok(text.includes('Хеши всех файлов совпали, но проверка всё равно не пройдена'), `要给个说法: ${text.slice(-400)}`);
  assert.ok(text.includes('отправьте этот результат разработчику'), '要引导用户上报');
});

test('verifyDetailLines 对残缺ввод不崩, 不吐 undefined', () => {
  const { verifyDetailLines } = internals();
  for (const v of [null, undefined, {}, { ok: false }, { ok: true, bad: null }, { ok: false, sidecar: null, bad: [] }]) {
    // vm 里造的数组带的是 vm realm 的原型, deepStrictEqual 会判不等 —— 一律摊平成宿主数组. 
    const lines = [...verifyDetailLines(v)];
    assert.ok(Array.isArray(lines), `${JSON.stringify(v)} 应返回数组`);
    for (const l of lines) {
      assert.ok(typeof l === 'string' && !l.includes('undefined'), `坏行: ${l}`);
    }
  }
  assert.deepStrictEqual([...verifyDetailLines(null)], []);
  assert.deepStrictEqual([...verifyDetailLines({ ok: true, sidecar: { ok: true }, bad: [] })], []);
});
