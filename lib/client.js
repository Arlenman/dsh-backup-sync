/**
 * Client half of dsh-backup-sync.
 *
 * This file is NOT bundled by a build step — it is loaded verbatim by the Host
 * as a classic script and only REGISTERS a factory with the client module
 * system. Every module-body side effect lives inside the factory closure and
 * runs at materialization, never at script execution.
 *
 * Contract reference: docs/notes/module-loader-contract.md
 *   - `id` must be exactly the package name (= the boot entry id), or the
 *     loader reports `loaded without registering "<id>"`.
 *   - `require` resolves only against the 9 platform seed words plus
 *     already-registered boot modules. `react` is a seed word.
 *   - No JSX (there is no bundler on this machine): React.createElement only.
 *   - `inject` lists Cordis SERVICE names (a hard gate). Only `slots` is
 *     needed; every other service is resolved lazily through `ctx.get()`.
 *
 * Data comes from the Host over relative `/api/dsh-backup-sync/...` requests.
 * No cookie handling is needed: in Electron the `dsh-app://` protocol handler
 * forwards every renderer request to the local Host and injects the auth
 * cookie itself; in the browser variant the page is same-origin.
 *
 * Structure of this file:
 *   1. constants            2. pure helpers (unit-tested via __internals)
 *   3. stylesheet           4. small presentational components
 *   5. tab renderers        6. renderPanel (pure)
 *   7. BackupSyncSection (hooks + fetch)   8. exports
 */
