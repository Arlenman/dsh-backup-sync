/**
 * Файлы查看接口的провер. 
 *
 * 这是Плагины里唯一一条把Содержимое файла回吐给界面的Путь, 所以провер重点全在**闸门**上: 
 * Путь穿越, Модуль归属, учётнотклон, 体积截断. 这些闸门只要漏一个, 
 * 界面就成了「读任意Файлы」的入口. 
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { MAX_VIEW_BYTES, describeModuleFile, normalizeRelPath, resolveModuleFile } from '../lib/fileview.js';
import { withFixture } from './fixture.js';

// ───────────────────────── Путь形态闸 ─────────────────────────

test('normalizeRelPath: 正常相对Путь归一为 posix', () => {
  assert.equal(normalizeRelPath('a/b.md'), 'a/b.md');
  assert.equal(normalizeRelPath('a\\b.md'), 'a/b.md');
  assert.equal(normalizeRelPath('./a/b.md'), null, '带 . 段的一律отклон, 正常Путь不该有');
  assert.equal(normalizeRelPath('  a/b.md  '), 'a/b.md');
});

test('★ normalizeRelPath: 绝对Путь, 盘符, UNC, .. 一律отклон', () => {
  for (const bad of [
    'C:\\Users\\x\\.dsh\\.credentials.yaml',
    'c:/x',
    '/etc/passwd',
    '\\windows\\system32',
    '//server/share/x',
    '\\\\server\\share\\x',
    '../outside.md',
    'a/../../outside.md',
    'a/..',
    '..',
    '',
    '   ',
    'a\0b',
  ]) {
    assert.equal(normalizeRelPath(bad), null, `应Отклонено: ${bad}`);
  }
  for (const notString of [null, undefined, 42, {}, []]) {
    assert.equal(normalizeRelPath(notString), null);
  }
});

// ───────────────────────── 解析闸 ─────────────────────────

test('resolveModuleFile: 认得出来的Файлы解析到绝对Путь', async () => {
  await withFixture(async (fx) => {
    const r = resolveModuleFile(fx.roots, 'config', 'settings.yaml');
    assert.equal(r.ok, true);
    assert.equal(r.absPath, join(fx.roots.dshHome, 'settings.yaml'));
    assert.equal(r.relPath, 'settings.yaml');
  });
});

test('★ resolveModuleFile: 不认识的Модуль id 直接отклон', async () => {
  await withFixture(async (fx) => {
    const r = resolveModuleFile(fx.roots, 'credentials', '.credentials.yaml');
    assert.equal(r.ok, false);
    assert.match(r.reason, /Неизвестный модуль/);
  });
});

test('★ resolveModuleFile: 穿越Путьотклон(哪怕拼出来真存在)', async () => {
  await withFixture(async (fx) => {
    await writeFile(join(fx.roots.dshHome, '.credentials.yaml'), 'client-connection:\n  secret: x\n', 'utf8');
    for (const bad of ['../.credentials.yaml', '../../.credentials.yaml', 'C:\\Windows\\win.ini']) {
      const r = resolveModuleFile(fx.roots, 'config', bad);
      assert.equal(r.ok, false, `应Отклонено: ${bad}`);
    }
  });
});

test('★ resolveModuleFile: Файлы必须被该Модуль认领 —— 用错Модуль id 读邻居的Файлы也要拒', async () => {
  await withFixture(async (fx) => {
    // memories/TODOS-life.md 属于「Задачи」, 不属于「Память」
    assert.equal(resolveModuleFile(fx.roots, 'memory', 'TODOS-life.md').ok, false);
    assert.equal(resolveModuleFile(fx.roots, 'todo', 'TODOS-life.md').ok, true);
    // Внимание:relPath 是**相对Модуль根**的, 不是相对 ~/.dsh. 
    // profiles/desktop/package.json 在「Плагины」Модуль里就叫 package.json. 
    assert.equal(resolveModuleFile(fx.roots, 'config', 'package.json').ok, false);
    assert.equal(resolveModuleFile(fx.roots, 'plugins', 'package.json').ok, true);
    // 「Конфиг」有两个根(profile 与 ~/.dsh), 各自只认自己的Файлы
    assert.equal(resolveModuleFile(fx.roots, 'config', 'cordis.patch.yml').ok, true);
    assert.equal(resolveModuleFile(fx.roots, 'config', 'settings.yaml').ok, true);
  });
});

test('resolveModuleFile: Скиллы库在 ~/.dsh 之外, 也必须能解析', async () => {
  await withFixture(async (fx) => {
    const r = resolveModuleFile(fx.roots, 'skills', 'cdp-browser-automation/SKILL.md');
    assert.equal(r.ok, true);
    assert.equal(r.absPath, join(fx.roots.agentsSkills, 'cdp-browser-automation', 'SKILL.md'));
  });
});

test('resolveModuleFile: СкиллыМодуль里不许读Скиллы库根之外的Путь', async () => {
  await withFixture(async (fx) => {
    const r = resolveModuleFile(fx.roots, 'skills', '../win-disk-cleaner/SKILL.md');
    assert.equal(r.ok, false);
  });
});

// ───────────────────────── чтен ─────────────────────────

test('describeModuleFile: 正常文本Файлы回содержим与元信息', async () => {
  await withFixture(async (fx) => {
    const v = await describeModuleFile(fx.roots, { moduleId: 'config', relPath: 'settings.yaml' });
    assert.equal(v.viewable, true);
    assert.equal(v.text, 'a: 1\n');
    assert.equal(v.bytes, 5);
    assert.equal(v.truncated, false);
    assert.equal(v.binary, false);
    assert.equal(v.guard, null);
    assert.ok(typeof v.mtimeMs === 'number' && v.mtimeMs > 0);
  });
});

test('describeModuleFile: не существует的Файлы给中文причин, 不抛错', async () => {
  await withFixture(async (fx) => {
    const v = await describeModuleFile(fx.roots, { moduleId: 'config', relPath: 'settings.yaml' });
    assert.equal(v.viewable, true);
    const missing = await describeModuleFile(fx.roots, { moduleId: 'config', relPath: 'AGENTS.md.bak' });
    assert.equal(missing.viewable, false);
    assert.match(missing.reason, /не относится к выбранному модулю/);
  });
});

test('describeModuleFile: Папка不能当Файлы读', async () => {
  await withFixture(async (fx) => {
    const v = await describeModuleFile(fx.roots, { moduleId: 'memory', relPath: 'daily' });
    assert.equal(v.viewable, false);
    assert.ok(/не обычный файл/.test(v.reason), `причин应Примечание是Папка, 实得: ${v.reason}`);
  });
});

test('★ describeModuleFile: .npmrc 一律不可查看(Проверка имени файла), 令牌绝不外泄', async () => {
  await withFixture(async (fx) => {
    await writeFile(
      join(fx.roots.dshHome, 'profiles', 'desktop', '.npmrc'),
      'registry=https://registry.npmjs.org/\n//registry.npmjs.org/:_authToken=npm_AbCdEfGhIjKlMnOpQrStUvWx\n',
      'utf8',
    );
    const v = await describeModuleFile(fx.roots, { moduleId: 'plugins', relPath: '.npmrc' });
    assert.equal(v.viewable, false, '.npmrc 必须被拦下');
    assert.ok(v.guard !== null);
    assert.equal(v.guard.id, 'Проверка имени файла');
    assert.ok(!String(v.guard.excerpt).includes('AbCdEfGhIjKlMnOpQrStUvWx'), '片段必须是打码的');
    assert.ok(!String(v.reason).includes('AbCdEfGhIjKlMnOpQrStUvWx'), 'причин里也不许复述令牌');
    assert.equal(v.text, null, '被拦下时不许回содержим');
  });
});

test('describeModuleFile: 不带令牌的 .npmrc 同样不可查看(机器локальнПуть, 跨机搬运会坏事)', async () => {
  await withFixture(async (fx) => {
    const v = await describeModuleFile(fx.roots, { moduleId: 'plugins', relPath: '.npmrc' });
    assert.equal(v.viewable, false, '夹具里那份 .npmrc 只有 registry=…, 仍然一律不看');
    assert.equal(v.guard.id, 'Проверка имени файла');
    assert.equal(v.text, null);
  });
});

test('★ describeModuleFile: Проверка имени файла对 .pem 之类的后缀无条件生效', async () => {
  await withFixture(async (fx) => {
    await writeFile(join(fx.roots.dshHome, 'AGENTS.md'), 'x\n', 'utf8');
    await mkdir(join(fx.roots.dshHome, 'memories'), { recursive: true });
    await writeFile(join(fx.roots.dshHome, 'memories', 'server.pem'), '-----BEGIN PRIVATE KEY-----\nAAA\n', 'utf8');
    const v = await describeModuleFile(fx.roots, { moduleId: 'memory', relPath: 'server.pem' });
    assert.equal(v.viewable, false);
    assert.equal(v.text, null);
    assert.match(v.reason, /учётн/);
    assert.equal(v.guard.id, 'Проверка имени файла');
  });
});

test('★ describeModuleFile: 超过上限只读前一段, 并明确标记 truncated', async () => {
  await withFixture(async (fx) => {
    const big = 'a'.repeat(MAX_VIEW_BYTES + 5000);
    await writeFile(join(fx.roots.dshHome, 'AGENTS.md'), big, 'utf8');
    const v = await describeModuleFile(fx.roots, { moduleId: 'config', relPath: 'AGENTS.md' });
    assert.equal(v.viewable, true);
    assert.equal(v.truncated, true, '必须标记截断, 不能静默');
    assert.equal(v.bytes, big.length, '字节数报真实Размер');
    assert.ok(v.text.length <= MAX_VIEW_BYTES);
  });
});

test('describeModuleFile: 二进制Файлы不预览, 如实Примечание', async () => {
  await withFixture(async (fx) => {
    await writeFile(join(fx.roots.dshHome, 'AGENTS.md'), Buffer.from([0x00, 0x01, 0x02, 0x00, 0x41]));
    const v = await describeModuleFile(fx.roots, { moduleId: 'config', relPath: 'AGENTS.md' });
    assert.equal(v.viewable, false);
    assert.equal(v.binary, true);
    assert.equal(v.text, null);
    assert.match(v.reason, /бинарный файл/);
  });
});

test('describeModuleFile: 缺参数不抛错, 回中文причин', async () => {
  await withFixture(async (fx) => {
    const v = await describeModuleFile(fx.roots, {});
    assert.equal(v.viewable, false);
    assert.match(v.reason, /Неизвестный модуль/);
  });
});

test('★ describeModuleFile: содержим里的私钥块被拦, 片段打码', async () => {
  await withFixture(async (fx) => {
    const pem = '-----BEGIN RSA PRIVATE KEY-----\nMIIEogIBAAKCAQEA1234567890\n-----END RSA PRIVATE KEY-----\n';
    await writeFile(join(fx.roots.dshHome, 'memories', 'MEMORY.md'), pem, 'utf8');
    const v = await describeModuleFile(fx.roots, { moduleId: 'memory', relPath: 'MEMORY.md' });
    assert.equal(v.viewable, false);
    assert.ok(v.guard !== null);
    assert.ok(v.guard.excerpt.includes('…'), '片段必须是头 6 + … + 尾 2');
    assert.ok(!v.guard.excerpt.includes('1234567890'), '中间содержим不能出现在片段里');
  });
});

test('describeModuleFile: 假阳性不误伤(普通中文Примечание照常показ)', async () => {
  await withFixture(async (fx) => {
    await writeFile(
      join(fx.roots.dshHome, 'memories', 'MEMORY.md'),
      '# Память\n\n这条讲的是 token 这个词本身, 不是令牌. \npassword: 见Пароль管理器\n',
      'utf8',
    );
    const v = await describeModuleFile(fx.roots, { moduleId: 'memory', relPath: 'MEMORY.md' });
    assert.equal(v.viewable, true);
    assert.match(v.text, /Пароль管理器/);
  });
});
