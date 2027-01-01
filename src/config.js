'use strict';
/* Конфигурация приложения: значения по умолчанию, валидация, миграция, сброс */
const fs = require('fs');
const path = require('path');
const { writeJson, ensureDir, randomHex, paths } = require('./util');

const SETTINGS_FILE = () => path.join(paths().userData, 'settings.json');

function defaults() {
  return {
    version: 7,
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
      clearDiscordCache: true,
      youtubeWsMode: 'ws-disorder'          // disabled | ws-fake | ws-disorder | ws-disorder2 (Zapret 2.x)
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
      alwaysAdmin: false,                      // при обычном запуске запрашивает стандартный UAC
      accent: ['#b9a2ff', '#ff9fcb'],
      animations: true,
      /* Оформление вынесено в отдельный объект, чтобы старая Accent-настройка
         продолжала работать после миграции с версий 2.4.x. */
      customization: {
        theme: 'dream',                 // dream | mono | white | black | custom
        background: 'grid',             // grid | stars | snow | none | photo
        density: 'compact',             // компактная плотность — единственный вариант
        radius: 'round',                // круглые углы — единственный вариант
        /* Отдельная палитра всего интерфейса. app.accent ниже относится
           только к кнопкам и не перезаписывает цвета этой палитры. */
        palette: {
          bg: '#08070f', bg2: '#0e0c18', panel: '#141220',
          txt: '#ece9f7', muted: '#8f8aa8', line: '#b9a2ff'
        },
        photoPath: null,                // управляемая главным процессом фотография фона
        font: 'system',                 // legacy settings; элемент скрыт
        surface: 'glass',               // legacy settings; прозрачность управляется blur
        fontScale: 'normal',            // legacy settings; элемент скрыт
        sidebar: 'full',                // legacy settings; элемент скрыт
        blur: true,
        sidebarCompact: false,          // legacy compatibility
        mascot: '夢',                   // legacy settings; опция маскот удалена
        motion: 'normal'                // legacy settings; элемент скрыт
      },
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

const CUSTOMIZATION_ENUMS = {
  theme: ['dream', 'mono', 'white', 'black', 'custom'],
  background: ['grid', 'stars', 'snow', 'none', 'photo'],
  font: ['system', 'rounded', 'mono', 'serif'],
  density: ['compact'],
  radius: ['round'],
  surface: ['glass', 'solid'],
  fontScale: ['small', 'normal', 'large'],
  sidebar: ['full', 'compact', 'icons'],
  motion: ['normal', 'slow', 'fast']
};
const THEME_ALIASES = {
  light: 'white', paper: 'white', dark: 'black', midnight: 'black',
  neon: 'dream', sunset: 'dream', aurora: 'dream', sakura: 'dream',
  forest: 'dream', newyear: 'dream'
};
const BACKGROUND_ALIASES = { nebula: 'grid', aurora: 'grid', mesh: 'grid', flat: 'none' };
const PALETTE_KEYS = ['bg', 'bg2', 'panel', 'txt', 'muted', 'line'];
const FALLBACK_PALETTE = {
  bg: '#08070f', bg2: '#0e0c18', panel: '#141220',
  txt: '#ece9f7', muted: '#8f8aa8', line: '#b9a2ff'
};
const MASCOTS = ['夢', '✦', '☾', '★', '◆', '❖'];

function normalizeHex(value) {
  const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(String(value || ''));
  if (!m) return null;
  let h = m[1].toLowerCase();
  if (h.length === 3) h = h.split('').map(c => c + c).join('');
  return '#' + h;
}
function normalizePalette(value, base = FALLBACK_PALETTE) {
  const input = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const out = { ...FALLBACK_PALETTE, ...base };
  for (const key of PALETTE_KEYS) out[key] = normalizeHex(input[key]) || normalizeHex(out[key]) || FALLBACK_PALETTE[key];
  return out;
}

function normalizeCustomization(value, base) {
  const input = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const out = { ...base, ...input };
  out.theme = THEME_ALIASES[out.theme] || out.theme;
  out.background = BACKGROUND_ALIASES[out.background] || out.background;
  if (!Object.prototype.hasOwnProperty.call(input, 'sidebar') && input.sidebarCompact === true) out.sidebar = 'icons';
  for (const [key, allowed] of Object.entries(CUSTOMIZATION_ENUMS)) {
    if (!allowed.includes(out[key])) out[key] = key === 'sidebar' && input.sidebarCompact === true ? 'icons' : base[key];
  }
  // Эти два параметра намеренно фиксированы по последнему уточнению пользователя.
  out.density = 'compact';
  out.radius = 'round';
  out.palette = normalizePalette(input.palette, base.palette || FALLBACK_PALETTE);
  out.photoPath = typeof out.photoPath === 'string' && out.photoPath ? out.photoPath : null;
  for (const key of ['blur', 'sidebarCompact']) out[key] = typeof out[key] === 'boolean' ? out[key] : base[key];
  // Keep the old boolean readable during migration, while the three-way mode is canonical.
  out.sidebarCompact = out.sidebar !== 'full';
  out.mascot = MASCOTS.includes(out.mascot) ? out.mascot : base.mascot;
  return out;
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
  // Миграция appearance-схемы 2.4.x в кастомизатор 2.5.x, если пользователь
  // обновляется с предыдущего UI, где параметры жили в app.appearance.
  if (saved.app && saved.app.appearance && !saved.app.customization) {
    const a = saved.app.appearance;
    const themeMap = { ...THEME_ALIASES, dream: 'dream', mono: 'mono', white: 'white', black: 'black', custom: 'custom' };
    const backgroundMap = { ...BACKGROUND_ALIASES, grid: 'grid', stars: 'stars', snow: 'snow', none: 'none', photo: 'photo' };
    saved.app.customization = {
      theme: themeMap[a.theme] || 'dream', background: backgroundMap[a.background] || 'grid',
      surface: ['glass', 'solid'].includes(a.surface) ? a.surface : 'glass',
      density: 'compact', radius: 'round', palette: normalizePalette(a.palette, FALLBACK_PALETTE),
      photoPath: typeof a.photoPath === 'string' && a.photoPath ? a.photoPath : null,
      fontScale: ['small', 'normal', 'large'].includes(a.fontScale) ? a.fontScale : 'normal',
      sidebar: ['full', 'compact', 'icons'].includes(a.sidebar) ? a.sidebar : 'full'
    };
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
  if (!['disabled', 'ws-fake', 'ws-disorder', 'ws-disorder2'].includes(out.zapret.youtubeWsMode)) out.zapret.youtubeWsMode = d.zapret.youtubeWsMode;
  if (!['off', 'tcp', 'udp', 'all'].includes(out.zapret.gameFilter.mode)) out.zapret.gameFilter.mode = d.zapret.gameFilter.mode;
  for (const k of ['tcp', 'udp']) if (typeof out.zapret.gameFilter[k] !== 'string') out.zapret.gameFilter[k] = d.zapret.gameFilter[k];
  if (!['stable', 'beta'].includes(out.app.updateChannel)) out.app.updateChannel = d.app.updateChannel;
  if (typeof out.app.alwaysAdmin !== 'boolean') out.app.alwaysAdmin = d.app.alwaysAdmin;
  if (!Array.isArray(out.app.accent) || out.app.accent.length !== 2 || out.app.accent.some(c => !/^#[0-9a-f]{6}$/i.test(String(c)))) {
    out.app.accent = [...d.app.accent];
  }
  out.app.customization = normalizeCustomization(out.app.customization, d.app.customization);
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
  cfg = validate(merge(get(), p || {}), defaults());
  if (cfg.tg.secret && !/^[0-9a-f]{32}$/i.test(cfg.tg.secret)) cfg.tg.secret = randomHex(16);
  return save();
}

function reset(section) {
  const d = defaults();
  if (!section) cfg = d;
  else if (section === 'customization') {
    cfg.app.customization = { ...d.app.customization };
    cfg.app.accent = [...d.app.accent];
    cfg.app.animations = d.app.animations;
  } else cfg[section] = d[section];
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
  defaults, load, get, save, patch, reset, normalizeCustomization,
  zapretDir, zapretValid, zapretListsDir, tgBin, SETTINGS_FILE
};
