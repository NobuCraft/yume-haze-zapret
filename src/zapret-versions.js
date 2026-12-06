'use strict';
/*
 * Версии (каналы) Zapret — Flowseal/zapret-discord-youtube.
 *
 * Пользователь сам выбирает версию в разделе «Обновления». Разные релизы Flowseal
 * устроены по-разному, поэтому описание движка хранится здесь, а не угадывается:
 *
 *   1.10.x  — bin\winws.exe,   аргументы --dpi-desync, без Lua
 *   2.0.x   — bin\winws2.exe,  аргументы --lua-desync + --lua-init, каталог lua\
 *
 * Список версий берётся из GitHub (releases?per_page=30), кэш — 10 минут.
 * Если GitHub не отвечает, отдаём закреплённый список FALLBACK.
 */
const { getJson } = require('./util');
const config = require('./config');
const log = require('./logger');

const REPO = 'Flowseal/zapret-discord-youtube';
const RELEASES_API = `https://api.github.com/repos/${REPO}/releases?per_page=30`;

/* Движки: ключ — имя исполняемого файла в bin\ */
const ENGINES = {
  'winws.exe': { key: 'winws', title: 'winws.exe (1.10.x)', lua: false, family: '1.x' },
  'winws2.exe': { key: 'winws2', title: 'winws2.exe (2.0.x)', lua: true, family: '2.x' }
};

/* Если GitHub недоступен — ставим то, что проверено руками */
const FALLBACK = [
  { version: '2.0.0', prerelease: false, engine: 'winws2.exe', url: zipUrl('2.0.0'), notes: '', publishedAt: null },
  { version: '1.10.4', prerelease: false, engine: 'winws.exe', url: zipUrl('1.10.4'), notes: '', publishedAt: null }
];

function zipUrl(v) { return `https://github.com/${REPO}/releases/download/${v}/zapret-discord-youtube-${v}.zip`; }

let cache = null;

/* Какое имя exe у этой версии — по номеру (2.x → winws2.exe) */
function engineFor(version) {
  const major = parseInt(String(version).split('.')[0], 10) || 0;
  return major >= 2 ? 'winws2.exe' : 'winws.exe';
}

function normalize(release) {
  const version = String(release.tag_name || release.version || '').replace(/^v/, '');
  const assets = release.assets || [];
  const asset = assets.find(a => new RegExp(`zapret-discord-youtube.*\\.zip$`, 'i').test(a.name))
    || assets.find(a => /\.zip$/i.test(a.name));
  return {
    version,
    tag: release.tag_name || version,
    prerelease: !!release.prerelease,
    draft: !!release.draft,
    engine: engineFor(version),
    url: asset ? asset.browser_download_url : zipUrl(version),
    page: release.html_url || `https://github.com/${REPO}/releases/tag/${version}`,
    notes: release.body || '',
    publishedAt: release.published_at || null,
    size: asset ? asset.size : null
  };
}

/* Все доступные версии (новые сверху), включая предрелизы — их помечаем флагом */
async function list({ force = false } = {}) {
  if (!force && cache && Date.now() - cache.at < 10 * 60 * 1000) return cache;
  try {
    const rels = await getJson(RELEASES_API, config.get().app.useMirror);
    const list = (Array.isArray(rels) ? rels : [rels])
      .filter(r => r && r.tag_name && !r.draft)
      .map(normalize)
      .filter(r => r.version);
    if (!list.length) throw new Error('GitHub вернул пустой список релизов');
    cache = { at: Date.now(), list, byVersion: Object.fromEntries(list.map(r => [r.version, r])) };
    log.tech('ZAPRET', `версии Flowseal: ${list.map(r => r.version).slice(0, 6).join(', ')}…`);
    return cache;
  } catch (e) {
    log.warn('ZAPRET', 'Список версий недоступен (' + e.message + ') — беру закреплённые');
    const list = FALLBACK.map(r => ({ ...r, tag: r.version, draft: false, page: '', size: null }));
    cache = { at: Date.now(), list, byVersion: Object.fromEntries(list.map(r => [r.version, r])), fallback: true };
    return cache;
  }
}

/* Описание конкретной версии (для установки) */
async function info(version, { force = false } = {}) {
  const c = await list({ force });
  if (!version) {
    const stable = c.list.find(r => !r.prerelease) || c.list[0];
    return stable;
  }
  if (c.byVersion[version]) return c.byVersion[version];
  // версии нет в кэше (например, кэш старый) — пробуем прямой адрес
  return {
    version, tag: version, prerelease: false, engine: engineFor(version),
    url: zipUrl(version), page: `https://github.com/${REPO}/releases/tag/${version}`,
    notes: '', publishedAt: null, size: null, notListed: true
  };
}

/* Версия, которую ставим по умолчанию: последний стабильный релиз */
async function latestStable({ force = false } = {}) {
  const c = await list({ force });
  return c.list.find(r => !r.prerelease) || c.list[0];
}

function engineTitle(exe) { return (ENGINES[exe] || { title: exe }).title; }
function engineUsesLua(exe) { return !!(ENGINES[exe] && ENGINES[exe].lua); }

module.exports = {
  REPO, ENGINES, FALLBACK, zipUrl,
  list, info, latestStable, engineFor, engineTitle, engineUsesLua, normalize
};
