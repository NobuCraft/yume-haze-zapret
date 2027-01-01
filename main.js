'use strict';
/* Yume Haze Zapret — главный процесс */
const { app, BrowserWindow, Tray, Menu, ipcMain, shell, clipboard, Notification, nativeImage, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const util = require('./src/util');
const config = require('./src/config');
const log = require('./src/logger');
const zapret = require('./src/zapret');
const tgws = require('./src/tgws');
const net = require('./src/net');
const updates = require('./src/updates');
const shellUpdater = require('./src/shell-updater');
const handoff = require('./src/handoff');
const persistentAdmin = require('./src/persistent-admin');


const IS_WIN = process.platform === 'win32';
let win = null;
let tray = null;
let quitting = false;
let loginItemState = null;
let singleInstanceHeld = false;
let singleInstanceHandlerRegistered = false;
let incomingHandoff = null;

app.setName('Yume Haze Zapret');
if (process.platform === 'win32') app.setAppUserModelId('app.yumehaze.zapret');

/* ---------- единичный экземпляр ---------- */
function onSecondInstance(_e, argv) {
  showWindow();
  const cmd = deepLinkFrom(argv);
  if (cmd) runDeepLink(cmd);
}

function acquireSingleInstance({ quitOnFailure = true } = {}) {
  if (singleInstanceHeld) return true;
  let acquired = false;
  try { acquired = app.requestSingleInstanceLock(); }
  catch (e) { log.warn('APP', 'single-instance lock: ' + e.message); }
  if (!acquired) {
    if (quitOnFailure) app.quit();
    return false;
  }
  singleInstanceHeld = true;
  if (!singleInstanceHandlerRegistered) {
    app.on('second-instance', onSecondInstance);
    singleInstanceHandlerRegistered = true;
  }
  return true;
}

function releaseSingleInstance() {
  if (!singleInstanceHeld) return;
  try { app.releaseSingleInstanceLock(); }
  finally { singleInstanceHeld = false; }
}

async function restoreSingleInstance() {
  // During a failed handoff the new copy may still own the lock for a short
  // time.  Wait for its ABORT/exit instead of falsely reporting success.
  for (let attempt = 0; attempt < 24; attempt++) {
    if (acquireSingleInstance({ quitOnFailure: false })) return true;
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  log.error('APP', 'Не удалось восстановить single-instance lock после handoff');
  return false;
}

/* ---------- пути ---------- */
function initPaths() {
  const userData = app.getPath('userData');
  const p = {
    userData,
    logs: path.join(userData, 'logs'),
    cache: path.join(userData, 'cache'),
    downloads: path.join(userData, 'downloads'),
    temp: path.join(userData, 'temp')
  };
  for (const v of Object.values(p)) util.ensureDir(v);
  util.setPaths(p);
  return p;
}

/* ---------- окно ---------- */
function createWindow() {
  win = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 1040,
    minHeight: 680,
    show: false,
    frame: false,
    paintWhenInitiallyHidden: false,
    backgroundColor: '#0a0912',
    title: 'Yume Haze Zapret',
    icon: path.join(__dirname, 'res', 'icon.ico'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
      // фоновые вкладки/окна не должны душиться таймерами — нам нужен стабильный опрос
      backgroundThrottling: false
    }
  });

  win.loadFile(path.join(__dirname, 'renderer', 'index.html')).catch(e => {
    log.error('UI', 'Не удалось загрузить renderer: ' + e.message);
    if (incomingHandoff) failIncomingHandoff('Не удалось загрузить интерфейс: ' + e.message);
  });
  win.webContents.on('did-fail-load', (_event, errorCode, errorDescription, _url, isMainFrame) => {
    if (isMainFrame && incomingHandoff) failIncomingHandoff(`Не удалось загрузить интерфейс (${errorCode}: ${errorDescription}).`);
  });
  win.webContents.on('render-process-gone', (_event, details) => {
    if (incomingHandoff) failIncomingHandoff('Renderer новой копии завершился до готовности: ' + (details.reason || 'неизвестная причина'));
  });
  let shown = false;
  const reveal = () => {
    if (shown) return;
    shown = true;
    const cfg = config.get();
    const hiddenArg = process.argv.includes('--hidden') || process.argv.includes('--autostart');
    if (cfg.app.startMinimized || hiddenArg) { win.hide(); uiOnScreen = false; } else { showWindow(); uiOnScreen = true; }
    pushState();
  };
  win.once('ready-to-show', reveal);
  win.on('show', () => { uiOnScreen = true; pushState(); });
  win.on('hide', () => { uiOnScreen = false; });
  win.on('minimize', () => { uiOnScreen = false; });
  win.on('restore', () => { uiOnScreen = true; pushState(); });
  // страховка: на части драйверов/в удалённом сеансе ready-to-show может не прийти
  setTimeout(reveal, 2500);

  win.on('close', e => {
    const cfg = config.get();
    if (!quitting && cfg.app.closeToTray !== false) {
      e.preventDefault();
      win.hide();
      uiOnScreen = false;
      notify('Yume Haze свернут в трей', 'Службы продолжают работать в фоне');
    }
  });
  win.on('closed', () => { win = null; });
  win.on('maximize', () => send('ui:maximized', { maximized: true }));
  win.on('unmaximize', () => send('ui:maximized', { maximized: false }));
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isAllowedExternalURL(url)) shell.openExternal(url).catch(() => {});
    return { action: 'deny' };
  });
  // Renderer must never navigate away from the bundled local interface.
  win.webContents.on('will-navigate', event => event.preventDefault());
}

function showWindow() {
  if (!win) return createWindow();
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function send(channel, payload) {
  if (win && !win.isDestroyed()) {
    try { win.webContents.send(channel, payload); } catch (_) {}
  }
}

function isAllowedExternalURL(value) {
  try {
    const parsed = new URL(String(value));
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') return Boolean(parsed.hostname);
    // Telegram deep links are used only for the explicit proxy-connection action.
    return parsed.protocol === 'tg:' && parsed.hostname === 'proxy';
  } catch (_) { return false; }
}

function notify(title, body) {
  if (!config.get().app.notifications || !Notification.isSupported()) return;
  try { new Notification({ title, body, icon: path.join(__dirname, 'res', 'icon.ico') }).show(); } catch (_) {}
}

/* ---------- трей ---------- */
function trayIcon() {
  const candidates = [
    path.join(__dirname, 'renderer', 'assets', 'tray.png'),
    path.join(__dirname, 'res', 'icon.png')
  ];
  for (const p of candidates) {
    try {
      const img = nativeImage.createFromPath(p);
      if (!img.isEmpty()) return img.resize({ width: 16, height: 16 });
    } catch (_) {}
  }
  // Final fallback: never construct Tray with an empty image if packaging omitted assets.
  return nativeImage.createFromDataURL('data:image/svg+xml;charset=utf-8,' + encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 32 32"><rect x="1" y="1" width="30" height="30" rx="9" fill="#b9a2ff"/><path d="M8 8h16v3H11v4h11v3H11v6H8z" fill="#120e20"/></svg>'
  ));
}

function buildTray() {
  // Один Tray на всё время жизни приложения: пересоздание на каждом тике статуса
  // мигало значком и иногда теряло обработчики/позицию иконки в Windows.
  if (tray) return tray;
  tray = new Tray(trayIcon());
  tray.setToolTip('Yume Haze Zapret');
  // Left-click opens the window; Electron shows the assigned native menu on right-click.
  tray.on('click', () => showWindow());
  tray.on('double-click', () => showWindow());
  return tray;
}