window.__ModuleLoader__.load({
  id: 'dsh-backup-sync',
  factory: (require) => {
    const React = require('react');
    const h = React.createElement;

    // ─────────────────────────────────────────────────────────── 1. 常量

    /**
     * `settings.section` 的 id。左栏按 order 排序、按 id 选中，
     * 外壳把 `{ close }` 传进来（本面板不需要，弹窗用不着顺手关设置）。
     */
    const PANEL_ID = 'backup-sync';

    /** 显示名：设置左栏那一行 + 分区标题。 */
    const PANEL_LABEL = 'Синхронизация бэкапов';

    /** Host routes. Every path must stay under `/api/`. */
    const API = '/api/dsh-backup-sync';

    /** Module ids this panel reports on, in display order. */
    const MODULE_ROWS = [
      { id: 'skills', label: 'Скиллы', note: '~/.agents/skills', countKind: 'dir' },
      { id: 'plugins', label: 'Плагины', note: 'Манифест зависимостей profile (package.json / lock / .npmrc)', countKind: 'file' },
      { id: 'config', label: 'Конфиг', note: 'cordis.patch.yml / AGENTS.md', countKind: 'file' },
      { id: 'memory', label: 'Память', note: 'MEMORY / USER / daily / projects', countKind: 'file' },
      { id: 'todo', label: 'Задачи', note: 'daily / projects / глобальный трек', countKind: 'entry' },
      { id: 'sessions', label: 'Диалоги', note: 'Записи сессий, большой объём, содержат рабочее содержимое', countKind: 'dir', localOnly: true },
    ];

    /** Modules checked before the Host reports its own defaults. */
    const DEFAULT_SELECTED = MODULE_ROWS.filter((r) => r.localOnly !== true).map((r) => r.id);

    const TABS = [
      { id: 'backup', label: 'Бэкап' },
      { id: 'history', label: 'История версий' },
      { id: 'import', label: 'Импорт' },
      { id: 'sync', label: 'Синхронизация' },
    ];

    const COUNT_UNIT = { entry: 'записей', dir: 'шт.', file: 'шт.' };

    const COUNT_ROWS = [
      { key: 'import', label: 'Импорт', tone: 'good' },
      { key: 'keep', label: 'Оставить локальную версию', tone: 'muted' },
      { key: 'delete', label: 'Удалить локальную версию', tone: 'warn' },
      { key: 'same', label: 'Без изменений', tone: 'muted' },
      { key: 'skip', label: 'Пропустить', tone: 'muted' },
      { key: 'conflict', label: 'Ожидает решения', tone: 'bad' },
    ];

    const ACTION_META = {
      import: { label: 'Импорт', tone: 'good' },
      keep: { label: 'Оставить локальную версию', tone: 'muted' },
      delete: { label: 'Удалить локальную версию', tone: 'warn' },
      conflict: { label: 'Ожидает решения', tone: 'bad' },
      same: { label: 'Без изменений', tone: 'muted' },
      skip: { label: 'Пропустить', tone: 'muted' },
    };

    /** How many file rows to render per module before collapsing the rest. */
    const FILE_ROWS_LIMIT = 200;

    /** 定时备份的频率方式。文案与宿主的 `describeSchedule` 对齐。 */
    const SCHEDULE_MODES = [
      { id: 'daily', label: 'Ежедневно' },
      { id: 'interval', label: 'Каждые' },
    ];

    /** 「每隔」可选的小时数（覆盖「一天内多次」到「每三天一次」）。 */
    const SCHEDULE_HOURS = [1, 2, 3, 4, 6, 8, 12, 24, 48, 72];

    /** 保留份数：0 = 不清理（绝不默认删用户的包）。 */
    const SCHEDULE_KEEP = [0, 1, 3, 5, 7, 14, 30];

    /**
     * 定时设置的兜底表单。
     *
     * 宿主的 `/state` 一定会带 `settings.schedule`（DEFAULT_SETTINGS 里有），
     * 但如果插件刚升级、宿主还没重启，这里就取不到 —— 那时候显示一个可用的
     * 默认表单，比永远卡在「正在读取…」诚实：用户至少能看见功能在哪，
     * 保存失败也会照实报错。
     */
    const DEFAULT_SCHEDULE_FORM = {
      enabled: false,
      mode: 'daily',
      at: '03:00',
      hours: 24,
      keep: 7,
      moduleIds: null,
      includeBaseline: true,
    };

    /**
     * 单击/双击分流器。
     *
     * 浏览器在双击时**先发两次 click**，如果单击立刻开弹窗，
     * 用户每复制一次技能名就要多关一次弹窗。所以单击延迟一小段再执行，
     * 期间来了第二次点击就取消它（那次走 dblclick）。
     *
     * 定时器从参数注入，测试里传假实现就能同步验证，不用等真实时间。
     */
    function clickGate(delayMs, timers) {
      let timer = null;
      const set = (timers && timers.setTimeout) || ((fn, ms) => setTimeout(fn, ms));
      const clear = (timers && timers.clearTimeout) || ((id) => clearTimeout(id));
      return {
        click(onSingle) {
          if (timer !== null) {
            // 第二次点击：这是双击的前半段，取消待执行的单击。
            clear(timer);
            timer = null;
            return;
          }
          timer = set(() => {
            timer = null;
            onSingle();
          }, delayMs);
        },
        dblclick() {
          if (timer !== null) {
            clear(timer);
            timer = null;
          }
        },
        pending() {
          return timer !== null;
        },
      };
    }

    // ───────────────────────────────────────────── 2. 纯函数（可离线测）

    /** Byte formatting. Must agree with the Host's `human()` so numbers match. */
    function formatBytes(bytes) {
      if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '—';
      if (bytes < 1024) return `${bytes} B`;
      if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
      return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
    }

    function countUnit(countKind) {
      return COUNT_UNIT[countKind] ?? 'элементов';
    }

    /** `12 个` / `— 条` while the Host has not answered yet. */
    function formatCount(count, countKind) {
      if (typeof count !== 'number' || !Number.isFinite(count)) return `— ${countUnit(countKind)}`;
      return `${count} ${countUnit(countKind)}`;
    }

    /** `sha256:ab12…` → `ab12…` for compact side-by-side display. */
    function shortHash(sha) {
      if (typeof sha !== 'string' || sha === '') return '—';
      return sha.slice(0, 12);
    }

    /**
     * Join a *hint* path (placeholder / example) with the separator the Host
     * actually uses. The Host may be Windows (`C:\…`) or Linux (`/home/…`), and
     * this file is served to both: a hardcoded `\` renders a path the Linux user
     * cannot paste back, and vice versa. A bare `name` with no dir stays bare.
     */
    function joinHint(dir, name) {
      const base = String(dir ?? '').trim().replace(/[\\/]+$/, '');
      if (base === '') return name;
      return base + (base.includes('\\') && !base.includes('/') ? '\\' : '/') + name;
    }

    /**
     * The six module rows. Before the Host answers we still render the full
     * grid from MODULE_ROWS so the panel never looks broken; counts show `—`.
     */
    function fallbackModules() {
      return MODULE_ROWS.map((r) => ({
        id: r.id,
        label: r.label,
        note: r.note,
        countKind: r.countKind,
        count: null,
        files: null,
        bytes: null,
        bytesHuman: '—',
        exists: false,
        entries: [],
        localOnly: r.localOnly === true,
        pending: true,
      }));
    }

    /** Merge the Host's scan rows onto our display order. */
    function moduleRows(state) {
      const byId = {};
      for (const m of state?.scan?.modules ?? []) byId[m.id] = m;
      return MODULE_ROWS.map((r) => {
        const m = byId[r.id];
        if (m === undefined) {
          return {
            id: r.id,
            label: r.label,
            note: r.note,
            countKind: r.countKind,
            count: null,
            files: null,
            bytes: null,
            bytesHuman: '—',
            exists: false,
            entries: [],
            localOnly: r.localOnly === true,
            pending: true,
          };
        }
        return {
          id: r.id,
          label: r.label,
          note: r.note,
          countKind: m.countKind ?? r.countKind,
          count: m.count,
          files: m.files,
          bytes: m.bytes,
          bytesHuman: m.bytesHuman ?? formatBytes(m.bytes),
          exists: m.exists === true,
          entries: m.entries ?? [],
          localOnly: r.localOnly === true,
          pending: false,
        };
      });
    }

    /** `ui.selected` wins; otherwise the Host defaults; otherwise our own. */
    function effectiveSelection(ui) {
      if (Array.isArray(ui.selected)) return ui.selected;
      const fromHost = ui.state?.defaults?.moduleIds;
      if (Array.isArray(fromHost)) return fromHost;
      return DEFAULT_SELECTED;
    }

    /**
     * 请求里该带哪个备份目录：输入框有内容就带上，空的就不带（让宿主用它的设置/默认值）。
     *
     * 抽出来是因为以前这段表达式在四个 action 里各写了一遍，结果「历史版本」的
     * 刷新按钮漏了 —— 它调 `load()` 不带目录，于是刚备份完切过去看是空的。
     */
    function requestOutDir(ui) {
      const typed = typeof ui?.outDir === 'string' ? ui.outDir.trim() : '';
      return typed === '' ? undefined : typed;
    }

    function toggleSelection(list, id) {
      return list.includes(id) ? list.filter((x) => x !== id) : list.concat([id]);
    }

    /** What the confirmation dialog and the summary bar both show. */
    function computeSelectionSummary(modules, selected) {
      const picked = [];
      let files = 0;
      let bytes = 0;
      let entries = 0;
      let unknown = 0;
      for (const m of modules) {
        if (!selected.includes(m.id)) continue;
        picked.push(m.id);
        if (typeof m.files !== 'number') {
          unknown += 1;
          continue;
        }
        files += m.files;
        bytes += m.bytes ?? 0;
        entries += m.count ?? 0;
      }
      return {
        moduleIds: picked,
        modules: picked.length,
        files,
        bytes,
        bytesHuman: formatBytes(bytes),
        entries,
        unknown,
      };
    }

    function countRows(counts) {
      return COUNT_ROWS.map((r) => ({ ...r, value: counts?.[r.key] ?? 0 }));
    }

    /** One-line summary of a diff/apply result, mirroring the Host's wording. */
    function describeCounts(counts, keys) {
      const order = keys ?? COUNT_ROWS.map((r) => r.key);
      const parts = [];
      for (const key of order) {
        const value = counts?.[key] ?? 0;
        if (value === 0) continue;
        const meta = COUNT_ROWS.find((r) => r.key === key) ?? ACTION_META[key];
        parts.push(`${meta?.label ?? key} ${value}`);
      }
      return parts.length > 0 ? parts.join(' · ') : 'Различий нет';
    }

    /**
     * 校验结果的补充说明行。
     *
     * 为什么需要：宿主的 `ok` 由**两个独立判据**合成 —— 边车 `.sha256` 对不对、
     * 逐文件重算哈希对不对。只报「不符 N 个」时，若失败原因是**边车不符而文件全对**，
     * 界面就会出现「红色提示 + 不符 0 个」这种自相矛盾的画面（真机踩过）。
     * 这里把两个判据分别说清楚，并在两者都解释不了时如实说明。
     */
    function verifyDetailLines(v) {
      const out = [];
      const bad = v?.bad ?? [];
      const sidecar = v?.sidecar;
      if (sidecar !== null && typeof sidecar === 'object' && sidecar.ok === false) {
        out.push(`Хеш побочного файла не совпал: ожидался ${shortHash(sidecar.expected)}, получен ${shortHash(sidecar.actual)}`);
      }
      if (v?.ok === false && bad.length === 0 && sidecar?.ok !== false) {
        out.push('Хеши всех файлов совпали, но проверка всё равно не пройдена — отправьте этот результат разработчику.');
      }
      return out;
    }

    /**
     * Conflict adjudication state. Deliberately starts EMPTY (nothing chosen):
     * the Host treats an absent resolution as 「保留本地（安全默认）」 and reports
     * it back in `conflictsUnresolved`, so clicking through without deciding can
     * never overwrite the user's own edits.
     */
    function emptyResolutions() {
      return {};
    }

    function setAllResolutions(conflicts, choice) {
      const out = {};
      for (const c of conflicts) out[c.key] = choice;
      return out;
    }

    function unresolvedCount(conflicts, resolutions) {
      let n = 0;
      for (const c of conflicts) if (resolutions[c.key] === undefined) n += 1;
      return n;
    }

    // ── 导入页签的「选包」：本机与云端共用一个下拉 ──
    //
    // 本机那组的值就是**裸包名**（历史版本页的「导入」按钮直接塞包名进来，不能变），
    // 云端那组加 `cloud:` 前缀 —— 两个目录里同名包很常见（云端那份往往就是本机传上去的），
    // 不加前缀的话「选的到底是哪一份」在下拉里根本分不出来。
    // 前缀只活在「下拉 + 分析差异的准备阶段」：一旦落到真正的分析请求上就已经换回裸包名，
    // 所以后面的「执行导入」拿的还是同一个名字。

    const CLOUD_PICK_PREFIX = 'cloud:';

    function cloudPickValue(name) {
      return `${CLOUD_PICK_PREFIX}${name}`;
    }

    function cloudPickName(value) {
      const text = typeof value === 'string' ? value : '';
      return text.startsWith(CLOUD_PICK_PREFIX) ? text.slice(CLOUD_PICK_PREFIX.length) : null;
    }

    /** 云端那一行在界面上的文案 —— 「本机有没有」必须写在脸上，不然点了才发现要下载。 */
    function cloudOptionLabel(file) {
      const name = file?.name ?? '(имя пакета неизвестно)';
      const when = file?.mtimeLocal ?? 'время неизвестно';
      const here = file?.localExists === true ? 'на этом компьютере уже есть' : 'на этом компьютере нет';
      return `${name} (в облаке · ${when} · ${here})`;
    }

    /**
     * 状态记录里的时间必须按「人话」渲染 —— `at` 是 epoch 毫秒，直接摆到界面上就是
     * 「上次测试 1792204738211」（真机截图里出现过）。宿主已经算好 `atLocal`，优先用它；
     * 老状态文件缺 `atLocal` 时按本机时区自己补一份，格式与宿主的 localStamp 完全一致。
     */
    function stampOf(rec, fallback) {
      if (rec === null || rec === undefined) return fallback;
      const text = rec.atLocal;
      if (typeof text === 'string' && text !== '') return text;
      const at = rec.at;
      if (typeof at !== 'number' || !Number.isFinite(at)) return fallback;
      const d = new Date(at);
      const p = (n) => String(n).padStart(2, '0');
      return (
        `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ` +
        `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
      );
    }

    /** 换包 / 换路径时要一起清掉的东西。 */
    function importPickState(next) {
      return { ...next, preview: null, applyResult: null, resolutions: {}, importFlight: null };
    }

    /**
     * 「分析差异」的准备阶段：把下拉里选的那一项翻译成真正的分析目标。
     *
     * 云端那份**本机没有**时先下下来，再按裸包名走后面的流程（下载落的就是本机备份目录，
     * 所以宿主侧的 `archiveName` 解析必然能找到它）。本机已有的直接跳过下载 ——
     * 一份包几百 MB，重复下一遍纯属浪费。
     *
     * 请求函数注入进来（而不是直接调 callApi），离线测试才能覆盖这条时序。
     */
    async function resolveImportTarget(ui, call, hooks = {}) {
      const pick = typeof ui?.importSource === 'string' ? ui.importSource : '';
      const path = typeof ui?.importPath === 'string' ? ui.importPath.trim() : '';
      const cloudName = cloudPickName(pick);
      if (cloudName === null) {
        return {
          archiveName: pick === '' ? undefined : pick,
          archivePath: path === '' ? undefined : path,
          download: null,
        };
      }

      const entry = (ui?.importCloud?.files ?? []).find((f) => f?.name === cloudName) ?? null;
      const needsDownload = entry === null || entry.localExists !== true;
      if (needsDownload === false) {
        return { archiveName: cloudName, archivePath: undefined, download: null };
      }

      if (typeof hooks.onDownload === 'function') hooks.onDownload(cloudName);
      const got = await call('/cloud/download', { name: cloudName, outDir: requestOutDir(ui) });
      return {
        archiveName: cloudName,
        archivePath: undefined,
        download: {
          name: cloudName,
          path: typeof got?.path === 'string' ? got.path : null,
          bytes: typeof got?.bytes === 'number' ? got.bytes : null,
          verified: got?.verified === true,
        },
      };
    }

    /** Group a plan's actions for the detail list, most interesting first. */
    function groupActions(actions) {
      const order = ['conflict', 'import', 'delete', 'keep', 'skip', 'same'];
      const groups = [];
      for (const action of order) {
        const items = (actions ?? []).filter((a) => a.action === action);
        if (items.length === 0) continue;
        groups.push({ action, label: ACTION_META[action]?.label ?? action, items });
      }
      return groups;
    }

    /** A short, human label for the archive currently being imported. */
    function archiveLabel(archive) {
      if (archive === null || archive === undefined) return '(не выбрано)';
      const when = archive.createdAtLocal ?? 'время неизвестно';
      return `${archive.name} · ${when}`;
    }

    /**
     * 时间戳 → 本地 `YYYY-MM-DD HH:mm`。
     *
     * 不用 `toLocaleString`：它的输出随系统区域设置变，同一个界面在两台机器上
     * 会显示成不同样子，截图对比和断言都会飘。备份这种要跨机器核对的功能，
     * 固定格式比"本地化"重要。
     */
    function formatWhen(ms) {
      if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return '—';
      const d = new Date(ms);
      const p = (n) => String(n).padStart(2, '0');
      return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
    }

    /** 定时设置的摘要文案，例如 `每天 03:00 · 保留 7 份`。 */
    function scheduleSummary(schedule) {
      if (schedule === null || schedule === undefined) return 'Не настроено';
      const keep = Number(schedule.keep);
      const tail = !Number.isFinite(keep) || keep <= 0 ? 'старые пакеты не очищаются' : `Хранить ${keep} шт.`;
      if (schedule.enabled !== true) return `Выключено · ${tail}`;
      if (schedule.mode === 'interval') {
        const hours = Number(schedule.hours);
        const every = !Number.isFinite(hours) || hours <= 0 ? '—' : hours % 24 === 0 ? `${hours / 24} дн.` : `${hours} ч.`;
        return `Каждые ${every} · ${tail}`;
      }
      return `Ежедневно в ${schedule.at ?? '—'} · ${tail}`;
    }

    /**
     * 「现在为什么不跑 / 什么时候跑」。
     *
     * 宿主只给一个机器可读的 `reason`，翻译成人话是界面的责任 ——
     * 直接显示 `missed` 这种词，用户只会以为坏了。
     */
    function scheduleReasonText(view) {
      if (view === null || view === undefined) return '';
      if (view.due === true) return 'Время наступило, ожидание следующего heartbeat (не более 1 минуты)';
      switch (view.reason) {
        case 'disabled':
          return 'Бэкап по расписанию отключён';
        case 'not-yet':
          return 'Время ещё не наступило';
        case 'already-ran':
          return 'Этот запуск уже выполнялся';
        case 'anchored':
          return 'Только что включён, идёт повторный отсчёт';
        case 'missed':
          return 'Предыдущее запланированное время уже пропущено (тогда DSH был закрыт), запуск пропущен без наверстывания';
        case 'busy':
          return 'Предыдущий запуск ещё идёт';
        case 'failed':
          return 'Предыдущий запуск завершился с ошибкой';
        default:
          return view.reason ?? '';
      }
    }

    /** 定时备份卡片上的「上次运行」一行。 */
    function scheduleLastText(view) {
      const state = view?.state ?? {};
      if (typeof state.lastError === 'string' && state.lastError !== '') return `Ошибка в прошлый раз: ${state.lastError}`;
      if (state.lastRunAt === null || state.lastRunAt === undefined) return 'Ещё не запускался';
      const name = state.lastArchive ?? '(имя пакета не записано)';
      const files = state.lastResult?.totals?.files;
      const size = state.lastResult?.bytesHuman;
      const bits = [name];
      if (typeof files === 'number') bits.push(`${files} файлов`);
      if (typeof size === 'string' && size !== '') bits.push(size);
      return `${formatWhen(state.lastRunAt)} · ${bits.join(' · ')}`;
    }

    /**
     * 定时备份到底会打包哪些模块。
     *
     * `moduleIds === null` 时宿主用的是**各模块的默认勾选**（技能/插件/配置/记忆/待办），
     * 不是上面手动列表里当前的勾选状态 —— 界面上必须照实说，否则用户以为
     * 「我取消勾了对话，定时就不会带对话」，而他其实根本没影响定时那一路。
     */
    function scheduleScopeText(form) {
      const ids = Array.isArray(form?.moduleIds) ? form.moduleIds : null;
      if (ids === null) return 'Скиллы, плагины, конфиг, память, задачи (выборы по умолчанию для каждого модуля)';
      if (ids.length === 0) return 'Не выбран ни один модуль —— когда наступит время, запуск будет сразу пропущен, пакет собран не будет';
      return ids.map((id) => MODULE_ROWS.find((m) => m.id === id)?.label ?? id).join(', ');
    }

    /** 技能行：没有描述时不要留空白，明说没有。 */
    function skillTooltip(skill) {
      const d = skill?.description;
      if (typeof d === 'string' && d.trim() !== '') return d.trim();
      return '(у этого скилла нет описания)';
    }

    /**
     * 定时备份：只挑出**真的改了**的字段。
     *
     * ★ 为什么要挑：宿主用「body 里有没有出现计时键（enabled/mode/at/hours）」来决定
     * 要不要把计时起点重置到现在。整表单照发的话，用户只改「保留 7 份 → 3 份」也会被
     * 当成改了频率，下一次运行被白白推迟一个周期 —— 那条设计规则（改保留份数不动锚点）
     * 就成了一句写在宿主里、永远走不到的死代码。
     * 2026-10-14 的验收断言（step15 ④b）真机上就是这么红的：锚点从具体时间被推回了 null。
     */
    function schedulePatch(saved, form) {
      const before = saved ?? {};
      const keys = ['enabled', 'mode', 'at', 'hours', 'keep', 'moduleIds', 'includeBaseline'];
      /** @type {Record<string, unknown>} */
      const body = {};
      for (const key of keys) {
        const a = key === 'moduleIds' && Array.isArray(before[key]) ? JSON.stringify(before[key]) : before[key];
        const b = key === 'moduleIds' && Array.isArray(form[key]) ? JSON.stringify(form[key]) : form[key];
        // 缺省值口径：includeBaseline 缺省为 true，其余缺省为 false/null —— 与 normalizeSchedule 一致。
        const av = key === 'includeBaseline' && a === undefined ? true : a;
        const bv = key === 'includeBaseline' && b === undefined ? true : b;
        if (av !== bv) body[key] = form[key];
      }
      return body;
    }

    /** 技能行的体积/文件数摘要。 */
    function skillMeta(skill) {
      const files = Number(skill?.files);
      const n = Number.isFinite(files) ? files : 0;
      const bytes = typeof skill?.bytesHuman === 'string' && skill.bytesHuman !== '' ? skill.bytesHuman : formatBytes(skill?.bytes);
      return `${n} файлов · ${bytes}`;
    }

    /** 技能行缺 SKILL.md 时的徽标文案（null = 不显示）。 */
    function skillMissingBadge(skill) {
      return skill?.hasSkillMd === false ? 'Отсутствует SKILL.md' : null;
    }

    /**
     * 复制结果的提示行。`what` 是被复制的东西的名字（「技能名」「文件内容」）。
     *
     * 三个失败分支要分开说：空内容、剪贴板被拒、走了兜底通道。
     * 一律说「复制失败」用户不知道该干什么。
     */
    function copyLine(entry, what) {
      if (entry === null || entry === undefined) return null;
      if (entry.ok !== true) {
        const why = entry.how === 'empty' ? 'Содержимое пустое, копировать нечего' : 'Браузер отклонил запись в буфер обмена';
        return { tone: 'bad', text: `${why}. Можно выделить текст вручную и нажать Ctrl+C.` };
      }
      const via = entry.how === 'execCommand' ? '(использован запасной канал)' : '';
      return { tone: 'good', text: `Скопировано ${what}: ${entry.label ?? ''} ${via}` };
    }

    /** 文件行的展示名：技能模块带出技能目录，其它模块直接给相对路径。 */
    function fileRowLabel(entry) {
      const rel = entry?.relPath ?? '';
      return rel === '' ? '(путь неизвестен)' : rel;
    }

    /**
     * 某个技能目录下的文件。
     *
     * 从首屏 `scan` 里筛，不再为弹窗多跑一次扫描 —— 同一份数据在两处显示，
     * 数字必须来自同一个快照，否则用户会看到「卡片说 3 个、弹窗说 4 个」。
     * 技能的 `id` 就是它相对技能库的第一段目录名。
     */
    function skillFiles(ui, skill) {
      const mod = (ui?.state?.scan?.modules ?? []).find((m) => m.id === 'skills');
      const entries = mod?.entries ?? [];
      const id = skill?.id;
      if (typeof id !== 'string' || id === '') return entries;
      const prefix = `${id}/`;
      return entries.filter((e) => typeof e?.relPath === 'string' && e.relPath.startsWith(prefix));
    }

    /** 弹窗里显示的文件大小。 */
    function fileSizeText(view) {
      if (view === null || view === undefined) return '—';
      if (typeof view.bytes !== 'number' || !Number.isFinite(view.bytes)) return '—';
      return `${formatBytes(view.bytes)} (${view.bytes} байт)`;
    }

    // ────────────────────────────────────────────────────────── 3. 样式

    const PANEL_CSS = `
/* Панель размещается в разделе внутри «Настроек» (а не в центральной панели):
   Окно настроек имеет фиксированную ширину 800px, левая колонка — 188px, внутренние отступы раздела по 24px слева и справа → ширина содержимого 564px.
   У оболочки .options уже заданы flex:1 + overflow-y:auto, поэтому здесь **нельзя** дополнительно указывать
   height:100% / overflow-y:auto, иначе появится второй уровень прокрутки, а низ будет обрезан. */
.dbs-root{--dbs-line:rgba(128,128,128,.28);--dbs-accent:#4c8dff;
  box-sizing:border-box;padding:0 0 8px;font-size:13px;line-height:1.6;
  color:var(--dbs-text,inherit)}
.dbs-h2{margin:0 0 2px;font-size:16px;font-weight:600}
.dbs-sub{margin:0 0 14px;font-size:12px;opacity:.65}
.dbs-tabs{display:flex;gap:2px;border-bottom:1px solid var(--dbs-line);margin-bottom:16px}
.dbs-tab{appearance:none;background:none;border:0;border-bottom:2px solid transparent;padding:7px 13px;
  font:inherit;font-size:13px;color:inherit;opacity:.62;cursor:pointer}
.dbs-tab:hover{opacity:.9}
.dbs-tab[data-on="1"]{opacity:1;font-weight:600;border-bottom-color:var(--dbs-accent)}
.dbs-bar{display:flex;flex-wrap:wrap;align-items:center;gap:10px;justify-content:space-between;
  border:1px solid var(--dbs-line);border-radius:8px;padding:9px 12px;margin-bottom:12px}
/* Полоса со сводкой: текст занимает левую часть, кнопки прижаты вправо и стоят рядом (кнопок две, их нельзя раздвигать через space-between) */
.dbs-bar-text{font-size:12.5px;flex:1;min-width:180px}
/* Карточки модулей — **всегда в один столбец** (требование по итогам проверки пользователем 2026-10-15).
   Ширина содержимого раздела всего 559px, при двух столбцах каждый получался около 268px, и такие описания, как «список зависимостей profile (package.json / lock /
   .npmrc)», разрывались на две строки: .npmr и c; в один столбец каждая карточка занимает всю строку целиком.
   Внимание: этот CSS находится внутри шаблонной строки JS, поэтому в комментариях **нельзя использовать обратный апостроф** (он обрежет строку).
   Один столбец не зависит от ширины, поэтому логику переноса, контейнерные запросы и container-type полностью убрали ——
   оставленный container-type только подарил бы ловушку contain:layout (см. проектный документ §11.12). */
.dbs-grid{display:grid;grid-template-columns:1fr;gap:10px}
.dbs-card{border:1px solid var(--dbs-line);border-radius:8px;padding:10px 12px}
.dbs-card[data-on="1"]{border-color:var(--dbs-accent);box-shadow:0 0 0 1px var(--dbs-accent) inset}
.dbs-card[data-off="1"]{background:rgba(128,128,128,.07)}
.dbs-card-head{display:flex;align-items:center;gap:8px}
.dbs-card-head label{display:flex;align-items:center;gap:7px;cursor:pointer;font-weight:600;flex:1;min-width:0}
.dbs-card-count{font-size:12px;opacity:.62;white-space:nowrap}
.dbs-card-note{margin-top:4px;font-size:12px;opacity:.6;word-break:break-all}
.dbs-card-meta{margin-top:4px;font-size:12px;opacity:.72}
.dbs-badge{display:inline-block;margin-top:6px;padding:1px 6px;border-radius:4px;font-size:11px;
  border:1px solid var(--dbs-line);opacity:.78}
.dbs-badge[data-tone="warn"]{border-color:#c9a227;color:#c9a227;opacity:1}
.dbs-badge[data-tone="good"]{border-color:#3f9e5a;color:#3f9e5a;opacity:1}
.dbs-badge[data-tone="bad"]{border-color:#d05050;color:#d05050;opacity:1}
.dbs-btn{appearance:none;font:inherit;font-size:12.5px;padding:5px 12px;border-radius:6px;cursor:pointer;
  border:1px solid var(--dbs-line);background:transparent;color:inherit}
.dbs-btn:hover:not(:disabled){border-color:var(--dbs-accent);color:var(--dbs-accent)}
.dbs-btn:disabled{opacity:.45;cursor:default}
.dbs-btn[data-kind="primary"]{background:var(--dbs-accent);border-color:var(--dbs-accent);color:#fff}
.dbs-btn[data-kind="primary"]:hover:not(:disabled){opacity:.88;color:#fff}
.dbs-btn[data-kind="danger"]{border-color:#d05050;color:#d05050}
.dbs-btn[data-size="sm"]{padding:2px 8px;font-size:11.5px;border-radius:5px}
.dbs-creds{margin:6px 0 0;padding-left:18px;font-size:12px;word-break:break-all}
.dbs-creds li{margin:2px 0}
.dbs-link{appearance:none;background:none;border:0;padding:0;font:inherit;font-size:12px;color:inherit;
  opacity:.7;cursor:pointer;text-decoration:underline}
.dbs-link:hover{opacity:1;color:var(--dbs-accent)}
/* Когда на одной карточке две ссылки (список плагинов / список файлов), они выстраиваются в одну строку */
.dbs-card-links{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin-top:6px}
.dbs-link-sep{opacity:.35;font-size:12px}
.dbs-field{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin:10px 0}
.dbs-field label{font-size:12.5px;opacity:.75;min-width:74px}
.dbs-input{font:inherit;font-size:12.5px;padding:5px 9px;border-radius:6px;min-width:280px;flex:1;
  border:1px solid var(--dbs-line);background:transparent;color:inherit}
.dbs-input:focus{outline:none;border-color:var(--dbs-accent)}
.dbs-select{font:inherit;font-size:12.5px;padding:5px 9px;border-radius:6px;flex:1;min-width:280px;
  border:1px solid var(--dbs-line);background:transparent;color:inherit}
.dbs-check{display:flex;align-items:center;gap:7px;font-size:12.5px;cursor:pointer}
.dbs-note{font-size:12px;opacity:.62;margin:8px 0}
.dbs-notice{border:1px solid var(--dbs-line);border-left-width:3px;border-radius:6px;padding:8px 11px;
  margin:10px 0;font-size:12.5px}
.dbs-notice[data-tone="warn"]{border-left-color:#c9a227}
.dbs-notice[data-tone="bad"]{border-left-color:#d05050}
.dbs-notice[data-tone="good"]{border-left-color:#3f9e5a}
.dbs-notice ul{margin:4px 0 0;padding-left:18px}
.dbs-counts{display:grid;grid-template-columns:repeat(auto-fill,minmax(112px,1fr));gap:8px;margin:12px 0}
.dbs-count{border:1px solid var(--dbs-line);border-radius:6px;padding:7px 9px}
.dbs-count b{display:block;font-size:17px;font-weight:600;line-height:1.25}
.dbs-count span{font-size:11.5px;opacity:.66}
.dbs-count[data-tone="good"] b{color:#3f9e5a}
.dbs-count[data-tone="warn"] b{color:#c9a227}
.dbs-count[data-tone="bad"] b{color:#d05050}
.dbs-rows{border:1px solid var(--dbs-line);border-radius:8px;overflow:hidden}
.dbs-row{display:flex;flex-wrap:wrap;align-items:center;gap:8px;padding:8px 11px;font-size:12.5px;
  border-top:1px solid var(--dbs-line)}
.dbs-row:first-child{border-top:0}
.dbs-row-main{flex:1;min-width:180px;word-break:break-all}
.dbs-row-meta{font-size:11.5px;opacity:.62;white-space:nowrap}
.dbs-conflict{border:1px solid #d05050;border-radius:6px;padding:9px 11px;margin:8px 0}
.dbs-conflict-head{font-size:12.5px;word-break:break-all;margin-bottom:6px}
.dbs-conflict-hashes{font-size:11.5px;opacity:.62;margin-bottom:7px;font-family:ui-monospace,Consolas,monospace}
.dbs-choices{display:flex;gap:14px;flex-wrap:wrap}
.dbs-detail{margin-top:8px}
.dbs-detail summary{cursor:pointer;font-size:12.5px;opacity:.75}
.dbs-files{margin:6px 0 0;padding-left:0;list-style:none;max-height:220px;overflow-y:auto;
  border:1px solid var(--dbs-line);border-radius:6px}
.dbs-files li{display:flex;justify-content:space-between;gap:10px;padding:3px 9px;font-size:11.5px;
  font-family:ui-monospace,Consolas,monospace;border-top:1px solid var(--dbs-line)}
.dbs-files li:first-child{border-top:0}
.dbs-files li span:first-child{word-break:break-all}
.dbs-files li span:last-child{opacity:.6;white-space:nowrap}
.dbs-mono{font-family:ui-monospace,Consolas,monospace;font-size:11.5px;word-break:break-all}
.dbs-overlay{position:fixed;inset:0;background:rgba(0,0,0,.42);display:flex;align-items:center;
  justify-content:center;z-index:60;padding:24px}
.dbs-dialog{background:var(--dbs-surface,Canvas);color:var(--dbs-text,CanvasText);
  color-scheme:light dark;
  border:1px solid var(--dbs-line);border-radius:10px;padding:16px 18px;max-width:520px;width:100%;
  max-height:80vh;overflow-y:auto;box-shadow:0 12px 40px rgba(0,0,0,.4)}
.dbs-dialog h3{margin:0 0 8px;font-size:14px;font-weight:600}
.dbs-dialog-actions{display:flex;justify-content:flex-end;gap:8px;margin-top:14px}
.dbs-kv{display:grid;grid-template-columns:auto 1fr;gap:2px 12px;font-size:12.5px;margin:8px 0}
.dbs-kv dt{opacity:.62}
.dbs-kv dd{margin:0;word-break:break-all}
.dbs-spin{display:inline-block;width:11px;height:11px;border:2px solid var(--dbs-line);
  border-top-color:var(--dbs-accent);border-radius:50%;animation:dbs-spin .7s linear infinite;
  vertical-align:-1px;margin-right:6px}
@keyframes dbs-spin{to{transform:rotate(360deg)}}

/* ── Кликабельные строки файлов: вся строка — кнопка, по ней открывается содержимое ── */
.dbs-files li[data-clickable="1"]{cursor:pointer}
.dbs-files li[data-clickable="1"]:hover{background:rgba(128,128,128,.12)}
.dbs-files li[data-clickable="1"]:hover span:first-child{color:var(--dbs-accent)}

/* ── Список скиллов: один скилл в строке ── */
.dbs-skills{margin:6px 0 0;padding:0;list-style:none;border:1px solid var(--dbs-line);border-radius:6px;
  max-height:260px;overflow-y:auto}
.dbs-skill{display:flex;flex-wrap:wrap;align-items:baseline;gap:4px 10px;padding:6px 9px;
  border-top:1px solid var(--dbs-line);cursor:pointer;font-size:12px}
.dbs-skill:first-child{border-top:0}
.dbs-skill:hover{background:rgba(128,128,128,.12)}
.dbs-skill-name{font-weight:600;word-break:break-all;flex:1;min-width:120px}
.dbs-skill:hover .dbs-skill-name{color:var(--dbs-accent)}
.dbs-skill-meta{font-size:11.5px;opacity:.62;white-space:nowrap}
.dbs-skill-hint{font-size:11.5px;opacity:.5;margin:5px 0 0}
.dbs-skill-badge{padding:0 5px;border-radius:4px;font-size:10.5px;border:1px solid #c9a227;color:#c9a227}

/* ── Карточка бэкапа по расписанию ── */
.dbs-sched{border:1px solid var(--dbs-line);border-radius:8px;padding:10px 12px;margin-top:12px}
.dbs-sched-head{display:flex;flex-wrap:wrap;align-items:center;gap:10px}
.dbs-sched-head label{display:flex;align-items:center;gap:7px;cursor:pointer;font-weight:600;font-size:13px}
.dbs-sched-head .dbs-sched-sum{margin-left:auto;font-size:12px;opacity:.66}
.dbs-sched-body{margin-top:9px;padding-top:9px;border-top:1px solid var(--dbs-line)}
.dbs-sched-inline{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin:8px 0}
.dbs-sched-inline label{font-size:12.5px;opacity:.75}
.dbs-sched-inline .dbs-select{flex:0 0 auto;min-width:0}
.dbs-sched-inline .dbs-input{flex:0 0 auto;min-width:0;width:118px}
.dbs-sched-state{margin-top:9px;font-size:12.5px}
.dbs-sched-state b{font-weight:600}

/* ── Карточка облака (WebDAV) ── */
.dbs-cloud{border:1px solid var(--dbs-line);border-radius:8px;padding:10px 12px;margin-top:14px}
.dbs-cloud-head{display:flex;flex-wrap:wrap;align-items:center;gap:10px}
.dbs-cloud-head label{display:flex;align-items:center;gap:7px;cursor:pointer;font-weight:600;font-size:13px}
.dbs-cloud-head .dbs-cloud-sum{margin-left:auto;font-size:12px;opacity:.66}
.dbs-cloud-grid{display:grid;grid-template-columns:auto minmax(0,1fr);gap:8px 10px;align-items:center;
  margin:10px 0 0}
.dbs-cloud-grid label{font-size:12.5px;opacity:.75}
.dbs-cloud-grid .dbs-input{min-width:0;width:100%}
.dbs-cloud-flags{display:flex;flex-wrap:wrap;gap:8px 18px;margin:11px 0 0}
.dbs-cloud-state{margin-top:10px;font-size:12.5px}
.dbs-cloud-badge{padding:0 5px;border-radius:4px;font-size:10.5px;border:1px solid var(--dbs-line);
  opacity:.8;white-space:nowrap}
.dbs-cloud-badge[data-tone="good"]{border-color:#3f9e5a;color:#3f9e5a;opacity:1}
.dbs-cloud-badge[data-tone="warn"]{border-color:#c9a227;color:#c9a227;opacity:1}
.dbs-h3{margin:18px 0 6px;font-size:13px;font-weight:600;opacity:.86}

/* ── Всплывающее окно с содержимым файла ── */
.dbs-pre{margin:8px 0 0;padding:9px 11px;border:1px solid var(--dbs-line);border-radius:6px;
  background:rgba(128,128,128,.08);font-family:ui-monospace,Consolas,monospace;font-size:11.5px;
  line-height:1.5;white-space:pre-wrap;word-break:break-all;max-height:46vh;overflow:auto}
.dbs-dialog[data-wide="1"]{max-width:760px}
.dbs-dialog-actions{flex-wrap:wrap}
.dbs-dialog-actions .dbs-note{margin:0;flex:1;min-width:160px;text-align:left;align-self:center}
`;

    const STYLE_ID = 'dsh-backup-sync-styles';

    /**
     * Resolve the application's actual surface / text colours and publish them as
     * `--dbs-surface` / `--dbs-text`.
     *
     * The app defines essentially **no** theme CSS variables (verified on
     * 0.2.0-rc.2: the only `--dsh*` variable anywhere is
     * `--dsh-onboarding-border-angle`), so `var(--dsh-surface, <fallback>)` would
     * always take the fallback. A hard-coded dark fallback made the confirm
     * dialog dark-on-dark and effectively unreadable in the light theme.
     *
     * Reading the computed colours off `document.body` adapts to whatever theme
     * is actually in use; the CSS keeps `Canvas` / `CanvasText` as a last resort
     * so the dialog can never end up transparent-on-transparent.
     */
    function syncTheme() {
      if (typeof document === 'undefined' || typeof getComputedStyle !== 'function') return;
      const body = document.body;
      const root = document.documentElement;
      if (body === null || body === undefined || root === null || root === undefined || root.style === null) return;
      const cs = getComputedStyle(body);
      const opaque = (c) => typeof c === 'string' && c !== '' && c !== 'transparent' && !/^rgba\(0,\s*0,\s*0,\s*0\)$/.test(c);
      if (opaque(cs.backgroundColor)) root.style.setProperty('--dbs-surface', cs.backgroundColor);
      if (opaque(cs.color)) root.style.setProperty('--dbs-text', cs.color);
    }

    /** Inject the stylesheet once, from apply() — never at module-body level. */
    function ensureStyles() {
      syncTheme();
      if (typeof document === 'undefined' || document.head === null || document.head === undefined) return;
      if (document.getElementById(STYLE_ID) !== null) return;
      const el = document.createElement('style');
      el.id = STYLE_ID;
      el.textContent = PANEL_CSS;
      document.head.appendChild(el);
    }

    // ──────────────────────────────────────────────── 4. 小组件

    /**
     * 一个按钮。
     *
     * `props.id` 原样落到 DOM 上（驱动脚本与离线测试都靠它定位，界面上的可点控件
     * 必须有一个稳定 id）；`props.data` 里的键会被展开成 `data-*` 属性 —— 行内按钮
     * 要带「这一行是谁」（如 `data-dbs-download="<包名>"`），否则同一个「下载」在一屏
     * 里出现 N 次就没法区分。两者都不传时组建出来的节点与从前完全一致。
     */
    function Button(props) {
      return h(
        'button',
        {
          type: 'button',
          className: 'dbs-btn',
          id: props.id,
          'data-kind': props.kind ?? 'plain',
          'data-size': props.size ?? 'md',
          ...(props.data ?? {}),
          disabled: props.disabled === true,
          title: props.title,
          onClick: props.onClick,
        },
        props.children,
      );
    }

    function Badge(props) {
      return h('span', { className: 'dbs-badge', 'data-tone': props.tone ?? 'plain' }, props.children);
    }

    function Notice(props) {
      return h(
        'div',
        { className: 'dbs-notice', 'data-tone': props.tone ?? 'plain' },
        props.title !== undefined ? h('b', null, props.title) : null,
        props.children,
      );
    }

    function CountGrid(props) {
      const rows = countRows(props.counts).filter((r) => props.showZero === true || r.value > 0);
      if (rows.length === 0) return h('p', { className: 'dbs-note' }, 'Различий нет.');
      return h(
        'div',
        { className: 'dbs-counts' },
        ...rows.map((r) =>
          h(
            'div',
            { key: r.key, className: 'dbs-count', 'data-tone': r.tone },
            h('b', null, String(r.value)),
            h('span', null, r.label),
          ),
        ),
      );
    }

    function KeyValues(props) {
      const pairs = (props.pairs ?? []).filter((p) => p !== null && p !== undefined && p[1] !== null && p[1] !== undefined);
      if (pairs.length === 0) return null;
      return h(
        'dl',
        { className: 'dbs-kv' },
        ...pairs.flatMap(([k, v]) => [h('dt', { key: `k-${k}` }, k), h('dd', { key: `v-${k}` }, v)]),
      );
    }

    /**
     * 文件清单。`onOpen(entry)` 给了就把每一行变成可点的按钮。
     *
     * 行本身是 `<li>` 而不是 `<button>`：清单在窄卡片里，用 li + role/tabIndex
     * 能保住「一行一个文件」的排版，同时仍然可点、可聚焦、可键盘触发。
     */
    function FileList(props) {
      const entries = props.entries ?? [];
      if (entries.length === 0) return h('p', { className: 'dbs-note' }, 'Файлов нет.');
      const shown = entries.slice(0, FILE_ROWS_LIMIT);
      const clickable = typeof props.onOpen === 'function';
      return h(
        'div',
        null,
        h(
          'ul',
          { className: 'dbs-files' },
          ...shown.map((e, i) =>
            h(
              'li',
              {
                key: `${e.relPath}-${i}`,
                'data-dbs-file': clickable ? '1' : '0',
                'data-clickable': clickable ? '1' : '0',
                role: clickable ? 'button' : undefined,
                tabIndex: clickable ? 0 : undefined,
                title: clickable ? `Нажмите, чтобы посмотреть содержимое: ${fileRowLabel(e)}` : undefined,
                onClick: clickable ? () => props.onOpen(e) : undefined,
                onKeyDown: clickable
                  ? (ev) => {
                      if (ev.key === 'Enter' || ev.key === ' ') {
                        ev.preventDefault();
                        props.onOpen(e);
                      }
                    }
                  : undefined,
              },
              h('span', null, fileRowLabel(e)),
              h('span', null, e.sizeHuman ?? formatBytes(e.size)),
            ),
          ),
        ),
        entries.length > shown.length
          ? h('p', { className: 'dbs-note' }, `И ещё ${entries.length - shown.length} файлов не перечислены.`)
          : null,
      );
    }

    /**
     * 技能清单：一行一个技能。
     *
     * 悬停看描述（`title`）、单击开弹窗、双击复制技能名。文件明细不在这里铺开，
     * 收进弹窗 —— 技能动辄几十个文件，铺开会把卡片撑成一面墙。
     */
    function SkillList(props) {
      const skills = props.skills ?? [];
      if (skills.length === 0) return h('p', { className: 'dbs-note' }, 'В библиотеке скиллов пока нет скиллов.');
      const shown = skills.slice(0, FILE_ROWS_LIMIT);
      return h(
        'div',
        null,
        h(
          'ul',
          { className: 'dbs-skills' },
          ...shown.map((s) =>
            h(
              'li',
              {
                key: s.id,
                className: 'dbs-skill',
                'data-dbs-skill': s.id,
                title: skillTooltip(s),
                onClick: () => props.onOpen(s),
                onDoubleClick: () => props.onCopyName(s),
              },
              h('span', { className: 'dbs-skill-name' }, s.name ?? s.id),
              h('span', { className: 'dbs-skill-meta' }, skillMeta(s)),
              skillMissingBadge(s) !== null ? h('span', { className: 'dbs-skill-badge' }, skillMissingBadge(s)) : null,
            ),
          ),
        ),
        h(
          'p',
          { className: 'dbs-skill-hint' },
          'Наведите курсор, чтобы увидеть описание · Щёлкните, чтобы открыть подробности · Двойной щелчок — скопировать имя скилла',
        ),
        shown.length < skills.length
          ? h('p', { className: 'dbs-note' }, `И ещё ${skills.length - shown.length} скиллов не перечислены.`)
          : null,
      );
    }

    /**
     * 插件行的副标题：版本（没装上就说没装上）+ 包名（标题来自语言文件时才附）。
     *
     * 内置 bundle 走另一句：`@deepseek-ai/*` 那些由内核提供，**本来就不在
     * profile 的 node_modules 里**，写「未安装」会让每一台好机器都像坏了。
     */
    function pluginMeta(p) {
      const bits = [];
      if (p.installed === true && typeof p.version === 'string' && p.version !== '') bits.push(`v${p.version}`);
      else bits.push(p.kind === 'builtin' ? 'Поставляется с ядром' : 'Не установлен');
      if (p.titleSource !== 'name') bits.push(p.name);
      return bits.join(' · ');
    }

    /**
     * 插件行的状态徽标。
     *
     * `bundled`（在 profile 的 `dsh.profile.bundles` 里）才是「宿主会挂载」，
     * 只出现在 `dependencies` 里的包是**被别人带进来的依赖** —— 两者混为一谈
     * 会让人以为「装了就在跑」。
     *
     * 内置 bundle（`@deepseek-ai/*`）是第三种：在 bundles 里、由内核挂载、
     * 但 profile 里没有它的包目录。所以「bundles 里有 + 读不到包」这一格要按
     * 类型分开说 —— 第三方的叫缺包（要警告），内置的叫正常（只标「内置」）。
     */
    function pluginBadges(p) {
      const out = [];
      if (p.bundled === true) {
        if (p.installed === true) out.push({ key: 'on', tone: 'good', label: 'Включён' });
        else if (p.kind !== 'builtin') out.push({ key: 'missing', tone: 'warn', label: 'Не установлен' });
      } else {
        out.push({ key: 'dep', tone: 'plain', label: 'Только зависимость' });
      }
      if (p.kind === 'builtin') out.push({ key: 'builtin', tone: 'plain', label: 'Встроенный' });
      if (p.local === true) out.push({ key: 'local', tone: 'warn', label: 'Локальная папка' });
      return out;
    }

    function pluginTooltip(p) {
      const desc = typeof p.description === 'string' ? p.description.trim() : '';
      return desc !== '' ? desc : '(у этого плагина нет описания)';
    }

    /**
     * 插件清单：一行一个插件。
     *
     * 和技能清单同构（悬停看说明 / 单击详情 / 双击复制包名）。存在的理由很简单：
     * 「插件」卡原来铺的是 `package.json`、`pnpm-lock.yaml`、`pnpm-workspace.yaml`
     * 三个文件 —— 那是**存下来的东西**，不是**装上的东西**。
     */
    function PluginList(props) {
      const plugins = props.plugins ?? [];
      if (plugins.length === 0) return h('p', { className: 'dbs-note' }, 'В этом profile пока нет плагинов.');
      const shown = plugins.slice(0, FILE_ROWS_LIMIT);
      return h(
        'div',
        null,
        h(
          'ul',
          { className: 'dbs-skills' },
          ...shown.map((p) =>
            h(
              'li',
              {
                key: p.name,
                className: 'dbs-skill',
                'data-dbs-plugin': p.name,
                title: pluginTooltip(p),
                onClick: () => props.onOpen(p),
                onDoubleClick: () => props.onCopyName(p),
              },
              h('span', { className: 'dbs-skill-name' }, p.title ?? p.name),
              h('span', { className: 'dbs-skill-meta' }, pluginMeta(p)),
              ...pluginBadges(p).map((b) => h(Badge, { key: b.key, tone: b.tone }, b.label)),
            ),
          ),
        ),
        h('p', { className: 'dbs-skill-hint' }, 'Наведите курсор, чтобы увидеть описание · Щёлкните, чтобы открыть подробности · Двойной щелчок — скопировать имя плагина'),
        shown.length < plugins.length
          ? h('p', { className: 'dbs-note' }, `И ещё ${plugins.length - shown.length} плагинов не перечислены.`)
          : null,
      );
    }

    function Overlay(props) {
      return h(
        'div',
        { className: 'dbs-overlay', role: 'dialog', 'aria-modal': 'true' },
        h(
          'div',
          { className: 'dbs-dialog', 'data-wide': props.wide === true ? '1' : '0' },
          h('h3', null, props.title),
          props.children,
          h(
            'div',
            { className: 'dbs-dialog-actions' },
            ...(props.actions ?? []).map((a) =>
              h(Button, { key: a.label, kind: a.kind, onClick: a.onClick, disabled: a.disabled }, a.label),
            ),
          ),
        ),
      );
    }

    /** Full-panel loading / error / busy line. */
    function StatusLine(props) {
      if (props.error !== null && props.error !== undefined && props.error !== '') {
        return h(Notice, { tone: 'bad', title: 'Произошла ошибка:' }, props.error);
      }
      if (props.busy !== null && props.busy !== undefined) {
        return h('p', { className: 'dbs-note' }, h('span', { className: 'dbs-spin' }), props.busy);
      }
      if (props.loading === true) {
        return h('p', { className: 'dbs-note' }, h('span', { className: 'dbs-spin' }), 'Чтение состояния этого компьютера…');
      }
      return null;
    }

    // ───────────────────────────────────────────── 5. 页签渲染器

    /** 备份 */
    /**
     * 把「冲突裁决」折算进计数。
     *
     * 宿主给的 `counts` 是**裁决前**的原始差异（冲突单列一项），所以直接拿它显示
     * 会自相矛盾：用户点了「全部采用归档」，界面还写着「待裁决 1 · 导入 0」，
     * 二次确认甚至说「没有任何差异」—— 而实际上会写 1 个文件（真机实测踩到）。
     * 裁决是本地状态，必须在这里折算，界面数字才会跟着动。
     *
     * 折算规则：
     *   裁决为归档 → 计入「导入」   （这条会覆盖本地）
     *   裁决为本地 → 计入「保留本地」
     *   没裁决     → 仍计入「待裁决」（执行时按保留本地处理，但数字上单独显示）
     */
    function effectiveCounts(preview, resolutions) {
      const counts = { ...(preview?.counts ?? {}) };
      let toArchive = 0;
      let toLocal = 0;
      let unresolved = 0;
      for (const c of preview?.conflicts ?? []) {
        const r = resolutions?.[c.key];
        if (r === 'archive') toArchive += 1;
        else if (r === 'local') toLocal += 1;
        else unresolved += 1;
      }
      counts.import = (counts.import ?? 0) + toArchive;
      counts.keep = (counts.keep ?? 0) + toLocal;
      counts.conflict = unresolved;
      return counts;
    }

    /** 这次导入实际会写盘多少个文件（新增/覆盖 + 删除）。 */
    function effectiveWriteCount(counts) {
      return (counts?.import ?? 0) + (counts?.delete ?? 0);
    }

    /**
     * 技能卡展开后的内容。
     *
     * 清单是**展开时才去取**的：技能页不常看，没必要在每次刷新面板时多跑一次扫描。
     * 三个状态各自说清楚（加载中 / 失败 / 空），不要用一片空白糊过去。
     */
    function renderSkillPanel(ui, actions) {
      if (ui.skillsLoading === true) {
        return h('p', { className: 'dbs-note', 'data-dbs-skills': 'loading' }, h('span', { className: 'dbs-spin' }), 'Чтение списка скиллов…');
      }
      if (ui.skillsError !== null && ui.skillsError !== undefined) {
        return h(
          'div',
          { 'data-dbs-skills': 'error' },
          h(
            Notice,
            { tone: 'warn', title: 'Не удалось прочитать список скиллов:' },
            ui.skillsError,
            h('div', { className: 'dbs-note' }, 'Сами файлы скиллов при этом не пострадали, при бэкапе они по-прежнему будут упакованы как обычно.'),
          ),
        );
      }
      if (ui.skills === null || ui.skills === undefined) {
        return h('p', { className: 'dbs-note', 'data-dbs-skills': 'idle' }, 'Список скиллов читается только после раскрытия.');
      }
      const line = copyLine(ui.copyFeed?.skill, 'имя скилла');
      return h(
        'div',
        { 'data-dbs-skills': 'ready' },
        h(SkillList, {
          skills: ui.skills,
          onOpen: (s) => actions.skillClick(s),
          onCopyName: (s) => actions.skillDblClick(s),
        }),
        line !== null
          ? h('div', { 'data-dbs-copyfeed': 'skill' }, h(Notice, { tone: line.tone }, line.text))
          : null,
      );
    }

    /**
     * 插件卡展开后的内容。
     *
     * 和技能清单同一个套路：清单是**展开时才去取**的（读 profile 的
     * `package.json` 与 `node_modules`，不该在每次刷新面板时都跑一遍），
     * 加载中 / 失败 / 还没取 三种状态各自说清楚，失败还能当场重试。
     */
    function renderPluginPanel(ui, actions) {
      if (ui.pluginsLoading === true) {
        return h('p', { className: 'dbs-note', 'data-dbs-plugins': 'loading' }, h('span', { className: 'dbs-spin' }), 'Чтение списка плагинов…');
      }
      if (ui.pluginsError !== null && ui.pluginsError !== undefined) {
        return h(
          'div',
          { 'data-dbs-plugins': 'error' },
          h(
            Notice,
            { tone: 'warn', title: 'Не удалось прочитать список плагинов:' },
            ui.pluginsError,
            h('div', { className: 'dbs-note' }, 'Недоступность списка плагинов для чтения не влияет на сам бэкап: при бэкапе package.json и файлы блокировок по-прежнему будут упакованы как обычно.'),
          ),
          h('div', { className: 'dbs-dialog-actions' }, h(Button, { onClick: () => actions.loadPlugins() }, 'Повторить')),
        );
      }
      if (ui.plugins === null || ui.plugins === undefined) {
        return h('p', { className: 'dbs-note', 'data-dbs-plugins': 'idle' }, 'Список плагинов читается только после раскрытия (читается package.json из profile и node_modules).');
      }
      const meta = ui.pluginsMeta ?? null;
      const totals = meta?.totals ?? null;
      const deps = Array.isArray(meta?.dependencyOnly) ? meta.dependencyOnly : [];
      const orphans = Array.isArray(meta?.orphans) ? meta.orphans : [];
      const line = copyLine(ui.copyFeed?.plugin, 'имя плагина');
      return h(
        'div',
        { 'data-dbs-plugins': 'ready' },
        totals !== null
          ? h(
              'p',
              { className: 'dbs-skill-hint', 'data-dbs-plugin-totals': '1' },
              `${totals.enabled} включено · всего ${totals.all}`
                + (totals.missing > 0 ? ` · из них ${totals.missing} объявлено, но не установлено` : '')
                + (totals.thirdParty > 0 ? ` · из них сторонних ${totals.thirdParty}` : ''),
            )
          : null,
        typeof meta?.profileDir === 'string' && meta.profileDir !== ''
          ? h('p', { className: 'dbs-note' }, 'Прочитано из ', h('span', { className: 'dbs-mono' }, meta.profileDir))
          : null,
        h(PluginList, {
          plugins: ui.plugins,
          onOpen: (p) => actions.pluginClick(p),
          onCopyName: (p) => actions.pluginDblClick(p),
        }),
        deps.length > 0
          ? h(
              'p',
              { className: 'dbs-note' },
              `Ещё ${deps.length} пакетов являются только зависимостями (их нет в bundles, хост их не смонтирует): ${deps.join(', ')}`,
            )
          : null,
        orphans.length > 0
          ? h(
              Notice,
              { tone: 'warn' },
              `В node_modules есть ${orphans.length} плагинов DSH, не указанных в списке (хост их не смонтирует, в панели управления плагинами они отображаются как установленные): ${orphans.join(', ')}`,
            )
          : null,
        line !== null
          ? h('div', { 'data-dbs-copyfeed': 'plugin' }, h(Notice, { tone: line.tone }, line.text))
          : null,
      );
    }

    /**
     * 模块卡的展开区。
     *
     * 技能卡 → 技能清单；插件卡 → 插件清单（**另外**给一条「查看 N 个文件」，
     * 原来的三个清单文件仍在，能逐条点开看内容）；其余模块 → 原来的扁平文件清单。
     */
    function renderCardDetail(m, ui, actions) {
      const isSkills = m.id === 'skills';
      const isPlugins = m.id === 'plugins';
      const mainKey = isPlugins ? 'plugins' : m.id;
      const filesKey = isPlugins ? 'plugins:files' : m.id;
      const open = ui.expanded?.[mainKey] === true;
      const filesOpen = isPlugins ? ui.expanded?.[filesKey] === true : open;

      const link = (key, text) =>
        h('button', { key, type: 'button', className: 'dbs-link', 'data-dbs-link': key, onClick: () => actions.toggleExpand(key) }, text);

      const mainLabel = open
        ? isSkills
          ? 'Свернуть скиллы'
          : isPlugins
            ? 'Свернуть плагины'
            : 'Свернуть файлы'
        : isSkills
          ? `Показать ${m.count} скиллов`
          : isPlugins
            // 清单没取到之前不编数字：说得出的只有「能列出插件」。
            ? Array.isArray(ui.plugins)
              ? `Показать ${ui.plugins.length} плагинов`
              : 'Показать плагины'
            : `Показать ${m.entries.length} файлов`;

      const out = [];
      out.push(
        h(
          'div',
          { key: 'links', className: isPlugins ? 'dbs-card-links' : null },
          link(mainKey, mainLabel),
          isPlugins && m.entries.length > 0 ? h('span', { key: 'sep', className: 'dbs-link-sep' }, '·') : null,
          isPlugins && m.entries.length > 0
            ? link(filesKey, filesOpen ? 'Свернуть файлы' : `Показать ${m.entries.length} файлов`)
            : null,
        ),
      );

      const fileList = () => h(FileList, { entries: m.entries, onOpen: (e) => actions.openFile(m.id, e.relPath) });
      if (open) {
        out.push(
          h(
            'div',
            { key: 'panel' },
            isSkills ? renderSkillPanel(ui, actions) : isPlugins ? renderPluginPanel(ui, actions) : fileList(),
          ),
        );
      }
      if (isPlugins && filesOpen) out.push(h('div', { key: 'files' }, fileList()));
      return out;
    }

    /** 定时备份卡片。 */
    function renderScheduleCard(ui, actions) {
      const form =
        ui.sched ?? ui.state?.settings?.schedule ?? (ui.state === null || ui.state === undefined ? null : DEFAULT_SCHEDULE_FORM);
      const view = ui.schedView ?? ui.state?.scheduleView ?? null;
      const busy = ui.busy !== null;

      if (form === null) {
        return h(
          'div',
          { className: 'dbs-sched', 'data-dbs-sched': '1' },
          h('div', { className: 'dbs-sched-head' }, h('b', null, 'Бэкап по расписанию'), h('span', { className: 'dbs-sched-sum' }, 'Чтение…')),
        );
      }

      const on = form.enabled === true;
      const mode = form.mode === 'interval' ? 'interval' : 'daily';
      const out = [];

      out.push(
        h(
          'div',
          { className: 'dbs-sched-head', key: 'h' },
          h(
            'label',
            null,
            h('input', {
              id: 'dbs-sched-enabled',
              type: 'checkbox',
              checked: on,
              onChange: (e) => actions.setSched({ enabled: e.target.checked }),
            }),
            'Бэкап по расписанию',
          ),
          h('span', { className: 'dbs-sched-sum', 'data-dbs-sched-sum': '1' }, scheduleSummary(form)),
        ),
      );

      if (on) {
        const lines = [];
        lines.push(
          h(
            'div',
            { key: 'next' },
            h('b', null, 'Следующий запуск:'),
            view === null || view.nextRunAt === null || view.nextRunAt === undefined
              ? 'Ещё не запланировано (после сохранения таймер будет перезапущен по новым настройкам)'
              : formatWhen(view.nextRunAt),
          ),
        );
        const reason = scheduleReasonText(view);
        if (reason !== '') lines.push(h('div', { key: 'why', className: 'dbs-note' }, `Текущее состояние: ${reason}`));
        lines.push(h('div', { key: 'last', className: 'dbs-note', 'data-dbs-sched-last': '1' }, `Предыдущий запуск: ${scheduleLastText(view)}`));

        out.push(
          h(
            'div',
            { className: 'dbs-sched-body', key: 'b' },
            h(
              'div',
              { className: 'dbs-sched-inline' },
              h('label', { htmlFor: 'dbs-sched-mode' }, 'Частота'),
              h(
                'select',
                {
                  id: 'dbs-sched-mode',
                  className: 'dbs-select',
                  value: mode,
                  onChange: (e) => actions.setSched({ mode: e.target.value }),
                },
                ...SCHEDULE_MODES.map((m) => h('option', { key: m.id, value: m.id }, m.label)),
              ),
              mode === 'daily'
                ? h('input', {
                    id: 'dbs-sched-at',
                    className: 'dbs-input',
                    type: 'time',
                    value: typeof form.at === 'string' ? form.at : '03:00',
                    onChange: (e) => actions.setSched({ at: e.target.value }),
                  })
                : h(
                    'select',
                    {
                      id: 'dbs-sched-hours',
                      className: 'dbs-select',
                      value: String(form.hours ?? 24),
                      onChange: (e) => actions.setSched({ hours: Number(e.target.value) }),
                    },
                    ...SCHEDULE_HOURS.map((x) => h('option', { key: x, value: String(x) }, `Каждые ${x} ч`)),
                  ),
            ),
            h(
              'div',
              { className: 'dbs-sched-inline' },
              h('label', { htmlFor: 'dbs-sched-keep' }, 'Оставлять старые пакеты'),
              h(
                'select',
                {
                  id: 'dbs-sched-keep',
                  className: 'dbs-select',
                  value: String(form.keep ?? 7),
                  onChange: (e) => actions.setSched({ keep: Number(e.target.value) }),
                },
                ...SCHEDULE_KEEP.map((x) => h('option', { key: x, value: String(x) }, x === 0 ? 'Не очищать' : `Оставлять ${x} шт.`)),
              ),
              h('span', { className: 'dbs-note' }, 'Удаляются только собственные пакеты, чужие архивы никогда не трогаются'),
            ),
            h(
              'div',
              { className: 'dbs-sched-inline' },
              h('label', { htmlFor: 'dbs-sched-pin' }, 'Содержимое бэкапа'),
              h(
                'label',
                { className: 'dbs-check' },
                h('input', {
                  id: 'dbs-sched-pin',
                  type: 'checkbox',
                  checked: Array.isArray(form.moduleIds),
                  onChange: (e) => actions.setSched({ moduleIds: e.target.checked ? effectiveSelection(ui) : null }),
                }),
                'Всегда использовать модули, отмеченные выше',
              ),
              h('span', { className: 'dbs-note', 'data-dbs-sched-scope': '1' }, scheduleScopeText(form)),
            ),
            h('div', { className: 'dbs-sched-state', 'data-dbs-sched-state': '1' }, ...lines),
            h(
              'div',
              { className: 'dbs-sched-inline' },
              h(Button, { kind: 'primary', disabled: busy, onClick: actions.saveSchedule }, 'Сохранить настройки расписания'),
              h(Button, { disabled: busy, onClick: actions.runScheduleNow }, 'Запустить один раз сейчас'),
              ui.schedDirty === true
                ? h('span', { className: 'dbs-note', 'data-dbs-sched-dirty': '1' }, 'Есть несохранённые изменения')
                : null,
            ),
            h(
              'p',
              { className: 'dbs-note' },
              'Запуск только по наступлении времени; если в этот момент DSH закрыт, запуск пропускается — без наверстывания и без повторов. «Диалоги» никогда не попадают в пакеты по расписанию (работа без присмотра, отсекается жёстким запретом).',
            ),
          ),
        );
      } else {
        out.push(
          h(
            'p',
            { className: 'dbs-note', key: 'off' },
            'После включения DSH будет в фоне автоматически собирать пакеты по расписанию. По умолчанию содержимое бэкапа — выборы по умолчанию для каждого модуля, а «Диалоги» никогда не попадают в пакеты по расписанию.',
          ),
        );
        // ★ 关闭态也必须留保存按钮。
        // 曾经这里只有上面那句说明，于是「取消勾选 → 表单连同保存按钮一起消失」，
        // 用户**根本没有办法把「关掉」这件事存下去**（真机驱动 step15 抓到的：
        // 点不到「保存定时设置」，`[data-dbs-sched]` 里一个 button 都没有）。
        // 判据是「草稿和已存的不一样」而不是「开关是不是开着」。
        if (ui.schedDirty === true) {
          out.push(
            h(
              'div',
              { className: 'dbs-sched-inline', key: 'off-actions' },
              h(Button, { kind: 'primary', disabled: busy, onClick: actions.saveSchedule }, 'Сохранить настройки расписания'),
              h('span', { className: 'dbs-note', 'data-dbs-sched-dirty': '1' }, 'Есть несохранённые изменения'),
            ),
          );
        }
      }

      if (ui.schedRun !== null && ui.schedRun !== undefined) {
        const r = ui.schedRun;
        out.push(
          h(
            'div',
            { key: 'run', 'data-dbs-sched-run': '1' },
            r.ran === true
              ? h(
                  Notice,
                  { tone: 'good', title: 'Бэкап по расписанию выполнен' },
                  h(KeyValues, {
                    pairs: [
                      ['Имя пакета', h('span', { className: 'dbs-mono' }, r.archive?.name ?? '—')],
                      ['Размер', r.archive?.bytesHuman ?? '—'],
                      ['Файлы', `${r.archive?.totals?.files ?? '—'} файлов`],
                      ['Очистка старых пакетов', (r.pruned ?? []).length === 0 ? 'Чистить нечего' : `${r.pruned.length} шт.`],
                    ],
                  }),
                )
              : h(
                  Notice,
                  { tone: 'warn', title: 'На этот раз пакет не был собран:' },
                  r.error ?? scheduleReasonText({ reason: r.reason, due: false }),
                ),
          ),
        );
      }

      return h('div', { className: 'dbs-sched', 'data-dbs-sched': '1' }, ...out);
    }

    function renderBackupTab(ui, actions) {
      const modules = ui.state === null ? fallbackModules() : moduleRows(ui.state);
      const selected = effectiveSelection(ui);
      const sum = computeSelectionSummary(modules, selected);
      const out = [];

      // 凭据守卫拦截提示：必须显眼。被拦下的文件不会进包，
      // 用户有权知道少了哪个文件、为什么少 —— 静默跳过是这里最坏的行为。
      const blocked = ui.state?.scan?.credentials ?? [];
      if (blocked.length > 0) {
        out.push(
          h(
            Notice,
            { key: 'creds', tone: 'bad', title: `Защита учётных данных заблокировала ${blocked.length} файлов, они не попадут в пакет:` },
            h(
              'ul',
              { className: 'dbs-creds' },
              ...blocked
                .slice(0, 8)
                .map((c, i) => h('li', { key: i }, `${c.relPath} —— ${c.reason}`)),
              blocked.length > 8 ? h('li', { key: 'more' }, `И ещё ${blocked.length - 8} шт., см. предупреждения сканирования`) : null,
            ),
            h(
              'div',
              { className: 'dbs-note' },
              'Обе причины не означают, что плагин сломан: ① в пакете могут быть секреты в открытом виде — попав в пакет и отправившись в облако, их уже не отозвать;' +
                '② в нём жёстко зашиты пути этого компьютера (например, store-dir в .npmrc) — на другой машине пакетный менеджер перестанет работать.' +
                'Вручную ничего делать не нужно: после смены компьютера достаточно один раз заново ввести учётные данные, пароль от облака хранится на этом компьютере отдельно и от этого пакета не зависит.' +
                'Файлы, в которых действительно нет ни секретов, ни локальных путей, перестанут попадаться в поиск, если вынести их из папки модуля.',
            ),
          ),
        );
      }

      out.push(
        h(
          'div',
          { className: 'dbs-bar', key: 'bar' },
          h(
            'span',
            { className: 'dbs-bar-text' },
            `Выбрано модулей: ${sum.modules} · ${sum.unknown > 0 ? 'Число файлов ещё не подсчитано' : `${sum.files} файлов`} · ${sum.unknown > 0 ? '—' : sum.bytesHuman}`,
          ),
          // 面板只在挂载时取一次数；用户改完磁盘上的技能/配置再回来，计数就是旧的。
          // 汇总条的意义就是「备份前看清有几条」，所以必须能手动重新统计。
          h(Button, { size: 'sm', disabled: ui.busy !== null, onClick: actions.refresh }, 'Пересчитать'),
          h(
            Button,
            {
              kind: 'primary',
              disabled: ui.busy !== null || sum.modules === 0 || ui.state === null || ui.state.sanity?.safe === false,
              onClick: actions.beginBackup,
            },
            'Начать бэкап',
          ),
        ),
      );

      out.push(
        h(
          'div',
          { className: 'dbs-grid', key: 'grid' },
          ...modules.map((m) => {
            const on = selected.includes(m.id);
            const open = ui.expanded[m.id] === true;
            return h(
              'div',
              {
                key: m.id,
                className: 'dbs-card',
                'data-dbs-module': m.id,
                'data-on': on ? '1' : '0',
                'data-off': on ? '0' : '1',
              },
              h(
                'div',
                { className: 'dbs-card-head' },
                h(
                  'label',
                  null,
                  h('input', {
                    type: 'checkbox',
                    checked: on,
                    onChange: () => actions.toggleModule(m.id),
                  }),
                  m.label,
                ),
                h('span', { className: 'dbs-card-count' }, formatCount(m.count, m.countKind)),
              ),
              h('div', { className: 'dbs-card-note' }, m.note),
              h(
                'div',
                { className: 'dbs-card-meta' },
                m.pending === true
                  ? 'Ещё не подсчитано'
                  : `${m.files} файлов · ${m.bytesHuman}${m.exists === false ? ' · на этом компьютере нет' : ''}`,
              ),
              m.localOnly === true ? h(Badge, { tone: 'warn' }, 'Только на этом компьютере · в облако не загружается') : null,
              m.pending !== true && (m.id === 'plugins' || m.entries.length > 0 || (m.id === 'skills' && m.count > 0))
                ? h('div', null, ...renderCardDetail(m, ui, actions))
                : null,
            );
          }),
        ),
      );

      out.push(renderScheduleCard(ui, actions));

      out.push(
        h(
          'div',
          { key: 'opts' },
          h(
            'div',
            { className: 'dbs-field' },
            h('label', { htmlFor: 'dbs-outdir' }, 'Папка бэкапов'),
            h('input', {
              id: 'dbs-outdir',
              className: 'dbs-input',
              type: 'text',
              value: ui.outDir,
              placeholder: ui.state?.settings?.outDir ?? ui.state?.outDir ?? 'Папка по умолчанию (определяется Host)',
              onChange: (e) => actions.setOutDir(e.target.value),
            }),
          ),
          h(
            'label',
            { className: 'dbs-check' },
            h('input', {
              id: 'dbs-include-baseline',
              'data-dbs-baseline': '1',
              type: 'checkbox',
              checked: ui.includeBaseline,
              onChange: (e) => actions.setIncludeBaseline(e.target.checked),
            }),
            'Включить библиотеку базовой линии в пакет (при первом импорте после смены компьютера она нужна, чтобы понять, что нового; учётных данных в ней нет)',
          ),
          h('p', { className: 'dbs-note' }, 'Файлы с учётными данными никогда не попадают ни в пакет, ни в базовую линию; модуль диалогов по умолчанию не выбран.'),
        ),
      );

      if (ui.backupResult !== null) {
        const r = ui.backupResult;
        out.push(
          h(
            'div',
            { key: 'result' },
            h(Notice, { tone: 'good', title: 'Бэкап завершён' },
              h(KeyValues, {
                pairs: [
                  ['Имя пакета', h('span', { className: 'dbs-mono' }, r.archive.name)],
                  ['Размер', r.archive.bytesHuman],
                  ['Путь', h('span', { className: 'dbs-mono' }, r.archive.path)],
                  ['sha256', h('span', { className: 'dbs-mono' }, r.archive.sha256)],
                  ['Модуль', (r.archive.modules ?? []).join(', ')],
                  ['Файлы', `${r.archive.totals?.files ?? '—'} шт.`],
                  ['Проверка sidecar-файла', r.sidecar?.ok === true ? 'Пройдена' : 'Не пройдена'],
                ],
              }),
            ),
          ),
        );
      }

      return out;
    }

    /** 历史版本 */
    function renderHistoryTab(ui, actions) {
      const out = [];
      const archives = ui.state?.archives ?? [];
      const dir = ui.state?.outDir ?? '';

      out.push(
        h(
          'div',
          { className: 'dbs-bar', key: 'bar' },
          h('span', { className: 'dbs-bar-text' }, `Папка бэкапов: ${dir}${archives.length > 0 ? ` · бэкапов: ${archives.length}` : ''}`),
          h(Button, { onClick: actions.refresh, disabled: ui.busy !== null }, 'Обновить'),
        ),
      );

      if (ui.state !== null && ui.state.outDirExists === false) {
        out.push(h(Notice, { key: 'nope', tone: 'warn', title: 'Папки бэкапов ещё нет.' }, 'Она будет создана при первом бэкапе.'));
      }

      if (archives.length === 0) {
        out.push(h('p', { key: 'empty', className: 'dbs-note' }, 'В папке бэкапов пока нет ни одного пакета бэкапа. Перейдите на вкладку «Бэкап» и создайте его.'));
        return out;
      }

      out.push(
        h(
          'div',
          { className: 'dbs-rows', key: 'rows' },
          ...archives.map((a) =>
            h(
              'div',
              { key: a.name, className: 'dbs-row' },
              h(
                'div',
                { className: 'dbs-row-main' },
                h('div', { className: 'dbs-mono' }, a.name),
                h(
                  'div',
                  { className: 'dbs-row-meta' },
                  `${a.mtimeLocal ?? '—'} · ${a.bytesHuman} · ${a.machine ?? 'Компьютер неизвестен'} · ${
                    Array.isArray(a.modules) ? `${a.modules.length} модулей` : 'Модули неизвестны'
                  } · ${a.totals?.files ?? '—'} файлов`,
                ),
              ),
              h(Button, { size: 'sm', onClick: () => actions.verifyArchive(a.name), disabled: ui.busy !== null }, 'Проверить'),
              h(Button, { size: 'sm', onClick: () => actions.pickArchive(a.name) }, 'Импорт'),
              h(Button, { size: 'sm', onClick: () => actions.copyText(a.path) }, 'Копировать путь'),
            ),
          ),
        ),
      );

      // 复制的成败必须说出来。原先 copyText 把失败 catch 掉了，用户点「复制路径」
      // 在剪贴板不可用的环境里毫无反应，也无从判断是复制坏了还是按钮坏了。
      if (ui.copyResult !== null && ui.copyResult !== undefined) {
        const c = ui.copyResult;
        out.push(
          c.ok === true
            ? h(
              'p',
              { key: 'copied', className: 'dbs-note' },
              'Скопировано в буфер обмена:',
              h('span', { className: 'dbs-mono' }, c.text),
            )
            : h(
              'div',
              { key: 'copyfail' },
              h(
                Notice,
                { tone: 'warn', title: 'Не удалось записать в буфер обмена — выберите и скопируйте вручную:' },
                h('div', { className: 'dbs-mono' }, c.text),
              ),
            ),
        );
      }

      if (ui.verifyResult !== null) {
        const v = ui.verifyResult;
        const details = verifyDetailLines(v);
        out.push(
          h(
            'div',
            { key: 'v' },
            h(
              Notice,
              { tone: v.ok === true ? 'good' : 'bad', title: v.ok === true ? 'Проверка пройдена' : 'Проверка не пройдена' },
              `Пакет: ${v.archive?.name ?? '—'} · хеши пересчитаны по каждому файлу: ${v.checked ?? 0} · не совпадает: ${(v.bad ?? []).length}`,
              details.length > 0 ? h('ul', null, ...details.map((d, i) => h('li', { key: `d${i}` }, d))) : null,
              (v.bad ?? []).length > 0
                ? h('ul', null, ...v.bad.slice(0, 20).map((b, i) => h('li', { key: i }, `${b.path}: ${b.reason}`)))
                : null,
            ),
          ),
        );
      }

      return out;
    }

    /** 导入执行完的结果块。**与 preview 无关** —— 执行成功后 preview 会被清空。 */
    function renderApplyResult(r) {
      return h(
        'div',
        { key: 'applied' },
        h(
          Notice,
          { tone: r.ok === true ? 'good' : 'bad', title: r.ok === true ? 'Импорт завершён' : 'Импорт с ошибками' },
          describeCounts(r.counts, ['import', 'delete', 'keep', 'same', 'skip', 'failed']),
          h(KeyValues, {
            pairs: [
              ['Проверка после записи', `${r.verified?.checked ?? 0} шт., ошибок: ${r.verified?.failed ?? 0} шт.`],
              ['Снимок перед записью', r.snapshotDir ?? 'Нет (в этот раз ни один существующий файл не был перезаписан)'],
              ['Файлов в снимке', `${r.snapshotFiles ?? 0} шт.`],
              ['Нерешённые конфликты', (r.conflictsUnresolved ?? []).length > 0 ? (r.conflictsUnresolved ?? []).join(', ') : 'Нет'],
              ['Базовая линия', r.baselinePath ?? '(dryRun не записан)'],
            ],
          }),
          (r.errors ?? []).length > 0
            ? h('ul', null, ...r.errors.slice(0, 20).map((e, i) => h('li', { key: i }, `${e.key ?? ''}: ${e.message ?? e}`)))
            : null,
        ),
      );
    }

    /** 导入 */
    /**
     * 「备份包」下拉下面那行小字：云端这次读没读出来、读回来几份。
     *
     * 云端读不出来**不影响本机那部分** —— 提示必须用这个口气，不能让用户以为整个导入坏了。
     * 还没问过云端时（`importCloud === null` 且没在加载）这里什么都不说：进「导入」页签才
     * 会去问，免得一挂载就在别人机器上打一次 NAS。
     */
    function renderImportCloudHint(ui, cloudFiles) {
      const notes = [];
      if (ui.importCloudLoading === true) {
        notes.push(
          h('p', { key: 'loading', className: 'dbs-note', 'data-dbs-import-cloud': 'loading' }, 'Чтение облачных бэкапов…'),
        );
      } else if (ui.importCloudError !== null && ui.importCloudError !== undefined) {
        notes.push(
          h(Notice, { key: 'error', tone: 'plain' }, `Не удалось прочитать облачные бэкапы: ${ui.importCloudError} (локальные бэкапы по-прежнему можно выбрать)`),
        );
      } else if (ui.importCloud !== null && ui.importCloud !== undefined) {
        notes.push(
          h(
            'p',
            {
              key: 'count',
              className: 'dbs-note',
              'data-dbs-import-cloud': cloudFiles.length > 0 ? 'ready' : 'empty',
            },
            cloudFiles.length > 0
              ? `В облаке: ${cloudFiles.length} шт. (выберите тот, которого ещё нет на этом компьютере; кнопка «Анализ различий» сначала автоматически скачает его в локальную папку бэкапов)`
              : 'В облачной папке пока нет ни одного пакета бэкапа.',
          ),
        );
      }
      if ((ui.state?.archives ?? []).length === 0 && cloudFiles.length > 0) {
        notes.push(
          h(
            'p',
            { key: 'nolocal', className: 'dbs-note' },
            'В локальной папке бэкапов пока нет пакетов — просто выберите один из облачного списка выше.',
          ),
        );
      }
      return notes.length === 0 ? null : h('div', { key: 'cloudhint', 'data-dbs-import-cloudhint': '1' }, ...notes);
    }

    function renderImportTab(ui, actions) {
      const out = [];
      const archives = ui.state?.archives ?? [];
      const cloudFiles = Array.isArray(ui.importCloud?.files) ? ui.importCloud.files : [];
      const pickable = archives.length > 0 || cloudFiles.length > 0;
      const p = ui.preview;
      const applied = ui.applyResult === null ? null : renderApplyResult(ui.applyResult);

      out.push(
        h(
          'div',
          { key: 'src' },
          h(
            'div',
            { className: 'dbs-field' },
            h('label', { htmlFor: 'dbs-src' }, 'Пакет бэкапа'),
            pickable
              ? h(
                  'select',
                  {
                    id: 'dbs-src',
                    className: 'dbs-select',
                    value: ui.importSource,
                    onChange: (e) => actions.setImportSource(e.target.value),
                  },
                  h('option', { value: '' }, '— выберите —'),
                  archives.length > 0
                    ? h(
                        'optgroup',
                        { key: 'local', label: 'Этот компьютер' },
                        ...archives.map((a) =>
                          h('option', { key: `l:${a.name}`, value: a.name }, `${a.name} (${a.mtimeLocal ?? '—'})`),
                        ),
                      )
                    : null,
                  cloudFiles.length > 0
                    ? h(
                        'optgroup',
                        { key: 'cloud', label: 'Облако (WebDAV)' },
                        ...cloudFiles.map((f) =>
                          h('option', { key: `c:${f.name}`, value: cloudPickValue(f.name) }, cloudOptionLabel(f)),
                        ),
                      )
                    : null,
                )
              : h('span', { className: 'dbs-note' }, 'В папке бэкапов нет пакетов — ниже можно указать абсолютный путь к пакету.'),
          ),
          renderImportCloudHint(ui, cloudFiles),
          ui.importFlight !== null && ui.importFlight !== undefined
            ? h(
                Notice,
                { tone: 'good' },
                `Скачано из облака: ${ui.importFlight.path ?? ui.importFlight.name} (${
                  ui.importFlight.verified === true
                    ? 'Хеш совпал'
                    : 'У удалённой копии нет .sha256 — проверка только по размеру и результату записи'
                })`,
              )
            : null,
          h(
            'div',
            { className: 'dbs-field' },
            h('label', { htmlFor: 'dbs-srcpath' }, 'или абсолютный путь'),
            h('input', {
              id: 'dbs-srcpath',
              className: 'dbs-input',
              type: 'text',
              value: ui.importPath,
              placeholder: joinHint(ui.state?.outDir, 'dsh-sync-<дата>-<время>.tar.gz'),
              onChange: (e) => actions.setImportPath(e.target.value),
            }),
          ),
          h(
            'label',
            { className: 'dbs-check' },
            h('input', {
              type: 'checkbox',
              checked: ui.allowDelete,
              onChange: (e) => actions.setAllowDelete(e.target.checked),
            }),
            'Разрешить удаление локальных файлов (удалённые в архиве удаляются и на этом компьютере)',
          ),
          ui.allowDelete
            ? h(Notice, { tone: 'warn' }, 'Удаление включено. Удаляются только файлы, которые удалены в архиве и на этом компьютере никогда не менялись; все изменившиеся локально будут помечены как конфликт для вашего решения.')
            : h('p', { className: 'dbs-note' }, 'По умолчанию локальные файлы не удаляются — импорт только добавляет и перезаписывает, ничего не исчезает.'),
          h(
            'div',
            { className: 'dbs-field' },
            h(
              Button,
              {
                kind: 'primary',
                disabled: ui.busy !== null || ui.state === null || (ui.importSource === '' && ui.importPath.trim() === ''),
                onClick: actions.preview,
              },
              'Анализ различий',
            ),
            h(Button, { onClick: actions.refresh, disabled: ui.busy !== null }, 'Обновить список'),
          ),
        ),
      );

      // 没有预览时后面那些差异区都没得渲染，但「导入结果」必须照常出现 ——
      // 执行成功后 preview 会被清空，一起 return 掉用户就永远看不到结果了。
      if (p === null) return applied === null ? out : out.concat([applied]);

      const effCounts = effectiveCounts(p, ui.resolutions);
      const effWrites = effectiveWriteCount(effCounts);
      const effUnresolved = effCounts.conflict ?? 0;

      out.push(
        h(
          'div',
          { key: 'preview' },
          h(KeyValues, {
            pairs: [
              ['Пакет', h('span', { className: 'dbs-mono' }, p.archive?.name)],
              ['Время создания пакета', p.archive?.createdAtLocal],
              ['Исходный компьютер', p.archive?.machine],
              ['Модуль', (p.archive?.modules ?? []).join(', ')],
              ['Файлы', `${p.archive?.totals?.files ?? '—'} шт.`],
              [
                'База сравнения',
                p.baseSource?.used === 'local'
                  ? `Локальная базовая линия (${p.baseSource.localKeys} файлов)`
                  : 'Нет — на этом компьютере ещё не было синхронизации, всё считается новым',
              ],
              [
                'Базовая линия в пакете',
                p.baseSource?.packRead === true
                  ? `${p.baseSource.packKeys} файлов · с компьютера ${p.baseSource.packMachine ?? 'Неизвестный компьютер'} (только для справки, в сравнении не участвует)`
                  : 'В пакете нет базовой линии',
              ],
            ],
          }),
          h(CountGrid, { counts: effCounts, showZero: true }),
        ),
      );

      // 归档里带着凭据类文件（老版本打的包、别人给的包、手工塞的包）。
      // 宿主侧已经把它们判成「跳过」，这里必须说出来 —— 否则用户会以为
      // 「导入成功 = 全都进来了」，而少掉的那几个恰好是最要紧的几个。
      if ((p.blocked ?? []).length > 0) {
        const bl = p.blocked;
        out.push(
          h(
            Notice,
            { key: 'blocked', tone: 'warn', title: `В архиве ${bl.length} файлов с учётными данными — они не будут записаны на этот компьютер:` },
            h(
              'ul',
              { className: 'dbs-creds' },
              ...bl.map((b, i) => h('li', { key: i }, `${b.moduleId} · ${b.relPath} —— ${b.reason}`)),
            ),
            h(
              'div',
              { className: 'dbs-note' },
              'Такие файлы (.npmrc, .netrc, закрытые ключи…) содержат абсолютные локальные пути этого компьютера и могут хранить токены — при переносе на другой компьютер они лишь сломают пакетный менеджер на целевом компьютере. Они по-прежнему остаются в архиве, просто не записываются на диск.',
            ),
          ),
        );
      }

      if ((p.conflicts ?? []).length > 0) {
        const unresolved = effUnresolved;
        out.push(
          h(
            'div',
            { key: 'conflicts' },
            h(
              Notice,
              { tone: unresolved > 0 ? 'warn' : 'good', title: `Требуется ваше решение: конфликтов — ${p.conflicts.length}` },
              unresolved > 0
                ? `Осталось выбрать: ${unresolved}. Невыбранные будут обработаны как «оставить локальную версию» — ваши правки не перезапишутся, но и версия из архива не импортируется.`
                : 'Все решения приняты.',
            ),
            h(
              'div',
              { className: 'dbs-field' },
              h(Button, { size: 'sm', onClick: () => actions.setAllResolutions('archive') }, 'Все взять из архива'),
              h(Button, { size: 'sm', onClick: () => actions.setAllResolutions('local') }, 'Все оставить локальные'),
            ),
            ...p.conflicts.map((c) =>
              h(
                'div',
                { key: c.key, className: 'dbs-conflict' },
                h('div', { className: 'dbs-conflict-head' }, `${c.moduleId} · ${c.relPath}`),
                h(
                  'div',
                  { className: 'dbs-conflict-hashes' },
                  `Локальная: ${shortHash(c.ours)} · Архив: ${shortHash(c.theirs)} · Базовая линия: ${shortHash(c.base)}`,
                ),
                h('div', { className: 'dbs-conflict-hashes' }, c.reason),
                h(
                  'div',
                  { className: 'dbs-choices' },
                  h(
                    'label',
                    { className: 'dbs-check' },
                    h('input', {
                      type: 'radio',
                      name: `dbs-c-${c.key}`,
                      checked: ui.resolutions[c.key] === 'archive',
                      onChange: () => actions.resolve(c.key, 'archive'),
                    }),
                    'Взять версию из архива (перезаписать локальную)',
                  ),
                  h(
                    'label',
                    { className: 'dbs-check' },
                    h('input', {
                      type: 'radio',
                      name: `dbs-c-${c.key}`,
                      checked: ui.resolutions[c.key] === 'local',
                      onChange: () => actions.resolve(c.key, 'local'),
                    }),
                    'Оставить локальную версию',
                  ),
                ),
              ),
            ),
          ),
        );
      }

      const groups = groupActions(p.actions);
      if (groups.length > 0) {
        out.push(
          h(
            'details',
            { key: 'detail', className: 'dbs-detail' },
            h('summary', null, `Детали действий (всего: ${p.actions.length})`),
            ...groups.map((g) =>
              h(
                'div',
                { key: g.action },
                h('p', { className: 'dbs-note' }, `${g.label}: ${g.items.length} шт.`),
                h(
                  'ul',
                  { className: 'dbs-files' },
                  ...g.items.slice(0, FILE_ROWS_LIMIT).map((a, i) =>
                    h(
                      'li',
                      { key: `${a.key}-${i}` },
                      h('span', null, `${a.moduleId} · ${a.relPath}`),
                      h('span', null, a.reason),
                    ),
                  ),
                ),
              ),
            ),
          ),
        );
      }

      // 「执行导入」的可点性必须按**折算后**的写入量判定：
      // 只有未裁决冲突时写入量是 0，此时应该先让用户去裁决，而不是让他点进确认框
      // 看到「没有任何差异」。宿主的 canApply 仍是一道上限（sanity 不过就不给点）。
      const canApply = p.canApply === true && effWrites > 0;
      const whyNot =
        p.canApply !== true
          ? 'Нет ничего, что нужно записать, — импорт не требуется.'
          : effWrites > 0
            ? null
            : effUnresolved > 0
              ? `Осталось разрешить конфликтов: ${effUnresolved}. Запись произойдёт, только если выбрать «взять версию из архива».`
              : 'Решение: «оставить локальную версию» — записывать нечего.';

      out.push(
        h(
          'div',
          { key: 'go', className: 'dbs-field' },
          h(
            Button,
            { kind: 'primary', disabled: ui.busy !== null || !canApply, onClick: actions.beginApply },
            'Выполнить импорт',
          ),
          whyNot === null ? null : h('span', { className: 'dbs-note' }, whyNot),
        ),
      );

      if (applied !== null) out.push(applied);

      return out;
    }

    // ──────────────────────────────────────── 5.5 云端（WebDAV）

    /**
     * 表单草稿：用户改过就用草稿，没改过就由宿主实况派生。
     *
     * 为什么不是「读到实况就塞进 state」：那样每次 `loadCloud()` 都会把用户正在填的
     * 地址冲掉（切页签、按刷新都会触发）。所以 `cloudForm` 只在用户真的动过输入框时
     * 才存在（`cloudDirty`），否则永远是 `null`，每次渲染现算 —— 宿主那边改了配置，
     * 界面立刻跟着变。
     *
     * 密码**永远不从宿主回显**（宿主也只回 `hasPassword` 布尔），所以草稿里的 password
     * 初值恒为空串，含义是「这次不改密码」。
     */
    function cloudFormOf(ui) {
      const draft = ui?.cloudForm;
      if (draft !== null && draft !== undefined) return draft;
      const view = ui?.cloud ?? {};
      return {
        enabled: view.enabled === true,
        url: view.url ?? '',
        username: view.username ?? '',
        password: '',
        remoteDir: view.remoteDir ?? '',
        insecureTLS: view.insecureTLS === true,
        autoUpload: view.autoUpload === true,
      };
    }

    /**
     * 右上角那句状态。四种情况分开说，别让人对着一句「未配置」猜是缺地址还是缺密码。
     * 只读宿主给的结构，绝不接触密码本身。
     */
    function cloudStatusText(view) {
      if (view === null || view === undefined) return 'Чтение настроек из облака…';
      if (view.credentialsCorrupted === true) return 'Не удалось прочитать файл учётных данных (сохраните пароль ещё раз ниже — файл будет перезаписан)';
      if (view.url === null || view.url === undefined) return 'Адрес облака ещё не указан';
      if (view.ready !== true) return 'Адрес указан, но пароль ещё не задан';
      if (view.enabled !== true) return `Настроено (не включено): ${view.remoteDir}`;
      return `Включено: ${view.remoteDir}`;
    }

    /** 远端一份包相对本地的状态，用徽标说清楚，避免误下/误覆盖。 */
    function cloudRemoteBadges(row) {
      const out = [];
      if (row.localExists !== true) out.push(['warn', 'Локально нет']);
      else if (row.remoteNewer === true) out.push(['warn', 'Есть обновление в облаке']);
      else out.push(['good', 'Уже есть локально']);
      if (row.isOwn !== true) out.push(['warn', 'Это не бэкап, созданный этим плагином']);
      return out;
    }

    /**
     * 「保存并测试连接」的请求体。
     *
     * 密码**只在真的填了**的时候才带上（留空 = 不改密码）。这条规则写错的后果很隐蔽：
     * 每次点保存都会把已经存好的密码抹成空串，而界面看上去一切正常。
     */
    function cloudSaveBody(form) {
      const f = form ?? {};
      const body = {
        save: true,
        enabled: f.enabled === true,
        url: String(f.url ?? '').trim(),
        username: String(f.username ?? '').trim(),
        remoteDir: String(f.remoteDir ?? '').trim(),
        insecureTLS: f.insecureTLS === true,
        autoUpload: f.autoUpload === true,
      };
      if (typeof f.password === 'string' && f.password !== '') body.password = f.password;
      return body;
    }

    /**
     * 把宿主的连接测试结论翻成卡片上那两块：绿色结果 + 红色错误。
     *
     * 连接测试失败**不是**调用失败 —— `/cloud/test` 照样回 HTTP 200 与
     * `{ok:true, result:{ok:false,status,error}}`，所以错误必须自己搬一份到 cloudError，
     * 否则用户只看到「连接失败」，不知道是密码错（401）还是地址写错。
     */
    function cloudTestOutcome(result, body) {
      if (result === null || result === undefined) return { cloudResult: null, cloudError: null };
      const ok = result.ok === true;
      return {
        cloudResult: {
          kind: 'test',
          ok,
          url: result.url ?? body?.url ?? '',
          remoteDir: result.remoteDir ?? body?.remoteDir ?? '',
          created: result.created === true,
          error: result.error ?? null,
          status: result.status ?? null,
          title: ok ? 'Соединение с облаком работает' : 'Соединение с облаком не удалось',
        },
        cloudError: ok ? null : (result.error ?? 'Ошибка соединения'),
      };
    }

    /**
     * 云端卡片：配置 + 上传 + 远端列表。
     *
     * 所有可点控件都有稳定 id（`dbs-cloud-*`）或 `data-dbs-*` 定位属性；远端每一行的
     * 「下载」「删除」都带上包名，驱动脚本才能精确点到某一行。
     */
    function renderCloudCard(ui, actions) {
      const view = ui.cloud ?? null;
      const form = cloudFormOf(ui);
      const busy = ui.busy !== null;
      const out = [];

      out.push(
        h(
          'div',
          { className: 'dbs-cloud-head', key: 'h' },
          h(
            'label',
            { htmlFor: 'dbs-cloud-enabled' },
            h('input', {
              id: 'dbs-cloud-enabled',
              type: 'checkbox',
              checked: form.enabled === true,
              onChange: (e) => actions.setCloudField('enabled', e.target.checked),
            }),
            'Включить облако',
          ),
          h('span', { className: 'dbs-cloud-sum', 'data-dbs-cloud-sum': '1' }, cloudStatusText(view)),
        ),
      );

      out.push(
        h(
          'div',
          { className: 'dbs-cloud-grid', key: 'g' },
          h('label', { htmlFor: 'dbs-cloud-url' }, 'Адрес WebDAV'),
          h('input', {
            id: 'dbs-cloud-url',
            className: 'dbs-input',
            type: 'text',
            value: form.url,
            placeholder: 'Например, https://dav.jianguoyun.com/dav/ или http://192.168.3.9:5005/dav/',
            onChange: (e) => actions.setCloudField('url', e.target.value),
          }),
          h('label', { htmlFor: 'dbs-cloud-user' }, 'Учётная запись'),
          h('input', {
            id: 'dbs-cloud-user',
            className: 'dbs-input',
            type: 'text',
            value: form.username,
            placeholder: 'Аккаунт для входа в NAS (рекомендуется использовать пароль приложения, а не пароль администратора)',
            onChange: (e) => actions.setCloudField('username', e.target.value),
          }),
          h('label', { htmlFor: 'dbs-cloud-pass' }, 'Пароль'),
          h('input', {
            id: 'dbs-cloud-pass',
            className: 'dbs-input',
            type: 'password',
            value: form.password,
            placeholder: view?.hasPassword === true ? 'Сохранён, оставьте пустым, чтобы не менять' : 'Пароль не отображается после сохранения, показывается только «Сохранён»',
            onChange: (e) => actions.setCloudField('password', e.target.value),
          }),
          h('label', { htmlFor: 'dbs-cloud-dir' }, 'Папка в облаке'),
          h('input', {
            id: 'dbs-cloud-dir',
            className: 'dbs-input',
            type: 'text',
            value: form.remoteDir,
            placeholder: view?.remoteDir ?? 'dsh-backup (будет создан автоматически, если его нет)',
            onChange: (e) => actions.setCloudField('remoteDir', e.target.value),
          }),
        ),
      );

      out.push(
        h(
          'div',
          { className: 'dbs-cloud-flags', key: 'f' },
          h(
            'label',
            { className: 'dbs-check' },
            h('input', {
              id: 'dbs-cloud-autoupload',
              type: 'checkbox',
              checked: form.autoUpload === true,
              onChange: (e) => actions.setCloudField('autoUpload', e.target.checked),
            }),
            'Автоматически загружать в облако после бэкапа по расписанию',
          ),
          h(
            'label',
            { className: 'dbs-check' },
            h('input', {
              id: 'dbs-cloud-insecure',
              type: 'checkbox',
              checked: form.insecureTLS === true,
              onChange: (e) => actions.setCloudField('insecureTLS', e.target.checked),
            }),
            'Игнорировать самоподписанный сертификат (обычно встречается у NAS во внутренней сети)',
          ),
          h(
            'label',
            { className: 'dbs-check' },
            h('input', {
              id: 'dbs-cloud-overwrite',
              type: 'checkbox',
              checked: ui.cloudOverwrite === true,
              onChange: (e) => actions.setCloudOverwrite(e.target.checked),
            }),
            'При скачивании перезаписывать локальный бэкап с тем же именем',
          ),
        ),
      );

      out.push(
        h(
          'div',
          { className: 'dbs-field', key: 'a' },
          h(
            Button,
            { id: 'dbs-cloud-save', kind: 'primary', disabled: busy, onClick: actions.cloudSave },
            'Сохранить и проверить соединение',
          ),
          h(Button, { id: 'dbs-cloud-upload', disabled: busy, onClick: actions.cloudUpload }, 'Загрузить последний бэкап'),
          h(Button, { id: 'dbs-cloud-refresh', disabled: busy, onClick: actions.cloudList }, 'Показать список из облака'),
          ui.cloudDirty === true
            ? h('span', { className: 'dbs-note', 'data-dbs-cloud-dirty': '1' }, 'Есть несохранённые изменения')
            : null,
        ),
      );

      // 「上传最新备份」到底传哪一份，必须写出来 —— 否则用户以为传的是刚改完的那份。
      const newestLocal = Array.isArray(ui.cloudLocal) ? ui.cloudLocal[0] : null;
      out.push(
        h(
          'p',
          { className: 'dbs-note', key: 'newest' },
          newestLocal === null || newestLocal === undefined
            ? 'В папке локальных бэкапов пока нет бэкапов — кнопка «Загрузить последний бэкап» сообщит, что загружать нечего.'
            : `«Загрузить последний бэкап» загрузит: ${newestLocal.name} (${newestLocal.bytesHuman ?? '—'} · ${newestLocal.mtimeLocal ?? '—'})`,
        ),
      );

      const pairs = [];
      if (view !== null) {
        pairs.push(['Расположение в облаке', h('span', { className: 'dbs-mono' }, view.remoteUrl ?? '—')]);
        pairs.push(['Пароль', view.hasPassword === true ? 'Сохранён' : 'Не сохранён']);
        pairs.push(['Последняя проверка', stampOf(view.lastCheck, 'Ещё не проверялось')]);
        pairs.push([
          'Последняя загрузка',
          view.lastUpload === null || view.lastUpload === undefined
            ? 'Ещё не загружалось'
            : `${view.lastUpload.name} · ${stampOf(view.lastUpload, 'Время неизвестно')}`,
        ]);
      }
      out.push(
        h(
          'div',
          { className: 'dbs-cloud-state', key: 's' },
          h(KeyValues, { pairs }),
          h(
            'div',
            { className: 'dbs-note' },
            'В бэкапе в открытом виде содержатся настройки, скиллы и память (учётные данные отсекаются по имени файла), поэтому папка в облаке должна быть приватной — не кладите её в общедоступную общую папку.',
          ),
        ),
      );

      if (ui.cloudError !== null && ui.cloudError !== undefined) {
        out.push(h(Notice, { key: 'e', tone: 'bad', title: 'Операция в облаке не удалась' }, h('div', null, ui.cloudError)));
      }

      const res = ui.cloudResult;
      if (res !== null && res !== undefined) {
        const lines = [];
        if (res.kind === 'test') {
          lines.push(['Результат', res.ok === true ? 'Соединение в порядке' : 'Ошибка соединения']);
          lines.push(['Адрес', h('span', { className: 'dbs-mono' }, res.url ?? '—')]);
          lines.push(['Папка в облаке', res.remoteDir ?? '—']);
          if (res.created === true) lines.push(['Примечание', 'Папка в облаке была создана сейчас']);
          if (res.ok !== true) lines.push(['Ошибка', res.error ?? '—']);
          if (res.status !== undefined && res.status !== null) lines.push(['HTTP', String(res.status)]);
        } else if (res.kind === 'upload') {
          lines.push(['Пакет', h('span', { className: 'dbs-mono' }, res.name ?? '—')]);
          lines.push(['Папка в облаке', res.remoteDir ?? '—']);
          lines.push(['Загружено файлов', `${res.files ?? 0} шт. · ${res.bytesHuman ?? '—'}`]);
        } else if (res.kind === 'download') {
          lines.push(['Скачано', h('span', { className: 'dbs-mono' }, res.name ?? '—')]);
          lines.push(['Проверить', res.verified === true ? 'sha256 проверен' : 'В облаке нет файла .sha256, проверка не выполнялась']);
        } else if (res.kind === 'remove') {
          lines.push(['Удалено', h('span', { className: 'dbs-mono' }, (res.removed ?? []).join(', ') || '—')]);
        }
        out.push(
          h(
            Notice,
            { key: 'r', tone: res.ok === false ? 'bad' : 'good', title: res.title ?? 'Облако' },
            h(KeyValues, { pairs: lines }),
          ),
        );
      }

      const remote = ui.cloudRemote;
      if (remote !== null && remote !== undefined) {
        if (remote.ok === false) {
          out.push(h(Notice, { key: 'rl', tone: 'bad', title: 'Не удалось получить список из облака' }, h('div', null, remote.error ?? '—')));
        } else if (remote.dirMissing === true) {
          out.push(
            h(
              Notice,
              { key: 'rl', tone: 'warn', title: 'В облаке ещё нет этой папки' },
              `${view?.remoteDir ?? 'Папка в облаке'} ещё не существует на сервере — при первой загрузке она будет создана автоматически.`,
            ),
          );
        } else if ((remote.files ?? []).length === 0) {
          out.push(h('p', { className: 'dbs-note', key: 'rl' }, 'В папке в облаке пока нет бэкапов.'));
        } else {
          out.push(
            h(
              'div',
              { className: 'dbs-rows', key: 'rl' },
              ...remote.files.map((f) =>
                h(
                  'div',
                  { key: f.name, className: 'dbs-row', 'data-dbs-remote': f.name },
                  h(
                    'div',
                    { className: 'dbs-row-main' },
                    h('div', { className: 'dbs-mono' }, f.name),
                    h(
                      'div',
                      { className: 'dbs-row-meta' },
                      `${f.mtimeLocal ?? '—'} · ${f.bytesHuman ?? '—'}`,
                      ...cloudRemoteBadges(f).map(([tone, label]) =>
                        h('span', { key: label, className: 'dbs-cloud-badge', 'data-tone': tone }, label),
                      ),
                    ),
                  ),
                  ui.cloudPendingRemove === f.name
                    ? h(
                        'span',
                        { key: 'confirm' },
                        h(
                          Button,
                          {
                            id: 'dbs-cloud-remove-yes',
                            size: 'sm',
                            kind: 'danger',
                            disabled: busy,
                            onClick: () => actions.cloudRemove(f.name),
                          },
                          'Подтвердить удаление',
                        ),
                        h(
                          Button,
                          { id: 'dbs-cloud-remove-no', size: 'sm', disabled: busy, onClick: actions.cloudRemoveCancel },
                          'Отмена',
                        ),
                      )
                    : h(
                        'span',
                        { key: 'ops' },
                        h(
                          Button,
                          {
                            size: 'sm',
                            disabled: busy,
                            data: { 'data-dbs-download': f.name },
                            onClick: () => actions.cloudDownload(f.name),
                          },
                          'Скачать',
                        ),
                        h(
                          Button,
                          {
                            size: 'sm',
                            disabled: busy,
                            data: { 'data-dbs-remove': f.name },
                            onClick: () => actions.cloudRemoveAsk(f.name),
                          },
                          'Удалить',
                        ),
                      ),
                ),
              ),
            ),
          );
        }
      }

      return h('div', { className: 'dbs-cloud', 'data-dbs-cloud': '1' }, ...out);
    }

    /** 同步 */
    function renderSyncTab(ui, actions) {
      const out = [];
      const listing = ui.syncListing;

      out.push(
        h(
          'div',
          { key: 'src' },
          h(
            'div',
            { className: 'dbs-field' },
            h('label', { htmlFor: 'dbs-syncdir' }, 'Папка синхронизации'),
            h('input', {
              id: 'dbs-syncdir',
              className: 'dbs-input',
              type: 'text',
              value: ui.syncDir,
              placeholder: ui.state?.settings?.syncDir ?? 'Например, ~/dsh-sync, D:\\OneDrive\\dsh-sync или буква диска USB-накопителя',
              onChange: (e) => actions.setSyncDir(e.target.value),
            }),
          ),
          h(
            'div',
            { className: 'dbs-field' },
            h(Button, { kind: 'primary', disabled: ui.busy !== null || ui.syncDir.trim() === '', onClick: actions.syncPush }, 'Отправить последний бэкап'),
            h(Button, { disabled: ui.busy !== null || ui.syncDir.trim() === '', onClick: actions.syncList }, 'Показать бэкапы в папке'),
          ),
          h(
            'p',
            { className: 'dbs-note' },
            'Это простейший способ синхронизации: скопировать последний бэкап (вместе с .sha256 и .meta.json) в папку — подойдёт USB-накопитель, OneDrive или папка Nutstore.',
          ),
          h(
            'p',
            { className: 'dbs-note' },
            'Бэкапы, находящиеся в папке синхронизации, можно импортировать по абсолютному пути на вкладке «Импорт».',
          ),
        ),
      );

      if (ui.syncResult !== null) {
        const r = ui.syncResult;
        out.push(
          h(
            'div',
            { key: 'r' },
            h(Notice, { tone: 'good', title: 'Отправлено' },
              h(KeyValues, {
                pairs: [
                  ['Пакет', h('span', { className: 'dbs-mono' }, r.archive)],
                  ['Назначение', h('span', { className: 'dbs-mono' }, r.target)],
                  ['Файлы', (r.copied ?? []).map((c) => c.name).join(', ')],
                ],
              }),
            ),
          ),
        );
      }

      if (listing !== null) {
        out.push(
          h(
            'div',
            { key: 'l' },
            listing.exists === false
              ? h(Notice, { tone: 'warn' }, `Папка не существует: ${listing.target}`)
              : listing.archives.length === 0
                ? h('p', { className: 'dbs-note' }, `В папке нет бэкапов: ${listing.target}`)
                : h(
                    'div',
                    { className: 'dbs-rows' },
                    ...listing.archives.map((a) =>
                      h(
                        'div',
                        { key: a.name, className: 'dbs-row' },
                        h(
                          'div',
                          { className: 'dbs-row-main' },
                          h('div', { className: 'dbs-mono' }, a.name),
                          h(
                            'div',
                            { className: 'dbs-row-meta' },
                            `${a.mtimeLocal ?? '—'} · ${a.bytesHuman} · ${a.machine ?? 'Компьютер неизвестен'} · ${a.totals?.files ?? '—'} файлов`,
                          ),
                        ),
                        h(Button, { size: 'sm', onClick: () => actions.importFrom(a.path) }, 'Импортировать'),
                      ),
                    ),
                  ),
          ),
        );
      }

      // 云端（WebDAV）：与「复制到文件夹」并列的第二条换机路径。
      //
      // 位置放在同步结果与列包之后：这一屏的主语仍是「本机怎么把包递出去」，
      // 云端是它的托管版（不用插 U 盘、不用占同步盘），垫在后面不抢视线。
      out.push(
        h(
          'div',
          { key: 'cloud' },
          h('h3', { className: 'dbs-h3' }, 'Облако (WebDAV)'),
          renderCloudCard(ui, actions),
        ),
      );

      return out;
    }

    const TAB_RENDERERS = {
      backup: renderBackupTab,
      history: renderHistoryTab,
      import: renderImportTab,
      sync: renderSyncTab,
    };

    // ──────────────────────────────────────── 6. renderPanel（纯函数）

    /**
     * The whole panel as a pure function of `ui` + `actions`. No hooks live
     * here on purpose: this is what the offline tests render, so the tests
     * never need a React renderer.
     */
    function renderPanel(ui, actions) {
      const act = actions ?? {};
      const out = [];

      out.push(h('h2', { key: 'h', className: 'dbs-h2' }, PANEL_LABEL));
      out.push(
        h(
          'p',
          { key: 's', className: 'dbs-sub' },
          'Упаковать скиллы, плагины, настройки, память и задачи в бэкап, чтобы перенести на другой компьютер и выполнить инкрементный импорт.',
        ),
      );

      const sanity = ui.state?.sanity;
      if (sanity !== null && sanity !== undefined && sanity.safe === false) {
        out.push(
          h(
            Notice,
            { key: 'sanity', tone: 'bad', title: 'Проверка путей не пройдена, операции записи отключены:' },
            h('ul', null, ...(sanity.warnings ?? []).map((w, i) => h('li', { key: i }, w))),
          ),
        );
      } else if (sanity !== null && sanity !== undefined && (sanity.warnings ?? []).length > 0) {
        out.push(
          h(
            Notice,
            { key: 'sanity', tone: 'warn' },
            h('ul', null, ...sanity.warnings.map((w, i) => h('li', { key: i }, w))),
          ),
        );
      }

      out.push(h(StatusLine, { key: 'st', loading: ui.loading, error: ui.error, busy: ui.busy }));

      out.push(
        h(
          'div',
          { key: 'tabs', className: 'dbs-tabs' },
          ...TABS.map((t) =>
            h(
              'button',
              {
                key: t.id,
                type: 'button',
                className: 'dbs-tab',
                'data-on': ui.tab === t.id ? '1' : '0',
                'data-dbs-tab': t.id,
                onClick: () => act.setTab(t.id),
              },
              t.label,
            ),
          ),
        ),
      );

      const render = TAB_RENDERERS[ui.tab] ?? renderBackupTab;
      out.push(h('div', { key: 'body', 'data-dbs-tabbody': ui.tab }, ...render(ui, act)));

      if (ui.confirmingBackup === true) out.push(renderBackupConfirm(ui, act));
      if (ui.confirmingApply === true) out.push(renderApplyConfirm(ui, act));
      // 弹窗放在最后：它们是浮层，顺序影响不了布局，但放最后能保证
      // 上面的 confirm 框永远先渲染，视觉上不会被盖住。
      if (ui.skill !== null && ui.skill !== undefined) out.push(renderSkillDialog(ui, act));
      if (ui.plugin !== null && ui.plugin !== undefined) out.push(renderPluginDialog(ui, act));
      if (ui.file !== null && ui.file !== undefined) out.push(renderFileDialog(ui, act));

      return h('div', { className: 'dbs-root', 'data-dsh-backup-sync': 'panel' }, ...out);
    }

    function renderBackupConfirm(ui, actions) {
      const modules = ui.state === null ? fallbackModules() : moduleRows(ui.state);
      const selected = effectiveSelection(ui);
      const sum = computeSelectionSummary(modules, selected);
      const names = modules.filter((m) => selected.includes(m.id)).map((m) => m.label);
      const outDir = ui.outDir.trim() !== '' ? ui.outDir.trim() : (ui.state?.outDir ?? '(папка по умолчанию)');
      const localOnlyPicked = modules.filter((m) => m.localOnly === true && selected.includes(m.id));
      const blockedCount = (ui.state?.scan?.credentials ?? []).length;

      return h(
        Overlay,
        {
          key: 'cb',
          title: 'Подтвердить бэкап',
          actions: [
            { label: 'Отмена', onClick: actions.cancelBackup },
            { label: 'Подтвердить бэкап', kind: 'primary', onClick: actions.confirmBackup, disabled: ui.busy !== null },
          ],
        },
        h(KeyValues, {
          pairs: [
            ['Модуль', `${sum.modules} шт.: ${names.join(', ')}`],
            ['Файлы', sum.unknown > 0 ? 'Ещё не подсчитано' : `${sum.files} шт.`],
            ['Исходный размер', sum.unknown > 0 ? 'Ещё не подсчитано' : sum.bytesHuman],
            ['Выходная папка', h('span', { className: 'dbs-mono' }, outDir)],
            ['Имя пакета', 'Автоматически именуется по времени бэкапа, например dsh-sync-<дата>-<время>.tar.gz'],
            ['Библиотека базовых линий', ui.includeBaseline ? 'Включён в бэкап (без учётных данных)' : 'Не включён в бэкап'],
            blockedCount > 0
              ? ['Защита учётных данных', `Заблокировано ${blockedCount} шт.; эти файлы не попадут в бэкап (см. красное предупреждение на вкладке «Бэкап»)`]
              : null,
          ].filter((p) => p !== null),
        }),
        localOnlyPicked.length > 0
          ? h(
              Notice,
              { tone: 'warn', title: 'Внимание:' },
              `Вы выбрали «${localOnlyPicked.map((m) => m.label).join(', ')}». Такое содержимое занимает много места и включает исходные тексты рабочих диалогов — если позже синхронизировать бэкап в персональное облако или на GitHub, это содержимое уедет вместе с ним.`,
            )
          : null,
        h('p', { className: 'dbs-note' }, 'При создании бэкапа файлы на этом компьютере только читаются — ничего не изменяется.'),
      );
    }

    function renderApplyConfirm(ui, actions) {
      const p = ui.preview;
      // 和差异区用同一份折算后的计数，否则确认框会与页面上的数字打架
      const counts = effectiveCounts(p, ui.resolutions);
      const unresolved = counts.conflict ?? 0;
      const writes = effectiveWriteCount(counts);
      return h(
        Overlay,
        {
          key: 'ca',
          title: 'Подтвердить импорт',
          actions: [
            { label: 'Отмена', onClick: actions.cancelApply },
            { label: 'Подтвердить импорт', kind: 'primary', onClick: actions.confirmApply, disabled: ui.busy !== null },
          ],
        },
        h(KeyValues, {
          pairs: [
            ['Пакет', h('span', { className: 'dbs-mono' }, p?.archive?.name ?? '—')],
            ['Будет записано', writes === 0 ? '0 шт. (файлы не будут изменены)' : describeCounts(counts, ['import', 'delete'])],
            ['Оставить локальную версию', String(counts.keep ?? 0)],
            ['Нерешённые конфликты', unresolved > 0 ? `${unresolved} шт. (трактуется как «оставить локальную версию»)` : 'Нет'],
            ['Переключатель удаления', ui.allowDelete ? 'Включено' : 'Выключено (локальные файлы не будут удалены)'],
          ],
        }),
        h(
          'p',
          { className: 'dbs-note' },
          'Перед записью файлы, которые будут перезаписаны или удалены, сохраняются в снимок в ~/.dsh/backup-sync/pre-restore-<метка времени>/, а после записи для каждого заново вычисляется sha256; при несовпадении выполняется автоматический откат.',
        ),
      );
    }

    /**
     * 技能详情弹窗。
     *
     * 文件明细放在这里而不是卡片上：技能动辄几十个文件，全铺在卡片里会把
     * 六宫格撑成一面墙，反而看不清有哪几个技能。
     */
    function renderSkillDialog(ui, actions) {
      const s = ui.skill;
      const entries = skillFiles(ui, s);
      const line = copyLine(ui.copyFeed?.skill, 'имя скилла');
      return h(
        Overlay,
        {
          key: 'sk',
          wide: true,
          title: `Скилл: ${s.name ?? s.id}`,
          actions: [
            { label: 'Копировать имя скилла', onClick: () => actions.copySkillName(s) },
            { label: 'Закрыть', kind: 'primary', onClick: actions.closeSkill },
          ],
        },
        h(KeyValues, {
          pairs: [
            ['имя скилла', h('span', { className: 'dbs-mono' }, s.name ?? s.id)],
            ['Папка', h('span', { className: 'dbs-mono' }, s.path ?? s.dir ?? '—')],
            ['Файлы', skillMeta(s)],
            ['Входной файл', s.hasSkillMd === false ? 'Нет SKILL.md (модель не загрузит его автоматически)' : 'Есть SKILL.md'],
            ['Последние изменения', formatWhen(s.mtimeMs)],
          ],
        }),
        h('p', { className: 'dbs-note', 'data-dbs-skill-desc': '1' }, skillTooltip(s)),
        h('h3', null, `Детализация файлов (${entries.length} шт.)`),
        h(FileList, { entries, onOpen: (e) => actions.openFile('skills', e.relPath) }),
        line !== null ? h('div', { 'data-dbs-copyfeed': 'skill' }, h(Notice, { tone: line.tone }, line.text)) : null,
      );
    }

    /**
     * 插件详情弹窗。
     *
     * 「状态」一行是这里最重要的信息：**在 bundles 里 = 宿主会挂载**，
     * 只在 dependencies 里 = 宿主不会挂载（装了也没有界面）。
     * 所以三种组合各写各的后果，不能统一成一句「已安装」。
     */
    function renderPluginDialog(ui, actions) {
      const p = ui.plugin;
      const line = copyLine(ui.copyFeed?.plugin, 'имя плагина');
      const installed = p.installed === true;
      const builtin = p.kind === 'builtin';
      const status = installed
        ? p.bundled === true
          ? 'Включён (есть в bundles в profile, хост его смонтирует)'
          : 'Установлен, но не включён (есть только в dependencies, хост его не смонтирует)'
        : builtin
          ? 'Поставляется с ядром (встроенный bundle не в profile/node_modules, его монтирует ядро DSH)'
          : p.bundled === true
            ? 'Не установлен (объявлен в bundles, но на этом компьютере его нет)'
            : 'Не установлен';
      return h(
        Overlay,
        {
          key: 'pl',
          wide: true,
          title: `Плагин: ${p.title ?? p.name}`,
          actions: [
            { label: 'Копировать имя плагина', onClick: () => actions.copyPluginName(p) },
            { label: 'Закрыть', kind: 'primary', onClick: actions.closePlugin },
          ],
        },
        h(KeyValues, {
          pairs: [
            ['Отображаемое имя', p.title ?? p.name],
            ['Имя пакета', h('span', { className: 'dbs-mono' }, p.name)],
            ['Версия', installed && typeof p.version === 'string' ? p.version : '—'],
            ['Объявление зависимости', typeof p.spec === 'string' && p.spec !== '' ? p.spec : '(объявлен только в bundles)'],
            ['Статус', status],
            ['Место установки', h('span', { className: 'dbs-mono' }, p.dir ?? '—')],
            ['Тип', p.kind === 'builtin' ? 'Встроенный bundle DSH (идёт с ядром)' : 'Сторонний плагин'],
          ],
        }),
        h('p', { className: 'dbs-note', 'data-dbs-plugin-desc': '1' }, pluginTooltip(p)),
        p.local === true
          ? h(Notice, { tone: 'warn' }, 'Установлен из локальной папки (link:): плагин работает прямо из той папки выше, после импорта этих настроек на другом компьютере нужно переустановить.')
          : null,
        p.bundled === true && !installed && !builtin
          ? h(Notice, { tone: 'warn' }, 'Зависимость не установилась: этот плагин сейчас отключён, после установки нужно перезапустить DSH, чтобы он смонтировался.')
          : null,
        builtin && !installed
          ? h(
              Notice,
              { tone: 'plain' },
              'Встроенный bundle идёт с ядром DSH, его нет в profile/node_modules — то, что его версию прочитать не удалось, нормально, он работает как обычно.',
            )
          : null,
        p.bundled !== true && installed
          ? h(Notice, { tone: 'warn' }, 'Он просто притянулся как зависимость другого плагина: хост его не монтирует, поэтому никакого лишнего интерфейса не появится.')
          : null,
        line !== null ? h('div', { 'data-dbs-copyfeed': 'plugin' }, h(Notice, { tone: line.tone }, line.text)) : null,
      );
    }

    /**
     * 文件内容弹窗（只读）。
     *
     * 三种回答都要说清楚：能看、被安全闸拦下、读不出来。
     * 被拦下时**不显示内容**，只显示原因和脱敏后的片段 —— 这是和宿主
     * `lib/fileview.js` 的约定，前端不做任何"再试一次"的绕过。
     */
    function renderFileDialog(ui, actions) {
      const f = ui.file;
      const v = ui.fileView;
      const viewable = v !== null && v !== undefined && v.viewable === true;
      const out = [];

      out.push(
        h(KeyValues, {
          key: 'kv',
          pairs: [
            ['Модуль', f.moduleId],
            ['Путь', h('span', { className: 'dbs-mono' }, v?.absPath ?? f.relPath)],
            ['Размер', fileSizeText(v)],
            ['Время изменения', formatWhen(v?.mtimeMs)],
          ],
        }),
      );

      if (ui.fileError !== null && ui.fileError !== undefined) {
        out.push(h(Notice, { key: 'err', tone: 'bad', title: 'Не удалось прочитать:' }, ui.fileError));
      } else if (v === null || v === undefined) {
        out.push(h('p', { key: 'load', className: 'dbs-note' }, h('span', { className: 'dbs-spin' }), 'Чтение…'));
      } else if (viewable !== true) {
        const guard = v.guard ?? null;
        out.push(
          h(
            Notice,
            { key: 'no', tone: 'warn', title: 'Этот файл нельзя посмотреть здесь:' },
            h('p', null, v.reason ?? 'Хост не указал причину.'),
            guard !== null
              ? h(
                  'p',
                  { className: 'dbs-note' },
                  `${guard.id ?? 'Защитный барьер'} сработал:`,
                  h('span', { className: 'dbs-mono' }, guard.excerpt ?? '(фрагмент обезличен)'),
                )
              : null,
            h('p', { className: 'dbs-note' }, 'Он всё равно попадёт (или не попадёт) в бэкап — зависит от того, является ли он файлом с учётными данными: учётные данные никогда не попадают в пакет.'),
          ),
        );
      } else {
        if (v.truncated === true) {
          out.push(
            h(
              Notice,
              { key: 'trunc', tone: 'warn', title: 'Файл слишком большой, показана только часть в начале:' },
              `Полный файл ${fileSizeText(v)}, здесь показано не более 512 KB. Кнопка копирования копирует только эту часть.`,
            ),
          );
        }
        if (v.binary === true) {
          out.push(h(Notice, { key: 'bin', tone: 'warn' }, 'Похоже, этот файл бинарный, ниже он показан как текст, содержимое может быть бессмысленным.'));
        }
        out.push(h('pre', { key: 'text', className: 'dbs-pre', 'data-dbs-filetext': '1' }, v.text ?? ''));
        const line = copyLine(ui.copyFeed?.file, 'Содержимое файла');
        if (line !== null) out.push(h('div', { key: 'cp', 'data-dbs-copyfeed': 'file' }, h(Notice, { tone: line.tone }, line.text)));
      }

      return h(
        Overlay,
        {
          key: 'fd',
          wide: true,
          title: 'Посмотреть файл',
          actions: [
            viewable ? { label: 'Копировать содержимое', onClick: () => actions.copyFileContent(v.text) } : null,
            { label: 'Закрыть', kind: 'primary', onClick: actions.closeFile },
          ].filter((a) => a !== null),
        },
        ...out,
      );
    }

    // ─────────────────────────────────────────── 7. 面板组件（带 hooks）

    /**
     * Initial UI state. Exported for the offline tests, which render
     * `renderPanel(createInitialUiState(), {})` without a React renderer.
     */
    function createInitialUiState() {
      return {
        tab: 'backup',
        loading: true,
        error: null,
        busy: null,
        state: null,
        selected: null,
        expanded: {},
        outDir: '',
        includeBaseline: true,
        confirmingBackup: false,
        backupResult: null,
        verifyResult: null,
        importSource: '',
        importPath: '',
        allowDelete: false,
        preview: null,
        resolutions: emptyResolutions(),
        confirmingApply: false,
        applyResult: null,
        // 导入页签的「备份包」下拉同时列本机与云端：importCloud 是 `/cloud/list` 的应答
        // （null = 还没问过），importFlight 是「这一份是刚从云端下下来的」的凭据。
        importCloud: null,
        importCloudLoading: false,
        importCloudError: null,
        importFlight: null,
        syncDir: '',
        syncResult: null,
        syncListing: null,
        copyResult: null,
        // 云端（WebDAV）：cloud/cloudLocal 是宿主给的实况（配置视图 + 本地已有的包），
        // cloudForm 是用户改过的表单草稿（null = 跟着实况走，见 cloudFormOf），
        // cloudRemote 是远端列表，cloudResult 是上一次动作的结果，
        // cloudPendingRemove 是「点了删除、等二次确认」的那一份。
        cloud: null,
        cloudLocal: null,
        cloudForm: null,
        cloudDirty: false,
        cloudRemote: null,
        cloudResult: null,
        cloudError: null,
        cloudOverwrite: false,
        cloudPendingRemove: null,
        // 定时备份：sched 是表单草稿（用户改过 schedDirty 就为 true），
        // schedView 是宿主给的调度实况，schedRun 是「立即跑一次」的结果。
        sched: null,
        schedDirty: false,
        schedView: null,
        schedRun: null,
        // 技能清单是展开技能卡时才去取的，null = 还没取。
        skills: null,
        skillsLoading: false,
        skillsError: null,
        skill: null,
        plugins: null,
        pluginsMeta: null,
        pluginsLoading: false,
        pluginsError: null,
        plugin: null,
        // 文件内容弹窗。
        file: null,
        fileView: null,
        fileError: null,
        // 复制反馈按来源分开存，否则「已复制路径」会串到文件弹窗里。
        copyFeed: {},
      };
    }

    /**
     * 把 HTTP 状态翻译成用户能照着做的说法。
     *
     * 401/403 是宿主 `dsh-client-connection` 的两道闸：前者是会话 cookie 过期，
     * 后者是 Host/Origin 校验没过。这两个数字对用户毫无意义，但「刷新页面重新登录」
     * 和「换个地址打开」是有用的动作。
     *
     * 404 是**本插件的宿主半边没跟上**：界面半边是 `link:` 安装的，改完刷新页面就是新的；
     * 宿主半边不会被热加载（两个 profile 都实测过），新增的接口要**重启一次 DSH**
     * 才会注册。直接报「接口返回的不是 JSON（HTTP 404）」会让人以为功能坏了，
     * 真实原因只是宿主还是旧的 —— 所以这里必须把动作说出来。
     */
    function authHint(status) {
      if (status === 401) return 'Сеанс истёк (HTTP 401). Обновите страницу, войдите снова и повторите попытку.';
      if (status === 403) return 'Хост отклонил запрос (HTTP 403): исходный адрес не в списке доверенных.';
      if (status === 404) {
        return 'В текущем запущенном хосте этого интерфейса ещё нет (HTTP 404). Интерфейсная часть уже самая новая, а хост-часть заработает после перезапуска DSH — просто закройте и снова откройте DSH.';
      }
      return `Интерфейс вернул не JSON (HTTP ${status})`;
    }

    /**
     * 老路兜底：临时 textarea + `document.execCommand('copy')`。
     *
     * 这条路不挑上下文，任何页面都能用，是 `navigator.clipboard` 不可用时的唯一退路。
     * 仅在被调用时才创建元素，且无论如何都移除，不留痕迹。
     */
    function legacyCopy(value) {
      if (typeof document === 'undefined' || document.body === null || document.body === undefined) return false;
      const ta = document.createElement('textarea');
      ta.value = value;
      ta.setAttribute('readonly', 'readonly');
      ta.style.position = 'fixed';
      ta.style.top = '-1000px';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      try {
        ta.select();
        return typeof document.execCommand === 'function' && document.execCommand('copy') === true;
      } catch (err) {
        return false;
      } finally {
        ta.remove();
      }
    }

    /**
     * 把文本写进剪贴板，返回 `{ ok, how }`。
     *
     * ★ 为什么不能让 `navigator.clipboard.writeText` 单独承担这件事：
     * 桌面端页面跑在自定义协议 `dsh-app://app/` 下，自定义协议只有被注册成 secure 时
     * 才算安全上下文 —— 否则 `navigator.clipboard` **直接是 undefined**。
     * 原先的写法 `navigator.clipboard?.writeText(...).catch(() => {})` 在这种情况下
     * 连调用都不会发生，按钮点了毫无反应、也不报错，用户只会以为「复制坏了」。
     * 所以：先试现代 API，失败就退到 execCommand，两条都不行才如实报失败。
     */
    async function copyToClipboard(text) {
      const value = String(text === null || text === undefined ? '' : text);
      if (value === '') return { ok: false, how: 'empty' };
      const nav = typeof navigator === 'undefined' ? undefined : navigator;
      if (nav !== undefined && nav !== null && nav.clipboard !== undefined && nav.clipboard !== null
        && typeof nav.clipboard.writeText === 'function') {
        try {
          await nav.clipboard.writeText(value);
          return { ok: true, how: 'clipboard' };
        } catch (err) {
          // 落到兜底；失败原因对用户没意义，界面只报最终结果
        }
      }
      return legacyCopy(value) ? { ok: true, how: 'execCommand' } : { ok: false, how: 'failed' };
    }

    /**
     * Thin fetch wrapper: the Host always answers JSON, even on failure.
     *
     * ★ 这里只把**传输层/协议层**的失败当异常。判据是「`ok:false` **且**带非空 `error`」——
     * 因为宿主只有 `jsonFail(message)` 会产出那个形状。而 `/verify` 这类接口会正常返回
     * `{ok:false, bad:[…], sidecar:{…}}`：HTTP 200、`error` 缺席，意思是「调用成功了，
     * 答案是『校验没过』」。早先的写法 `data.ok === false` 一律抛错，于是把这种**正常结果**
     * 变成异常，界面上顶出一条「出错了：HTTP 200」，而真正有用的 `bad` 列表被整个丢掉。
     */
    async function callApi(path, body) {
      const res = await fetch(API + path, {
        method: body === undefined ? 'GET' : 'POST',
        headers: body === undefined ? undefined : { 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      let data;
      try {
        data = await res.json();
      } catch (err) {
        // 401/403 时宿主回的是**纯文本**（"authentication required" 之类），不是 JSON。
        // 直接报「接口返回的不是 JSON（HTTP 401）」会把人引向错误的方向 —— 真实原因是
        // 会话过期或来源校验没过，跟 JSON 一点关系都没有。
        throw new Error(authHint(res.status));
      }
      if (data !== null && typeof data === 'object' && data.ok === false) {
        const msg = typeof data.error === 'string' && data.error !== '' ? data.error : null;
        if (msg !== null) throw new Error(msg);
        // `ok:false` 但没给 error：这是业务结论，不是调用失败，原样交回调用方渲染。
      }
      if (res.ok !== true) throw new Error(authHint(res.status));
      return data;
    }

    /**
     * 「设置 → 备份同步」分区的主体。
     *
     * 外壳只在**选中**这个分区时才渲染它（`renderSlot('settings.section', …,
     * { only: active })`），所以切走再切回来会重新挂载 —— 每次挂载都重新取一次
     * 状态，正好保证计数不会停留在上一次的旧值上。
     */
    function BackupSyncSection() {
      const [ui, setUi] = React.useState(createInitialUiState);
      const patch = React.useCallback((next) => setUi((prev) => ({ ...prev, ...next })), []);
      // 技能行的单击/双击分流器（见 clickGate 的注释）。
      const gate = React.useRef(null);
      if (gate.current === null) gate.current = clickGate(240);

      const load = React.useCallback(
        async (outDirOverride) => {
          patch({ loading: true, error: null });
          try {
            const state = await callApi('/state', { outDir: outDirOverride ?? undefined });
            setUi((prev) => ({
              ...prev,
              loading: false,
              error: null,
              state,
              // Only adopt the Host's outDir/syncDir when the user has not typed.
              outDir: prev.outDir === '' ? '' : prev.outDir,
              syncDir: prev.syncDir === '' ? (state.settings?.syncDir ?? '') : prev.syncDir,
              // 表单草稿只在用户没改过时才跟随宿主 —— 否则刷新一次就把
              // 正在编辑的时间/频率冲掉了。
              sched: prev.schedDirty === true ? prev.sched : (state.settings?.schedule ?? prev.sched),
              schedView: state.scheduleView ?? prev.schedView,
            }));
          } catch (err) {
            patch({ loading: false, error: err?.message ?? String(err) });
          }
        },
        [patch],
      );

      React.useEffect(() => {
        // Re-resolve the theme on every mount: the user may have switched themes
        // since boot, and apply() only ran once.
        syncTheme();
        if (typeof fetch !== 'function') {
          patch({ loading: false, error: 'В текущей среде нет fetch, невозможно подключиться к интерфейсу хоста.' });
          return;
        }
        load();
        // 云端配置在挂载时就问一次：它是「同步」页签的常驻卡片，不能等用户点开
        // 才发现宿主没这条接口（旧宿主会 404，那时会明确提示要重启 DSH）。
        actions.loadCloud();
      }, [load, patch]);

      /** Run a busy-labelled action, surfacing any error into the banner. */
      const run = React.useCallback(
        async (label, fn) => {
          patch({ busy: label, error: null });
          try {
            const result = await fn();
            patch({ busy: null });
            return result;
          } catch (err) {
            patch({ busy: null, error: err?.message ?? String(err) });
            return null;
          }
        },
        [patch],
      );

      const actions = {
        setTab: (tab) => {
          patch({ tab });
          // 「备份包」下拉里要给云端那组留位置 —— 进「导入」页签才去问 NAS，
          // 免得一挂载就在别人机器上打一次远端（没配云端的人也会被拖一下）。
          if (tab === 'import') actions.ensureImportCloud();
        },

        refresh: () => {
          load(requestOutDir(ui));
          if (ui.skills !== null) actions.loadSkills();
          if (ui.plugins !== null) actions.loadPlugins();
          // 云端列表只在已经问过之后才跟着刷 —— 没进过导入页签就别主动去碰远端。
          if (ui.importCloud !== null || ui.importCloudError !== null) actions.loadImportCloud();
        },

        toggleModule: (id) => setUi((prev) => ({ ...prev, selected: toggleSelection(effectiveSelection(prev), id) })),
        toggleExpand: (id) => {
          setUi((prev) => ({ ...prev, expanded: { ...prev.expanded, [id]: prev.expanded[id] !== true } }));
          // 技能/插件清单都是懒加载的：第一次展开那张卡才去问宿主。
          if (id === 'skills' && ui.skills === null && ui.skillsLoading !== true) actions.loadSkills();
          if (id === 'plugins' && ui.plugins === null && ui.pluginsLoading !== true) actions.loadPlugins();
        },
        setOutDir: (outDir) => patch({ outDir }),
        setIncludeBaseline: (includeBaseline) => patch({ includeBaseline }),

        // ── 技能清单 / 技能弹窗 ──
        loadSkills: async () => {
          patch({ skillsLoading: true, skillsError: null });
          try {
            const r = await callApi('/skills', {});
            patch({ skills: Array.isArray(r?.skills) ? r.skills : [], skillsLoading: false, skillsError: null });
          } catch (err) {
            patch({ skillsLoading: false, skillsError: err?.message ?? String(err) });
          }
        },
        openSkill: (skill) => patch({ skill }),
        closeSkill: () => patch({ skill: null }),
        // 单击延迟 240ms 开弹窗；期间来了第二次点击就取消，改走复制技能名。
        skillClick: (skill) => gate.current.click(() => patch({ skill })),
        skillDblClick: (skill) => {
          gate.current.dblclick();
          return actions.copySkillName(skill);
        },
        copySkillName: async (skill) => {
          const name = String(skill?.name ?? skill?.id ?? '');
          const r = await copyToClipboard(name);
          setUi((prev) => ({ ...prev, copyFeed: { ...prev.copyFeed, skill: { ok: r.ok, how: r.how, label: name } } }));
        },

        // ── 插件清单 / 插件弹窗 ──
        loadPlugins: async () => {
          patch({ pluginsLoading: true, pluginsError: null });
          try {
            const r = await callApi('/plugins', {});
            patch({
              plugins: Array.isArray(r?.plugins) ? r.plugins : [],
              pluginsMeta: r ?? null,
              pluginsLoading: false,
              pluginsError: null,
            });
          } catch (err) {
            patch({ pluginsLoading: false, pluginsError: err?.message ?? String(err) });
          }
        },
        openPlugin: (plugin) => patch({ plugin }),
        closePlugin: () => patch({ plugin: null }),
        // 和技能行同一套：单击延迟 240ms 开弹窗，期间来第二次点击就改走复制包名。
        pluginClick: (plugin) => gate.current.click(() => patch({ plugin })),
        pluginDblClick: (plugin) => {
          gate.current.dblclick();
          return actions.copyPluginName(plugin);
        },
        copyPluginName: async (plugin) => {
          const name = String(plugin?.name ?? '');
          const r = await copyToClipboard(name);
          setUi((prev) => ({ ...prev, copyFeed: { ...prev.copyFeed, plugin: { ok: r.ok, how: r.how, label: name } } }));
        },

        // ── 文件内容弹窗 ──
        openFile: async (moduleId, relPath) => {
          patch({ file: { moduleId, relPath }, fileView: null, fileError: null, busy: 'Чтение файла…' });
          try {
            const r = await callApi('/file', { moduleId, relPath });
            patch({ busy: null, fileView: r?.view ?? null });
          } catch (err) {
            // 读文件失败只落在弹窗里，不污染顶部的错误条 —— 用户点的是一个
            // 只读预览，失败不该看起来像整个面板坏了。
            patch({ busy: null, fileError: err?.message ?? String(err) });
          }
        },
        closeFile: () => patch({ file: null, fileView: null, fileError: null }),
        copyFileContent: async (text) => {
          const value = String(text ?? '');
          const r = await copyToClipboard(value);
          setUi((prev) => ({
            ...prev,
            copyFeed: { ...prev.copyFeed, file: { ok: r.ok, how: r.how, label: `${value.length} символов` } },
          }));
        },

        // ── 定时备份 ──
        setSched: (change) =>
          setUi((prev) => ({
            ...prev,
            schedDirty: true,
            sched: { ...(prev.sched ?? prev.state?.settings?.schedule ?? DEFAULT_SCHEDULE_FORM), ...change },
          })),
        saveSchedule: async () => {
          const saved = ui.state?.settings?.schedule ?? DEFAULT_SCHEDULE_FORM;
          const form = ui.sched ?? saved;
          // ★ 只发改动过的键：宿主按「body 里有没有计时键」决定要不要重置计时起点，
          //   整表单照发会让「只改保留份数」也被当成改了频率（见 schedulePatch 的注释）。
          const body = schedulePatch(saved, form);
          if (Object.keys(body).length === 0) {
            patch({ schedDirty: false });
            return;
          }
          const r = await run('Сохранение настроек расписания…', () => callApi('/schedule', body));
          if (r !== null) {
            patch({ sched: r.schedule ?? form, schedDirty: false, schedView: r.scheduleView ?? null, schedRun: null });
            load(requestOutDir(ui));
          }
        },
        runScheduleNow: async () => {
          const r = await run('Выполнение бэкапа по расписанию…', () => callApi('/schedule/run-now', { outDir: requestOutDir(ui) }));
          if (r !== null) {
            patch({ schedRun: r, schedView: r.scheduleView ?? ui.schedView });
            load(requestOutDir(ui));
          }
        },

        beginBackup: () => patch({ confirmingBackup: true, backupResult: null }),
        cancelBackup: () => patch({ confirmingBackup: false }),
        confirmBackup: async () => {
          const moduleIds = effectiveSelection(ui);
          const body = {
            moduleIds,
            includeBaseline: ui.includeBaseline,
            outDir: requestOutDir(ui),
          };
          patch({ confirmingBackup: false });
          const r = await run('Создаётся бэкап…', () => callApi('/backup', body));
          if (r !== null) {
            patch({ backupResult: r, tab: 'backup' });
            load(body.outDir);
          }
        },

        verifyArchive: async (archiveName) => {
          const r = await run('Проверка файлов по одному…', () => callApi('/verify', { archiveName }));
          if (r !== null) patch({ verifyResult: r, tab: 'history' });
        },
        copyText: async (text) => {
          const value = String(text === null || text === undefined ? '' : text);
          const r = await copyToClipboard(value);
          patch({ copyResult: { ok: r.ok, how: r.how, text: value } });
        },
        // ── 导入页签的「选包」：本机 + 云端 ──
        //
        // 云端那份只在**本机没有**时才下载（见 resolveImportTarget）；下载落进本机备份目录，
        // 所以分析/执行两步拿的都是裸包名，后面「执行导入」不会因为前缀找不到包。

        loadImportCloud: async () => {
          patch({ importCloudLoading: true, importCloudError: null });
          try {
            const r = await callApi('/cloud/list', { outDir: requestOutDir(ui) });
            patch({
              importCloud: r !== null && typeof r === 'object' ? r : { ok: true, files: [] },
              importCloudLoading: false,
              importCloudError: null,
            });
          } catch (err) {
            // 读不到云端不是致命错：本机那组照常能选，所以走页签里的说明块而不是顶部红条。
            patch({ importCloudLoading: false, importCloudError: err?.message ?? String(err) });
          }
        },
        ensureImportCloud: () => {
          if (ui.importCloud !== null || ui.importCloudLoading === true || ui.importCloudError !== null) return;
          actions.loadImportCloud();
        },

        pickArchive: (archiveName) => {
          patch({ tab: 'import', ...importPickState({ importSource: archiveName, importPath: '' }) });
          actions.ensureImportCloud();
        },

        setImportSource: (importSource) => patch(importPickState({ importSource, importPath: '' })),
        setImportPath: (importPath) => patch(importPickState({ importPath, importSource: '' })),
        setAllowDelete: (allowDelete) => patch({ allowDelete, preview: null, applyResult: null }),
        importFrom: (path) => {
          patch({ tab: 'import', ...importPickState({ importPath: String(path), importSource: '' }) });
          actions.ensureImportCloud();
        },

        preview: async () => {
          const call = (path, body) => callApi(path, body);
          const r = await run('Анализ различий…', async () => {
            const target = await resolveImportTarget(ui, call, {
              // 大包下载要几十秒，忙碌提示得换成正在下载 —— 一直挂着「正在分析差异」会让人以为卡死。
              onDownload: () => patch({ busy: 'Скачивание из облака…' }),
            });
            const out = await call('/import/preview', {
              archiveName: target.archiveName,
              archivePath: target.archivePath,
              allowDelete: ui.allowDelete,
              outDir: requestOutDir(ui),
            });
            return { out, target };
          });
          if (r === null) return;
          patch({
            preview: r.out,
            resolutions: emptyResolutions(),
            applyResult: null,
            tab: 'import',
            // 云端项换回裸包名：接着点「执行导入」时宿主才找得到这份包。
            importSource: r.target.archiveName ?? '',
            importPath: '',
            importFlight: r.target.download,
          });
          // 刚下下来一份，本机列表已经变了 —— 顺手对账，别让下拉停在旧名单上。
          if (r.target.download !== null) load(requestOutDir(ui));
        },
        resolve: (key, choice) => setUi((prev) => ({ ...prev, resolutions: { ...prev.resolutions, [key]: choice } })),
        setAllResolutions: (choice) =>
          setUi((prev) => ({ ...prev, resolutions: setAllResolutions(prev.preview?.conflicts ?? [], choice) })),

        beginApply: () => patch({ confirmingApply: true }),
        cancelApply: () => patch({ confirmingApply: false }),
        confirmApply: async () => {
          const body = {
            archiveName: ui.importSource === '' ? undefined : ui.importSource,
            archivePath: ui.importPath.trim() === '' ? undefined : ui.importPath.trim(),
            allowDelete: ui.allowDelete,
            resolutions: ui.resolutions,
            outDir: requestOutDir(ui),
          };
          patch({ confirmingApply: false });
          const r = await run('Запись…', () => callApi('/import/apply', body));
          if (r !== null) {
            patch({ applyResult: r, preview: null, resolutions: {} });
            load(body.outDir);
          }
        },

        setSyncDir: (syncDir) => patch({ syncDir }),
        syncPush: async () => {
          const r = await run('Копирование…', () => callApi('/sync/push', { targetDir: ui.syncDir.trim(), outDir: requestOutDir(ui) }));
          if (r !== null) patch({ syncResult: r, syncListing: null });
        },
        syncList: async () => {
          const r = await run('Чтение папки…', () => callApi('/sync/list', { targetDir: ui.syncDir.trim() }));
          if (r !== null) patch({ syncListing: r, syncResult: null });
        },

        // ── 云端（WebDAV）──
        //
        // 全部走 run()，所以任何失败都会落到顶部的红条；同时云端卡片自己还有一块
        // 「云端没成功」的区域 —— 连接测试失败是**业务结论**（`{ok:false, status}`），
        // 走的是下面 cloudError，而不是异常。

        loadCloud: async () => {
          try {
            const r = await callApi('/cloud/state', { outDir: requestOutDir(ui) });
            setUi((prev) => ({
              ...prev,
              cloud: r.cloud ?? null,
              cloudLocal: Array.isArray(r.localArchives) ? r.localArchives : [],
              // 草稿归草稿：用户改过就留着，别把正在填的地址/账号冲掉。
              cloudForm: prev.cloudDirty === true ? prev.cloudForm : null,
            }));
          } catch (err) {
            patch({ cloudError: err?.message ?? String(err) });
          }
        },

        setCloudField: (field, value) =>
          setUi((prev) => ({
            ...prev,
            cloudForm: { ...cloudFormOf(prev), [field]: value },
            cloudDirty: true,
          })),
        setCloudOverwrite: (cloudOverwrite) => patch({ cloudOverwrite }),

        // 一次请求同时干三件事：存配置、存密码（填了才存）、当场测连接。
        // 宿主侧 `/cloud/test` 支持 `save:true`，所以「绿色 = 存下来的配置真的能用」，
        // 不会出现「测通了但存的是另一份」。
        cloudSave: async () => {
          const form = cloudFormOf(ui);
          const body = cloudSaveBody(form);
          const r = await run('Подключение к облаку…', () => callApi('/cloud/test', body));
          if (r === null) return;
          patch({
            cloud: r.cloud ?? ui.cloud,
            ...cloudTestOutcome(r.result, body),
            // 密码只写不回显：提交完立刻把输入框清空，界面上不留残影。
            cloudForm: { ...form, password: '' },
            cloudDirty: false,
          });
          if (r.result !== null && r.result !== undefined && r.result.ok === true) await actions.cloudList();
        },

        cloudUpload: async () => {
          const r = await run('Загрузка в облако…', () =>
            callApi('/cloud/upload', { outDir: requestOutDir(ui) }),
          );
          if (r === null) return;
          patch({
            cloudError: null,
            cloudResult: {
              kind: 'upload',
              ok: true,
              title: 'Загружено',
              name: r.archive?.name ?? '—',
              remoteDir: r.remoteDir ?? '',
              files: (r.uploaded ?? []).length,
              bytesHuman: r.archive?.bytesHuman ?? '—',
              uploaded: r.uploaded ?? [],
            },
          });
          await actions.loadCloud();
          await actions.cloudList();
        },

        cloudList: async () => {
          const r = await run('Чтение удалённого хранилища…', () => callApi('/cloud/list', { outDir: requestOutDir(ui) }));
          if (r !== null) patch({ cloudRemote: r });
        },

        cloudDownload: async (name) => {
          const r = await run('Скачивание…', () =>
            callApi('/cloud/download', { name, outDir: requestOutDir(ui), overwrite: ui.cloudOverwrite === true }),
          );
          if (r === null) return;
          patch({
            cloudError: null,
            cloudResult: {
              kind: 'download',
              ok: true,
              title: 'Скачано в локальную папку бэкапов',
              name: r.name ?? name,
              verified: r.verified === true,
              path: r.path ?? '',
            },
          });
          await actions.loadCloud();
          await actions.cloudList();
        },

        cloudRemoveAsk: (cloudPendingRemove) => patch({ cloudPendingRemove }),
        cloudRemoveCancel: () => patch({ cloudPendingRemove: null }),
        cloudRemove: async (name) => {
          const r = await run('Удаление копии в облаке…', () => callApi('/cloud/remove', { name }));
          if (r === null) return;
          patch({
            cloudPendingRemove: null,
            cloudError: null,
            cloudResult: { kind: 'remove', ok: true, title: 'Удалена копия в облаке', removed: r.removed ?? [] },
          });
          await actions.cloudList();
        },
      };

      return renderPanel(ui, actions);
    }

    // ──────────────────────────────────────────────────────── 8. 导出

    return {
      /**
       * Hard gate: only `slots`. Adding a service name this kernel does not
       * provide leaves the entry pending and fails the boot audit, which
       * raises the "应用无法使用" recovery dialog.
       */
      inject: ['slots'],
      apply(ctx) {
        ensureStyles();

        // 入口在「设置」里，不在侧边栏。
        //
        // 侧边栏最上面那一格留给高频入口（备份同步不是高频操作，占着它是浪费）；
        // 设置里的分区正好是「低频、需要完整工作区」这类功能的家。
        // 外壳（dsh-client-ui-settings-general）声明 settings.section 为 list 槽位，
        // 左栏按 order 排序，行上只读 id / order / label —— 图标由外壳按 id 内置
        // （未知 id 回退成齿轮），所以这里不用、也没法塞图标。
        ctx.slots.inject('settings.section', () =>
          ctx.slots.register(
            {
              name: 'settings.section',
              id: PANEL_ID,
              // 内核自带：account -10 / general 0 / models 10 / plugins 15 / agent-presets 20。
              // 排在它们后面 —— 低频入口不跟账号、模型、插件抢前面的位置。
              order: 50,
              label: PANEL_LABEL,
            },
            BackupSyncSection,
          ),
        );
      },

      /**
       * Pure helpers exposed for the offline test suite. The Host only reads
       * `inject` and `apply`; extra keys are ignored.
       */
      __internals: {
        PANEL_ID,
        PANEL_LABEL,
        MODULE_ROWS,
        DEFAULT_SELECTED,
        TABS,
        COUNT_ROWS,
        ACTION_META,
        formatBytes,
        formatCount,
        countUnit,
        shortHash,
        joinHint,
        fallbackModules,
        moduleRows,
        effectiveSelection,
        requestOutDir,
        toggleSelection,
        computeSelectionSummary,
        countRows,
        describeCounts,
        verifyDetailLines,
        authHint,
        legacyCopy,
        copyToClipboard,
        emptyResolutions,
        setAllResolutions,
        unresolvedCount,
        effectiveCounts,
        effectiveWriteCount,
        groupActions,
        archiveLabel,
        CLOUD_PICK_PREFIX,
        cloudPickValue,
        cloudPickName,
        cloudOptionLabel,
        stampOf,
        importPickState,
        resolveImportTarget,
        renderImportCloudHint,
        renderImportTab,
        clickGate,
        formatWhen,
        scheduleSummary,
        scheduleReasonText,
        scheduleLastText,
        scheduleScopeText,
        schedulePatch,
        skillTooltip,
        skillMeta,
        skillMissingBadge,
        copyLine,
        fileRowLabel,
        fileSizeText,
        skillFiles,
        renderSkillPanel,
        renderScheduleCard,
        renderCloudCard,
        cloudFormOf,
        cloudStatusText,
        cloudRemoteBadges,
        cloudSaveBody,
        cloudTestOutcome,
        renderSkillDialog,
        renderFileDialog,
        FileList,
        SkillList,
        SCHEDULE_MODES,
        SCHEDULE_HOURS,
        SCHEDULE_KEEP,
        DEFAULT_SCHEDULE_FORM,
        createInitialUiState,
        callApi,
        renderPanel,
        BackupSyncSection,
        ensureStyles,
        syncTheme,
        PANEL_CSS,
      },
    };
  },
});
