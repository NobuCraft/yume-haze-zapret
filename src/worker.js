'use strict';
/*
 * Отдельный процесс для всего, что раньше подвешивало окно:
 *  - установка Zapret (скачивание + распаковка),
 *  - обновления компонентов,
 *  - проверки обновлений и сетевые пробы,
 *  - чистка кэша Discord и разбор больших списков.
 *
 * Запускается через utilityProcess.fork() из main.js. Окно в это время
 * продолжает перерисовываться, поэтому «Не отвечает» больше не появляется.
 */
const path = require('path');
const util = require('./util');
const config = require('./config');

let pathsReady = false;
function prepare(msg) {
  if (pathsReady) return;
  if (msg.paths) util.setPaths(msg.paths);
  if (msg.settings) config.adopt && config.adopt(msg.settings);
  pathsReady = true;
}

const handlers = {
  async ping() { return { ok: true, at: Date.now() }; },

  async zapretInstall(payload) {
    const zapret = require('./zapret');
    // version приходит из интерфейса: пользователь сам выбирает релиз Flowseal
    return zapret.install({ onProgress: payload && payload.onProgress, version: payload && payload.version });
  },

  /* Список версий Flowseal (кэш 10 минут) — сеть не должна трогать UI-поток */
  async zapretVersions(payload) {
    const zapret = require('./zapret');
    return { list: await zapret.availableVersions({ force: !!(payload && payload.force) }) };
  },

  async zapretSetChannel(payload) {
    const zapret = require('./zapret');
    return zapret.setChannel(payload && payload.version, { onProgress: payload && payload.onProgress });
  },

  async updateCheck() {
    const updates = require('./updates');
    return updates.check({ force: true });
  },

  async netQuick(payload) {
    const net = require('./net');
    return net.quickTest({ scope: payload.scope || 'fast' });
  },

  async discordCache() {
    return require('./zapret').clearDiscordCache();
  },

  async listInfo() {
    const lists = require('./lists');
    return lists.info();
  }
};

process.parentPort.on('message', async (e) => {
  const msg = e && e.data ? e.data : e;
  const { id, op, payload } = msg || {};
  let result = null;
  try {
    prepare(msg);
    const fn = handlers[op];
    if (!fn) throw new Error('неизвестная операция: ' + op);
    result = await fn(payload || {});
  } catch (err) {
    result = { ok: false, error: err && err.message ? err.message : String(err) };
  }
  try { process.parentPort.postMessage({ id, result }); } catch (_) {}
});

process.on('uncaughtException', (e) => {
  try { process.parentPort.postMessage({ id: null, result: { ok: false, error: 'worker: ' + e.message } }); } catch (_) {}
});
