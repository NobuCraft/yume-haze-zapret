'use strict';
/* Конфигурация приложения: значения по умолчанию, валидация, миграция, сброс */
const fs = require('fs');
const path = require('path');
const { writeJson, ensureDir, randomHex, paths } = require('./util');

const SETTINGS_FILE = () => path.join(paths().userData, 'settings.json');

function defaults() {
  return {
    version: 4,
    zapret: {
      installDir: null,                       // null → <userData>/zapret
      binPath: null,                          // необязательный путь к zapret вручную
      strategy: 'general.bat',
      channel: null,                          // null → последняя стабильная версия Flowseal
      gameFilter: { mode: 'off', tcp: '1024-65535', udp: '1024-65535' },
      ipsetMode: 'loaded',                    // loaded | any | none
      lists: {
        user: '# Свои сайты: один домен на строку\n',
        exclude: '# Исключения: обход не применяется\n',
        ipExclude: '# 203.0.113.113/32\n'
      },
      checkUpdates: true,
      clearDiscordCache: true
    },
    tg: {
      binPath: null,                          // null → <userData>/tgws
      host: '127.0.0.1',
      port: 1443,
      poolSize: 4,
      secret: '',
      cfproxy: true,
      h2: true,
      noSecure: false,
      fakeTlsDomain: '',
      cfproxyDomain: '',
      dcIp: ['2:149.154.167.220', '4:149.154.167.220'],
      verbose: false,
      autostartWithApp: true,
      portable: true
    },
    app: {
      repo: 'NobuCraft/yume-haze-zapret',     // репозиторий оболочки: по нему проверяем обновления
      runAtLogin: false,
      startMinimized: false,
      closeToTray: true,
      notifications: true,
      testOnStart: true,
      autostartServices: false,               // поднимать Zapret+TG при старте Yume Haze
      accent: ['#b9a2ff', '#ff9fcb'],
      animations: true,
      language: 'ru',
      autoUpdateCheck: true,
      autoInstall: false,
      updateChannel: 'stable',                  // stable | beta (opt-in canary)
      canaryEnabled: true,                       // feature flag; off => beta feed blocked
      useMirror: true,
      logMaxMb: 5
    },
    history: { tests: [], picks: [], events: [] }
  };
}

let cfg = null;

function load() {
  const d = defaults();
  const file = SETTINGS_FILE();
  let saved = {};
  if (fs.existsSync(file)) {
    try {
      const raw = fs.readFileSync(file, 'utf8');
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('settings.json must contain an object');
      saved = parsed;
      const oldVersion = Number.isInteger(parsed.version) ? parsed.version : 0;
      if (oldVersion < d.version) {
        const backup = `${file}.bak.v${oldVersion}`;
        if (!fs.existsSync(backup)) fs.copyFileSync(file, backup);
      }
    } catch (e) {
      const corrupt = `${file}.corrupt-${Date.now()}`;
      try { fs.copyFileSync(file, corrupt); } catch (_) {}
      const backups = fs.readdirSync(path.dirname(file)).filter(n => /^settings\.json\.bak\.v\d+$/.test(n)).sort().reverse();
      let restored = false;
      for (const name of backups) {
        try {
          const candidate = JSON.parse(fs.readFileSync(path.join(path.dirname(file), name), 'utf8'));
          if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) { saved = candidate; restored = true; break; }
        } catch (_) {}
      }
      if (!restored) saved = {};
      console.warn(`[CONFIG] Повреждён settings.json (${e.message}); использую ${restored ? 'резервную копию' : 'настройки по умолчанию'}. Сохранён: ${corrupt}`);
    }
  }
  cfg = validate(merge(d, saved), d);
  if (!cfg.tg.secret || !/^[0-9a-f]{32}$/i.test(cfg.tg.secret)) cfg.tg.secret = randomHex(16);
  save();
  return cfg;
}

