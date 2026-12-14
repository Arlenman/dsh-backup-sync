/**
 * Облако编排层的провер(`lib/cloud.js`). 
 *
 * 单位的划分: **协议**归 `webdav.js`(已有 22 项провер), **编排**归这里. 
 * 所以这里不重复测 PROPFIND 怎么解析, 只测: 
 *  - Пароль与Конфиг**分家**(Пароль绝不进 settings.json, 绝不进任何视图); 
 *  - загруз/Скачать/Удалить的**准入**(只认自己создан的Имя пакета); 
 *  - 传输后的**核对**(удал字节数, sha256); 
 *  - не удалось时**不留残Файлы, 不吞Ошибка**. 
 *
 * 包用**手工合成**的Файлы(不跑 tar)—— Облако层根本不解包, 合成包更快也更干净; 
 * 真正的「跑一次Бэкап再загруз」由最后一项集成провер和 T6 端到端负责. 
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { startFakeWebdav } from './fake-webdav.js';
import { withFixture } from './fixture.js';
import { settingsPathOf } from '../lib/settings.js';
import { inspectPath } from '../lib/guard.js';
import { sha256File, sha256Text } from '../lib/hash.js';
import { runBackup, previewImport } from '../lib/service.js';
import {
  CLOUD_CREDENTIALS_BASENAME,
  cloudView,
  credentialsPathOf,
  downloadRemote,
  listRemote,
  loadCloudCredentials,
  normalizeRemoteDir,
  removeRemote,
  saveCloudConfig,
  saveCloudPassword,
  testConnection,
  uploadArchive,
} from '../lib/cloud.js';

/** 造一个「像真Пакет бэкапа」的三件套, 不跑 tar.  */
async function seedArchive(outDir, name = 'dsh-sync-20261015-101010.tar.gz', bytes = 4096) {
  await mkdir(outDir, { recursive: true });
  const body = Buffer.alloc(bytes, 0x41);
  const full = join(outDir, name);
  await writeFile(full, body);
  const sha = sha256Text(body.toString('latin1')); // 仅占位, 下面用真哈希覆盖
  const real = await sha256File(full);
  await writeFile(`${full}.sha256`, `${real}  ${name}\n`, 'utf8');
  await writeFile(
    `${full}.meta.json`,
    `${JSON.stringify({ format: 'dsh-backup-sync', name, sha256: real, totals: { bytes } }, null, 2)}\n`,
    'utf8',
  );
  void sha;
  return { name, path: full, sha256: real, bytes };
}

/** 夹具 + 假云 + Сохранён的Конфиг(一步到位, 保证收摊).  */
async function withCloud(opts, fn) {
  const { server = {}, config = {}, password = 'p' } = opts ?? {};
  return withFixture(async (fx) => {
    const davRoot = join(fx.root, 'dav-root');
    await mkdir(davRoot, { recursive: true });
    const outDir = join(fx.root, 'backups');
    const srv = await startFakeWebdav({ root: davRoot, ...server });
    // 建服务器之后的**每一行**都必须在 try 里: 夹具自己抛错时若不收摊, 
    // 监听中的 socket 会把这个провер进程永远吊住(表现成「跑完不退出」). 
    try {
      await saveCloudConfig(fx.roots, {
        enabled: true,
        url: srv.url,
        username: 'u',
        remoteDir: 'dsh-backup',
        ...config,
      });
      if (password !== null) await saveCloudPassword(fx.roots, password);
      return await fn({ ...fx, srv, davRoot, outDir });
    } finally {
      await srv.stop();
    }
  });
}

// ───────────────────────── Папка归一化