async function refreshTray() {
  try {
    const icon = buildTray();
    const cfg = config.get();
    const [z, t] = await Promise.all([zapret.status(), tgws.status()]);
    const tip = `Yume Haze Zapret\nZapret: ${z.running ? 'включён' : 'выключен'}${z.installed ? ` · ${z.version || ''} · ${z.strategy}` : ' · не установлен'}\nДвижок: ${z.engine || 'не установлен'}\nПрокси: ${t.running ? 'включён' : 'выключен'} · порт ${cfg.tg.port}`;
    icon.setToolTip(tip.slice(0, 127));

    const runAction = async (label, action) => {
      try {
        const result = await action();
        if (result && result.ok === false) {
          const error = (result.elevation && result.elevation.error) || result.error;
          if (error) notify('Не удалось выполнить действие', error);
        }
      } catch (e) { log.error('TRAY', `${label}: ${e.message}`); notify('Не удалось выполнить действие', e.message); }
      pushState();
      await refreshTray();
    };
    const strategies = (z.strategies || []).map(s => ({
      label: `${s.file === z.strategy ? '✓ ' : ''}${s.name || s.file.replace(/\.bat$/i, '')}`,
      type: 'radio',
      checked: s.file === z.strategy,
      click: () => runAction('Смена стратегии', async () => {
        try { await zapret.setStrategy(s.file); }
        catch (e) {
          if (e.code !== 'ELEVATION_REQUIRED') throw e;
          const elevation = await requestElevation('restart');
          if (!elevation.ok) notify('Не удалось получить права', elevation.error);
        }
      })
    }));

    const menu = Menu.buildFromTemplate([
      { label: `Yume Haze Zapret · ${z.running ? 'работает' : 'остановлен'}`, enabled: false },
      { label: z.installed ? `${z.version || 'Zapret'} · ${z.engine || ''}` : 'Zapret не установлен', enabled: false },
      { type: 'separator' },
      { label: 'Открыть окно', click: () => showWindow() },
      { label: z.running ? 'Остановить Zapret' : 'Включить Zapret', enabled: z.installed, click: () => runAction('Zapret', async () => {
        if (z.running) await zapret.stop();
        else await startZapret();
      }) },
      { label: 'Перезапустить Zapret', enabled: z.installed, click: () => runAction('Перезапуск Zapret', async () => {
        if (await util.isAdmin()) await zapret.restart();
        else await startZapret({ action: 'restart' });
      }) },
      { label: 'Выбрать стратегию', enabled: strategies.length > 0, submenu: strategies },
      { label: 'Починить списки Zapret', enabled: z.installed, click: () => runAction('Починка списков', async () => {
        const r = await zapret.repair();
        notify(r.ok ? 'Проверка списков завершена' : 'Не удалось починить списки',
          r.repaired && r.repaired.length ? `Восстановлено: ${r.repaired.join(', ')}` : (r.error || 'Списки уже в порядке'));
      }) },
      { type: 'separator' },
      { label: t.running ? 'Остановить TG WS Proxy' : 'Включить TG WS Proxy', click: () => runAction('TG WS Proxy', async () => {
        t.running ? await tgws.stop() : await tgws.start();
      }) },
      { label: 'Копировать ссылку прокси', click: () => { clipboard.writeText(tgws.link()); notify('Ссылка скопирована', tgws.link()); } },
      { type: 'separator' },
      { label: 'Быстрая проверка доступности', click: () => runAction('Проверка сети', async () => {
        const r = await net.quickTest({ scope: 'fast' });
        notify(`Проверка: ${r.score}/100`, r.services.map(s => s.name + ' ' + s.ok + '/' + s.total).join(' · '));
      }) },
      { label: 'Открыть журнал', click: () => { showWindow(); setTimeout(() => send('nav:go', { page: 'console' }), 350); } },
      { type: 'separator' },
      { label: 'Выход', click: () => { quitting = true; app.quit(); } }
    ]);
    icon.setContextMenu(menu);
  } catch (e) { log.tech('TRAY', 'Не удалось обновить меню: ' + e.message); }
}

/* ---------- состояние ---------- */
let pushTimer = null;
/* Окно реально на экране? Пока свёрнуто/скрыто, интерфейсу нечего перерисовывать,
   поэтому снимок состояния отправляем реже и без тяжёлых полей. */
let uiOnScreen = false;
let lastDrvAt = 0;        // когда последний раз считали диагностику драйвера
let cachedDrv = null;
let pushBusy = false;     // тяжёлый снимок уже считается — не наслаиваем
let pushQueued = false;
function pushState() {
  clearTimeout(pushTimer);
  pushTimer = setTimeout(async () => {
    // Раньше одновременно могло идти несколько снимков (тик 4 с, кнопка, трей):
    // каждый поднимал tasklist/sc/PowerShell, и главный процесс «толстел».
    if (pushBusy) { pushQueued = true; return; }
    pushBusy = true;
    try {
      const [z, t] = await Promise.all([zapret.status(), tgws.status()]);
      // Диагностику драйвера (PowerShell для проверки подписи + sc query) гоняем только
      // при открытом окне и не чаще раза в минуту — раньше она шла в каждом тике.
      let drv = null;
      if (uiOnScreen && Date.now() - lastDrvAt > 60000) {
        lastDrvAt = Date.now();
        try { drv = await zapret.driverDiagnostics(); cachedDrv = drv; } catch (_) { drv = null; }
      } else {
        drv = cachedDrv;
      }
      send('state', {
        zapret: z, tg: t, settings: config.get(),
        // журнал (до 400 записей) нужен только открытому интерфейсу
        logs: uiOnScreen ? log.list() : [],
        update: updateInfo ? updates.pendingCount(updateInfo) : 0,
        shellUpdate: shellUpdater.status(),
        admin: await util.isAdmin(),
        persistentAdminSupported: !persistentAdminSupportError(),
        persistentAdminReason: persistentAdminSupportError(),
        driver: drv ? { service: drv.service, version: drv.sys && drv.sys.version, sys: drv.sys, dll: drv.dll, signature: drv.signature, running: drv.running, ok: drv.ok, hint: drv.hint } : null,
        heartbeat: Date.now()
      });
    } catch (e) { log.error('APP', 'состояние: ' + e.message); }
    finally {
      pushBusy = false;
      if (pushQueued) { pushQueued = false; pushState(); }
    }
  }, 120);
}

let updateInfo = null;

/* ---------- IPC ---------- */
function ok(data = {}) { return { ok: true, ...data }; }
function fail(e) {
  const msg = typeof e === 'string' ? e : (e && e.message ? e.message : String(e));
  log.error('ERR', msg);
  return { ok: false, error: msg };
}

function wrap(fn) {
  return async (_e, ...args) => {
    try { return await fn(...args); } catch (e) { return fail(e); }
  };
}

/* Фон хранится как управляемый PNG в userData. Renderer получает data URL,
   поэтому CSP img-src 'self' data: остаётся без file:// и внешних ресурсов. */
