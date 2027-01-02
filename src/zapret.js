'use strict';
/* Zapret (Flowseal zapret-discord-youtube 1.10.4) — установка, запуск, списки, служба */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const {
  IS_WIN, exec, downloadWithMirrors, getJson, findProcessByName, killByName, serviceState, sc, decodeConsole,
  paths, ensureDir, findFiles, rmrf, runElevated, psQuote, isAdmin, httpGet, tasklist
} = require('./util');
const config = require('./config');
const log = require('./logger');
const { STRATEGIES, ZAPRET_VERSION, gameFilterModeToFlag } = require('./assets/strategies');

const WINWS = 'winws.exe';          // движок 1.10.x
const WINWS2 = 'winws2.exe';        // движок 2.0.x (Lua)
const WINWS_ALL = [WINWS, WINWS2];  // оба сразу: останавливать и искать надо любые
const versions = require('./zapret-versions');
let releaseCache = null;      // последний найденный релиз { version, url, notes, publishedAt, at }
let activeFakesCache = null;  // кэш SHA-256 активных и доступных .bin файлов

/* Последний стабильный релиз Zapret с GitHub (кэш 10 минут).
   Раньше версия была жёстко зашита (1.10.4) и новые релизы Flowseal не подхватывались. */
async function latestRelease({ force = false } = {}) {
  if (!force && releaseCache && Date.now() - releaseCache.at < 10 * 60 * 1000) return releaseCache;
  const info = await versions.latestStable({ force });
  releaseCache = { ...info, at: Date.now() };
  if (info.notListed) log.warn('ZAPRET', 'GitHub API недоступен — беру закреплённую версию ' + info.version);
  return releaseCache;
}

/* Выбранная пользователем версия Flowseal (channel). null → последняя стабильная. */
function channel() { return config.get().zapret.channel || null; }

/* Все доступные версии для интерфейса */
async function availableVersions({ force = false } = {}) {
  const c = await versions.list({ force });
  const installed = installedVersion();
  return c.list.map(r => ({
    version: r.version,
    prerelease: r.prerelease,
    engine: r.engine,
    engineTitle: versions.engineTitle(r.engine),
    publishedAt: r.publishedAt,
    size: r.size,
    notes: (r.notes || '').slice(0, 4000),
    url: r.page,
    installed: installed === r.version,
    channel: channel() === r.version
  }));
}

/* Сменить версию: запомнить выбор и (если стоит другая) переустановить */
async function setChannel(version, { onProgress } = {}) {
  const v = String(version || '').trim();
  if (!v) throw new Error('Не указана версия');
  config.patch({ zapret: { channel: v } });
  log.info('ZAPRET', 'Выбрана версия Flowseal ' + v);
  if (installedVersion() === v && valid()) return { ok: true, version: v, installed: true };
  const r = await install({ onProgress });
  return { ...r, version: v };
}

/* Версия, объявленная самим архивом (service.bat). Не вызывать здесь installedVersion:
   его fallback проверяет valid(), которая должна определять движок по этой версии. */
function declaredVersion(d = dir()) {
  try {
    const txt = fs.readFileSync(path.join(d, 'service.bat'), 'utf8');
    const m = txt.match(/LOCAL_VERSION=([\d.]+)/);
    return m ? m[1] : null;
  } catch (_) { return null; }
}

/* Имя exe выбирается по версии, выбранной в интерфейсе, если она задана.
   service.bat может остаться старым/частично скопированным после неудачного
   обновления (EBUSY), тогда как выбранная версия и стратегии уже от 2.x. В таком
   случае запускать winws.exe нельзя: сначала valid() потребует winws2.exe и
   установщик перескопирует нужный комплект. При отсутствии явного выбора
   источником остаётся версия из service.bat. */
function engineName(d = dir()) {
  const v = channel() || declaredVersion(d) || ZAPRET_VERSION;
  return versions.engineFor(v);
}

function enginePath(d = dir()) { return path.join(d, 'bin', engineName(d)); }
function usesLua(d = dir()) { return versions.engineUsesLua(engineName(d)); }

const IPSET_URL = 'https://raw.githubusercontent.com/Flowseal/zapret-discord-youtube/refs/heads/main/.service/ipset-service.txt';
const HOSTS_URL = 'https://raw.githubusercontent.com/Flowseal/zapret-discord-youtube/refs/heads/main/.service/hosts';

const LIST_FILES = {
  user: 'list-general-user.txt',
  exclude: 'list-exclude-user.txt',
  ipExclude: 'ipset-exclude-user.txt',
  general: 'list-general.txt',
  google: 'list-google.txt',
  excludeMain: 'list-exclude.txt',
  ipset: 'ipset-all.txt',
  ipsetExclude: 'ipset-exclude.txt'
};

let startedAt = null;      // когда мы запустили winws
let busy = null;           // текущая долгая операция

/* ---------------- пути ---------------- */
function dir() { return config.zapretDir(); }
function valid(d = dir()) {
  // Проверяем именно движок установленной версии. Наличие старого winws.exe
  // не должно маскировать отсутствие winws2.exe в Zapret 2.x.
  const exe = engineName(d);
  if (!fs.existsSync(path.join(d, 'bin', exe))) return false;
  // 2.0.x без Lua-файлов не запустится: --lua-init указывает на lua\*.lua
  if (versions.engineUsesLua(exe)) {
    const lua = path.join(d, 'lua');
    if (!fs.existsSync(lua) || !fs.readdirSync(lua).some(n => /\.lua$/i.test(n))) return false;
  }
  return true;
}
function lists(d = dir()) { return path.join(d, 'lists'); }
function batPath(file) { return path.join(dir(), file); }

function installedVersion(d = dir()) {
  const declared = declaredVersion(d);
  if (declared) return declared;
  return valid(d) ? (channel() || ZAPRET_VERSION) : null;
}

/* ---------------- установка ---------------- */
async function install({ onProgress, version: wantVersion } = {}) {
  // проверка платформы: запускать движок можно только в Windows, но распаковку
  // и раскладку файлов тесты прогоняют и на Linux (YH_ALLOW_INSTALL_ANY_OS=1)
  if (!IS_WIN && !process.env.YH_ALLOW_INSTALL_ANY_OS) throw new Error('Zapret работает только в Windows');
  const target = dir();
  if (wantVersion) config.patch({ zapret: { channel: wantVersion } });
  const rel = await versions.info(wantVersion || channel(), { force: true });
  const version = rel.version || ZAPRET_VERSION;
  const zipPath = path.join(paths().downloads, `zapret-${version}.zip`);
  const tmpDir = path.join(paths().downloads, 'zapret-tmp');

  log.info('ZAPRET', `Скачиваю zapret ${version}…`);
  if (onProgress) onProgress({ stage: 'download', pct: 5, text: 'Загрузка архива с GitHub' });
  const dl = await downloadWithMirrors(rel.url, zipPath, {
    useMirror: config.get().app.useMirror,
    onProgress: (pct, bytes) => onProgress && onProgress({ stage: 'download', pct: 20, text: `Архив получен (${Math.round(bytes / 1024)} КБ)` })
  });
  log.ok('ZAPRET', `Архив загружен: ${Math.round(dl.bytes / 1024)} КБ`);

  if (onProgress) onProgress({ stage: 'extract', pct: 40, text: 'Распаковка архива' });
  rmrf(tmpDir);
  ensureDir(tmpDir);
  try {
    const { unzip } = require('./unzip');
    unzip(zipPath, tmpDir, { onProgress: p => onProgress && onProgress({ stage: 'extract', pct: 40 + Math.round(p * 25), text: 'Распаковка архива' }) });
  } catch (e) {
    log.warn('ZAPRET', 'Встроенный распаковщик: ' + e.message + ' — пробую PowerShell');
    rmrf(tmpDir);
    ensureDir(tmpDir);
    const ex = await exec('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-Command',
      `$ProgressPreference='SilentlyContinue'; Expand-Archive -LiteralPath ${psQuote(zipPath)} -DestinationPath ${psQuote(tmpDir)} -Force`], { timeout: 300000 });
    if (!ex.ok) throw new Error('Не удалось распаковать архив: ' + (e.stderr || ex.stdout).slice(0, 300));
  }

  // Архив содержит одну вложенную папку — поднимаем её содержимое
  let root = tmpDir;
  const inner = fs.readdirSync(tmpDir).map(n => path.join(tmpDir, n)).filter(p => {
    try { return fs.statSync(p).isDirectory(); } catch (_) { return false; }
  });
  if (inner.length === 1 && fs.existsSync(path.join(inner[0], 'bin'))) root = inner[0];

  if (onProgress) onProgress({ stage: 'extract', pct: 70, text: 'Копирование файлов' });
  stopQuiet();
  await new Promise(r => setTimeout(r, 600));

  /* Транзакция установки: проверка архива → staging-копия → проверка →
     атомарная замена → очистка rollback. Старую папку не удаляем до проверки новой. */
  const prev = installedVersion(target);
  const stage = target + '.staging';
  const rollback = target + '.rollback';
  const tx = { stage: 'checking' };
  const transition = next => {
    const allowed = { checking: ['copying'], copying: ['verifying'], verifying: ['replacing'], replacing: ['committed', 'rolled-back'] };
    if (!allowed[tx.stage] || !allowed[tx.stage].includes(next)) throw new Error(`Недопустимый переход установки: ${tx.stage} → ${next}`);
    tx.stage = next;
    log.info('ZAPRET', `Установка ${version}: ${next}`);
  };
  const expectedEngine = versions.engineFor(version);
  const verifyTree = p => {
    const expectedExe = path.join(p, 'bin', expectedEngine);
    const luaOk = !versions.engineUsesLua(expectedEngine) ||
      (fs.existsSync(path.join(p, 'lua')) && fs.readdirSync(path.join(p, 'lua')).some(n => /\.lua$/i.test(n)));
    if (!fs.existsSync(expectedExe) || !luaOk) {
      throw new Error(`Zapret ${version} неполный: нужен bin\\${expectedEngine}${versions.engineUsesLua(expectedEngine) ? ' и lua\\*.lua' : ''}.`);
    }
  };
  let saved = fs.existsSync(target) ? saveUserLists(target) : null;
  try {
    transition('copying');
    rmrf(stage);
    ensureDir(stage);
    copyDir(root, stage);
    if (saved) restoreUserLists(stage, saved);
    transition('verifying');
    verifyTree(stage);
    if (!valid(stage)) throw new Error(`Проверка staged-копии не прошла (${expectedEngine}).`);
    ensureUserLists(stage);

    transition('replacing');
    try {
      commitStagedInstall(target, stage, p => {
        verifyTree(p);
        if (!valid(p)) throw new Error(`Проверка после замены не прошла (${expectedEngine}).`);
      });
      transition('committed');
    } catch (replaceError) {
      transition('rolled-back');
      throw new Error(`Обновление откатано, старая версия сохранена: ${replaceError.message}`);
    }
  } catch (e) {
    rmrf(stage);
    if (tx.stage === 'replacing' && fs.existsSync(rollback) && !fs.existsSync(target)) {
      try { fs.renameSync(rollback, target); transition('rolled-back'); } catch (_) {}
    }
    throw e;
  }
  if (prev && prev !== version) log.info('ZAPRET', `Версия заменена: ${prev} → ${version}; пользовательские списки сохранены`);
  ensureUserLists(target);
  /* zapret умеет сам себя обновлять (service.bat check_updates): файл-флаг заставляет
     его качать latest и затирать выбранную пользователем версию. Гасим принудительно. */
  disableSelfUpdate(target);
  applyGameFilterFile(target);
  applyIpsetMode(target, config.get().zapret.ipsetMode, { silent: true });
  /* Набор .bat у 1.10.x и 2.0.x разный: если сохранённая стратегия исчезла —
     переключаемся на общую, иначе winws не запустится после смены версии. */
  const strat = config.get().zapret.strategy;
  if (!fs.existsSync(path.join(target, strat))) {
    const fallback = fs.existsSync(path.join(target, 'general.bat')) ? 'general.bat' : (listStrategies(target)[0] || strat);
    config.patch({ zapret: { strategy: fallback } });
    log.warn('ZAPRET', `Стратегии ${strat} нет в ${version} — выбрана ${fallback}`);
  }
  if (onProgress) onProgress({ stage: 'done', pct: 100, text: `Zapret ${version} установлен` });
  log.ok('ZAPRET', `Zapret ${version} установлен в ${target}`);
  try { syncUserLists(); } catch (e) { log.warn('ZAPRET', 'списки: ' + e.message); }
  try {
    if (onProgress) onProgress({ stage: 'lists', pct: 96, text: 'Загрузка списков доменов и IPset' });
    const filled = await fillLists({ d: target });
    if (filled.length) log.ok('ZAPRET', 'Списки догружены: ' + filled.join(', '));
  } catch (e) { log.warn('ZAPRET', 'догрузка списков: ' + e.message); }
  invalidateHeavy();
  return { ok: true, dir: target, version };
}