test('normalizeRemoteDir: 去首尾与重复斜杠, 反斜杠归一, 空与 .. 一律отклон', () => {
  assert.equal(normalizeRemoteDir('dsh-backup'), 'dsh-backup');
  assert.equal(normalizeRemoteDir('/dsh-backup/'), 'dsh-backup');
  assert.equal(normalizeRemoteDir('a//b/'), 'a/b');
  assert.equal(normalizeRemoteDir('dsh-backup\\sub'), 'dsh-backup/sub');
  assert.throws(() => normalizeRemoteDir(''), /не может быть пустой/);
  assert.throws(() => normalizeRemoteDir('   '), /не может быть пустой/);
  assert.throws(() => normalizeRemoteDir(null), /не может быть пустой/);
  assert.throws(() => normalizeRemoteDir('a/../b'), /\.\./);
  assert.throws(() => normalizeRemoteDir('../x'), /\.\./);
});

// ───────────────────────── Конфиг与Пароль分家

test('saveCloudConfig: url 归一化, 局部 patch 不丢字段, 非法вводотклон', async () => {
  await withFixture(async (fx) => {
    const a = await saveCloudConfig(fx.roots, {
      url: 'http://nas:5005/webdav',
      username: 'u',
      remoteDir: '/dsh-backup/',
    });
    assert.equal(a.cloud.url, 'http://nas:5005/webdav/', 'url 必须补尾斜杠');
    assert.equal(a.cloud.remoteDir, 'dsh-backup');
    assert.equal(a.cloud.enabled, false, 'по умолчанию不开');

    const b = await saveCloudConfig(fx.roots, { autoUpload: true });
    assert.equal(b.cloud.autoUpload, true);
    assert.equal(b.cloud.url, 'http://nas:5005/webdav/', '局部 patch 不能把 url 抹掉');
    assert.equal(b.cloud.remoteDir, 'dsh-backup');

    // 落盘的 settings.json 里不该有 password 这个键
    const raw = JSON.parse(await readFile(settingsPathOf(fx.roots), 'utf8'));
    assert.equal('password' in raw.cloud, false);
    assert.equal(raw.cloud.username, 'u');

    await assert.rejects(() => saveCloudConfig(fx.roots, { url: 'nas:5005/webdav' }), /http/);
    await assert.rejects(() => saveCloudConfig(fx.roots, { remoteDir: '../evil' }), /\.\./);
  });
});

test('Пароль单独存Файлы: 不进 settings.json, 视图只回 hasPassword; 空Пароль=清除', async () => {
  await withFixture(async (fx) => {
    await saveCloudConfig(fx.roots, { url: 'http://nas:5005/webdav/' });
    await saveCloudPassword(fx.roots, 'super-secret-pw');

    const creds = await loadCloudCredentials(fx.roots);
    assert.equal(creds.password, 'super-secret-pw');

    const view = await cloudView(fx.roots);
    assert.equal(view.hasPassword, true);
    assert.equal(JSON.stringify(view).includes('super-secret-pw'), false, '视图里绝不能出现Пароль');

    const settingsRaw = await readFile(settingsPathOf(fx.roots), 'utf8');
    assert.equal(settingsRaw.includes('super-secret-pw'), false, 'settings.json 里绝不能出现Пароль');

    // учётнФайлы必须被守卫拦住 —— 否则它会被打进Пакет бэкапа, 跟着包上云
    assert.equal(CLOUD_CREDENTIALS_BASENAME, 'cloud-credentials.json');
    assert.match(String(inspectPath(credentialsPathOf(fx.roots))), /Учётные данные · имя файла/);

    await saveCloudPassword(fx.roots, '');
    assert.equal((await cloudView(fx.roots)).hasPassword, false);
    assert.equal(existsSync(credentialsPathOf(fx.roots)), false, '清空Пароль必须把Файлы删掉');
  });
});

test('cloudView: Конфиг齐全才算 ready; 坏掉的учётнФайлы不致命', async () => {
  await withFixture(async (fx) => {
    const empty = await cloudView(fx.roots);
    assert.equal(empty.ready, false);
    assert.equal(empty.url, null);
    assert.equal(empty.remoteDir, 'dsh-backup', 'по умолчаниюудалПапка');

    await saveCloudConfig(fx.roots, { url: 'http://nas:5005/webdav/', username: 'u' });
    assert.equal((await cloudView(fx.roots)).ready, false, '没Пароль不算就绪');
    await saveCloudPassword(fx.roots, 'p');
    assert.equal((await cloudView(fx.roots)).ready, true);

    await writeFile(credentialsPathOf(fx.roots), '{ 坏掉的 JSON', 'utf8');
    const creds = await loadCloudCredentials(fx.roots);
    assert.equal(creds.password, null);
    assert.equal(creds.corrupted, true);
    assert.equal((await cloudView(fx.roots)).ready, false);
  });
});