function storeBackgroundImage(source) {
  let image = nativeImage.createFromPath(source);
  if (image.isEmpty()) throw new Error('Выберите поддерживаемое изображение PNG, JPG или WEBP');
  const size = image.getSize();
  const scale = Math.min(1, 1920 / Math.max(1, size.width), 1080 / Math.max(1, size.height));
  if (scale < 1) {
    image = image.resize({
      width: Math.max(1, Math.round(size.width * scale)),
      height: Math.max(1, Math.round(size.height * scale))
    });
  }
  const dir = path.join(util.paths().userData, 'backgrounds');
  util.ensureDir(dir);
  const dest = path.join(dir, 'background.png');
  fs.writeFileSync(dest, image.toPNG());
  return { path: dest, dataUrl: image.toDataURL() };
}
function readBackgroundImage(file) {
  if (!file) return null;
  try {
    const image = nativeImage.createFromPath(file);
    return image.isEmpty() ? null : image.toDataURL();
  } catch (_) { return null; }
}

async function runShellUpdate(action) {
  const r = action === 'rollback'
    ? await shellUpdater.rollback({ onProgress: p => send('progress', { target: 'shell', ...p }) })
    : await shellUpdater.install({ onProgress: p => send('progress', { target: 'shell', ...p }) });
  if (r && r.ok) {
    // The external job waits for this process. Give the IPC response a moment
    // to reach the renderer before closing Electron.
    quitting = true;
    setTimeout(() => app.quit(), 700);
  }
  return r;
}

/* ---------- повышение прав (UAC) ---------- */
let pendingAction = null;   // команда, которую выполним после перезапуска от админа
let elevateAskAt = 0;       // чтобы не спамить UAC

function deepLinkFrom(argv) {
  const raw = (argv || []).find(a => typeof a === 'string' && a.startsWith('yh-zapret://'));
  if (!raw) return null;
  const [name, value] = raw.replace('yh-zapret://', '').split('=');
  return { name: (name || '').replace(/\/+$/, ''), value: value === undefined ? null : decodeURIComponent(value) };
}

function persistentAdminSupportError() {
  return persistentAdmin.supportError(IS_WIN);
}

async function setPersistentAdmin(enabled) {
  const result = persistentAdmin.savePersistentAdmin(enabled, { config, isWindows: IS_WIN });
  if (result.ok) {
    if (result.enabled) log.ok('APP', 'Постоянный запуск включён: при обычном запуске будет показан стандартный UAC');
    else log.info('APP', 'Постоянный запуск отключён');
  } else {
    log.error('APP', result.error);
  }
  return result;
}

function quitAfterHandoff() {
  quitting = true;
  setTimeout(() => app.quit(), 150);
}

async function redirectToPersistentAdmin() {
  if (!IS_WIN || !config.get().app.alwaysAdmin || await util.isAdmin({ force: true })) return false;
  // Use the same Start-Process -Verb RunAs path as other UAC requests.  This
  // redirect only launches a new copy; it does not manage operating-system tasks.
  const result = await requestElevation('enable-admin');
  if (result.ok && !result.alreadyElevated) {
    log.info('APP', 'Elevated-копия подтверждена после стандартного UAC');
    return true;
  }
  if (!result.ok) log.warn('APP', 'Стандартный UAC не подтверждён: ' + result.error);
  return false;
}

async function runDeepLink(cmd) {
  if (!cmd) return;
  log.info('APP', `Команда от предыдущего экземпляра: ${cmd.name}${cmd.value ? ' ' + cmd.value : ''}`);
  try {
    if (cmd.name === 'enable-admin' || cmd.name === 'disable-admin') {
      const desired = cmd.name === 'enable-admin';
      const saveAndReport = async () => {
        const result = await setPersistentAdmin(desired);
        if (result.ok) notify(desired ? 'Постоянный запуск включён' : 'Постоянный запуск отключён', desired
          ? 'При следующем обычном запуске Windows покажет стандартный UAC.'
          : 'Автоматический elevated-запуск отключён, приложение останется работать.');
        else await dialog.showMessageBox(win || undefined, { type: 'error', title: 'Не удалось изменить постоянный запуск', message: result.error });
        pushState();
        return result;
      };

      // Disabling is just a preference change and must not ask for UAC.
      if (!desired) {
        if (!config.get().app.alwaysAdmin) { pushState(); return; }
        await saveAndReport();
        return;
      }

      if (await util.isAdmin({ force: true })) {
        if (!config.get().app.alwaysAdmin) await saveAndReport();
        else pushState();
        return;
      }

      // Enabling is committed only by the elevated copy after UAC approval.
      const elevation = await requestElevation('enable-admin');
      if (elevation.ok && !elevation.restarted) await saveAndReport();
      else if (!elevation.ok) {
        await dialog.showMessageBox(win || undefined, { type: 'error', title: 'Не удалось изменить постоянный запуск', message: elevation.error });
      }
      return;
    } else if (cmd.name === 'start') await startZapret();
    else if (cmd.name === 'restart') { await startZapret({ interactive: false, action: 'restart' }) || await zapret.restart(); pushState(); refreshTray(); }
    else if (cmd.name === 'toggle') { await startZapret(); }
    else if (cmd.name === 'driver') {
      const r = await zapret.driverCheck();
      log.info('ZAPRET', r.ok ? 'Драйвер WinDivert проверен: работает' : 'Драйвер: ' + r.error);
      if (r.ok && config.get().zapret.autostartServices) await startZapret({ interactive: false });
      pushState();
    }
  } catch (e) { log.error('ERR', e.message); }
}

/* Запускает Zapret; при нехватке прав — предлагает UAC и перезапускает приложение
   уже с правами, передавая ему отложенную команду. */
async function startZapret({ interactive = true, action = 'start' } = {}) {
  try {
    const r = await zapret.start();
    pushState(); refreshTray();
    return r;
  } catch (e) {
    if (e.code !== 'ELEVATION_REQUIRED') throw e;
    log.warn('APP', 'Нет прав администратора — требуется повышение (UAC)');
    if (!interactive) return { ok: false, code: 'ELEVATION_REQUIRED', error: e.message };
    const res = await requestElevation(action);
    return { ok: false, code: 'ELEVATION_REQUIRED', elevation: res, error: e.message };
  }
}

function handoffPipePath(token) { return handoff.handoffPipePath(token); }

async function createElevationHandoff(token) {
  const channel = new handoff.HandoffServer(token);
  await channel.listen();
  return channel;
}

function getIncomingHandoffInfo() {
  const direct = process.argv.find(value => /^--handoff-[a-f0-9]{32}$/.test(value));
  if (direct) return { token: direct.slice('--handoff-'.length), direct: true };
  return { token: null };
}

async function setupIncomingHandoff(info) {
  if (!info.token) return true;
  if (!IS_WIN) {
    log.warn('APP', 'Handoff доступен только в Windows');
    return false;
  }
  const state = {
    ...info,
    client: new handoff.HandoffClient(info.token),
    applying: false,
    appliedCommand: null,
    failed: false,
    failureMessage: '',
    readySent: false,
    quitScheduled: false,
    abortRequested: false
  };
  incomingHandoff = state;
  state.client.onAbort(() => abortIncomingHandoff());
  state.client.onDisconnect(() => {
    if (!state.readySent) failIncomingHandoff('Соединение с исходным окном прервалось до готовности интерфейса.');
  });
  try {
    await state.client.connect(5000);
    return true;
  } catch (e) {
    await failIncomingHandoff(`Не удалось связаться с исходным окном: ${e.message}`);
    return false;
  }
}

