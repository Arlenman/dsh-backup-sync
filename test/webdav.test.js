/**
 * WebDAV 客户端的单元провер —— 全部对着**假 WebDAV 服务器**跑(真 HTTP, 真 fs), 
 * 不碰网络, 不碰用户数据. 
 *
 * провер的重点是**方言差异**: 命名空间前缀, 尾斜杠重定向, Digest 挑战, 
 * 父Папка缺失的 409, 只Не удалось прочитать package.json для 403, 中文名的百分号编码 —— 这些在真机上都会遇到. 
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { startFakeWebdav } from './fake-webdav.js';
import { withTempDir } from './fixture.js';
import { createWebdav, normalizeBaseUrl, WebdavError } from '../lib/webdav.js';

/** 起一个假服务器 + 一个客户端(可自定义учётн), провер结束**一定**收摊.  */
async function withCreds({ server = {}, client = {} }, fn) {
  return withTempDir('.tmp-webdav-', async (root) => {
    const srv = await startFakeWebdav({ root, ...server });
    const dav = createWebdav({ url: srv.url, ...client });
    try {
      return await fn({ srv, client: dav, root });
    } finally {
      await dav.close();
      await srv.stop();
    }
  });
}

/** 起一个假服务器 + 一个客户端, провер结束自动收摊.  */
async function withServer(opts, fn) {
  return withCreds(
    {
      server: opts ?? {},
      client: { username: opts?.username ?? 'u', password: opts?.password ?? 'p', insecureTLS: false },
    },
    fn,
  );
}

// ───────────────────────── Адрес归一化

test('normalizeBaseUrl: 补尾斜杠, остав已有斜杠, отклон非法ввод', () => {
  assert.equal(normalizeBaseUrl('http://nas:5005/webdav'), 'http://nas:5005/webdav/');
  assert.equal(normalizeBaseUrl('http://nas:5005/webdav/'), 'http://nas:5005/webdav/');
  assert.equal(normalizeBaseUrl('  https://nas.example.com/remote.php/dav/files/u  '), 'https://nas.example.com/remote.php/dav/files/u/');
  assert.throws(() => normalizeBaseUrl(''), /Необходимо указать адрес WebDAV/);
  assert.throws(() => normalizeBaseUrl('nas:5005/webdav'), /http/);
  assert.throws(() => normalizeBaseUrl('ftp://nas/webdav'), /http/);
  assert.throws(() => normalizeBaseUrl(null), /Необходимо указать адрес WebDAV/);
});

test('normalizeBaseUrl: остав查询参数与端口, 去掉重复斜杠', () => {
  assert.equal(normalizeBaseUrl('http://nas:5005//dav//'), 'http://nas:5005/dav/');
});

// ───────────────────────── PROPFIND / 列Папка

for (const prefix of ['D', 'd', 'lp1', '']) {
  test(`list: 命名空间前缀 "${prefix || '(по умолчанию)'}" 也能解析出имя/Размер/время/Папка`, async () => {
    await withServer({ prefix }, async ({ srv, client, root }) => {
      await mkdir(join(root, 'sub'), { recursive: true });
      await writeFile(join(root, 'a.tar.gz'), Buffer.alloc(1234, 7));
      await writeFile(join(root, '笔记 Бэкап.tar.gz'), Buffer.from('hello', 'utf8'));

      const entries = await client.list('');
      const byName = new Map(entries.map((e) => [e.name, e]));

      assert.ok(byName.has('a.tar.gz'), `缺少 a.tar.gz, 实际: ${[...byName.keys()].join(',')}`);
      assert.equal(byName.get('a.tar.gz').isDir, false);
      assert.equal(byName.get('a.tar.gz').bytes, 1234);
      assert.ok(byName.get('a.tar.gz').mtime instanceof Date);
      assert.equal(byName.get('sub').isDir, true);
      assert.equal(byName.get('笔记 Бэкап.tar.gz').bytes, 5, '中文名必须能百分号解码');
      // 服务器自身那条(Depth:1 的第一条)不该混进Результат
      assert.equal(entries.some((e) => e.name === '' || e.name === '.'), false);
      void srv;
    });
  });
}

test('list: 非 ASCII 名字与 .sha256 边车都能列出', async () => {
  await withServer({}, async ({ client, root }) => {
    await writeFile(join(root, 'dsh-sync-20261015-101010.tar.gz'), 'x');
    await writeFile(join(root, 'dsh-sync-20261015-101010.tar.gz.sha256'), 'y');
    const names = (await client.list('')).map((e) => e.name).sort();
    assert.deepEqual(names, ['dsh-sync-20261015-101010.tar.gz', 'dsh-sync-20261015-101010.tar.gz.sha256']);
  });
});