// ───────────────────────── соединенипровер

test('testConnection: 认证Пройдена会建好удалПапка; Пароль错则如实报 401', async () => {
  await withCloud({}, async ({ roots, srv }) => {
    const r = await testConnection(roots);
    assert.equal(r.ok, true);
    assert.equal(r.remoteDir, 'dsh-backup');
    assert.ok(existsSync(join(srv.root, 'dsh-backup')), 'удалПапка要被建出来');
    assert.match(String(r.dav ?? ''), /1/);
    assert.equal(r.url, srv.url);
  });

  await withCloud({ server: { username: 'u', password: 'right' }, password: 'wrong' }, async ({ roots }) => {
    const r = await testConnection(roots);
    assert.equal(r.ok, false);
    assert.equal(r.status, 401);
    assert.match(String(r.error), /认证не удалось|401/);
  });
});

// ───────────────────────── загруз

test('uploadArchive: загруз三件套并核对удал字节数', async () => {
  await withCloud({}, async ({ roots, srv, outDir }) => {
    const made = await seedArchive(outDir, 'dsh-sync-20261015-101010.tar.gz', 4096);
    const r = await uploadArchive(roots, { outDir });
    assert.equal(r.ok, true);
    assert.equal(r.archive.name, made.name);
    assert.equal(r.archive.bytes, made.bytes);
    assert.equal(r.archive.sha256, made.sha256);
    assert.deepEqual(
      r.files.map((f) => f.name).sort(),
      [made.name, `${made.name}.meta.json`, `${made.name}.sha256`].sort(),
    );
    for (const f of r.files) assert.equal(f.remoteBytes, f.bytes, `${f.name} удал字节数必须与локальн一致`);

    const onDisk = await readdir(join(srv.root, 'dsh-backup'));
    assert.deepEqual(onDisk.sort(), [made.name, `${made.name}.meta.json`, `${made.name}.sha256`].sort());
    assert.equal((await sha256File(join(srv.root, 'dsh-backup', made.name))), made.sha256);

    // загруз记录要落进 settings.cloud, 界面Обновить后能показ「Последняя загрузка」
    const view = await cloudView(roots);
    assert.equal(view.lastUpload.name, made.name);
    assert.equal(view.lastUpload.bytes, made.bytes);
    assert.ok(view.lastUpload.at > 0);
  });
});

test('uploadArchive: по умолчанию传最新那一份; 没有包时给出人话Ошибка', async () => {
    await withCloud({}, async ({ roots, outDir }) => {
    await assert.rejects(() => uploadArchive(roots, { outDir }), /нет пакета для загрузки|сначала сделайте бэкап/);
    await seedArchive(outDir, 'dsh-sync-20261015-090000.tar.gz', 100);
    await new Promise((r) => setTimeout(r, 1100));
    const newer = await seedArchive(outDir, 'dsh-sync-20261015-101010.tar.gz', 200);
    const r = await uploadArchive(roots, { outDir });
    assert.equal(r.archive.name, newer.name, 'по умолчанию必须传最新的那一份');
  });
});

test('uploadArchive: 只认自己的命名, 不给别人的压缩包上云', async () => {
    await withCloud({}, async ({ roots, outDir }) => {
    await seedArchive(outDir, '别人的Бэкап.tar.gz', 64);
    await assert.rejects(() => uploadArchive(roots, { outDir, name: '别人的Бэкап.tar.gz' }), /не является пакетом бэкапа, созданным этим плагином|распознаётся только/);
  });
});