async function rollbackIncomingCommand() {
  const state = incomingHandoff;
  // A startup redirect may be a no-op because alwaysAdmin was already set.
  // Never roll back a preference that this handoff did not actually change.
  if (!state || !state.appliedCommand) return '';
  const restore = state.appliedCommand === 'disable-admin';
  const result = await setPersistentAdmin(restore);
  if (result.ok) {
    state.appliedCommand = null;
    return '';
  }
  log.error('APP', 'Не удалось откатить операцию handoff: ' + result.error);
  return result.error;
}

async function finalizeIncomingFailure(message, { force = false } = {}) {
  const state = incomingHandoff;
  if (!state || state.quitScheduled || (state.readySent && !force)) return;
  state.failed = true;
  state.failureMessage = message;
  // Wait for the preference operation before rolling it back.
  if (state.applying) return;
  state.quitScheduled = true;
  const rollbackError = await rollbackIncomingCommand();
  releaseSingleInstance();
  const fullMessage = rollbackError ? `${message} Откат также не удался: ${rollbackError}` : message;
  if (state.client && !state.client.errorSent) {
    try { await state.client.sendError(fullMessage); } catch (_) {}
  }
  state.client.close();
  setTimeout(() => app.quit(), 150);
}

async function failIncomingHandoff(message) {
  await finalizeIncomingFailure(message, { force: false });
}

async function abortIncomingHandoff() {
  if (!incomingHandoff) return;
  incomingHandoff.abortRequested = true;
  // ABORT is also meaningful after READY: it closes the race where the old
  // process timed out just as the new renderer became ready.
  await finalizeIncomingFailure('Исходное окно отменило handoff. Текущее окно сохранено.', { force: true });
}

async function signalElevationHandoff() {
  const state = incomingHandoff;
  if (!state) return { ok: true, noop: true };
  if (state.failed) return { ok: false, error: state.failureMessage };
  if (state.readySent) return { ok: true };
  try {
    await state.client.sendReady();
    state.readySent = true;
    if (state.abortRequested) await abortIncomingHandoff();
    return { ok: true };
  } catch (e) {
    await failIncomingHandoff(`Не удалось подтвердить готовность интерфейса: ${e.message}`);
    return { ok: false, error: e.message };
  }
}

async function preparePersistentBootCommand(cmd) {
  if (!cmd || !['enable-admin', 'disable-admin'].includes(cmd.name)) return { handled: false, ok: true };
  const desired = cmd.name === 'enable-admin';
  const state = incomingHandoff;
  const fail = async (error) => {
    if (state) await failIncomingHandoff(error);
    return { handled: true, ok: false, fatal: Boolean(state), error };
  };

  // A handoff for enable-admin must be a genuinely elevated copy.  In
  // particular, do not accept a no-op setting change from an unelevated copy.
  if (desired) {
    let admin = false;
    try { admin = await util.isAdmin({ force: true }); } catch (e) {
      return fail(`Не удалось проверить права elevated-копии: ${e.message}`);
    }
    if (!admin) return fail('Elevated-копия не получила права администратора. Настройка не изменена.');
  }

  if (config.get().app.alwaysAdmin === desired) return { handled: true, ok: true, noop: true };
  if (!state) {
    // Direct deep links are handled by runDeepLink after the window exists.
    // Disabling is safe without elevation; enabling must go through UAC.
    if (desired) return fail('Для включения постоянного запуска подтвердите стандартный UAC.');
    try {
      const result = await setPersistentAdmin(false);
      return { handled: true, ...result };
    } catch (e) { return { handled: true, ok: false, error: e.message }; }
  }

  state.applying = true;
  let result;
  try {
    result = await setPersistentAdmin(desired);
    if (result.ok) state.appliedCommand = cmd.name;
  } catch (e) {
    result = { ok: false, error: e.message };
  }
  state.applying = false;
  if (state.failed) {
    await finalizeIncomingFailure(state.failureMessage, { force: true });
    return { handled: true, ok: false, fatal: true, error: state.failureMessage };
  }
  if (!result.ok) {
    return fail(result.error || 'Не удалось сохранить настройку запуска.');
  }
  return { handled: true, ok: true };
}

async function requestElevation(action, { ask = true } = {}) {
  if (!IS_WIN) return { ok: false, error: 'Повышение прав доступно только в Windows' };
  if (!['enable-admin', 'disable-admin', 'start', 'restart', 'toggle', 'driver', 'zapret'].includes(action)) return { ok: false, error: 'Неизвестное действие для повышения прав' };
  if (await util.isAdmin({ force: true })) return { ok: true, alreadyElevated: true };
  if (Date.now() - elevateAskAt < 12000) return { ok: false, error: 'Окно UAC уже открыто' };
  elevateAskAt = Date.now();

  if (ask && !['enable-admin', 'disable-admin'].includes(action)) {
    const { response } = await dialog.showMessageBox(win || undefined, {
      type: 'question',
      title: 'Нужны права администратора',
      message: `Zapret (${zapret.engineName()}) загружает драйвер WinDivert — без прав администратора Windows пищит и обход не запускается.`,
      detail: 'Перезапустить Yume Haze с правами администратора? Приложение сохранит состояние и сразу включит Zapret.',
      buttons: ['Перезапустить с правами', 'Отмена'],
      defaultId: 0,
      cancelId: 1,
      noLink: true,
      icon: nativeImage.createFromPath(path.join(__dirname, 'res', 'icon.png'))
    });
    if (response !== 0) return { ok: false, error: 'Пользователь отменил повышение прав' };
  }

  log.info('APP', `Запуск с правами администратора (UAC), действие: ${action}…`);
  const token = crypto.randomBytes(16).toString('hex');
  const args = ['--elevated', `yh-zapret://${action}`, `--handoff-${token}`];
  const persistent = action === 'enable-admin' || action === 'disable-admin';
  const result = await handoff.runOutgoingHandoff({
    token,
    createServer: () => createElevationHandoff(token),
    releaseLock: releaseSingleInstance,
    restoreLock: restoreSingleInstance,
    // __dirname can point inside app.asar in a packaged Electron app.  UAC
    // requires a real directory here, not the archive file path.
    launch: () => util.relaunchElevated(args, path.dirname(process.execPath)),
    quit: quitAfterHandoff,
    timeout: persistent ? 120000 : 45000,
    timeoutMessage: persistent
      ? 'Elevated-копия не сохранила настройку и не подтвердила интерфейс. Текущее окно сохранено.'
      : 'Новая копия не подтвердила инициализацию интерфейса. Текущее окно сохранено.'
  });
  if (!result.ok) {
    const message = result.error || 'Повышенный запуск не выполнен.';
    result.error = /Текущее окно|текущее окно/.test(message) ? message : `${message} Текущее окно сохранено.`;
    log.warn('APP', 'Повышенный запуск не выполнен: ' + result.error);
  }
  return result;
}