/* Пользовательские списки и IPset переживают смену версии */
const USER_LIST_FILES = ['list-general-user.txt', 'list-exclude-user.txt', 'ipset-exclude-user.txt', 'ipset-all.txt.backup'];
function saveUserLists(d = dir()) {
  const L = lists(d);
  const out = {};
  for (const f of USER_LIST_FILES) {
    const p = path.join(L, f);
    try { if (fs.existsSync(p)) out[f] = fs.readFileSync(p, 'utf8'); } catch (_) {}
  }
  return out;
}
function restoreUserLists(d = dir(), saved = {}) {
  const L = lists(d);
  ensureDir(L);
  for (const [f, body] of Object.entries(saved)) {
    const p = path.join(L, f);
    try {
      // не затираем непустые «свои» файлы, которые пришли в архиве
      if (!fs.existsSync(p) || fs.statSync(p).size === 0 || /-user\.txt$/i.test(f)) fs.writeFileSync(p, body, 'utf8');
    } catch (e) { log.warn('ZAPRET', `список ${f}: ${e.message}`); }
  }
}

function copyDir(src, dest) {
  ensureDir(dest);
  for (const it of fs.readdirSync(src, { withFileTypes: true })) {
    if (!it) continue;
    const s = path.join(src, it.name);
    const d = path.join(dest, it.name);
    if (it.isDirectory()) copyDir(s, d);
    else fs.copyFileSync(s, d);
  }
}

/* Commit staged directory; if promotion or post-check fails, restore previous tree. */
function commitStagedInstall(target, stage, verify) {
  const rollback = target + '.rollback';
  if (fs.existsSync(rollback)) rmrf(rollback);
  const hadTarget = fs.existsSync(target);
  if (hadTarget) fs.renameSync(target, rollback);
  try {
    fs.renameSync(stage, target);
    verify(target);
    if (fs.existsSync(rollback)) rmrf(rollback);
    return { ok: true };
  } catch (e) {
    if (fs.existsSync(target)) rmrf(target);
    if (hadTarget && fs.existsSync(rollback)) fs.renameSync(rollback, target);
    throw e;
  }
}

/* Выключаем «Auto-Update Check» самого zapret (иначе выбранная версия затирается) */
function disableSelfUpdate(d = dir()) {
  const f = path.join(d, 'utils', 'check_updates.enabled');
  try {
    if (fs.existsSync(f)) { fs.rmSync(f, { force: true }); log.info('ZAPRET', 'Автообновление самого zapret отключено (версией управляет Yume Haze)'); }
  } catch (_) {}
}

/* Все .txt из lists/, на которые ссылается хотя бы один .bat стратегии */
let listRefsCache = null;
function referencedLists(d = dir()) {
  if (listRefsCache && listRefsCache.dir === d) return listRefsCache.names;
  const names = new Set();
  let files = [];
  try {
    files = fs.readdirSync(d).filter(n => /\.bat$/i.test(n) && !/^service\.bat$/i.test(n));
  } catch (_) { return [...Object.keys(FALLBACK_LISTS)]; }
  for (const f of files) {
    let txt = '';
    try { txt = fs.readFileSync(path.join(d, f), 'utf8'); } catch (_) { continue; }
    for (const m of txt.matchAll(/(?:^|[\\\s"=])(lists[\\/][^"\s^]+\.txt)/gi)) {
      names.add(m[1].split(/[\\/]/).pop());
    }
  }
  if (!names.size) for (const n of Object.keys(FALLBACK_LISTS)) names.add(n);
  listRefsCache = { dir: d, names: [...names] };
  return listRefsCache.names;
}
function invalidateListRefs() { listRefsCache = null; }

/* Пустые шаблоны: winws.exe падает с «cannot access ipset file», если файла нет,
   поэтому каждый отсутствующий список создаём с валидной записью. */
const FALLBACK_LISTS = {
  'list-general-user.txt': '# Свои сайты — по одному домену на строку\n',
  'list-exclude-user.txt': '# Исключения — обход к этим доменам не применяется\n',
  'ipset-exclude-user.txt': '203.0.113.113/32\n',
  'ipset-exclude.txt': '# IP, которые исключены из обхода\n203.0.113.113/32\n',
  'ipset-all.txt': '',
  'list-general.txt': '',
  'list-exclude.txt': '',
  'list-google.txt': ''
};

/* Догружаем официальные списки Flowseal вместо пустых шаблонов.
   В архиве Zapret list-google.txt и ipset-all.txt почти пустые (заглушка
   203.0.113.113/32), а стратегии на них ссылаются — без этого обход работает
   только по list-general. Раньше приложение создавало пустышки и на этом
   останавливалось. */
const LISTS_RAW = 'https://raw.githubusercontent.com/Flowseal/zapret-discord-youtube/main/lists/';
const LISTS_FETCH = {
  'list-google.txt': { min: 50, url: LISTS_RAW + 'list-google.txt' },
  /* В репозитории lists\ipset-all.txt — заглушка в 17 байт; настоящий список
     сервис берёт из .service\ipset-service.txt (543 КБ). */
  'ipset-all.txt': { min: 1000, backup: true, url: IPSET_URL }
};

function listNeedsFill(name, d = dir()) {
  const f = path.join(lists(d), name);
  let st;
  try { st = fs.statSync(f); } catch (_) { const min = (LISTS_FETCH[name] || {}).min || 1; return true; }
  const min = (LISTS_FETCH[name] || {}).min || 1;
  return st.size < min;
}

async function fillLists({ d = dir(), force = false } = {}) {
  const filled = [];
  for (const [name, opt] of Object.entries(LISTS_FETCH)) {
    if (!force && !listNeedsFill(name, d)) continue;
    try {
      const buf = await httpGet(opt.url || (LISTS_RAW + name), { timeout: 60000 });
      const text = buf.toString('utf8');
      if (text.length < (opt.min || 1)) throw new Error('получено мало данных');
      const f = path.join(lists(d), name);
      ensureDir(path.dirname(f));
      if (fs.existsSync(f) && fs.statSync(f).size > text.length) continue; // не ухудшаем
      fs.writeFileSync(f, text, 'utf8');
      if (opt.backup) { try { fs.copyFileSync(f, f + '.backup'); } catch (_) {} }
      filled.push(name);
      log.info('ZAPRET', `Список ${name} получен с GitHub (${text.split(/\r?\n/).filter(l => l.trim() && !l.startsWith('#')).length} записей)`);
    } catch (e) {
      log.warn('ZAPRET', `Список ${name} не скачался: ${e.message} — остаётся локальная копия`);
    }
  }
  return filled;
}

/* Разложены ли файлы, без которых winws.exe гарантированно упадёт */
function listsOk(d = dir()) {
  const L = lists(d);
  for (const n of referencedLists(d)) {
    let st;
    try { st = fs.statSync(path.join(L, n)); } catch (_) { return false; }
    if (!st.isFile()) return false;
  }
  return true;
}

function ensureUserLists(d = dir()) {
  invalidateListRefs();
  const L = lists(d);
  ensureDir(L);
  const seeds = {
    'list-general-user.txt': FALLBACK_LISTS['list-general-user.txt'],
    'list-exclude-user.txt': FALLBACK_LISTS['list-exclude-user.txt'],
    'ipset-exclude-user.txt': FALLBACK_LISTS['ipset-exclude-user.txt']
  };
  // обязательные файлы: из архива + всё, на что ссылаются стратегии этой версии
  const required = {
    'ipset-exclude.txt': FALLBACK_LISTS['ipset-exclude.txt'],
    'ipset-all.txt': '',
    'list-general.txt': '',
    'list-exclude.txt': '',
    'list-google.txt': ''
  };
  const missingRefs = [];
  for (const name of referencedLists(d)) if (!(name in required) && !(name in seeds)) missingRefs.push(name);
  for (const name of missingRefs) required[name] = /^ipset/i.test(name) ? '203.0.113.113/32\n' : '';
  for (const [name, body] of Object.entries({ ...required, ...seeds })) {
    const f = path.join(L, name);
    if (!fs.existsSync(f)) {
      fs.writeFileSync(f, body, 'utf8');
      log.warn('ZAPRET', `Не хватало списка ${name} — создан пустой шаблон`);
    }
  }
  const missing = Object.keys(required).filter(n => {
    try { return fs.statSync(path.join(L, n)).size === 0; } catch (_) { return true; }
  });
  if (missing.length) log.warn('ZAPRET', 'Пустые списки доменов: ' + missing.join(', ') + ' — обход будет работать по IPset');
  return { dir: L, missing, repaired: missingRefs };
}

/* Лечение без переустановки: дописать недостающие списки и, если winws уже падал,
   перезапустить стратегию. Вызывается при старте приложения, при запуске и из интерфейса. */
async function repair({ restart: doRestart = false, dir: useDir = null } = {}) {
  const d = useDir || dir();
  if (!fs.existsSync(d)) return { ok: false, error: 'Zapret не установлен' };
  const before = listsOk(d);
  const r = ensureUserLists(d);
  let filled = [];
  try { filled = await fillLists({ d }); } catch (e) { log.warn('ZAPRET', 'догрузка списков: ' + e.message); }
  const after = listsOk(d);
  if (!before && after) log.ok('ZAPRET', 'Отсутствующие списки восстановлены — winws.exe снова может запуститься');
  let restarted = false;
  if (doRestart && after) {
    const running = (await winwsPids()).length > 0;
    if (running) { await restart(); restarted = true; }
  }
  return { ok: after, repaired: r.repaired, filled, listsDir: r.dir, missing: r.missing, restarted, before, after };
}


/* ---------------- игра ---------------- */
function applyGameFilterFile(d = dir(), gf = config.get().zapret.gameFilter) {
  const file = path.join(d, 'utils', 'game_filter.enabled');
  const tmp = file + '.tmp';
  const mode = gf.mode || 'off';
  try {
    ensureDir(path.dirname(file));
    if (mode === 'off') { if (fs.existsSync(file)) fs.unlinkSync(file); return true; }
    const body = `mode=${gameFilterModeToFlag(mode)}\r\ntcp=${gf.tcp || '1024-65535'}\r\nudp=${gf.udp || '1024-65535'}\r\n`;
    fs.writeFileSync(tmp, body, 'utf8');
    fs.renameSync(tmp, file);
    return true;
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }); } catch (_) {}
    log.error('ZAPRET', `Не удалось записать game_filter.enabled: ${e.message}`);
    throw e;
  }
}

function readGameFilter(d = dir()) {
  const file = path.join(d, 'utils', 'game_filter.enabled');
  const out = { mode: 'off', tcp: '1024-65535', udp: '1024-65535' };
  try {
    if (!fs.existsSync(file)) return out;
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      const [k, v] = line.split('=');
      if (!k) continue;
      const key = k.trim().toLowerCase();
      if (key === 'mode' || key === 'all') out.mode = (v || 'all').trim() || 'all';
      if (key === 'tcp' && v) out.tcp = v.trim();
      if (key === 'udp' && v) out.udp = v.trim();
    }
  } catch (_) {}
  return out;
}

function validateRanges(tcp, udp) {
  const okItem = item => {
    const m = /^([1-9]\d{0,4})(?:-([1-9]\d{0,4}))?$/.exec(item);
    if (!m) return false;
    const a = Number(m[1]);
    const b = m[2] ? Number(m[2]) : a;
    return a >= 1 && b <= 65535 && a <= b;
  };
  const check = v => {
    const s = String(v == null ? '' : v).replace(/\s/g, '');
    if (!s) return false;
    return s.split(',').every(okItem);
  };
  return { tcp: check(tcp), udp: check(udp) };
}

/* ---------------- ipset ---------------- */
function ipsetState(d = dir()) {
  const file = path.join(lists(d), 'ipset-all.txt');
  const backup = file + '.backup';
  let lines = 0, raw = '';
  try { raw = fs.readFileSync(file, 'utf8'); } catch (_) {}
  lines = raw.split(/\r?\n/).filter(l => l.trim() && !l.trim().startsWith('#')).length;
  // Режим — настройка пользователя, а не вывод из размера файла: пустой/битый
  // список иначе сбрасывал бы выбранное значение в интерфейсе при каждом опросе.
  let mode = config.get().zapret.ipsetMode;
  if (!['loaded', 'any', 'none'].includes(mode)) mode = 'loaded';
  let updated = null;
  try { updated = fs.statSync(file).mtime.toISOString(); } catch (_) {}
  return { mode, lines, updated, hasBackup: fs.existsSync(backup) };
}