test('uploadArchive: удалотклон(只读)时如实报错, 且不写 lastUpload', async () => {
  await withCloud({ server: { readonly: true } }, async ({ roots, outDir }) => {
    await seedArchive(outDir);
    await assert.rejects(() => uploadArchive(roots, { outDir }), /没有权限|отклон|403/);
    assert.equal((await cloudView(roots)).lastUpload, null);
  });
});

// ───────────────────────── 列удал

test('listRemote: 标注是否自有, локальн是否存在, удал是否обнов', async () => {
  await withCloud({}, async ({ roots, outDir }) => {
    const made = await seedArchive(outDir, 'dsh-sync-20261015-101010.tar.gz', 2048);
    await writeFile(join(roots.dshHome, 'backup-sync', '..', 'x.txt'), 'x').catch(() => {});
    // outDir 必须显式传: Облако那侧只认「你告诉它的локальнПапка бэкапов」, 
    // 真实调用里由路由层把настройк里解析出来的Папка传进来(同 /sync/list 的做法)
    const before = await listRemote(roots, { outDir });
    assert.equal(before.ok, true);
    assert.deepEqual(before.files, []);
    assert.equal(before.dirMissing, true, 'удалПапка还не существует时要能区分出来');

    await uploadArchive(roots, { outDir });
    const after = await listRemote(roots, { outDir });
    assert.equal(after.dirMissing, false);
    assert.equal(after.files.length, 1, '边车Файлы(.sha256/.meta.json)不该当Пакет бэкапа列出来');
    const row = after.files[0];
    assert.equal(row.name, made.name);
    assert.equal(row.isOwn, true);
    assert.equal(row.localExists, true);
    assert.equal(row.bytes, made.bytes);
    // время字段: WebDAV шт.目叫 mtime(Date), 这里必须读成毫秒数并渲染成локальнвремя. 
    // 之前写成 e.mtimeMs 恒为 null → 界面「Время изменения」永远показ —, 且下面那条
    // remoteNewer 的提示永远不会出现(2026-10-16 在真实 NAS 上才暴露). 
    assert.equal(typeof row.mtimeMs, 'number', 'удалвремя必须读出来');
    assert.match(row.mtimeLocal, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/, 'удалвремя要渲染成локальнвремя串');
    assert.equal(row.remoteNewer, false, 'Этот компьютер刚打出来的包, 不该被标成「Есть обновление в облаке」');

    // локальн那份的 mtime 拨到 1 ч.前 → удал就比локальн新了, 界面该提示「Есть обновление в облаке」
    const old = new Date(row.mtimeMs - 3600_000);
    await utimes(made.path, old, old);
    const newer = await listRemote(roots, { outDir });
    assert.equal(newer.files[0].remoteNewer, true, 'Есть обновление в облакевремя更晚时必须标出来');

    // 把локальн包删掉 → localExists 变 false
    await rm(made.path, { force: true });
    const gone = await listRemote(roots, { outDir });
    assert.equal(gone.files[0].localExists, false);
    assert.equal(gone.files[0].isOwn, true);
    assert.equal(gone.files[0].remoteNewer, true, 'Локально нет这份包时, удал一律算「обнов」');
    assert.equal(typeof gone.files[0].mtimeMs, 'number', 'Локально нет也不该影响удалвремя的чтен');
  });
});

/**
 * ★ 这条是上面那条провер的**假红根源**, 也是真用户的日常Путь. 
 *
 * 刚打完包紧接着загруз时, локальнФайлы mtime 与удал副本 mtime 相差**不到一秒**: 
 * удал那份是 PUT 时由服务器新建的, 天然比локальн晚一点点; 而 WebDAV 的
 * `getlastmodified` 只有**秒级**精度(HTTP-date), 于是「удал 11.000 > локально 10.900」
 * 成立 → 刚загруз完自己的包, 界面就提示「Облако有обнов的一份」, 纯属误报. 
 * 真机(绿联 NAS)上同理: 手工загруз/自动загруз之后立刻Обновить就会看到这条假提示. 
 *
 * 所以判定必须留一点余量: 只有удал**明确**比локальн新(超过 1 секунд的запис/精度抖动)才算. 
 * 上面那条провер本身有约 1/10 的概率随机变红(загруз恰好跨过整秒), 就是漏了这个余量. 
 */