function registerIpc() {
  /* общее */
  ipcMain.handle('app:elevate', wrap(async (action) => requestElevation(action || 'start')));
  ipcMain.handle('app:togglePersistentAdmin', wrap(async () => {
    const enabled = !!config.get().app.alwaysAdmin;
    const desired = !enabled;
    const unsupported = desired ? persistentAdminSupportError() : '';
    if (unsupported) return { ok: false, error: unsupported };
    let result;
    if (!desired) {
      // Disabling only changes the preference; it needs no administrator rights.
      result = await setPersistentAdmin(false);
    } else if (await util.isAdmin({ force: true })) {
      result = await setPersistentAdmin(true);
    } else {
      // Enabling always goes through the normal Windows UAC prompt.  The
      // elevated copy saves the preference after the user approves UAC.
      result = await requestElevation('enable-admin');
      if (result.ok && result.alreadyElevated) result = await setPersistentAdmin(true);
    }
    if (result.ok && !result.restarted) { pushState(); refreshTray(); }
    return result;
  }));
  ipcMain.handle('app:ui-ready', wrap(async () => signalElevationHandoff()));
  ipcMain.handle('app:ui-failed', wrap(async (message) => {
    const text = String(message || 'Неизвестная ошибка renderer').slice(0, 800);
    log.error('UI', text);
    if (incomingHandoff) await failIncomingHandoff(`Не удалось инициализировать интерфейс: ${text}`);
    return ok();
  }));
  ipcMain.handle('app:minimized', wrap(async () => ok({ value: !uiOnScreen })));

  ipcMain.handle('app:info', wrap(async () => ok({
    version: require('./package.json').version,
    platform: process.platform,
    admin: await util.isAdmin(),
    persistentAdminSupported: !persistentAdminSupportError(),
    persistentAdminReason: persistentAdminSupportError(),
    paths: util.paths(),
    zapretVersion: zapret.installedVersion() || zapret.ZAPRET_VERSION,
    /* версия Flowseal, которую ставим по умолчанию (её можно сменить в «Обновлениях») */
    zapretChannel: zapret.channel(),
    engine: zapret.engineName(),
    strategies: zapret.statusStrategies().length,
    tgVersion: tgws.installedVersion() || tgws.PINNED_VERSION,
    shellUpdate: shellUpdater.status()
  })));

  ipcMain.handle('app:state', wrap(async () => {
    const [z, t] = await Promise.all([zapret.status(), tgws.status()]);
    let drv = null;
    try { drv = await zapret.driverDiagnostics(); } catch (_) {}
    return ok({
      zapret: z, tg: t, settings: config.get(), logs: log.list(),
      update: updateInfo ? updates.pendingCount(updateInfo) : 0,
      shellUpdate: shellUpdater.status(),
      admin: await util.isAdmin(),
      persistentAdminSupported: !persistentAdminSupportError(),
      persistentAdminReason: persistentAdminSupportError(),
      driver: drv ? { service: drv.service, version: drv.sys && drv.sys.version, sys: drv.sys, dll: drv.dll, signature: drv.signature, running: drv.running, ok: drv.ok, hint: drv.hint } : null
    });
  }));

  ipcMain.handle('ui:minimize', () => { win && win.minimize(); return ok(); });
  ipcMain.handle('ui:maximize', () => {
    if (!win) return ok();
    win.isMaximized() ? win.unmaximize() : win.maximize();
    return ok({ maximized: win.isMaximized() });
  });
  ipcMain.handle('ui:close', () => {
    const cfg = config.get();
    if (cfg.app.closeToTray !== false) { win && win.hide(); uiOnScreen = false; return ok({ hidden: true }); }
    quitting = true; app.quit(); return ok({ hidden: false });
  });

  ipcMain.handle('shell:open', wrap(async (url) => {
    if (!isAllowedExternalURL(url)) throw new Error('Разрешены только веб-ссылки и ссылки Telegram proxy');
    await shell.openExternal(url);
    log.info('APP', 'Открыта ссылка: ' + url);
    return ok();
  }));
  ipcMain.handle('clipboard:write', wrap(async (text) => { clipboard.writeText(String(text || '')); return ok(); }));
  ipcMain.handle('shell:showItem', wrap(async (p) => { shell.showItemInFolder(p); return ok(); }));
  ipcMain.handle('shell:openPath', wrap(async (p) => { if (fs.existsSync(p)) shell.openPath(p); return ok(); }));
  ipcMain.handle('dialog:dir', wrap(async () => {
    const r = await dialog.showOpenDialog(win, { properties: ['openDirectory'] });
    return ok({ path: r.canceled ? null : r.filePaths[0] });
  }));
  ipcMain.handle('dialog:background', wrap(async () => {
    const r = await dialog.showOpenDialog(win, {
      properties: ['openFile'],
      filters: [{ name: 'Изображения', extensions: ['png', 'jpg', 'jpeg', 'webp', 'bmp', 'gif'] }]
    });
    if (r.canceled || !r.filePaths.length) return ok({ canceled: true });
    const saved = storeBackgroundImage(r.filePaths[0]);
    const settings = config.patch({ app: { customization: { background: 'photo', photoPath: saved.path } } });
    pushState();
    return ok({ path: saved.path, dataUrl: saved.dataUrl, settings });
  }));
  ipcMain.handle('app:backgroundPhoto', wrap(async () => {
    const file = config.get().app.customization.photoPath;
    return ok({ path: file || null, dataUrl: readBackgroundImage(file) });
  }));

  /* настройки */
  ipcMain.handle('settings:get', wrap(async () => ok({ settings: config.get() })));
  ipcMain.handle('settings:patch', wrap(async (patch) => {
    const cfg = config.patch(patch);
    // настройки TG влияют на запущенный прокси — перезапускаем, чтобы config.json обновился
    if (patch && patch.tg) {
      try {
        const t = await tgws.status();
        if (t.running) {
          log.info('TG', 'Настройки прокси изменены — перезапускаю');
          await tgws.restart();
          pushState();
        }
      } catch (e) { log.warn('TG', 'Перезапуск после смены настроек: ' + e.message); }
    }
    if (patch && patch.app && 'runAtLogin' in patch.app) applyLoginItem(cfg.app.runAtLogin);
    if (patch && patch.app && 'closeToTray' in patch.app) { /* применяется при закрытии */ }
    log.info('APP', 'Настройки сохранены');
    pushState();
    return ok({ settings: cfg });
  }));
  ipcMain.handle('settings:reset', wrap(async (section) => {
    const cfg = config.reset(section);
    applyLoginItem(cfg.app.runAtLogin);
    log.warn('APP', section ? `Сброшены настройки раздела ${section}` : 'Сброшены все настройки');
    pushState();
    return ok({ settings: cfg });
  }));

  /* zapret */
  ipcMain.handle('zapret:status', wrap(async () => ok({ status: await zapret.status() })));
  ipcMain.handle('zapret:start', wrap(async () => {
    const r = await startZapret();
    if (r && r.ok === false && r.output) log.tech('ZAPRET', 'вывод winws.exe: ' + String(r.output).slice(0, 1500));
    return ok(r);
  }));
  ipcMain.handle('zapret:stop', wrap(async () => {
    const r = await zapret.stop();
    pushState(); refreshTray();
    return ok(r);
  }));
  ipcMain.handle('zapret:restart', wrap(async () => {
    log.info('ZAPRET', 'Перезапуск…');
    if (!(await util.isAdmin())) return ok(await startZapret({ action: 'restart' }));
    const r = await zapret.restart();
    pushState(); refreshTray();
    return ok(r);
  }));
  ipcMain.handle('zapret:toggle', wrap(async (on) => {
    const r = on ? await startZapret({ action: 'toggle' }) : await zapret.stop();
    pushState(); refreshTray();
    return ok(r);
  }));
  ipcMain.handle('zapret:setStrategy', wrap(async (file) => {
    const r = await zapret.setStrategy(file);
    pushState();
    return ok(r);
  }));
  ipcMain.handle('zapret:gameFilter', wrap(async (gf) => {
    const r = await zapret.setGameFilter(gf);
    pushState();
    return ok(r);
  }));
  ipcMain.handle('zapret:ipset', wrap(async (mode) => {
    const r = await zapret.setIpsetMode(mode);
    pushState();
    return ok(r);
  }));
  ipcMain.handle('zapret:youtubeWs', wrap(async (mode) => {
    const r = await zapret.setYoutubeWsMode(mode);
    pushState();
    return ok(r);
  }));
  ipcMain.handle('zapret:activeFakes', wrap(async (files) => {
    const r = await zapret.setActiveFakes(files || {});
    pushState();
    return ok(r);
  }));
  ipcMain.handle('zapret:restoreActiveFakes', wrap(async () => {
    const r = await zapret.restoreActiveFakes();
    pushState();
    return ok(r);
  }));
  ipcMain.handle('zapret:updateIpset', wrap(async () => { const r = await zapret.updateIpset(); pushState(); return ok(r); }));
  ipcMain.handle('zapret:updateHosts', wrap(async () => ok(await zapret.updateHosts({ apply: false }))));
  ipcMain.handle('zapret:readList', wrap(async (kind) => ok({ text: zapret.readList(kind) })));
  ipcMain.handle('zapret:writeList', wrap(async (kind, text) => { const r = await zapret.writeList(kind, text); pushState(); return ok(r); }));
  ipcMain.handle('zapret:installService', wrap(async () => { const r = await zapret.installService(); pushState(); return ok(r); }));
  ipcMain.handle('zapret:removeService', wrap(async () => { const r = await zapret.removeService(); pushState(); return ok(r); }));
  ipcMain.handle('zapret:clearDiscord', wrap(async () => { const r = await zapret.clearDiscordCache(); return ok(r); }));
  ipcMain.handle('zapret:preflight', wrap(async () => ok(await zapret.preflight())));
  ipcMain.handle('zapret:repair', wrap(async () => { const r = await zapret.repair({ restart: true }); pushState(); return ok(r); }));
  ipcMain.handle('zapret:lastRun', wrap(async () => ok({ run: zapret.lastRunInfo() })));
  ipcMain.handle('zapret:revealBat', wrap(async (file) => {
    const p = zapret.batPath(file || config.get().zapret.strategy);
    shell.showItemInFolder(p);
    return ok({ path: p });
  }));
  ipcMain.handle('zapret:driver', wrap(async () => ok(await zapret.driverDiagnostics())));
  ipcMain.handle('zapret:driverCheck', wrap(async () => {
    try {
      const r = await zapret.driverCheck();
      pushState();
      return ok(r);
    } catch (e) {
      if (e.code === 'ELEVATION_REQUIRED') {
        const el = await requestElevation('driver');
        return ok({ ok: false, code: 'ELEVATION_REQUIRED', elevation: el, error: e.message });
      }
      throw e;
    }
  }));
  // «Убрать службу и перезапустить»: удаляем мешающую службу WinDivert и сразу
  // стартуем стратегию — драйвер загрузит сам winws.exe.
  ipcMain.handle('zapret:driverFix', wrap(async () => {
    try {
      const fix = await zapret.removeConflictingDriver();
      log.info('APP', 'Служба WinDivert: ' + (fix.ok ? 'удалена' : `осталась (${fix.state})`));
      const r = await startZapret();
      pushState(); refreshTray();
      return ok({ ...r, fix });
    } catch (e) {
      if (e.code === 'ELEVATION_REQUIRED') {
        const el = await requestElevation('driver');
        return ok({ ok: false, code: 'ELEVATION_REQUIRED', elevation: el, error: e.message });
      }
      throw e;
    }
  }));
  // «Запустить через службу Windows» — запуск без опоры на драйвер, установленный вручную
  ipcMain.handle('zapret:startAsService', wrap(async () => {
    try {
      const r = await zapret.startAsService(config.get().zapret.strategy);
      pushState(); refreshTray();
      return ok(r);
    } catch (e) {
      if (e.code === 'ELEVATION_REQUIRED') {
        const el = await requestElevation('zapret');
        return ok({ ok: false, code: 'ELEVATION_REQUIRED', elevation: el, error: e.message });
      }
      throw e;
    }
  }));
  ipcMain.handle('zapret:diagnostics', wrap(async () => ok(await zapret.diagnostics())));
  ipcMain.handle('zapret:checkUpdates', wrap(async (on) => ok(zapret.toggleCheckUpdates(!!on))));
  ipcMain.handle('zapret:detect', wrap(async () => ok(zapret.detectExisting())));
  ipcMain.handle('zapret:setDir', wrap(async (dir) => {
    if (dir && !fs.existsSync(path.join(dir, 'bin', 'winws.exe')) && !fs.existsSync(dir)) throw new Error('Папка не существует');
    config.patch({ zapret: { installDir: dir || null, binPath: null } });
    log.info('ZAPRET', 'Папка zapret: ' + (dir || 'по умолчанию'));
    pushState();
    return ok({ dir: zapret.dir() });
  }));
  ipcMain.handle('zapret:install', wrap(async () => {
    const r = await zapret.install({ onProgress: p => send('progress', { target: 'zapret', ...p }) });
    pushState();
    return ok(r);
  }));

  /* tg ws proxy */
  ipcMain.handle('tg:status', wrap(async () => ok({ status: await tgws.status() })));
  ipcMain.handle('tg:start', wrap(async () => {
    const r = await tgws.start();
    pushState(); refreshTray();
    return ok(r);
  }));
  ipcMain.handle('tg:stop', wrap(async () => { const r = await tgws.stop(); pushState(); refreshTray(); return ok(r); }));
  ipcMain.handle('tg:restart', wrap(async () => { const r = await tgws.restart(); pushState(); return ok(r); }));
  ipcMain.handle('tg:toggle', wrap(async (on) => {
    const r = on ? await tgws.start() : await tgws.stop();
    pushState(); refreshTray();
    return ok(r);
  }));
  ipcMain.handle('tg:save', wrap(async (patch) => { const r = await tgws.saveSettings(patch); pushState(); return ok(r); }));
  ipcMain.handle('tg:newSecret', wrap(async () => { const r = await tgws.newSecret(); pushState(); return ok(r); }));
  ipcMain.handle('tg:link', wrap(async () => ok({ link: tgws.link(), linkEe: tgws.link({ ee: true }) })));
  ipcMain.handle('tg:copyLink', wrap(async () => { clipboard.writeText(tgws.link()); log.info('TG', 'Ссылка скопирована'); return ok({ link: tgws.link() }); }));
  ipcMain.handle('tg:openTelegram', wrap(async () => {
    await shell.openExternal(tgws.link());
    log.info('TG', 'Открываю ссылку в Telegram');
    return ok();
  }));
  ipcMain.handle('tg:pingDc', wrap(async () => ok(await tgws.pingDc())));
  ipcMain.handle('tg:dcStatus', wrap(async () => ok(await tgws.dcStatus())));
  ipcMain.handle('tg:diagnostics', wrap(async () => ok(await tgws.diagnostics())));
  ipcMain.handle('tg:install', wrap(async () => {
    const r = await tgws.install({ onProgress: p => send('progress', { target: 'tg', ...p }) });
    pushState();
    return ok(r);
  }));
  ipcMain.handle('tg:setPath', wrap(async (p) => {
    config.patch({ tg: { binPath: p || null } });
    pushState();
    return ok({ path: tgws.bin() });
  }));

  /* тесты */
  ipcMain.handle('test:quick', wrap(async (scope) => {
    const r = await net.quickTest({ scope: scope || 'all' });
    pushState();
    return ok(r);
  }));
  ipcMain.handle('test:pick', wrap(async (opts) => {
    const p = await net.autoPick(opts || {});
    pushState();
    return ok({ pick: p });
  }));
  ipcMain.handle('test:pickStop', wrap(async () => ok(net.pickStop())));
  ipcMain.handle('test:pickState', wrap(async () => ok(net.getPickState())));
  ipcMain.handle('test:history', wrap(async () => ok(net.history())));
  ipcMain.handle('test:historyClear', wrap(async (what) => ok(net.historyClear(what))));
  ipcMain.handle('test:applyStrategy', wrap(async (file) => { const r = await net.applyStrategy(file); pushState(); return ok(r); }));

  /* обновления */
  ipcMain.handle('updates:check', wrap(async (force) => {
    send('progress', { target: 'updates', stage: 'checking', text: 'Проверяю GitHub' });
    updateInfo = await updates.check({ force: !!force });
    pushState();
    return ok({ info: updateInfo });
  }));
  ipcMain.handle('updates:checkComponents', wrap(async (force) => {
    // принудительно обновляем кэш релизов Zapret и TG, затем проверяем заново
    try { await zapret.latestRelease({ force: true }); } catch (_) {}
    try { await require('./src/tgws').latestRelease(); } catch (_) {}
    updateInfo = await updates.check({ force: true });
    pushState();
    return ok({ info: updateInfo });
  }));
  ipcMain.handle('updates:shellStatus', wrap(async () => ok({ shell: shellUpdater.status() })));
  ipcMain.handle('updates:shellInstall', wrap(async () => ok(await runShellUpdate('install'))));
  ipcMain.handle('updates:shellRollback', wrap(async () => ok(await runShellUpdate('rollback'))));
  ipcMain.handle('updates:installAll', wrap(async () => {
    const r = await updates.updateAll({ onProgress: p => send('progress', { target: 'updates', ...p }) });
    updateInfo = await updates.check({ force: true });
    pushState(); refreshTray();
    return ok(r);
  }));
  ipcMain.handle('updates:install', wrap(async (arg) => {
    // старый вызов — строка 'zapret'; новый — { target, version }
    const target = typeof arg === 'string' ? arg : (arg && arg.target);
    const wantVersion = typeof arg === 'object' && arg ? arg.version : null;
    if (target === 'shell') return ok(await runShellUpdate('install'));
    if (target === 'zapret') {
      const r = await zapret.install({ version: wantVersion, onProgress: p => send('progress', { target: 'zapret', ...p }) });
      updateInfo = await updates.check({ force: true });
      pushState();
      return ok(r);
    }
    if (target === 'tg') {
      const r = await tgws.install({ onProgress: p => send('progress', { target: 'tg', ...p }) });
      updateInfo = await updates.check({ force: true });
      pushState();
      return ok(r);
    }
    const r = await updates.updateAll({ onProgress: p => send('progress', { target: 'all', ...p }) });
    updateInfo = await updates.check({ force: true });
    pushState();
    return ok(r);
  }));

  /* ---- выбор версии Zapret ---- */
  ipcMain.handle('zapret:versions', wrap(async (force) => {
    const list = await zapret.availableVersions({ force: !!force });
    return ok({ list, channel: zapret.channel(), installed: zapret.installedVersion(), engine: zapret.engineName() });
  }));
  ipcMain.handle('zapret:setChannel', wrap(async (version) => {
    log.info('ZAPRET', 'Смена версии Zapret: ' + version);
    const r = await zapret.setChannel(version, { onProgress: p => send('progress', { target: 'zapret', ...p }) });
    updateInfo = await updates.check({ force: true });
    pushState(); refreshTray();
    return ok(r);
  }));

  /* журнал */
  ipcMain.handle('logs:list', wrap(async (filter) => ok({ entries: log.list(filter || {}) })));
  ipcMain.handle('logs:clear', wrap(async () => { log.clear(); pushState(); return ok(); }));
  ipcMain.handle('logs:text', wrap(async () => ok({ text: log.text() })));
  ipcMain.handle('logs:file', wrap(async () => ok({ path: path.join(util.paths().logs, 'app.log') })));
}

