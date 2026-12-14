/**
 * 共享провер夹具: 一棵仿真的 `~/.dsh` + `~/.agents/skills` 树. 
 *
 * 仿真的三个要点(都是真机上会踩的): 
 *  1. Скиллы在 `~/.dsh` **之外**(`~/.agents/skills`); 
 *  2. Память与Задачи**同一棵树里交错**(`projects/<hash>/` 下 MEMORY.md 与 TODOS.md 是邻居); 
 *  3. Скиллы里带 `node_modules`, 必须被Пропустить. 
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
export const PROJECT = join(HERE, '..');

/** 2 шт.Задачи的ЗадачиСодержимое файла, 格式与真实Файлы一致.  */
export const TODO_FILE = [
  '<!--',
  'Задачи条目格式Примечание(программ自动维护, 请勿手改结构): ',
  '- шт.目以 § 分隔; 第一条 § 之前的本注释块是格式Примечание, 不是Задачи',
  '-->',
  '',
  '§',
  '[2026-10-07 13:59] [id: bd05fb63] [status: done] [cat: 运维]',
  '条目一',
  '§',
  '[2026-10-07 14:18] [id: 52cb5fe9] [status: pending]',
  '条目二',
  '',
].join('\n');

/**
 * 造夹具. 
 * @param {{base?: string}} [opts] `base` 是 mkdtemp 的父Папка, по умолчанию工程根(保证落在 D 盘)
 */
export async function makeFixture(opts = {}) {
  const base = opts.base ?? PROJECT;
  const root = await mkdtemp(join(base, '.tmp-fixture-'));
  const roots = {
    dshHome: join(root, '.dsh'),
    userHome: join(root, 'home'),
    profile: 'desktop',
    agentsSkills: join(root, 'home', '.agents', 'skills'),
  };

  // empty:true 只建出根结构, 用来模拟「家里那台还没Синхронизация过的新机器」
  if (opts.empty !== true) await seed(roots);

  return { root, roots, cleanup: () => rm(root, { recursive: true, force: true }) };
}

/** 把仿真树的содержим写进去.  */
async function seed(roots) {
  const { dshHome, userHome, agentsSkills, profile } = roots;

  const put = async (abs, content) => {
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, content, 'utf8');
  };
  const at = (rel, content = 'x\n') => put(join(dshHome, rel), content);
  const skill = (name, rel, content = 'x\n') => put(join(agentsSkills, name, rel), content);

  // —— Скиллы: 在 ~/.dsh 之外, 这是本Плагины存在的首要理由
  await skill('cdp-browser-automation', 'SKILL.md', '# cdp\n');
  await skill('cdp-browser-automation', 'scripts/run.mjs', 'export {};\n');
  await skill('win-disk-cleaner', 'SKILL.md', '# cleaner\n');
  // Скиллы里带 node_modules 时必须被Пропустить
  await skill('cdp-browser-automation', 'node_modules/dep/index.js', 'module.exports={};\n');

  // —— Плагины + Конфиг
  await put(
    join(dshHome, 'profiles', profile, 'package.json'),
    `${JSON.stringify({ name: 'desktop', dsh: { profile: { bundles: ['a', 'b'] } } }, null, 2)}\n`,
  );
  await at(`profiles/${profile}/pnpm-lock.yaml`, 'lockfileVersion: 9\n');
  await at(`profiles/${profile}/.npmrc`, 'registry=https://registry.npmjs.org/\n');
  await at(`profiles/${profile}/cordis.patch.yml`, '- insert: []\n');
  await at('settings.yaml', 'a: 1\n');
  await at('AGENTS.md', '# rules\n');

  // —— Память与Задачи: 同一棵树, 交错
  await at('memories/MEMORY.md', '# memory\n');
  await at('memories/USER.md', '# user\n');
  await at('memories/SUGGESTIONS.jsonl', '{"a":1}\n');
  await at('memories/skills-state.json', '{}\n');
  await at('memories/daily/2026-10-13.md', '# daily\n');
  await at('memories/projects/0c4f6561d62a/MEMORY.md', '# p\n');
  await at('memories/projects/0c4f6561d62a/KEY.md', '[mem-aaaaaaaa] x\n');
  await at('memories/advisor/instructions/a.md', 'y\n');
  await put(join(dshHome, 'memories', 'daily', '2026-10-13.todo.md'), TODO_FILE);
  await put(join(dshHome, 'memories', 'daily', '2026-09-30.todo.md'), TODO_FILE);
  await put(join(dshHome, 'memories', 'projects', '0c4f6561d62a', 'TODOS.md'), TODO_FILE);
  await put(join(dshHome, 'memories', 'TODOS-life.md'), TODO_FILE);

  // —— Диалоги: 两层Папка
  await at('sessions/--C-Users-x-.dsh--/uuid-1/session.v4.jsonl.zstd', 'Z\n');
  await at('sessions/--C-Users-x-.dsh--/uuid-2/session.v4.jsonl.zstd', 'ZZ\n');
}

/**
 * 在夹具上跑一段逻辑, 结束自动清理. 
 * 两种写法都支持: `withFixture(fn)` 与 `withFixture({ empty: true }, fn)`. 
 */
export async function withFixture(a, b) {
  const [opts, fn] = typeof a === 'function' ? [b ?? {}, a] : [a ?? {}, b];
  const fx = await makeFixture(opts);
  try {
    return await fn(fx);
  } finally {
    await fx.cleanup();
  }
}

/** 在工程Папка下开一个临时Выходная папка, 结束自动清理.  */
export async function withTempDir(prefix, fn) {
  const dir = await mkdtemp(join(PROJECT, prefix));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