test('★ listRemote: удал只比локальн新不到 1 секунд不算「Есть обновление в облаке」(WebDAV время只有秒级精度)', async () => {
  await withCloud({}, async ({ roots, outDir }) => {
    const made = await seedArchive(outDir, 'dsh-sync-20261015-121212.tar.gz', 1024);
    await uploadArchive(roots, { outDir });
    const base = await listRemote(roots, { outDir });
    const remoteMs = base.files[0].mtimeMs;

    // локальн比удал"旧" 400 毫秒: 这正是刚загруз完的真实形态(服务器写副本更晚)
    const slightlyOld = new Date(remoteMs - 400);
    await utimes(made.path, slightlyOld, slightlyOld);
    const near = await listRemote(roots, { outDir });
    assert.equal(
      near.files[0].remoteNewer,
      false,
      '几百毫秒的差是запис延迟与秒级精度造成的, 不能报「Есть обновление в облаке」',
    );

    // 明确拉开(локальн比удал旧 10 секунд)→ 必须报出来
    const clearlyOld = new Date(remoteMs - 10_000);
    await utimes(made.path, clearlyOld, clearlyOld);
    const far = await listRemote(roots, { outDir });
    assert.equal(far.files[0].remoteNewer, true, '差得明显时仍然要提示「Есть обновление в облаке」');
  });
});

// ───────────────────────── Скачать

test('downloadRemote: Скачать后 sha256 与源包一致; 非自有命名отклон', async () => {
  await withCloud({}, async ({ roots, outDir }) => {
    const made = await seedArchive(outDir, 'dsh-sync-20261015-101010.tar.gz', 5000);
    await uploadArchive(roots, { outDir });
    // 清掉локальн, 模拟「换台电脑从Облако拉」
    await rm(made.path, { force: true });
    await rm(`${made.path}.sha256`, { force: true });
    await rm(`${made.path}.meta.json`, { force: true });

    const r = await downloadRemote(roots, made.name, { outDir });
    assert.equal(r.ok, true);
    assert.equal(r.verified, true, 'удал有 .sha256 就必须Проверить');
    assert.equal(r.sha256, made.sha256);
    assert.equal(await sha256File(made.path), made.sha256);
    assert.ok(existsSync(`${made.path}.meta.json`), '边车要一起拉回来(Импорт页靠它показ摘要)');

    await assert.rejects(() => downloadRemote(roots, '../evil.tar.gz', { outDir }), /не является пакетом бэкапа, созданным этим плагином|распознаётся только/);
  });
});

test('downloadRemote: локальн重名по умолчанию不覆盖; sha256 对不上要删残Файлы并报错', async () => {
  await withCloud({}, async ({ roots, srv, outDir }) => {
    const made = await seedArchive(outDir, 'dsh-sync-20261015-101010.tar.gz', 3000);
    await uploadArchive(roots, { outDir });
    await assert.rejects(() => downloadRemote(roots, made.name, { outDir }), /уже есть пакет бэкапа с таким именем/);
    const ok = await downloadRemote(roots, made.name, { outDir, overwrite: true });
    assert.equal(ok.ok, true);

    // 篡改удалсодержим但остав旧的 .sha256 → 必须Проверитьне удалось且不留下半截Файлы
    await rm(made.path, { force: true });
    await writeFile(join(srv.root, 'dsh-backup', made.name), Buffer.alloc(3000, 0x42));
    await assert.rejects(() => downloadRemote(roots, made.name, { outDir, overwrite: true }), /Проверка скачивания не пройдена/);
    assert.equal(existsSync(made.path), false, 'Проверитьне удалось不能留下残Файлы');
    const leftovers = (await readdir(outDir)).filter((n) => n.includes('.part-'));
    assert.deepEqual(leftovers, [], '临时Файлы必须清掉');
  });
});