/* ---------- автозапуск ---------- */
function applyLoginItem(on) {
  if (!IS_WIN && process.platform !== 'darwin') return;
  try {
    const args = [];
    if (!app.isPackaged) args.push(path.join(__dirname));
    args.push('--hidden');
    // Use Electron's normal login item only.  In particular, do not create a
    // highest-privilege operating-system task behind the user's back.
    app.setLoginItemSettings({ openAtLogin: Boolean(on), path: process.execPath, args });
    loginItemState = Boolean(on);
    log.info('APP', on ? 'Обычный автозапуск включён' : 'Автозапуск отключён');
  } catch (e) {
    loginItemState = false;
    log.warn('APP', 'Автозапуск: ' + e.message);
  }
}


/* ---------- авто-запуск служб ---------- */
async function startServicesIfNeeded() {
  const cfg = config.get();
  if (!cfg.app.autostartServices) return;
  try {
    if (zapret.valid()) {
      if (!(await util.isAdmin())) {
        log.warn('APP', 'Автозапуск Zapret пропущен: приложение запущено без прав администратора');
        notify('Нужны права администратора', 'Zapret не запустится без WinDivert — нажмите «Перезапустить с правами» в окне программы.');
      } else {
        await zapret.start();
        log.info('APP', 'Zapret запущен вместе с приложением');
      }
    }
  } catch (e) { log.warn('ZAPRET', 'Автозапуск: ' + e.message); }
  try {
    if (tgws.exeExists() && cfg.tg.autostartWithApp) {
      await tgws.start();
      log.info('APP', 'TG WS Proxy запущен вместе с приложением');
    }
  } catch (e) { log.warn('TG', 'Автозапуск: ' + e.message); }
  if (cfg.app.testOnStart) {
    setTimeout(() => net.quickTest({ scope: 'fast' }).then(r => {
      notify('Проверка при запуске', `${r.score}/100`);
      pushState();
    }).catch(() => {}), 4000);
  }
  pushState();
}