function applyIpsetMode(d = dir(), mode = 'loaded', { silent = false } = {}) {
  const file = path.join(lists(d), 'ipset-all.txt');
  const backup = file + '.backup';
  const tmp = file + '.tmp';
  try {
    if (!['loaded', 'any', 'none'].includes(mode)) throw new Error('Неверный режим IPset');
    ensureDir(path.dirname(file));
    const current = fs.existsSync(file) ? fs.readFileSync(file) : Buffer.alloc(0);
    const currentLines = current.toString('utf8').split(/\r?\n/).filter(l => l.trim() && !l.trim().startsWith('#')).length;
    if (mode !== 'loaded' && currentLines > 1) fs.copyFileSync(file, backup);
    let content;
    if (mode === 'none') content = '203.0.113.113/32\n';
    else if (mode === 'any') content = '';
    else {
      if (fs.existsSync(backup)) content = fs.readFileSync(backup);
      else if (currentLines > 1) content = current;
      else throw new Error('Резервный список IPset отсутствует. Сначала нажмите «Обновить список».');
    }
    fs.writeFileSync(tmp, content);
    fs.renameSync(tmp, file);
    if (!silent) log.info('ZAPRET', `Режим IPset: ${mode}`);
    invalidateHeavy();
    return true;
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }); } catch (_) {}
    log.error('ZAPRET', `IPset: ${e.message}`);
    if (!silent) throw e;
    return false;
  }
}

async function updateIpset() {
  const file = path.join(lists(dir()), 'ipset-all.txt');
  log.info('ZAPRET', 'Обновляю список IPset…');
  const buf = await httpGet(IPSetUrl(), { timeout: 60000 });
  const text = buf.toString('utf8');
  if (text.length < 1000) throw new Error('Список выглядит неполным');
  ensureDir(path.dirname(file));
  const tmp = file + '.download';
  fs.writeFileSync(tmp, text, 'utf8');
  // Запасной список обновляем до переключения основного файла.
  fs.copyFileSync(tmp, file + '.backup');
  fs.renameSync(tmp, file);
  // Обновление не должно менять выбранный режим IPset.
  applyIpsetMode(dir(), config.get().zapret.ipsetMode);
  invalidateHeavy();
  const st = ipsetState();
  log.ok('ZAPRET', `IPset обновлён: ${st.lines} записей`);
  const running = (await winwsPids()).length > 0;
  if (running) await restart();
  return { ...st, ok: true, restarted: running };
}
function IPSetUrl() { return IPSET_URL; }

async function updateHosts({ apply = false } = {}) {
  log.info('ZAPRET', 'Проверяю hosts-файл zapret…');
  const buf = await httpGet(HOSTS_URL, { timeout: 30000 });
  const content = buf.toString('utf8');
  const tmp = path.join(paths().downloads, 'hosts-zapret.txt');
  ensureDir(path.dirname(tmp));
  fs.writeFileSync(tmp, content, 'utf8');
  const hostsFile = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'drivers', 'etc', 'hosts');
  let current = '';
  try { current = fs.readFileSync(hostsFile, 'utf8'); } catch (_) {}
  const lines = content.split(/\r?\n/).filter(Boolean);
  const first = lines[0] || '', last = lines[lines.length - 1] || '';
  const upToDate = current.includes(first) && current.includes(last);

  if (!upToDate && apply) {
    const nl = '`r`n';
    const ps = '$src=' + psQuote(tmp) + '; $dst=' + psQuote(hostsFile) +
      '; Copy-Item -LiteralPath $dst -Destination "$dst.bak" -Force -ErrorAction SilentlyContinue;' +
      ' $c=Get-Content -LiteralPath $src -Raw; Add-Content -LiteralPath $dst -Value ("' + nl + '" + $c) -Encoding UTF8';
    const r = await runElevated('powershell', `-NoProfile -ExecutionPolicy Bypass -Command "${ps.replace(/"/g, '\\"')}"`);
    log.info('ZAPRET', 'Запрошены права администратора для записи hosts');
    return { ok: r.ok, upToDate: false, applied: r.ok, file: tmp, hostsFile };
  }
  if (upToDate) log.ok('ZAPRET', 'hosts в порядке');
  else log.warn('ZAPRET', 'hosts требует обновления');
  return { ok: true, upToDate, applied: false, file: tmp, hostsFile, preview: content.slice(0, 4000) };
}

/* ---------------- списки ---------------- */
function readList(kind) {
  const name = LIST_FILES[kind] || LIST_FILES.user;
  const p = path.join(lists(dir()), name);
  try { return fs.readFileSync(p, 'utf8'); } catch (_) { return ''; }
}

function writeList(kind, text) {
  const name = LIST_FILES[kind] || LIST_FILES.user;
  const p = path.join(lists(dir()), name);
  ensureDir(path.dirname(p));
  fs.writeFileSync(p, String(text || '').replace(/\r?\n/g, '\r\n'), 'utf8');
  const cfg = config.get();
  if (kind in cfg.zapret.lists) { cfg.zapret.lists[kind] = text; config.save(); }
  log.info('ZAPRET', `Список ${name} сохранён (${String(text || '').split(/\r?\n/).filter(l => l.trim() && !l.trim().startsWith('#')).length} записей)`);
  return { ok: true, name };
}

/* переносит сохранённые в настройках списки в файлы (после установки) */
function syncUserLists() {
  const L = config.get().zapret.lists || {};
  for (const kind of ['user', 'exclude', 'ipExclude']) {
    const text = L[kind];
    if (!text || text.trim().startsWith('#') && text.trim().split(/\r?\n/).length <= 1) continue;
    try { writeList(kind, text); } catch (_) {}
  }
}

function listInfo() {
  const out = {};
  for (const kind of Object.keys(LIST_FILES)) {
    const raw = readList(kind);
    out[kind] = {
      entries: raw.split(/\r?\n/).filter(l => l.trim() && !l.trim().startsWith('#')).length,
      bytes: Buffer.byteLength(raw || '')
    };
  }
  return out;
}