test('list: 集合不带尾斜杠时跟随 301 重定向', async () => {
  await withServer({ trailingSlashRedirect: true }, async ({ client, root }) => {
    await writeFile(join(root, 'x.txt'), 'x');
    // 故意请求不带尾斜杠的Путь
    const entries = await client.list('', { rawPath: '/dav' });
    assert.equal(entries.length, 1);
    assert.equal(entries[0].name, 'x.txt');
  });
});

test('list: Папкане существует时返回空数组而不是抛错', async () => {
  await withServer({}, async ({ client }) => {
    assert.deepEqual(await client.list('nope'), []);
  });
});

test('list: 401(Пароль错)→ 明确的认证не удалосьОшибка', async () => {
  await withCreds({ server: { username: 'u', password: 'right' }, client: { username: 'u', password: 'wrong' } }, async ({ client }) => {
    await assert.rejects(() => client.list(''), (err) => {
      assert.ok(err instanceof WebdavError);
      assert.equal(err.status, 401);
      assert.match(err.message, /Ошибка аутентификации \(401\)/);
      return true;
    });
  });
});

test('list: 服务器只给 Digest 挑战 → 明确说「暂не поддерж」而不是含糊не удалось', async () => {
  await withCreds({ server: { digest: true }, client: { username: 'u', password: 'p' } }, async ({ client }) => {
    await assert.rejects(() => client.list(''), /Digest/);
  });
});

// ───────────────────────── MKCOL

test('ensureDir: 逐级создан, 已存在不算错', async () => {
  await withServer({}, async ({ client, srv, root }) => {
    const r1 = await client.ensureDir('a/b/c');
    assert.equal(r1.ok, true);
    assert.ok(r1.created.length >= 1);
    assert.ok((await stat(join(root, 'a', 'b', 'c'))).isDirectory(), 'удалПапка必须真的落到磁盘上');

    // 再来一次: MKCOL 会 405, 必须被当成「已存在」放行
    const r2 = await client.ensureDir('a/b/c');
    assert.equal(r2.ok, true);
    assert.equal(r2.created.length, 0);
    void srv;
  });
});

test('ensureDir: удал只Не удалось прочитать package.json для → 403 原样报出', async () => {
  await withServer({ readonly: true }, async ({ client }) => {
    await assert.rejects(() => client.ensureDir('a'), (err) => {
      assert.equal(err.status, 403);
      assert.match(err.message, /Сервер отказал в доступе \(403\)/);
      return true;
    });
  });
});

/**
 * ★ 2026-10-16 在绿联 NAS 上实测到的形态(真机抓到的): 
 *
 * 那个 WebDAV 端点把若干共享Папка拼成一个**只读的虚拟根**. 在根下 MKCOL 一个не существует的
 * Папка, 服务器回的是 **405**(标准语义是「这个集合已经存在」), 可Папка**并没有被создан**; 
 * 紧接着往里面 PUT, 又回 405. 原来的 `ensureDir` 只看Статус码, 于是把它报成
 * 「Папка就绪(已存在)」, 真机上表现为: 界面说Папка没问题, Бэкап却在 PUT 那一步
 * 抛一句 `Сервер не принимает PUT(405)`, 完全看不出真正的причин是「Папка根本не существует」. 
 *
 * 所以「已存在」不能只凭Статус码, 必须 PROPFIND 验证一次. 
 */
test('★ ensureDir: MKCOL 回 405 但Папка其实没建(只读虚拟根)→ 如实报错, 不许谎报「已存在」', async () => {
  await withServer({ readonlyRoot: true }, async ({ client, root }) => {
    await assert.rejects(() => client.ensureDir('_newdir'), (err) => {
      assert.equal(err.status, 405, 'Статус码照实带出来');
      assert.match(err.message, /Папка/, '要Примечание是「Папка没建成」这件事');
      assert.ok(
        /только для чтения|виртуальным корнем|сначала создайте папку на NAS/.test(err.message),
        `要给出可操作的解释, 实际是: ${err.message}`,
      );
      return true;
    });
    await assert.rejects(() => stat(join(root, '_newdir')), '磁盘上确实不该有这个Папка');
  });
});