/* ---------- жизненный цикл ---------- */
/* ---------- отзывчивость интерфейса ---------- */
/*
 * Причина «Не отвечает» на 2–3 секунды (найдено в 2.2.2):
 *  - pushState() каждые 4 с дергал sc.exe/PowerShell, а диагностика драйвера
 *    внутри него — ещё и execFileSync: главный процесс стоял, окно не перерисовывалось;
 *  - любая длинная IPC-операция (установка, обновление, тест скорости) выполнялась
 *    в том же потоке, что и отрисовка окна.
 * Решение: скрипты обслуживания вынесены в utilityProcess (отдельный процесс),
 * а «пульс» отвечает интерфейсу даже во время тяжёлых операций.
 */
let worker = null;
function ensureWorker() {
  if (worker || !app.isPackaged && process.env.YH_NO_WORKER === '1') return worker;
  try {
    const { utilityProcess } = require('electron');
    worker = utilityProcess.fork(path.join(__dirname, 'src', 'worker.js'), [], {
      serviceName: 'Yume Haze: обслуживание',
      stdio: 'ignore'
    });
    worker.on('exit', (code) => { log.warn('APP', 'Фоновый процесс завершился: ' + code); worker = null; });
  } catch (e) { log.warn('APP', 'Фоновый процесс недоступен: ' + e.message); }
  return worker;
}