/* Стратегии, реально лежащие в папке (набор отличается у 1.10.x и 2.0.x) */
function listStrategies(d = dir()) {
  try {
    return fs.readdirSync(d).filter(n => /\.bat$/i.test(n) && !/^service\.bat$/i.test(n))
      .sort((a, b) => {
        const ai = /\(/.test(a) ? 1 : 0, bi = /\(/.test(b) ? 1 : 0;
        return ai - bi || a.localeCompare(b, 'en', { numeric: true });
      });
  } catch (_) { return []; }
}

/* Метаданные стратегий для интерфейса: описание из макета + реальный файл */
function statusStrategies() {
  const have = new Set(listStrategies());
  const known = STRATEGIES.filter(s => have.has(s.file));
  const extra = [...have].filter(f => !STRATEGIES.some(s => s.file === f))
    .map(file => ({ file, name: file.replace(/\.bat$/i, ''), group: 'Flowseal', note: 'Стратегия из установленной версии Zapret.', feats: [] }));
  return [...known, ...extra];
}

/* ---------------- процессы ---------------- */
async function winwsPids() {
  const all = [];
  for (const exe of WINWS_ALL) {
    try { all.push(...(await findProcessByName(exe)).map(x => x.pid)); } catch (_) {}
  }
  return all;
}

function stopQuiet() {
  if (!IS_WIN) return;
  for (const exe of WINWS_ALL) {
    try { spawn('taskkill', ['/F', '/IM', exe], { windowsHide: true, detached: true }).on('error', () => {}).unref(); } catch (_) {}
  }
}


/* ---------- запуск winws.exe напрямую (видим причину падения) ---------- */
let lastRun = null;   // { code, output, at, strategy }

const ERR_MAP = [
  [/cannot access ipset file|cannot access hostlist file|failed to register ipset|failed to register hostlist/i,
    'Не хватило файла списка в папке zapret\\lists — winws.exe из-за этого не стартует. Нажмите «Починить списки» на вкладке «Драйвер» (или переустановите Zapret в «Обновлениях»).'],
  [/windivert.*(не найден|not found|failed to open|error opening)/i, 'WinDivert не загрузился: драйвер недоступен или занят другой программой.'],
  [/access is denied|отказано в доступе|requires? administrat/i, 'Отказано в доступе — нужны права администратора.'],
  [/the system cannot find the file/i, 'Не найден файл из командной строки стратегии (bin\*.bin) — переустановите Zapret.'],
  [/number of filters/i, 'Слишком много фильтров: другая копия Zapret уже работает.'],
  [/already running|уже запущен/i, 'winws.exe уже запущен.'],
  [/wrong parameter|unknown option|invalid argument|неверный параметр/i, 'Стратегия содержит недопустимый параметр для этой версии winws.exe.'],
  [/desync function .* does not exist|lua-desync.*does not exist|function .* does not exist/i, 'Стратегия ссылается на Lua-функцию, которой нет в установленных скриптах Zapret. Переустановите Zapret и выберите стратегию, соответствующую версии движка.'],
  [/error opening filter|filter.*error/i, 'Не удалось установить фильтр WinDivert (конфликт с другим обходом).'],
  [/0x[0-9a-f]{8}/i, 'winws.exe вернул системную ошибку.']
];

/* Расшифровка кодов выхода winws.exe (их же использует драйвер-подсказка) */
const EXIT_CODES = {
  123: 'Ошибка 123 — в системе осталась служба WinDivert с неверным путём. Нажмите «Убрать службу и перезапустить»: служба будет удалена, драйвер загрузит сам winws.exe.',
  1275: 'Драйвер заблокирован политикой Windows (1275): блокировка уязвимых драйверов. Удалите службу WinDivert и запустите стратегию заново.',
  577: 'Цифровая подпись драйвера не принята системой (577). Обновите Windows или переустановите Zapret.',
  2: 'Файл драйвера или .bin не найден (ошибка 2) — переустановите Zapret.',
  5: 'Отказано в доступе (5) — запустите программу от имени администратора.',
  87: 'winws завершился с кодом 87 (неверный параметр). Чаще всего это несовместимость стратегии и движка: стратегия использует --lua-desync для функции, которой нет в установленных Lua-скриптах. Переустановите Zapret и выберите стратегию, соответствующую версии.',
  3221225477: 'winws аварийно завершился (нарушение доступа) — чаще всего кривой драйвер или несовместимая стратегия.'
};

function explainExit(code) {
  return EXIT_CODES[Number(code)] || null;
}

function explainOutput(text) {
  const t = String(text || '');
  for (const [re, msg] of ERR_MAP) if (re.test(t)) return msg;
  return null;
}

function driverMissingHint(state) {
  if (state === 'not-installed') return 'Службы драйвера WinDivert нет. Это нормально: драйвер загружает сам winws.exe из папки Zapret. Проверьте файлы Zapret в «Обновлениях» и списки (кнопка «Починить списки»).';
  if (state === 'STOPPED') return 'В системе осталась служба WinDivert, которая не запускается — нажмите «Убрать службу и перезапустить» на вкладке «Драйвер».';
  return null;
}

/* Запускает winws.exe с аргументами из стратегии и ждёт появления процесса.
   Возвращает { ok, pids, code, output, hint } */
async function spawnWinws(file, { wait = 9000 } = {}) {
  const args = parseBatArgs(file, dir());
  const exe = enginePath();
  const argv = Array.isArray(args) ? args : tokenizeArgs(args);
  log.tech('ZAPRET', `команда: "${exe}" ${argv.join(' ')}`);
  if (!fs.existsSync(exe)) {
    const msg = `Файл ${exe} не найден — компоненты Zapret распакованы не полностью. Переустановите Zapret в разделе «Обновления».`;
    log.error('ZAPRET', msg);
    lastRun = { code: null, output: msg, strategy: file, pids: [], at: Date.now() };
    return { ok: false, pids: [], code: null, output: msg };
  }
  log.tech('ZAPRET', `аргументов: ${argv.length}, первый: ${argv[0]}`);
  if (!argv.length || !argv[0].startsWith('--') || argv.some(a => a.includes('"'))) {
    const msg = 'Аргументы стратегии разобраны неправильно (первый: ' + JSON.stringify(argv[0]) + ')';
    log.error('ZAPRET', msg);
    lastRun = { code: null, output: msg, strategy: file, pids: [], at: Date.now() };
    return { ok: false, pids: [], code: null, output: msg };
  }
  const child = spawn(exe, argv, {
    // general.bat выполняет winws из bin\\; Lua-блобы и Active Fakes
    // разрешаются относительно этого каталога.
    cwd: path.dirname(exe), windowsHide: true, detached: true,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let out = '';
  const onData = d => { out += String(d); if (out.length > 8000) out = out.slice(-8000); };
  child.stdout && child.stdout.on('data', onData);
  child.stderr && child.stderr.on('data', onData);
  let exitCode = null;
  child.on('exit', c => { exitCode = c; });
  child.on('error', e => { out += '\nspawn error: ' + e.message; });
  child.unref();

  const deadline = Date.now() + wait;
  let pids = [];
  while (Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 350));
    pids = await winwsPids();
    if (pids.length) break;
    if (exitCode !== null) break;   // процесс уже упал — ждать нечего
  }
  if (out.trim()) log.tech('ZAPRET', `вывод ${engineName()}: ` + out.trim().slice(0, 1500));
  if (!pids.length && exitCode !== null) log.tech('ZAPRET', `${engineName()} завершился с кодом ${exitCode}`);

  lastRun = { code: exitCode, output: out.trim(), strategy: file, pids, at: Date.now() };
  return { ok: pids.length > 0, pids, code: exitCode, output: out.trim() };
}

/* ---------- режим без драйвера: служба через service.bat (как оригинальный Zapret) ---------- */
/* winws.exe требует драйвер WinDivert, и если Windows его блокирует (ошибка 123/1275/577),
   остаётся единственный поддерживаемый обходной путь — установить сам Zapret как службу
   через его же service.bat, который сам управляет драйвером. */

function driverBlockedReason(info) {
  if (!info) return null;
  const s = String(info.service || '');
  if (s === 'not-installed') return 'Служба драйвера WinDivert не создана.';
  if (s === 'STOPPED') return 'Служба WinDivert установлена, но не запускается — Windows может блокировать драйвер.';
  return null;
}

/* Режим «без ручного драйвера»: Zapret ставится штатной службой Windows.
   Служба запускает winws.exe от SYSTEM, и тот сам создаёт/загружает драйвер WinDivert —
   ровно так же, как это делает оригинальный Zapret через service.bat install.
   Мы не вызываем service.bat (он открывает консольные окна и требует ввода),
   а повторяем его действия: sc create с путём к winws.exe и полной строкой аргументов. */
async function startAsService(file) {
  if (!IS_WIN) return { ok: false, error: 'Только для Windows' };
  if (!(await isAdmin())) {
    const e = new Error('Для установки службы нужны права администратора');
    e.code = 'ELEVATION_REQUIRED';
    throw e;
  }
  const d = dir();
  const bat = file || config.get().zapret.strategy || 'general.bat';
  if (!fs.existsSync(batPath(bat))) return { ok: false, error: `Стратегия ${bat} не найдена` };
  const bin = enginePath(d);
  if (!fs.existsSync(bin)) return { ok: false, error: `${engineName(d)} не найден — переустановите Zapret` };

  const parsedArgs = [].concat(parseBatArgs(bat, d));
  const args = serviceCommandLine(bin, (usesLua(d) ? ['--chdir'] : []).concat(parsedArgs));
  log.info('ZAPRET', `Режим службы Windows: создаю службу zapret (стратегия ${bat})`);

  for (const exe of WINWS_ALL) await killByName(exe).catch(() => {});
  await sc(['stop', 'zapret'], 25000);
  await sc(['delete', 'zapret'], 20000);
  await new Promise(r => setTimeout(r, 700));

  const create = await exec('sc.exe', ['create', 'zapret', 'binPath=', args, 'DisplayName=', 'zapret', 'start=', 'auto'], { timeout: 30000 });
  const createOut = String(create.stdout || '') + String(create.stderr || '');
  if (!create.ok && !/уже существует|already exists/i.test(createOut)) {
    log.error('ZAPRET', 'sc create zapret: ' + createOut.slice(0, 300));
    return { ok: false, code: 'SERVICE_FAILED', error: 'Не удалось создать службу: ' + createOut.trim().slice(0, 300) };
  }
  await exec('sc.exe', ['description', 'zapret', 'Zapret DPI bypass software'], { timeout: 15000 });

  const st = await sc(['start', 'zapret'], 45000);
  const stOut = String(st.stdout || '') + String(st.stderr || '');
  const state = await serviceState('zapret');
  if (state !== 'RUNNING') {
    const code = (stOut.match(/(\d{2,4})/) || [])[1];
    const hint = code ? driverErrorHint(code) : explainOutput(stOut);
    log.error('ZAPRET', `Служба zapret не запустилась (${state}): ${stOut.trim().slice(0, 200)}`);
    return {
      ok: false,
      code: 'SERVICE_FAILED',
      state,
      error: hint || `Служба zapret не запустилась (${state}). ${stOut.trim().slice(0, 200)}`
    };
  }

  startedAt = Date.now();
  config.patch({ zapret: { serviceStrategy: bat } });
  log.ok('ZAPRET', `Zapret работает как служба Windows (стратегия ${bat}) — драйвер загружен самой службой`);
  return { ok: true, asService: true, state };
}

function escapeRe(str) { return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

/* Кэш «тяжёлых» полей статуса: ipset, размеры списков, версия exe.
   Считается не чаще раза в 60 с (или принудительно). */
let heavyCache = null;
function heavyStats(d = dir(), { force = false } = {}) {
  if (!force && heavyCache && Date.now() - heavyCache.at < 60 * 1000) return heavyCache;
  let ipset = null, lists = null, exeVer = null;
  try { ipset = ipsetState(d); } catch (_) {}
  try { lists = listInfo(); } catch (_) {}
  if (force || !heavyCache) { try { exeVer = exeVersion(); } catch (_) {} }
  else exeVer = heavyCache.exeVersion;
  heavyCache = { at: Date.now(), ipset, lists, exeVersion: exeVer };
  return heavyCache;
}
function invalidateHeavy() { heavyCache = null; activeFakesCache = null; }

/* Версия самого движка (winws.exe / winws2.exe) — разбором PE-ресурса, без PowerShell.
   Раньше здесь стоял execFileSync с PowerShell: синхронный вызов до 8 секунд прямо в
   главном процессе — это и было «Не отвечает» (в 2.3.0 починили только для драйвера,
   для движка осталось). */
function exeVersion() {
  const exe = enginePath();
  if (!fs.existsSync(exe)) return null;
  return fileVersion(exe);
}

/* Информация о службе драйвера: состояние и путь, откуда Windows её грузит. */
async function driverServiceInfo() {
  const state = await serviceState('WinDivert');
  let imagePath = '';
  if (state !== 'not-installed') {
    try {
      const r = await exec('reg', ['query', 'HKLM\\SYSTEM\\CurrentControlSet\\Services\\WinDivert', '/v', 'ImagePath'], { timeout: 8000 });
      const m = (r.stdout || '').match(/ImagePath\s+REG_\w+\s+(.+)/i);
      if (m) imagePath = m[1].trim();
    } catch (_) {}
  }
  return { state, imagePath };
}

/* Кривая (чужая) служба WinDivert — главная причина ошибки 123 и «неправильного
   синтаксиса имени файла»: Windows пытается грузить .sys по неверному пути.
   Правильное поведение: убрать службу и дать winws.exe поднять драйвер самому. */
async function removeConflictingDriver({ quiet = false } = {}) {
  if (!IS_WIN) return { ok: false, error: 'только Windows' };
  const info = await driverServiceInfo();
  const removed = [];
  if (info.state !== 'not-installed') {
    await sc(['stop', 'WinDivert'], 20000);
    await new Promise(r => setTimeout(r, 600));
    await sc(['delete', 'WinDivert'], 20000);
    removed.push('WinDivert');
  }
  await sc(['stop', 'WinDivert14'], 15000);
  await sc(['delete', 'WinDivert14'], 15000);
  await new Promise(r => setTimeout(r, 600));
  const after = await serviceState('WinDivert');
  if (!quiet) {
    if (after === 'not-installed') log.ok('ZAPRET', 'Служба WinDivert удалена — драйвер загрузит сам winws.exe');
    else log.warn('ZAPRET', `Служба WinDivert всё ещё в системе (${after}) — возможно, драйвер занят другой программой`);
  }
  return { ok: after === 'not-installed', state: after, removed, before: info };
}

/* Проверка перед запуском: драйвер, конфликтующие обходы, службы */
async function preflight() {
  const problems = [];
  const info = {};
  info.version = installedVersion();
  info.engine = engineName();
  /* Смешанная папка (остались .bat от другой версии) — частая причина «не запускается» */
  const d0 = dir();
  const hasOld = fs.existsSync(path.join(d0, 'bin', WINWS)) && fs.existsSync(path.join(d0, 'bin', WINWS2));
  if (hasOld) problems.push('В папке Zapret лежат оба движка (winws.exe и winws2.exe) — переустановите версию в «Обновлениях», чтобы убрать лишние файлы.');
  if (info.engine === WINWS2 && !fs.existsSync(path.join(d0, 'lua'))) problems.push('Для версии 2.x не хватает папки lua — переустановите Zapret.');
  /* Отсутствующий список — фатально для winws.exe, поэтому это не «warn», а проблема */
  const L = lists(d0);
  const missingLists = referencedLists(d0).filter(n => {
    try { return !fs.statSync(path.join(L, n)).isFile(); } catch (_) { return true; }
  });
  info.missingLists = missingLists;
  if (missingLists.length) {
    problems.push(`В zapret\\lists нет файлов: ${missingLists.join(', ')} — winws.exe упадёт с «cannot access ipset file». Нажмите «Починить списки».`);
  }

  info.driver = await serviceState('WinDivert');
  info.admin = await isAdmin();

  if (info.driver === 'not-installed') {
    info.driverNote = 'Служба драйвера WinDivert не создана — это нормально: драйвер загружает сам winws.exe.';
  } else if (info.driver === 'STOPPED') {
    problems.push('Служба WinDivert установлена, но не запущена.');
  }

  const tasks = await tasklist();
  const conflicts = [
    ['goodbyedpi.exe', 'GoodbyeDPI'], ['happ.exe', 'Happ'], ['nekoray.exe', 'NekoRay'],
    ['v2ray.exe', 'v2ray'], ['xray.exe', 'Xray'], ['clash.exe', 'Clash'],
    ['clash-verge.exe', 'Clash Verge'], ['wireguard.exe', 'WireGuard'], ['zapret.exe', 'другой Zapret']
  ].filter(([exe]) => tasks.has(exe.toLowerCase())).map(([, n]) => n);
  info.conflicts = conflicts;
  if (conflicts.length) problems.push(`Одновременно работают: ${[...new Set(conflicts)].join(', ')} — они конфликтуют с WinDivert.`);

  // политика блокировки уязвимых драйверов (после обновлений Windows)
  try {
    const r = await exec('reg', ['query', 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\CI\\Config', '/v', 'VulnerableDriverBlocklistEnable'], { timeout: 8000 });
    if (/0x1/i.test(r.stdout)) info.blocklist = true;
  } catch (_) {}

  return { ...info, problems, ok: problems.length === 0 };
}

async function start({ force = false } = {}) {
  if (!IS_WIN) throw new Error('Zapret работает только в Windows');
  if (!valid()) throw new Error('Zapret не установлен');
  if (!(await isAdmin())) {
    const e = new Error(`Нужны права администратора: ${engineName()} загружает драйвер WinDivert, без этого Windows выдаёт звук ошибки и обход не стартует.`);
    e.code = 'ELEVATION_REQUIRED';
    throw e;
  }
  const cfg = config.get();
  const file = cfg.zapret.strategy || 'general.bat';
  if (!fs.existsSync(batPath(file))) throw new Error(`Стратегия ${file} не найдена`);

  const svcZapret = await serviceState('zapret');
  if (svcZapret === 'RUNNING') {
    log.info('ZAPRET', 'Zapret уже работает как служба Windows');
    startedAt = startedAt || Date.now();
    return { ok: true, asService: true, state: svcZapret, already: true };
  }

  // остатки прошлых запусков: второй winws.exe не сможет открыть драйвер
  const leftover = await winwsPids();
  if (leftover.length) log.info('ZAPRET', `Останавливаю прошлый winws.exe (PID ${leftover.join(', ')})`);
  for (const exe of WINWS_ALL) await killByName(exe).catch(() => {});
  await new Promise(r => setTimeout(r, 600));

  applyGameFilterFile(dir(), cfg.zapret.gameFilter);
  applyIpsetMode(dir(), cfg.zapret.ipsetMode, { silent: true });

  // Драйверу НЕ нужна служба, созданная заранее: winws.exe сам загружает
  // WinDivert64.sys из своей папки bin. Наоборот — мешает кривая старая служба
  // WinDivert с неверным путём (ошибка 123), поэтому её убираем.
  try {
    const drvPre = await driverServiceInfo();
    if (drvPre.state !== 'not-installed') {
      const ours = drvPre.imagePath && (
        /winws\.exe/i.test(drvPre.imagePath) ||
        // путь к WinDivert64.sys внутри папки Zapret — службу мог создать сам winws.exe
        /WinDivert(64|14)?\.sys/i.test(drvPre.imagePath) && new RegExp(escapeRe(dir()), 'i').test(drvPre.imagePath)
      );
      if (!ours) {
        log.info('ZAPRET', `Найдена служба WinDivert не от нашей программы (${drvPre.imagePath || 'путь неизвестен'}) — удаляю перед запуском`);
        await removeConflictingDriver({ quiet: true });
      } else {
        log.tech('ZAPRET', 'Служба WinDivert управляется winws.exe — оставляю как есть');
      }
    }
  } catch (e) { log.tech('ZAPRET', 'проверка службы драйвера: ' + e.message); }

  /* Списки проверяем ДО запуска: winws.exe падает с «cannot access ipset file»,
     если в zapret\lists нет файла, на который ссылается стратегия. */
  if (!listsOk()) {
    try {
      const rep = await repair();
      if (rep.ok) log.info('ZAPRET', 'Недостающие списки восстановлены перед запуском');
    } catch (e) { log.warn('ZAPRET', 'списки: ' + e.message); }
  }

  log.info('ZAPRET', `Запуск стратегии ${file}`);

  let run = await spawnWinws(file, { wait: 9000 });

  // Ошибка 123 / «не удалось открыть WinDivert» — почти всегда кривая служба драйвера
  // или занятый драйвер. Убираем службу и один раз пробуем снова.
  const driverTrouble = !run.ok && (Number(run.code) === 123 || /windivert/i.test(run.output || ''));
  if (driverTrouble) {
    log.info('ZAPRET', 'Драйвер не открылся — убираю службу WinDivert и повторяю запуск (драйвер загрузит сам winws.exe)');
    try {
      await removeConflictingDriver({ quiet: true });
      for (const exe of WINWS_ALL) await killByName(exe).catch(() => {});
      await new Promise(r => setTimeout(r, 900));
      run = await spawnWinws(file, { wait: 9000 });
      if (run.ok) log.ok('ZAPRET', 'Помогло: драйвер загружен самим winws.exe, служба не нужна');
    } catch (e) { log.warn('ZAPRET', 'Драйвер: ' + e.message); }
  }

  // Второй путь — только через сам winws.exe: запуск .bat стратегии не используем,
  // потому что внутри него `start "zapret" /min winws.exe` мелькает консольным окном.
  if (!run.ok) {
    log.tech('ZAPRET', 'повторная попытка прямого запуска после паузы');
    await new Promise(r => setTimeout(r, 1200));
    const again = await spawnWinws(file, { wait: 9000 });
    if (again.ok) {
      startedAt = Date.now();
      log.ok('ZAPRET', `${engineName()} запущен со второй попытки (PID ${again.pids.join(', ')}), стратегия ${file}`);
      return { ok: true, pids: again.pids };
    }
    run = again;
  }

  if (!run.ok) {
    const drv = await serviceState('WinDivert');
    /* Приоритет: реальная ошибка из вывода winws.exe → затем код выхода → только потом
       «нет службы драйвера». Раньше подсказка про драйвер перебивала настоящую причину. */
    const outHint = explainOutput(run.output);
    const codeHint = explainExit(run.code);
    const drvHint = driverMissingHint(drv);
    const hint = outHint || codeHint || drvHint;
    const human = hint ||
      (run.code !== null ? `${engineName()} завершился с кодом ${run.code}` : `${engineName()} не появился за 9 секунд`);
    log.error('ZAPRET', human);
    if (run.output) log.tech('ZAPRET', `ответ ${engineName()}: ` + run.output.slice(0, 300));
    const drvInfo = { service: drv };
    const blocked = !outHint && !codeHint ? driverBlockedReason(drvInfo) : null;
    if (blocked) log.warn('ZAPRET', 'Драйвер недоступен: ' + blocked + ' Можно попробовать режим службы (кнопка «Через службу Windows»).');
    return {
      ok: false,
      code: /администрат|access is denied/i.test(human) ? 'ELEVATION_REQUIRED' : 'START_FAILED',
      exitCode: run.code,
      output: run.output.slice(0, 1200),
      driver: drv,
      offerService: !!blocked,
      offerRepair: /списк/i.test(human),
      error: human
    };
  }
  const pids = run.pids;
  startedAt = Date.now();
  log.ok('ZAPRET', `${engineName()} запущен (PID ${pids.join(', ')}), стратегия ${file}`);
  return { ok: true, pids };
}

/* последний запуск: код выхода и вывод winws.exe (для журнала/диагностики) */
function lastRunInfo() { return lastRun; }

async function waitForPids(ms = 12000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const pids = await winwsPids();
    if (pids.length) return pids;
    await new Promise(r => setTimeout(r, 400));
  }
  return [];
}

async function stop({ silent } = {}) {
  if (!IS_WIN) return { ok: true };
  const had = (await winwsPids()).length > 0;
  for (const exe of WINWS_ALL) await killByName(exe).catch(() => {});
  startedAt = null;
  if (!silent) log.info('ZAPRET', had ? 'winws.exe остановлен' : 'winws.exe не был запущен');
  return { ok: true, stopped: had };
}

async function restart() {
  await stop({ silent: true });
  await new Promise(r => setTimeout(r, 700));
  return start();
}


/* Разбивает строку аргументов на массив так, как это делает cmd.exe:
   кавычки группируют, но сами в аргумент не попадают. */
function tokenizeArgs(str) {
  const out = [];
  let cur = '';
  let q = false;
  let has = false;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === '"') { q = !q; has = true; continue; }
    if (!q && /\s/.test(ch)) {
      if (has || cur) { out.push(cur); cur = ''; has = false; }
      continue;
    }
    cur += ch;
    has = true;
  }
  if (has || cur) out.push(cur);
  return out.filter(a => a.length);
}

/* Убирает из аргументов мусор, который попал туда из текста .bat (строки вызовов
   service.bat, set/setlocal, cd, echo и т.п.). Возвращает массив аргументов winws.exe. */
function cleanArgs(argv) {
  const junk = /^(call|set|setlocal|endlocal|cd|start|echo|rem|::|chcp|title|pause|goto|if|for|exit|@echo|del|copy|type|net\b)/i;
  const out = [];
  for (const raw of argv) {
    const a = String(raw).trim().replace(/^["']|["']$/g, '');
    if (!a) continue;
    if (junk.test(a)) break;                       // дальше пошёл код .bat — обрезаем
    if (a.startsWith('--')) { out.push(a); continue; }
    // одиночный ^ или слово без дефисов после первого аргумента — тоже мусор
    if (!out.length) continue;                     // до первого -- ничего не нужно
    if (a === '^' || /[\\/](winws|service)\.bat/i.test(a)) break;
    if (!/[=,\d]/.test(a) && !/^[A-Za-z0-9_.:\-]+$/.test(a)) break;
    const prev = out[out.length - 1];
    const expectsValue = !prev.includes('=') || /--(sni|host|altorder|dpi-desync-.*|filter-.*|wf-.*|ipset|hostlist)$/i.test(prev);
    if (expectsValue) out.push(a);
    else if (!a.startsWith('-')) break;
  }
  return out;
}

/* ---------------- служба Windows ---------------- */
/* ---------- разбор .bat стратегии ----------
   Две реализации Flowseal устроены по-разному:
     1.10.x — `start "zapret" /min "%BIN%winws.exe" --wf-tcp=… ^` и продолжения строк
     2.0.x  — `"%BIN%winws2.exe"`, пути к Lua-файлам, переменные %YoutubeWSOptions%,
              %YoutubeWSProfile%, %GameFilter%
   Общее: команда может занимать много строк, продолжение строки — `^` в конце.
   Раньше бралась только первая строка, поэтому 2.0.x не разбирался вообще
   («В файле нет вызова winws.exe»). */

/* Значения служебных переменных из service.bat (YoutubeWS профиль, game filter) */
function readServiceVars(d) {
  const vars = {
    GameFilter: '12', GameFilterTCP: '12', GameFilterUDP: '12',
    YoutubeWSOptions: '', YoutubeWSProfile: '', YoutubeWSActions: '', YoutubeWSExtra: ''
  };
  try {
    const gf = config.get().zapret.gameFilter || {};
    const on = gf.mode && gf.mode !== 'off';
    const tcp = on && (gf.mode === 'tcp' || gf.mode === 'all') ? (gf.tcp || '1024-65535') : '12';
    const udp = on && (gf.mode === 'udp' || gf.mode === 'all') ? (gf.udp || '1024-65535') : '12';
    vars.GameFilterTCP = tcp; vars.GameFilterUDP = udp; vars.GameFilter = on ? tcp + ',' + udp : '12';
  } catch (_) {}

  let txt = '';
  try { txt = fs.readFileSync(path.join(d, 'service.bat'), 'utf8'); } catch (_) { return vars; }
  // service.bat написан в кодировке консоли (cp866/cp1251) — берём только ASCII-часть путей и флагов.
  // Это те же четыре режима и те же Lua-флаги, которые использует Zapret 2.x.
  const mode = readYoutubeWsMode(d);
  const modes = {};
  const re = /^\s*call :youtube_ws_mode\s+(\S+)(?:\s+"([^"]*)")?(?:\s+"([^"]*)")?\s*$/gim;
  let m;
  while ((m = re.exec(txt))) modes[m[1].toLowerCase()] = { actions: m[2] || '', extra: m[3] || '' };
  const fallback = {
    'ws-fake': {
      actions: '--lua-desync=fake:blob=gz:tcp_seq=-10000:tcp_ack=-66000:ip_id=zero:repeats=5 --lua-desync=multidisorder:pos=1,midsld:ip_id=zero',
      extra: '--blob=gz:0x00000000'
    },
    'ws-disorder': { actions: '--lua-desync=multidisorder:pos=1,midsld-1:ip_id=zero', extra: '' },
    'ws-disorder2': { actions: '--lua-desync=multidisorder:pos=1,sld+2,midsld+2,endhost-3:ip_id=zero', extra: '' }
  };
  const selected = modes[mode] || fallback[mode];
  if (mode && mode !== 'disabled' && selected) {
    vars.YoutubeWSActions = selected.actions || '';
    vars.YoutubeWSExtra = selected.extra || '';
    vars.YoutubeWSOptions = `--wf-tcp-empty=1 --ipcache-hostname=1 --lua-init=@"${path.join(d, 'lua', 'wssize-compensate.lua')}" --lua-init=@"${path.join(d, 'lua', 'wssize-retry.lua')}"`
      + (vars.YoutubeWSExtra ? ' ' + vars.YoutubeWSExtra : '');
    vars.YoutubeWSProfile = [
      '--name=GooglevideoWS', '--filter-tcp=443', '--hostlist-domains=googlevideo.com',
      '--payload=all', '--in-range=-s1', '--lua-desync=wssize_first_retry',
      '--lua-desync=wssize_compensate', '--in-range=x', '--lua-desync=wssize:wsize=1:scale=1',
      '--payload=tls_client_hello',
      vars.YoutubeWSActions || '', '--new'
    ].filter(Boolean).join(' ');
  }
  return vars;
}

/* Режим YouTube WS из utils\youtube_ws.enabled (2.0.x); по умолчанию ws-disorder. */
const YOUTUBE_WS_MODES = ['disabled', 'ws-fake', 'ws-disorder', 'ws-disorder2'];
const ACTIVE_FAKE_TARGETS = {
  discord: 'ACTIVE_DISCORD_UDP.bin',
  game: 'ACTIVE_GAME_UDP.bin'
};

function readYoutubeWsMode(d = dir()) {
  try {
    const t = fs.readFileSync(path.join(d, 'utils', 'youtube_ws.enabled'), 'utf8');
    const m = t.match(/^\s*mode=([a-z][a-z0-9-]*)\s*$/im);
    const mode = m ? m[1].toLowerCase() : 'ws-disorder';
    return YOUTUBE_WS_MODES.includes(mode) ? mode : 'ws-disorder';
  } catch (_) { return 'ws-disorder'; }
}

function applyYoutubeWsMode(d = dir(), mode = 'ws-disorder') {
  if (!YOUTUBE_WS_MODES.includes(mode)) throw new Error('Неверный режим YouTube WS');
  const file = path.join(d, 'utils', 'youtube_ws.enabled');
  const tmp = file + '.tmp';
  try {
    ensureDir(path.dirname(file));
    fs.writeFileSync(tmp, `mode=${mode}\r\n`, 'utf8');
    fs.renameSync(tmp, file);
    return true;
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }); } catch (_) {}
    throw e;
  }
}

function sha256File(file) {
  try { return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'); }
  catch (_) { return null; }
}

/* Тот же принцип, что в :replace_active_fakes service.bat 2.x:
   активный фейк ищется по SHA-256 среди обычных .bin из bin\\. */
function activeFakesState(d = dir(), { force = false } = {}) {
  const now = Date.now();
  if (!force && activeFakesCache && activeFakesCache.dir === d && now - activeFakesCache.at < 60000) {
    return activeFakesCache.value;
  }
  const bin = path.join(d, 'bin');
  let names = [];
  try {
    names = fs.readdirSync(bin).filter(n => /\.bin$/i.test(n) && !/^active_/i.test(n))
      .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
  } catch (_) {}
  const files = names.map(name => ({ name, hash: sha256File(path.join(bin, name)) }))
    .filter(item => item.hash);
  const value = {
    dir: bin,
    supported: fs.existsSync(bin),
    hasFiles: files.length > 0,
    files,
    discord: { file: ACTIVE_FAKE_TARGETS.discord, exists: false, current: null, hash: null, backup: false },
    game: { file: ACTIVE_FAKE_TARGETS.game, exists: false, current: null, hash: null, backup: false }
  };
  for (const kind of Object.keys(ACTIVE_FAKE_TARGETS)) {
    const target = path.join(bin, ACTIVE_FAKE_TARGETS[kind]);
    const hash = sha256File(target);
    const item = value[kind];
    item.exists = Boolean(hash);
    item.hash = hash;
    item.backup = fs.existsSync(target + '.yume-backup');
    const match = files.find(f => f.hash === hash);
    item.current = match ? match.name : null;
  }
  activeFakesCache = { dir: d, at: now, value };
  return value;
}
function invalidateActiveFakes() { activeFakesCache = null; }

function activeFakeSource(d, name) {
  if (typeof name !== 'string' || !name || path.basename(name) !== name || !/\.bin$/i.test(name) || /^active_/i.test(name)) {
    throw new Error('Выберите обычный .bin файл из папки bin\\ Zapret');
  }
  const source = path.join(d, 'bin', name);
  if (!fs.existsSync(source)) throw new Error(`Файл ${name} не найден в bin\\`);
  return source;
}

function copyActiveFake(kind, sourceName, d = dir()) {
  const targetName = ACTIVE_FAKE_TARGETS[kind];
  if (!targetName) throw new Error('Неизвестный активный фейк');
  const source = activeFakeSource(d, sourceName);
  const target = path.join(d, 'bin', targetName);
  const backup = target + '.yume-backup';
  const tmp = target + '.tmp';
  const hadTarget = fs.existsSync(target);
  try {
    // Не перезаписываем старую резервную копию: она нужна для возврата к исходнику.
    if (hadTarget && !fs.existsSync(backup)) fs.copyFileSync(target, backup);
    fs.copyFileSync(source, tmp);
    if (hadTarget) fs.rmSync(target, { force: true });
    fs.renameSync(tmp, target);
  } catch (e) {
    if (hadTarget && !fs.existsSync(target) && fs.existsSync(backup)) {
      try { fs.copyFileSync(backup, target); } catch (_) {}
    }
    throw e;
  } finally {
    try { fs.rmSync(tmp, { force: true }); } catch (_) {}
  }
  return { target, backup: fs.existsSync(backup) ? backup : null };
}

/* Перезапуск нужен только если стратегия действительно работает. В противном
   случае файл сохраняется и подхватится при следующем запуске. */
async function restartAfterSettingChange() {
  const running = (await winwsPids()).length > 0;
  const service = await serviceState('zapret', { force: true });
  if (!running && service !== 'RUNNING') return { restarted: false, result: null };

  let result;
  if (service === 'RUNNING') {
    // restart()/stop() останавливают только winws-процессы. Для службы Windows
    // нужно заново создать binPath, иначе новый %YoutubeWSProfile% не подхватится.
    result = await startAsService(config.get().zapret.strategy || 'general.bat');
  } else {
    result = await restart();
  }
  if (!result || result.ok === false) {
    const e = new Error((result && result.error) || 'Zapret не перезапустился');
    e.result = result;
    throw e;
  }
  return { restarted: true, result };
}

async function setYoutubeWsMode(mode) {
  const d = dir();
  if (!YOUTUBE_WS_MODES.includes(mode)) throw new Error('Неверный режим YouTube WS');
  if (!valid(d)) throw new Error('Сначала установите Zapret 2.x в разделе «Обновления».');
  if (!usesLua(d)) throw new Error('YouTube WS доступен только в Zapret 2.x (winws2.exe + Lua).');
  if (!fs.existsSync(path.join(d, 'service.bat'))) throw new Error('В установке Zapret нет service.bat с режимом YouTube WS.');
  const file = path.join(d, 'utils', 'youtube_ws.enabled');
  const before = fs.existsSync(file) ? fs.readFileSync(file) : null;
  const oldMode = config.get().zapret.youtubeWsMode;
  try {
    applyYoutubeWsMode(d, mode);
    config.patch({ zapret: { youtubeWsMode: mode } });
  } catch (e) {
    try {
      if (before === null) fs.rmSync(file, { force: true }); else fs.writeFileSync(file, before);
      config.patch({ zapret: { youtubeWsMode: oldMode } });
    } catch (_) {}
    throw e;
  }
  try {
    const r = await restartAfterSettingChange();
    return { ok: true, mode, restarted: r.restarted };
  } catch (e) {
    return { ok: false, applied: true, mode, restarted: false, code: e.code, error: e.message };
  }
}

/* Применяет оба выбора одной транзакцией и перезапускает стратегию один раз. */
async function setActiveFakes({ discord = '', game = '' } = {}) {
  const d = dir();
  if (!valid(d)) throw new Error('Сначала установите Zapret 2.x в разделе «Обновления».');
  const requested = { discord: String(discord || '').trim(), game: String(game || '').trim() };
  const changes = Object.entries(requested).filter(([, name]) => name);
  if (!changes.length) throw new Error('Выберите хотя бы один новый активный фейк');
  const sources = new Map();
  for (const [kind, name] of changes) sources.set(kind, activeFakeSource(d, name));
  const previous = new Map();
  for (const [kind] of changes) {
    const target = path.join(d, 'bin', ACTIVE_FAKE_TARGETS[kind]);
    previous.set(kind, fs.existsSync(target) ? fs.readFileSync(target) : null);
  }
  try {
    for (const [kind, name] of changes) copyActiveFake(kind, name, d);
  } catch (e) {
    for (const [kind, content] of previous) {
      const target = path.join(d, 'bin', ACTIVE_FAKE_TARGETS[kind]);
      try {
        if (content === null) fs.rmSync(target, { force: true }); else fs.writeFileSync(target, content);
      } catch (_) {}
    }
    invalidateActiveFakes();
    throw e;
  }
  invalidateActiveFakes();
  invalidateHeavy();
  try {
    const r = await restartAfterSettingChange();
    return { ok: true, changed: changes.map(([kind, name]) => ({ kind, name })), restarted: r.restarted };
  } catch (e) {
    return { ok: false, applied: true, changed: changes.map(([kind, name]) => ({ kind, name })), restarted: false, code: e.code, error: e.message };
  }
}

async function restoreActiveFakes() {
  const d = dir();
  if (!valid(d)) throw new Error('Zapret не установлен');
  const restored = [];
  const previous = new Map();
  for (const kind of Object.keys(ACTIVE_FAKE_TARGETS)) {
    const target = path.join(d, 'bin', ACTIVE_FAKE_TARGETS[kind]);
    const backup = target + '.yume-backup';
    if (!fs.existsSync(backup)) continue;
    previous.set(kind, fs.existsSync(target) ? fs.readFileSync(target) : null);
    const tmp = target + '.restore.tmp';
    try {
      fs.copyFileSync(backup, tmp);
      fs.rmSync(target, { force: true });
      fs.renameSync(tmp, target);
      restored.push(kind);
    } catch (e) {
      try { fs.rmSync(tmp, { force: true }); } catch (_) {}
      for (const [k, content] of previous) {
        const p = path.join(d, 'bin', ACTIVE_FAKE_TARGETS[k]);
        try { if (content === null) fs.rmSync(p, { force: true }); else fs.writeFileSync(p, content); } catch (_) {}
      }
      throw e;
    }
  }
  invalidateActiveFakes();
  invalidateHeavy();
  if (!restored.length) return { ok: true, restored, restarted: false };
  try {
    const r = await restartAfterSettingChange();
    return { ok: true, restored, restarted: r.restarted };
  } catch (e) {
    return { ok: false, applied: true, restored, restarted: false, code: e.code, error: e.message };
  }
}

/* Строка команды winws/winws2 с продолжениями (^) из текста .bat.
   В 2.0.x после `^` встречаются ПУСТЫЕ строки — cmd их пропускает и склеивает
   команду дальше, поэтому пустые строки в продолжении тоже пропускаем. */
function commandBlock(txt) {
  const all = txt.split(/\r?\n/);
  const idx = all.findIndex(l => /winws2?\.exe/i.test(l));
  if (idx < 0) return null;
  const parts = [];
  let blanks = 0;
  for (let i = idx; i < all.length; i++) {
    let line = all[i];
    if (i === idx) {
      const m = line.match(/winws2?\.exe/i);
      line = line.slice(m.index + m[0].length).replace(/^["']/, '');
    }
    const cont = /\^\s*$/.test(line);
    const body = line.replace(/\^\s*$/, '').trim();
    if (!body) {
      // пустая строка внутри продолжения (^) — cmd её пропускает, идём дальше
      if (++blanks > 5) break;
      continue;
    }
    blanks = 0;
    parts.push(body);
    if (!cont) break;                  // последняя строка команды
  }
  return parts.length ? parts.join(' ') : null;
}

/* sc.exe принимает одну строку binPath. parseBatArgs возвращает массив,
   поэтому перед сборкой строки нужно восстановить кавычки вокруг значений
   с пробелами (например, --name="Discord Voice" и пути к Lua). */
function quoteServiceArg(value, force = false) {
  const s = String(value == null ? '' : value);
  const backslash = String.fromCharCode(92);
  const quote = String.fromCharCode(34);
  const needsQuotes = [...s].some(ch => ch === quote || ch.trim() === '');
  if (!force && s && !needsQuotes) return s;
  let out = quote;
  let slashes = 0;
  for (const ch of s) {
    if (ch === backslash) { slashes++; continue; }
    if (ch === quote) {
      out += backslash.repeat(slashes * 2 + 1) + quote;
      slashes = 0;
      continue;
    }
    out += backslash.repeat(slashes) + ch;
    slashes = 0;
  }
  out += backslash.repeat(slashes * 2) + quote;
  return out;
}

function serviceCommandLine(bin, args) {
  return [quoteServiceArg(bin, true)].concat(args.map(a => quoteServiceArg(a))).join(' ');
}

function parseBatArgs(file, d = dir()) {
  const p = path.join(d, file);
  let txt = fs.readFileSync(p, 'utf8');
  const block = commandBlock(txt);
  if (block === null) throw new Error('В файле нет вызова winws.exe / winws2.exe');

  const vars = readServiceVars(d);
  let args = block
    .replace(/%BIN%/g, path.join(d, 'bin') + path.sep)
    .replace(/%LISTS%/g, path.join(d, 'lists') + path.sep)
    .replace(/%LUA%/g, path.join(d, 'lua') + path.sep)
    .replace(/%GameFilterTCP%/g, vars.GameFilterTCP)
    .replace(/%GameFilterUDP%/g, vars.GameFilterUDP)
    .replace(/%GameFilter%/g, vars.GameFilter)
    .replace(/%YoutubeWSOptions%/g, vars.YoutubeWSOptions)
    .replace(/%YoutubeWSProfile%/g, vars.YoutubeWSProfile)
    .replace(/%YoutubeWSActions%/g, vars.YoutubeWSActions)
    .replace(/%~dp0/g, d + path.sep)
    .trim();
  if (args.startsWith('"')) args = args.slice(1);
  if (args.endsWith('"')) args = args.slice(0, -1);
  args = args.replace(/\^(.)/g, '$1').replace(/\^/g, '');
  // нераскрытые переменные лучше не отдавать движку: он упадёт на «invalid argument»
  const unknown = [...new Set((args.match(/%[A-Za-z_][A-Za-z0-9_]*%/g) || []))];
  if (unknown.length) log.warn('ZAPRET', `${file}: неизвестные переменные ${unknown.join(', ')} — заменены пустой строкой`);
  args = args.replace(/%[A-Za-z_][A-Za-z0-9_]*%/g, ' ');
  return cleanArgs(tokenizeArgs(args));
}

async function installService() {
  if (!IS_WIN) throw new Error('Только Windows');
  if (!valid()) throw new Error('Zapret не установлен');
  const d = dir();
  const file = config.get().zapret.strategy;
  const parsedArgs = [].concat(parseBatArgs(file, d));
  const bin = enginePath(d);
  // service.bat Zapret 2.x добавляет --chdir при создании службы.
  const args = serviceCommandLine(bin, (usesLua(d) ? ['--chdir'] : []).concat(parsedArgs));
  await stop({ silent: true });
  await exec('sc.exe', ['stop', 'zapret']);
  await exec('sc.exe', ['delete', 'zapret']);
  const create = await exec('sc.exe', ['create', 'zapret', 'binPath=', args, 'DisplayName=', 'zapret', 'start=', 'auto'], { timeout: 30000 });
  if (!create.ok) {
    log.error('ZAPRET', 'Не удалось создать службу: ' + (create.stdout + create.stderr).trim());
    return { ok: false, error: 'Нужны права администратора (sc create). Запустите Yume Haze от имени администратора.' };
  }
  await exec('sc.exe', ['description', 'zapret', 'Zapret DPI bypass software']);
  const st = await exec('sc.exe', ['start', 'zapret'], { timeout: 30000 });
  log.ok('ZAPRET', `Служба zapret установлена (стратегия ${file})`);
  config.patch({ zapret: { serviceStrategy: file } });
  return { ok: st.ok, state: await serviceState('zapret') };
}

async function removeService() {
  if (!IS_WIN) throw new Error('Только Windows');
  await exec('sc.exe', ['stop', 'zapret'], { timeout: 30000 });
  await exec('sc.exe', ['delete', 'zapret']);
  for (const exe of WINWS_ALL) await killByName(exe).catch(() => {});
  await exec('sc.exe', ['stop', 'WinDivert']);
  await exec('sc.exe', ['delete', 'WinDivert']);
  await exec('sc.exe', ['delete', 'WinDivert14']);
  startedAt = null;
  log.info('ZAPRET', 'Служба zapret и WinDivert удалены');
  return { ok: true, state: await serviceState('zapret') };
}

/* ---------------- Discord ---------------- */
const DISCORD_DIRS = [
  ['Discord.exe', 'Discord', path.join(process.env.APPDATA || '', 'discord')],
  ['DiscordCanary.exe', 'Discord Canary', path.join(process.env.APPDATA || '', 'discordcanary')],
  ['DiscordPTB.exe', 'Discord PTB', path.join(process.env.APPDATA || '', 'discordptb')]
];

async function clearDiscordCache() {
  const report = [];
  for (const [exe, name, base] of DISCORD_DIRS) {
    if (!fs.existsSync(base)) continue;
    await exec('taskkill', ['/F', '/IM', exe]);
    for (const sub of ['Cache', 'Code Cache', 'GPUCache']) {
      const p = path.join(base, sub);
      if (fs.existsSync(p)) {
        try { fs.rmSync(p, { recursive: true, force: true }); report.push(`${name}: ${sub} удалён`); }
        catch (e) { report.push(`${name}: ${sub} — ошибка (${e.code || 'занято'})`); }
      }
    }
  }
  if (!report.length) report.push('Кэш Discord не найден или не требует очистки');
  for (const r of report) log.info('ZAPRET', r);
  return { ok: true, report };
}

/* ---------------- диагностика ---------------- */


/* ---------- драйвер WinDivert ----------
   Драйвер НЕ принадлежит приложению: WinDivert64.sys и WinDivert.dll приходят
   в архиве Zapret от Flowseal (bin\), а загружает его сам winws.exe.
   Приложение только проверяет состояние и, если мешает чужая/битая служба,
   может её удалить. Скачивание и обновления Zapret идут с GitHub. */
function driverFile(d = dir()) {
  return path.join(d, 'bin', 'WinDivert64.sys');
}

async function driverState(d = dir()) {
  const st = await serviceState('WinDivert');
  return st; // RUNNING | STOPPED | not-installed | unavailable
}

/* Проверка драйвера. Приложение НЕ устанавливает драйвер и не создаёт службу:
   файлы WinDivert лежат в архиве Zapret, а загрузку делает сам winws.exe.
   Здесь мы только: убираем мешающую чужую службу и проверяем, что winws.exe
   действительно поднимает драйвер. */
async function driverCheck() {
  if (!IS_WIN) return { ok: false, error: 'Только для Windows' };
  if (!(await isAdmin())) {
    const e = new Error('Для работы с драйвером нужны права администратора');
    e.code = 'ELEVATION_REQUIRED';
    throw e;
  }
  if (!valid()) {
    return { ok: false, error: 'Zapret не установлен — сначала скачайте его в разделе «Обновления»' };
  }
  const sys = driverFile();
  if (!fs.existsSync(sys)) {
    return { ok: false, error: 'В папке Zapret нет bin\\WinDivert64.sys — переустановите Zapret в «Обновлениях»' };
  }

  // убираем мешающие службы: кривой WinDivert и старый WinDivert14
  const before = await driverServiceInfo();
  const cleaned = await removeConflictingDriver({ quiet: true });
  if (before.state !== 'not-installed') {
    log.info('ZAPRET', `Прежняя служба WinDivert (${before.imagePath || 'путь неизвестен'}) удалена`);
  }

  const test = await verifyDriverLoads();
  if (test.ok) {
    log.ok('ZAPRET', `Драйвер WinDivert работает: ${engineName()} загрузил его сам, служба не требуется`);
    log.info('ZAPRET', 'Теперь стратегию можно запускать кнопкой «Включить Zapret»');
    return { ok: true, state: await serviceState('WinDivert'), verified: true, cleaned: cleaned.removed };
  }

  const code = test.code;
  const hint = code ? driverErrorHint(code) : explainOutput(test.output || '');
  const msg = hint || test.output || `${engineName()} не смог загрузить драйвер WinDivert`;
  log.warn('ZAPRET', 'Драйвер не загрузился: ' + String(msg).slice(0, 300));
  return {
    ok: false,
    state: await serviceState('WinDivert'),
    code: test.code,
    verified: false,
    warning: msg,
    error: msg
  };
}

/* Проверка загрузки драйвера: запускаем winws.exe с аргументами текущей стратегии
   и смотрим, живёт ли процесс. Если живёт — драйвер открылся (его создал сам winws.exe). */
async function verifyDriverLoads(file) {
  // 1.10.x использует winws.exe, а 2.0.x — winws2.exe. Проверка драйвера
  // обязана запускать тот же движок, что и обычная стратегия.
  const exe = enginePath();
  const exeName = path.basename(exe);
  if (!fs.existsSync(exe)) return { ok: false, output: `${exeName} не найден — переустановите Zapret`, code: null };
  const strat = file || config.get().zapret.strategy || 'general.bat';
  let argv;
  try {
    argv = [].concat(parseBatArgs(strat, dir()));
  } catch (e) {
    return { ok: false, code: null, output: e.message };
  }
  let out = '';
  let code = null;
  try {
    const child = spawn(exe, argv, { cwd: path.dirname(exe), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout && child.stdout.on('data', d => { out += String(d); });
    child.stderr && child.stderr.on('data', d => { out += String(d); });
    const done = new Promise(res => child.on('exit', c => res(c)));
    child.on('error', e => { out += '\n' + e.message; });
    code = await Promise.race([done, new Promise(r => setTimeout(() => r('timeout'), 4000))]);
    if (code === 'timeout') {
      // процесс живёт дольше 4 секунд → драйвер открылся, гасим пробник
      try { child.kill(); } catch (_) {}
      await new Promise(r => setTimeout(r, 400));
      for (const exe of WINWS_ALL) await killByName(exe).catch(() => {});
      return { ok: true, code: null, output: out.trim() };
    }
  } catch (e) {
    return { ok: false, code: null, output: e.message };
  }
  for (const exe of WINWS_ALL) await killByName(exe).catch(() => {});
  return { ok: code === 0, code, output: out.trim().slice(-800) };
}

async function removeDriver() {
  if (!IS_WIN) return { ok: false, error: 'Только для Windows' };
  if (!(await isAdmin())) {
    const e = new Error('Нужны права администратора');
    e.code = 'ELEVATION_REQUIRED';
    throw e;
  }
  for (const exe of WINWS_ALL) await killByName(exe).catch(() => {});
  const r = await removeConflictingDriver({ quiet: true });
  log.info('ZAPRET', r.ok ? 'Служба WinDivert удалена — драйвер загрузит сам winws.exe' : 'Службу WinDivert удалить не удалось (возможно, драйвер занят)');
  return { ok: r.ok, state: await serviceState('WinDivert') };
}

/* Расшифровка типовых ошибок загрузки драйвера */
function driverErrorHint(code) {
  const map = {
    '577': 'Цифровая подпись драйвера не принята системой (577). Отключите проверку подписи или обновите Zapret.',
    '1275': 'Драйвер заблокирован политикой (1275): после обновления Windows включён блок уязвимых драйверов — удалите службу WinDivert и запустите Zapret заново.',
    '1793': 'Ошибка подписи (1793): файл WinDivert64.sys повреждён — переустановите Zapret.',
    '1058': 'Служба отключена (1058): проверьте тип запуска драйвера WinDivert.',
    '1077': 'Служба не запускалась (1077) — попробуйте перезагрузить систему.',
    '183': 'Служба с таким именем уже существует (183) — она будет переиспользована.',
    '1060': 'Служба не установлена (1060) — установите драйвер кнопкой.',
    '123': 'Ошибка 123 — в системе осталась служба WinDivert с неверным путём. Нажмите «Убрать службу и перезапустить»: служба будет удалена, драйвер загрузит сам winws.exe.',
    '2': 'Файл драйвера не найден (ошибка 2) — переустановите Zapret.'
  };
  return map[String(code).replace(/^0+/, '')] || null;
}

/* Диагностика драйвера: файлы, подпись, служба, проблемы */
async function driverDiagnostics() {
  const d = dir();
  const sys = driverFile(d);
  const dll = path.join(d, 'bin', 'WinDivert.dll');
  const existsSys = fs.existsSync(sys);
  const existsDll = fs.existsSync(dll);
  const state = await serviceState('WinDivert');
  const pids = await winwsPids();
  const sig = existsSys && IS_WIN ? await checkSignature(sys) : null;
  return {
    dir: d,
    source: 'zapret',          // файлы драйвера приходят в архиве Zapret от Flowseal
    sys: { path: sys, exists: existsSys, size: existsSys ? fs.statSync(sys).size : 0, version: existsSys ? fileVersion(sys) : null },
    dll: { path: dll, exists: existsDll },
    service: state,
    running: pids.length > 0,
    signature: sig,
    ok: existsSys && existsDll,
    hint: existsSys && existsDll ? null : 'Файлы драйвера приходят в архиве Zapret — переустановите его в «Обновлениях».'
  };
}

/* Версия файла.
   Раньше здесь был execFileSync с PowerShell: на каждом обновлении состояния
   главный процесс вставал на 1–3 секунды — отсюда «Не отвечает».
   Теперь: мгновенный разбор PE-ресурса версии + кэш. */
const _verCache = new Map();
function fileVersion(file) {
  const key = String(file);
  const hit = _verCache.get(key);
  if (hit && Date.now() - hit.at < 10 * 60 * 1000) return hit.value;
  let value = null;
  try {
    const buf = fs.readFileSync(file);
    // ищем VS_FIXEDFILEINFO в ресурсе версии: сигнатура 0xFEEF04BD
    const sig = Buffer.from([0xbd, 0x04, 0xef, 0xfe]);
    const at = buf.indexOf(sig);
    if (at > 0 && at + 16 < buf.length) {
      const ms = buf.readUInt32LE(at + 8);
      const ls = buf.readUInt32LE(at + 12);
      value = `${(ms >>> 16) & 0xffff}.${ms & 0xffff}.${(ls >>> 16) & 0xffff}.${ls & 0xffff}`;
    }
  } catch (_) {}
  _verCache.set(key, { at: Date.now(), value });
  return value;
}

async function checkSignature(file) {
  const ps = `$s = Get-AuthenticodeSignature -LiteralPath '${file}'; "$($s.Status)|$($s.SignerCertificate.Subject)"`;
  const r = await exec('powershell', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', ps], { timeout: 20000 });
  const out = String(r.stdout || '').trim();
  const [status, subject] = out.split('|');
  return { status: status || 'Unknown', signer: (subject || '').trim() || null, valid: /^Valid$/i.test(status || '') };
}

async function diagnostics() {
  const items = [];
  const push = (title, status, detail, hint) => items.push({ title, status, detail, hint });

  const admin = await isAdmin();
  push('Права администратора', admin ? 'ok' : 'bad',
    admin ? 'Yume Haze запущен с повышенными правами' : 'Обычный режим',
    'Zapret (WinDivert) требует администратора. Перезапустите программу от имени администратора.');

  const d = dir();
  const ver = installedVersion(d);
  const exe = engineName(d);
  push('Zapret', valid(d) ? 'ok' : 'bad',
    valid(d) ? `Установлен ${ver || '—'} · движок bin\\${exe} · ${d}` : `Не найден bin\\${exe}`,
    'Откройте «Обновления» → «Версия Zapret» и установите нужный релиз.');

  if (valid(d) && versions.engineUsesLua(exe)) {
    const luaDir = path.join(d, 'lua');
    const luaFiles = fs.existsSync(luaDir) ? fs.readdirSync(luaDir).filter(f => /\.lua$/i.test(f)) : [];
    push('Lua-профили (2.0.x)', luaFiles.length >= 3 ? 'ok' : 'bad',
      luaFiles.length ? `lua\\: ${luaFiles.join(', ')}` : 'Папка lua пуста',
      'Без lua\\*.lua движок winws2.exe не запустится — переустановите версию.');
  }

  if (valid(d)) {
    const L = lists(d);
    const gone = referencedLists(d).filter(n => {
      try { return !fs.statSync(path.join(L, n)).isFile(); } catch (_) { return true; }
    });
    push('Списки доменов и IPset', gone.length ? 'bad' : 'ok',
      gone.length ? `Нет файлов: ${gone.join(', ')}` : `Все файлы на месте (${L})`,
      'Нажмите «Починить списки» — файлы будут созданы, и winws.exe перестанет падать с «cannot access ipset file».');
  }

  const pids = await winwsPids();
  push(`Процесс ${exe}`, pids.length ? 'ok' : 'warn',
    pids.length ? `Работает (PID ${pids.join(', ')})` : 'Не запущен',
    'Нажмите «Включить» на странице Zapret.');

  const svc = await serviceState('zapret');
  push('Служба zapret', svc === 'RUNNING' ? 'warn' : 'ok',
    svc === 'RUNNING' ? 'Запущена как служба — ручные стратегии недоступны' : 'Не активна',
    'Если хотите менять стратегии вручную — удалите службу.');

  const wd = await serviceState('WinDivert');
  const sysOk = fs.existsSync(path.join(d, 'bin', 'WinDivert64.sys'));
  const dllOk = fs.existsSync(path.join(d, 'bin', 'WinDivert.dll'));
  const wdText = wd === 'RUNNING' ? 'Служба запущена'
    : wd === 'STOPPED' ? 'Служба установлена, но не запущена'
    : wd === 'not-installed' ? 'Служба не установлена — это нормально, драйвер загружает сам winws.exe'
    : `Состояние: ${wd}`;
  push('Драйвер WinDivert', wd === 'RUNNING' || pids.length ? 'ok' : (sysOk && dllOk ? 'warn' : 'bad'),
    `${wdText}${sysOk ? ' · WinDivert64.sys на месте' : ' · WinDivert64.sys отсутствует'}${dllOk ? '' : ' · WinDivert.dll отсутствует'}`,
    sysOk && wd === 'STOPPED'
      ? 'Осталась чужая/битая служба WinDivert — нажмите «Убрать службу и перезапустить» на вкладке «Драйвер».'
      : (sysOk ? 'Файлы драйвера на месте: включайте Zapret, winws.exe загрузит его сам.' : 'Переустановите Zapret — файлы драйвера входят в архив.'));

  // Конфликтующие программы
  const tasks = await tasklist();
  const conflicts = [
    ['goodbyedpi.exe', 'GoodbyeDPI'], ['GoodbyeDPI.exe', 'GoodbyeDPI'],
    ['happ.exe', 'Happ (VPN)'], ['nekoray.exe', 'NekoRay'], ['v2ray.exe', 'v2ray'],
    ['xray.exe', 'Xray'], ['clash.exe', 'Clash'], ['wireguard.exe', 'WireGuard'],
    ['proxy.exe', 'Другой прокси']
  ].filter(([exe]) => tasks.has(exe.toLowerCase())).map(([, n]) => n);
  push('Конфликты', conflicts.length ? 'warn' : 'ok',
    conflicts.length ? `Найдено: ${[...new Set(conflicts)].join(', ')}` : 'Конфликтующих программ не найдено',
    'Два обхода блокировок одновременно обычно ломают друг друга.');

  // Happ детект (новинка 1.10.4)
  if (tasks.has('happ.exe')) {
    push('Обнаружен Happ', 'warn', 'Happ может перехватывать трафик', 'Закройте Happ перед запуском Zapret.');
  }

  const ips = ipsetState(d);
  push('IPset', ips.mode === 'loaded' ? 'ok' : 'warn',
    `Режим ${ips.mode} · ${ips.lines} записей · обновлён ${ips.updated ? new Date(ips.updated).toLocaleDateString('ru-RU') : '—'}`,
    'Обновите список на странице Zapret → IPset.');

  const gf = readGameFilter(d);
  push('Игровой фильтр', gf.mode === 'off' ? 'ok' : 'ok', `Режим: ${gf.mode}`, '');

  // TCP timestamps
  const ts = await exec('netsh', ['interface', 'tcp', 'show', 'global']);
  push('TCP timestamps', /enabled/i.test(ts.stdout) ? 'ok' : 'warn',
    /enabled/i.test(ts.stdout) ? 'Включены' : 'Выключены',
    'Zapret включает их сам при запуске стратегии (netsh interface tcp set global timestamps=enabled).');

  // Занятость портов zapret
  if (pids.length) push('Стратегия', 'ok', config.get().zapret.strategy, '');

  return { items };
}

/* ---------------- статус ---------------- */
async function status() {
  const d = dir();
  const has = valid(d);
  const pids = has ? await winwsPids() : [];
  const svc = has ? await serviceState('zapret') : 'not-installed';
  // Тяжёлые метрики (ipset-all.txt ~33k строк, версия из PE-заголовка через PowerShell)
  // считаем не чаще раза в минуту: раньше они выполнялись на каждый тик состояния (раз в 4 с).
  const heavy = heavyStats(d);
  return {
    installed: has,
    dir: d,
    version: installedVersion(d),
    expectedVersion: releaseCache ? releaseCache.version : ZAPRET_VERSION,
    exeVersion: heavy.exeVersion,
    running: pids.length > 0,
    pids,
    startedAt: startedAt && pids.length ? startedAt : null,
    strategy: config.get().zapret.strategy,
    strategies: statusStrategies(),
    channel: channel(),
    engine: engineName(d),
    service: { installed: svc !== 'not-installed', state: svc },
    gameFilter: readGameFilter(d),
    youtubeWs: {
      mode: readYoutubeWsMode(d),
      modes: [...YOUTUBE_WS_MODES],
      supported: usesLua(d) && fs.existsSync(path.join(d, 'service.bat'))
    },
    activeFakes: activeFakesState(d),
    ipset: heavy.ipset,
    lists: heavy.lists,
    checkUpdates: fs.existsSync(path.join(d, 'utils', 'check_updates.enabled'))
  };
}

async function setStrategy(file) {
  // Набор Flowseal зависит от выбранного канала. STRATEGIES содержит только
  // метаданные старого 1.10.x, поэтому whitelist по нему ломал все профили 2.0.x.
  // Берём только имя файла из текущей папки — это одновременно поддерживает
  // новые стратегии и не позволяет передать путь вида ..\\something.bat.
  const available = listStrategies();
  if (typeof file !== 'string' || path.basename(file) !== file || !available.includes(file)) {
    throw new Error('Неизвестная стратегия в текущей версии Zapret');
  }
  config.patch({ zapret: { strategy: file } });
  log.info('ZAPRET', `Выбрана стратегия ${file}`);
  try {
    const restart = await restartAfterSettingChange();
    return { ok: true, strategy: file, restarted: restart.restarted, result: restart.result };
  } catch (e) {
    return { ok: false, applied: true, strategy: file, restarted: false, code: e.code, error: e.message, result: e.result };
  }
}

async function setGameFilter({ mode, tcp, udp }) {
  if (!['off', 'tcp', 'udp', 'all'].includes(mode)) throw new Error('Неверный режим игрового фильтра');
  const v = validateRanges(tcp, udp);
  if (!v.tcp) throw new Error('Неверный диапазон TCP (пример: 1024-65535,1935)');
  if (!v.udp) throw new Error('Неверный диапазон UDP');
  const d = dir();
  const file = path.join(d, 'utils', 'game_filter.enabled');
  const before = fs.existsSync(file) ? fs.readFileSync(file) : null;
  const old = config.get().zapret.gameFilter;
  try {
    applyGameFilterFile(d, { mode, tcp, udp });
    config.patch({ zapret: { gameFilter: { mode, tcp, udp } } });
    log.info('ZAPRET', `Игровой фильтр: ${mode} · TCP ${tcp} · UDP ${udp}`);
  } catch (e) {
    try {
      if (before === null) fs.rmSync(file, { force: true });
      else fs.writeFileSync(file, before);
      config.patch({ zapret: { gameFilter: old } });
    } catch (rollbackError) { log.error('ZAPRET', `Откат игрового фильтра не удался: ${rollbackError.message}`); }
    throw e;
  }
  try {
    const restart = await restartAfterSettingChange();
    return { ok: true, mode, restarted: restart.restarted, result: restart.result };
  } catch (e) {
    return { ok: false, applied: true, mode, restarted: false, code: e.code, error: e.message, result: e.result };
  }
}

async function setIpsetMode(mode) {
  if (!['loaded', 'any', 'none'].includes(mode)) throw new Error('Неверный режим IPset');
  const d = dir();
  if (!valid(d)) throw new Error('Сначала установите Zapret в разделе «Обновления».');
  const file = path.join(lists(d), 'ipset-all.txt');
  const before = fs.existsSync(file) ? fs.readFileSync(file) : null;
  const oldMode = config.get().zapret.ipsetMode;
  // Не сохраняем выбор, пока файл не переключён. При ошибке и интерфейс, и
  // настройки остаются на прежнем значении вместо ложного «успеха».
  applyIpsetMode(d, mode);
  try {
    config.patch({ zapret: { ipsetMode: mode } });
    invalidateHeavy();
  } catch (e) {
    try {
      if (before === null) fs.rmSync(file, { force: true });
      else fs.writeFileSync(file, before);
      config.patch({ zapret: { ipsetMode: oldMode } });
      invalidateHeavy();
    } catch (rollbackError) {
      log.error('ZAPRET', `Откат режима IPset не удался: ${rollbackError.message}`);
    }
    throw e;
  }
  try {
    const restart = await restartAfterSettingChange();
    return { ok: true, mode, restarted: restart.restarted, result: restart.result };
  } catch (e) {
    return { ok: false, applied: true, mode, restarted: false, code: e.code, error: e.message, result: e.result };
  }
}

function toggleCheckUpdates(on) {
  const p = path.join(dir(), 'utils', 'check_updates.enabled');
  try {
    ensureDir(path.dirname(p));
    if (on) fs.writeFileSync(p, '', 'utf8');
    else if (fs.existsSync(p)) fs.unlinkSync(p);
  } catch (_) {}
  return { ok: true, on };
}

/* Поиск уже распакованного zapret (портативный режим / ручной путь) */
function detectExisting() {
  const cands = [];
  const cfg = config.get();
  const roots = [path.join(paths().userData, 'zapret'), path.dirname(process.execPath), process.cwd()];
  if (cfg.zapret.installDir) roots.unshift(cfg.zapret.installDir);
  for (const r of roots) {
    if (!fs.existsSync(r)) continue;
    for (const f of findFiles(r, n => n.toLowerCase() === 'winws.exe')) cands.push(path.dirname(path.dirname(f)));
  }
  return { found: [...new Set(cands)], current: dir(), valid: valid() };
}

module.exports = {
  WINWS, WINWS2, WINWS_ALL, ZAPRET_VERSION, latestRelease, dir, valid, lists, batPath, installedVersion,
  /* выбор версии */
  channel, setChannel, availableVersions, engineName, enginePath, usesLua,
  listStrategies, statusStrategies, versions,
  releaseKnown: () => (releaseCache ? releaseCache.version : null), exeVersion,
  heavyStats, invalidateHeavy,
  install, start, stop, restart, status, setStrategy, setGameFilter, setIpsetMode,
  setYoutubeWsMode, setActiveFakes, restoreActiveFakes, applyYoutubeWsMode, readYoutubeWsMode,
  activeFakesState, invalidateActiveFakes, YOUTUBE_WS_MODES, ACTIVE_FAKE_TARGETS,
  applyGameFilterFile, readGameFilter, ipsetState, applyIpsetMode, updateIpset, updateHosts,
  commitStagedInstall,
  readList, writeList, listInfo, LIST_FILES, installService, removeService,
  clearDiscordCache, diagnostics, toggleCheckUpdates, detectExisting, validateRanges,
  parseBatArgs, serviceCommandLine, syncUserLists, waitForPids, ensureUserLists, copyDir, repair, listsOk, referencedLists, invalidateListRefs, fillLists, listNeedsFill,
  driverState, driverCheck, removeDriver, driverDiagnostics, driverErrorHint, driverFile, checkSignature,
  spawnWinws, startAsService, removeConflictingDriver, driverServiceInfo, verifyDriverLoads, driverBlockedReason, preflight, explainOutput, explainExit, decodeConsole, driverMissingHint, lastRunInfo, tokenizeArgs
};