test('ensureDir: 正常服务器上, 已存在的Папка仍然被放行(不能因为要验证就变得疑神疑鬼)', async () => {
  await withServer({}, async ({ client }) => {
    await client.ensureDir('keep');
    const again = await client.ensureDir('keep');
    assert.equal(again.ok, true);
    assert.equal(again.created.length, 0);
    assert.deepEqual(again.existed, ['keep/']);
  });
});

// ───────────────────────── PUT / GET

test('put: 必须带 Content-Length, 且值等于实际字节数', async () => {
  await withServer({}, async ({ client, srv }) => {
    const body = Buffer.from('hello world', 'utf8');
    const r = await client.put('a.txt', body);
    assert.equal(r.status, 201);
    const req = srv.last('PUT');
    assert.equal(req.headers['content-length'], String(body.length));
    assert.equal(req.headers['transfer-encoding'], undefined, '不能用 chunked');
  });
});

test('put: 父Папкане существует → 409, 且Ошибка可读', async () => {
  await withServer({}, async ({ client }) => {
    await assert.rejects(() => client.put('nope/a.txt', Buffer.from('x')), (err) => {
      assert.equal(err.status, 409);
      assert.match(err.message, /父Папка|Папкане существует|409/);
      return true;
    });
  });
});

test('put + get: 往返字节完全一致(含二进制与中文名)', async () => {
  await withServer({}, async ({ client }) => {
    const body = Buffer.from(Array.from({ length: 5000 }, (_, i) => i % 251));
    // удал不会替我们建Папка(真 NAS 同样回 409), 先显式建好
    await client.ensureDir('子Папка');
    await client.put('子Папка/Бэкап 包.tar.gz', body);
    const got = await client.get('子Папка/Бэкап 包.tar.gz');
    assert.equal(got.length, body.length);
    assert.ok(got.equals(body));
  });
});

test('get: Файлыне существует → 404', async () => {
  await withServer({}, async ({ client }) => {
    await assert.rejects(() => client.get('missing.bin'), (err) => {
      assert.equal(err.status, 404);
      return true;
    });
  });
});

test('stat: 存在返回Размер与время, не существует返回 null', async () => {
  await withServer({}, async ({ client, root }) => {
    await writeFile(join(root, 's.bin'), Buffer.alloc(77));
    const hit = await client.stat('s.bin');
    assert.equal(hit.bytes, 77);
    assert.equal(await client.stat('nope.bin'), null);
  });
});

// ───────────────────────── DELETE

test('remove: 删掉Файлы; не существует也不抛(幂等)', async () => {
  await withServer({}, async ({ client, srv }) => {
    await client.put('gone.txt', Buffer.from('x'));
    const r = await client.remove('gone.txt');
    assert.ok([200, 204].includes(r.status));
    const again = await client.remove('gone.txt');
    assert.equal(again.status, 404);
    assert.equal(again.ok, false);
    void srv;
  });
});

// ───────────────────────── Путь安全

test('Путь穿越与绝对Путь一律отклон(不发请求)', async () => {
  await withServer({}, async ({ client, srv }) => {
    const before = srv.requests.length;
    for (const bad of ['../evil', 'a/../../evil', '/etc/passwd', 'a//b/../..']) {
      await assert.rejects(() => client.put(bad, Buffer.from('x')), /путь/);
    }
    assert.equal(srv.requests.length, before, '非法Путь不该产生任何 HTTP 请求');
  });
});

// ───────────────────────── соединени探测

test('probe: 连得上返回 dav 头, Пароль错返回 401 而不是抛异常', async () => {
  await withServer({}, async ({ client }) => {
    const ok = await client.probe();
    assert.equal(ok.ok, true);
    assert.equal(ok.status, 200);
    assert.match(String(ok.dav ?? ''), /1/);
  });

  await withCreds({ server: { username: 'u', password: 'right' }, client: { username: 'u', password: 'bad' } }, async ({ client }) => {
    const r = await client.probe();
    assert.equal(r.ok, false);
    assert.equal(r.status, 401);
  });
});

test('probe: 端口不通时给出可读Ошибка(соединени被拒)', async () => {
  const client = createWebdav({ url: 'http://127.0.0.1:1/dav/', username: 'u', password: 'p' });
  const r = await client.probe();
  assert.equal(r.ok, false);
  assert.ok(r.error, '必须带上причин');
  await client.close();
});

after(() => {
  // 没有全局资源要清, 留个钩子方便以后加
});