/* Длительные операции обслуживания: в отдельном процессе, чтобы окно не ждало */
function runInWorker(op, payload = {}, timeout = 120000) {
  return new Promise((resolve) => {
    const w = ensureWorker();
    if (!w) return resolve(null);          // нет процесса — вызывающий сам решит, что делать
    const id = Math.random().toString(36).slice(2);
    let done = false;
    const onMsg = (msg) => {
      if (!msg || msg.id !== id) return;
      done = true;
      w.off('message', onMsg);
      resolve(msg.result);
    };
    w.on('message', onMsg);
    w.postMessage({ id, op, payload, paths: util.paths(), settings: config.get() });
    setTimeout(() => {
      if (done) return;
      w.off('message', onMsg);
      resolve(null);
    }, timeout);
  });
}

app.whenReady().then(async () => {
  initPaths();
  config.load();
  const incomingInfo = getIncomingHandoffInfo();
  const bootCmd = deepLinkFrom(process.argv);
  // Only a handoff command is prepared before the window.  A direct deep link
  // must go through runDeepLink so enabling still asks for UAC.
  const persistentBoot = Boolean(incomingInfo.token && bootCmd && ['enable-admin', 'disable-admin'].includes(bootCmd.name));
  // A handoff copy does not take the single-instance lock until it has
  // connected to the original window.  For enable/disable it also saves the
  // preference first, so every failure can be reported and rolled back.
  const deferredLock = Boolean(incomingInfo.token);
  if (!deferredLock && !acquireSingleInstance()) return;

  const elevatedLaunch = process.argv.includes('--elevated') || Boolean(incomingInfo.token);
  if (!elevatedLaunch && config.get().app.alwaysAdmin && !(await util.isAdmin({ force: true }))) {
    if (await redirectToPersistentAdmin()) return;
    if (!singleInstanceHeld) {
      const restored = await restoreSingleInstance();
      if (!restored) log.error('APP', 'Single-instance lock не восстановлен после неудачного UAC; исходное окно сохранено');
    }
  }
  if (!await setupIncomingHandoff(incomingInfo)) return;

  let bootHandled = false;
  let bootError = null;
  if (persistentBoot) {
    const prepared = await preparePersistentBootCommand(bootCmd);
    bootHandled = true;
    if (prepared.fatal) return;
    if (!prepared.ok) bootError = prepared.error;
    if (incomingHandoff && incomingHandoff.failed) return;
  }
  if (deferredLock && !acquireSingleInstance()) {
    await failIncomingHandoff('Не удалось получить single-instance lock для elevated-копии.');
    return;
  }
  log.info('APP', 'Yume Haze Zapret запускается…');
  log.info('APP', 'Пользовательские данные: ' + util.paths().userData);

  registerIpc();
  net.setPickListener(ev => send('pick', ev));
  /* Журнал в интерфейс отправляем пачками (не чаще 5 раз в секунду) и только когда
     окно на экране: раньше каждая строка (например, поток лога TgWsProxy) шла отдельным
     IPC-сообщением и вызывала вставку в DOM. */
  let logQueue = [];
  let logFlushTimer = null;
  log.onChange(entry => {
    if (!uiOnScreen) return;
    logQueue.push(entry);
    if (logQueue.length > 200) logQueue = logQueue.slice(-200);
    if (logFlushTimer) return;
    logFlushTimer = setTimeout(() => {
      logFlushTimer = null;
      const batch = logQueue; logQueue = [];
      if (!batch.length) return;
      if (batch.length === 1) send('log', batch[0]);
      else send('logBatch', batch);
    }, 200);
  });

  /* Лечим неполную папку Zapret до первого запуска: после обновления/смены версии
     в zapret\lists может не хватать файла, и winws.exe падает с «cannot access ipset file». */
  try {
    if (zapret.valid()) {
      const rep = await zapret.repair();
      if (rep && rep.ok && rep.repaired && rep.repaired.length) {
        notify('Файлы Zapret восстановлены', 'Воссозданы отсутствующие списки: ' + rep.repaired.join(', '));
      }
    }
  } catch (e) { log.warn('APP', 'Проверка файлов Zapret: ' + e.message); }

  createWindow();
  buildTray();
  refreshTray();
  ensureWorker();
  applyLoginItem(config.get().app.runAtLogin);

  app.on('activate', () => showWindow());

  if (bootError) {
    setTimeout(() => dialog.showMessageBox(win || undefined, {
      type: 'error',
      title: 'Не удалось изменить постоянный запуск',
      message: bootError
    }), 400);
  }
  if (bootCmd && !bootHandled) setTimeout(() => runDeepLink(bootCmd), 2500);
  else if (!bootCmd) setTimeout(() => startServicesIfNeeded(), 1500);

  // Обновления компонентов: проверяем при старте и раз в час.
  // Если включена автоустановка — Zapret и TG WS Proxy обновляются сами.
  async function autoUpdateTick(first = false) {
    if (!config.get().app.autoUpdateCheck) return;
    try {
      updateInfo = await updates.check({ force: !first });
      const n = updates.pendingCount(updateInfo);
      const componentPending = [updateInfo.zapret, updateInfo.tg]
        .filter(c => c && c.status !== 'ok' && c.status !== 'na').length;
      if (n > 0) {
        log.info('UPD', `Доступны обновления: ${n} — ${updateInfo.zapret.status} Zapret ${updateInfo.zapret.current || '—'}→${updateInfo.zapret.latest}, ${updateInfo.tg.status} TG ${updateInfo.tg.current || '—'}→${updateInfo.tg.latest}`);
        if (componentPending > 0 && config.get().app.autoInstall) {
          log.info('UPD', 'Автоустановка включена — обновляю только компоненты');
          notify('Обновления', 'Скачиваю новые версии Zapret и TG WS Proxy…');
          const r = await updates.updateAll({ onProgress: p => send('progress', { target: 'updates', ...p }) });
          if (r.done && r.done.length) {
            log.ok('UPD', 'Обновлено: ' + r.done.join(', '));
            notify('Обновления установлены', r.done.join(', '));
            updateInfo = r.info;
          }
        } else if (componentPending > 0) {
          notify('Доступны обновления', 'Откройте раздел «Обновления», чтобы установить их.');
        }
      }
      if (updates.appUpdate(updateInfo)) {
        log.info('UPD', `Новая версия оболочки: ${updateInfo.app.current} → ${updateInfo.app.latest}`);
        notify('Новая версия Yume Haze', `Доступна ${updateInfo.app.latest}. Откройте «Обновления» → «Обновить оболочку».`);
      }
      pushState();
    } catch (e) { log.warn('UPD', 'Проверка обновлений: ' + e.message); }
  }
  setTimeout(() => autoUpdateTick(true), 6000);
  setInterval(() => autoUpdateTick(false), 60 * 60 * 1000);

  // Периодический опрос состояния: 4 с когда окно открыто, 15 с когда свёрнуто в трей
  const tick = () => { pushState(); setTimeout(tick, uiOnScreen ? 4000 : 15000); };
  setTimeout(tick, 4000);

  process.on('uncaughtException', e => log.error('ERR', 'uncaught: ' + (e && e.message)));
  process.on('unhandledRejection', e => log.error('ERR', 'unhandled: ' + (e && e.message)));
});

app.on('before-quit', () => { quitting = true; });

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin' && (quitting || config.get().app.closeToTray === false)) app.quit();
});

app.on('will-quit', async () => {
  try { await tgws.stop({ silent: true }); } catch (_) {}
});