function validate(value, d = defaults()) {
  const out = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  for (const section of ['zapret', 'tg', 'app', 'history']) {
    if (!out[section] || typeof out[section] !== 'object' || Array.isArray(out[section])) out[section] = { ...d[section] };
  }
  if (!out.zapret.gameFilter || typeof out.zapret.gameFilter !== 'object' || Array.isArray(out.zapret.gameFilter)) out.zapret.gameFilter = { ...d.zapret.gameFilter };
  if (!out.zapret.lists || typeof out.zapret.lists !== 'object' || Array.isArray(out.zapret.lists)) out.zapret.lists = { ...d.zapret.lists };
  if (!['loaded', 'any', 'none'].includes(out.zapret.ipsetMode)) out.zapret.ipsetMode = d.zapret.ipsetMode;
  if (!['off', 'tcp', 'udp', 'all'].includes(out.zapret.gameFilter.mode)) out.zapret.gameFilter.mode = d.zapret.gameFilter.mode;
  for (const k of ['tcp', 'udp']) if (typeof out.zapret.gameFilter[k] !== 'string') out.zapret.gameFilter[k] = d.zapret.gameFilter[k];
  if (!['stable', 'beta'].includes(out.app.updateChannel)) out.app.updateChannel = d.app.updateChannel;
  if (!Number.isFinite(Number(out.tg.port)) || Number(out.tg.port) < 1 || Number(out.tg.port) > 65535) out.tg.port = d.tg.port;
  out.tg.port = Number(out.tg.port);
  if (!Array.isArray(out.tg.dcIp) || out.tg.dcIp.some(v => typeof v !== 'string')) out.tg.dcIp = [...d.tg.dcIp];
  if (!/^[0-9a-f]{32}$/i.test(String(out.tg.secret || ''))) out.tg.secret = randomHex(16);
  out.version = d.version;
  return out;
}

function merge(base, extra) {
  if (Array.isArray(base)) return Array.isArray(extra) ? extra : base;
  if (base && typeof base === 'object') {
    const out = { ...base };
    if (extra && typeof extra === 'object') {
      for (const k of Object.keys(extra)) {
        out[k] = k in base ? merge(base[k], extra[k]) : extra[k];
      }
    }
    return out;
  }
  return extra === undefined ? base : extra;
}

function get() {
  if (!cfg) load();
  return cfg;
}

function save() {
  if (!cfg) return cfg;
  ensureDir(paths().userData);
  writeJson(SETTINGS_FILE(), cfg);
  return cfg;
}

/* Точечное обновление: patch({ zapret: { strategy: 'x' } }) */
function patch(p) {
  cfg = merge(get(), p || {});
  if (cfg.tg.secret && !/^[0-9a-f]{32}$/i.test(cfg.tg.secret)) cfg.tg.secret = randomHex(16);
  return save();
}

function reset(section) {
  const d = defaults();
  if (!section) cfg = d;
  else cfg[section] = d[section];
  if (!cfg.tg.secret || !/^[0-9a-f]{32}$/i.test(cfg.tg.secret)) cfg.tg.secret = randomHex(16);
  save();
  return cfg;
}

/* Каталоги, производные от настроек */
function zapretDir() {
  const c = get();
  if (c.zapret.binPath) return c.zapret.binPath;
  if (c.zapret.installDir) return c.zapret.installDir;
  return path.join(paths().userData, 'zapret');
}

function zapretValid(dir = zapretDir()) {
  return fs.existsSync(path.join(dir, 'bin', 'winws.exe'));
}

function zapretListsDir(dir = zapretDir()) { return path.join(dir, 'lists'); }

function tgBin() {
  const c = get();
  if (c.tg.binPath) return c.tg.binPath;
  return path.join(paths().userData, 'tgws', 'TgWsProxy.exe');
}

module.exports = {
  defaults, load, get, save, patch, reset,
  zapretDir, zapretValid, zapretListsDir, tgBin, SETTINGS_FILE
};