// ───────────────────────── Удалить

test('removeRemote: 只删自有命名, 边车一起删; 非自有命名отклон', async () => {
  await withCloud({}, async ({ roots, srv, outDir }) => {
    const made = await seedArchive(outDir);
    await uploadArchive(roots, { outDir });
    const dir = join(srv.root, 'dsh-backup');
    assert.equal((await readdir(dir)).length, 3);

    await assert.rejects(() => removeRemote(roots, '别人的Бэкап.tar.gz'), /не является пакетом бэкапа, созданным этим плагином|распознаётся только/);
    const r = await removeRemote(roots, made.name);
    assert.equal(r.ok, true);
    assert.deepEqual(await readdir(dir), [], '包与两个边车都要删掉');

    // 再删一次不抛(幂等)
    const again = await removeRemote(roots, made.name);
    assert.equal(again.ok, true);
  });
});

// ───────────────────────── 与真Бэкап产物对接

test('集成: runBackup 真产出的包能原样上云并拉回来', async () => {
  await withCloud({}, async ({ roots, srv, outDir }) => {
    const backup = await runBackup(roots, { moduleIds: ['skills'], outDir });
    const r = await uploadArchive(roots, { outDir, name: backup.archive.name });
    assert.equal(r.ok, true);
    assert.equal(r.archive.sha256, backup.archive.sha256);

    const pulled = join(srv.root, 'dsh-backup', backup.archive.name);
    assert.equal(await sha256File(pulled), backup.archive.sha256, 'Облако那一份必须与локальн逐字节相同');
    assert.equal((await listRemote(roots, { outDir })).files[0].isOwn, true);
  });
});

test('★ 集成: Импорт页签那条链路 —— Облако有, на этом компьютере нет → Скачать → 只给裸Имя пакета就能Анализ различий', async () => {
  await withCloud({}, async ({ roots, outDir }) => {
    // 1) 云上先有一份真包(跑一次真Бэкап再загруз, 保证是可解析的真归档)
    const backup = await runBackup(roots, { moduleIds: ['skills'], outDir });
    await uploadArchive(roots, { outDir, name: backup.archive.name });

    // 2) 模拟换机: Этот компьютер那份没了, 只剩Облако
    await rm(join(outDir, backup.archive.name), { force: true });

    const listed = await listRemote(roots, { outDir });
    const row = listed.files.find((f) => f.name === backup.archive.name);
    assert.ok(row, 'Облако那份要在список里');
    assert.equal(row.localExists, false, 'на этом компьютере нет → 下拉里показ「на этом компьютере нет」, 客户端据此决定Скачать');

    // 3) 客户端 resolveImportTarget 在「на этом компьютере нет」时发的就是这一发
    const got = await downloadRemote(roots, backup.archive.name, { outDir });
    assert.equal(got.ok, true);
    assert.equal(got.verified, true, '带 .sha256 的包Скачать后必须核对Пройдена');

    // 4) 关键接缝: 分析阶段只给裸Имя пакета(不带 cloud: 前缀, 不给绝对Путь), 
    //    宿主必须能在Этот компьютерПапка бэкапов里找到刚下下来的那一份 —— 找不到就是「点了没反应」. 
    const preview = await previewImport(roots, { archiveName: backup.archive.name, outDir, allowDelete: false });
    assert.equal(preview.ok, true);
    assert.equal(preview.archive.name, backup.archive.name);
    assert.ok(Array.isArray(preview.actions) && preview.actions.length > 0, '要真的产出一份计划');

    // 5) 下完之后再看一眼список: 那一份必须变成「на этом компьютере уже есть」, 否则用户每点一次都会重复Скачать. 
    const again = await listRemote(roots, { outDir });
    const after = again.files.find((f) => f.name === backup.archive.name);
    assert.equal(after.localExists, true);
    assert.equal(after.remoteNewer, false, '刚下下来的那份不该被标成「Есть обновление в облаке」');
  });
});
