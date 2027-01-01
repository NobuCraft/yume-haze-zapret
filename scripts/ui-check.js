'use strict';
/*
 * Проверка разделов интерфейса на живой сборке (Linux): открывает приложение
 * с DevTools-портом, по очереди переключает каждую страницу и проверяет,
 * что она отрисована и заполнена данными (нет пустых мест и «не загрузилось»).
 * Запуск: xvfb-run -a node scripts/ui-check.js
 */
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');

const ROOT = path.join(__dirname, '..');
const BIN = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron');
const PORT = 9333;
const userData = fs.mkdtempSync('/tmp/yh-ui-');
const zapretFixture = path.join(userData, 'zapret-fixture');
fs.cpSync(path.join(ROOT, 'tests', 'fixtures', 'zapret'), zapretFixture, { recursive: true });
fs.writeFileSync(path.join(userData, 'settings.json'), JSON.stringify({
  version: 4,
  zapret: { installDir: zapretFixture, channel: '1.10.4', strategy: 'general.bat', ipsetMode: 'loaded',
    gameFilter: { mode: 'off', tcp: '1024-65535', udp: '1024-65535' } }
}));
const app = spawn(BIN, ['.', '--no-sandbox', '--disable-gpu', `--user-data-dir=${userData}`,
  `--remote-debugging-port=${PORT}`], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });

let consoleErrors = [];
app.stderr.on('data', d => {
  const s = String(d);
  if (/Uncaught|TypeError|ReferenceError|is not a function/.test(s)) consoleErrors.push(s.trim());
});

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function cdp() {
  for (let i = 0; i < 40; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
      const page = list.find(t => t.type === 'page' && /index\.html/.test(t.url || ''));
      if (page) return page.webSocketDebuggerUrl;
    } catch (_) {}
    await sleep(500);
  }
  throw new Error('страница не появилась');
}

function rpc(url) {
  const ws = new WebSocket(url);
  let id = 0;
  const waiters = new Map();
  ws.on('message', m => {
    const msg = JSON.parse(m);
    if (msg.id && waiters.has(msg.id)) { waiters.get(msg.id)(msg); waiters.delete(msg.id); }
  });
  const open = new Promise((res, rej) => { ws.on('open', res); ws.on('error', rej); });
  const send = (method, params) => new Promise(res => {
    const myId = ++id;
    waiters.set(myId, res);
    ws.send(JSON.stringify({ id: myId, method, params }));
  });
  return { open, send, close: () => ws.close() };
}

(async () => {
  const url = await cdp();
  const c = rpc(url);
  await c.open;
  await sleep(2500);

  const evaluate = async expr => {
    const r = await c.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    return r.result && r.result.result ? r.result.result.value : undefined;
  };

  const pages = await evaluate(`Array.from(document.querySelectorAll('[data-go]')).map(e => e.dataset.go)`);
  if (!pages || !pages.length) throw new Error('в интерфейсе нет пунктов меню');

  const report = [];
  for (const page of pages) {
    await evaluate(`document.querySelector('[data-go="${page}"]').click()`);
    await sleep(1400);
    const info = await evaluate(`(() => {
      const view = document.querySelector('.page.on') || document.querySelector('main') || document.body;
      const text = (view.innerText || '').replace(/\\s+/g, ' ').trim();
      const nodes = view.querySelectorAll('*').length;
      const title = (view.querySelector('h1') || {}).innerText || '';
      return { page: '${page}', chars: text.length, nodes, title: String(title).replace(/\\s+/g,' ').slice(0,28),
               emptyStates: /не загрузилось|загрузка\\.\\.\\./i.test(text),
               error: /undefined|NaN|\\[object Object\\]/i.test(text),
               head: text.slice(0, 80) };
    })()`);
    report.push(info);
  }

  // Версии Zapret: список релизов и выбор без установки
  const versionsInfo = await evaluate(`(async () => {
    const info = await window.api.info();
    const v = await window.api.zapretVersions(false);
    return { version: info.version, engine: info.engine, channel: info.zapretChannel,
             count: v && v.ok ? v.list.length : -1,
             first: v && v.ok && v.list[0] ? v.list[0].version + '/' + v.list[0].engine : null };
  })()`);

  // Real IPC interaction checks against a disposable Flowseal fixture: options
  // must survive polling/render, persist, and strategy selection must not be lost.
  const interactionInfo = await evaluate(`(async () => {
    const click = s => { const e = document.querySelector(s); if (!e) throw new Error('missing '+s); e.click(); };
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    click('[data-go="zapret"]'); await sleep(300);
    click('.tabs[data-tabs="z"] [data-tab="ipset"]'); await sleep(250);
    const ipset = [];
    for (const mode of ['any','none','loaded']) {
      click('[data-opts="ipset"] [data-v="'+mode+'"]'); await sleep(800);
      const settings = await window.api.settings();
      const selected = document.querySelector('[data-opts="ipset"] .opt.on')?.dataset.v;
      ipset.push({ mode: settings.settings.zapret.ipsetMode, selected });
    }
    click('.tabs[data-tabs="z"] [data-tab="game"]'); await sleep(250);
    click('[data-opts="game"] [data-v="all"]'); await window.api.state(); await sleep(700);
    const stagedGame = document.querySelector('[data-opts="game"] .opt.on')?.dataset.v;
    click('[data-act="applyGame"]'); await sleep(900);
    const afterGame = await window.api.settings();
    click('.tabs[data-tabs="z"] [data-tab="strat"]'); await sleep(250);
    click('[data-strat="general (ALT11).bat"]'); await sleep(700);
    const afterStrategy = await window.api.settings();
    return { ipset, stagedGame, gamePersisted: afterGame.settings.zapret.gameFilter.mode,
             strategyPersisted: afterStrategy.settings.zapret.strategy };
  })()`);

  const customizationInfo = await evaluate(`(async () => {
    const click = s => { const e = document.querySelector(s); if (!e) throw new Error('missing '+s); e.click(); };
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    click('[data-go="settings"]'); await sleep(300);
    click('[data-theme-preset="neon"]'); await sleep(500);
    const themed = await window.api.settings();
    const themeApplied = document.documentElement.dataset.theme;
    const select = document.querySelector('[data-custom-select="background"]');
    select.value = 'grid'; select.dispatchEvent(new Event('change', { bubbles: true })); await sleep(500);
    const background = (await window.api.settings()).settings.app.customization.background;
    const choose = async (key, value) => {
      const el = document.querySelector('[data-custom-select="'+key+'"]');
      if (!el) throw new Error('missing custom select '+key);
      el.value = value; el.dispatchEvent(new Event('change', { bubbles: true })); await sleep(350);
    };
    click('[data-theme-preset="newyear"]'); await sleep(450);
    const holiday = await window.api.settings();
    await choose('background', 'snow');
    const holidayApplied = { theme: document.documentElement.dataset.theme, background: document.documentElement.dataset.bg };
    const holidayBackground = (await window.api.settings()).settings.app.customization.background;
    await choose('surface', 'solid');
    await choose('fontScale', 'large');
    await choose('sidebar', 'icons');
    await choose('density', 'spacious');
    const expanded = await window.api.settings();
    const applied = { surface: document.documentElement.dataset.surface,
      fontScale: document.documentElement.dataset.fontScale, sidebar: document.documentElement.dataset.sidebar,
      density: document.documentElement.dataset.density };
    click('[data-act="randomTheme"]'); await sleep(500);
    const random = (await window.api.settings()).settings.app.customization;
    click('[data-act="resetCustomization"]'); await sleep(500);
    const reset = (await window.api.settings()).settings.app;
    return { theme: themed.settings.app.customization.theme, themeApplied, background,
             holidayTheme: holiday.settings.app.customization.theme, holidayBackground, holidayApplied,
             randomTheme: random.theme, expanded: expanded.settings.app.customization, applied,
             resetTheme: reset.customization.theme, resetBackground: reset.customization.background,
             resetSurface: reset.customization.surface, resetFontScale: reset.customization.fontScale,
             resetSidebar: reset.customization.sidebar, resetDensity: reset.customization.density,
             resetAccent: reset.accent };
  })()`);

  console.log('--- разделы');
  let bad = 0;
  for (const r of report) {
    const okRow = r.chars > 60 && !r.emptyStates && !r.error;
    if (!okRow) bad++;
    console.log(`${okRow ? '✓' : '✗'} ${r.page.padEnd(12)} символов=${String(r.chars).padStart(5)} узлов=${String(r.nodes).padStart(4)}  ${r.head.slice(0, 50)}`);
  }
  console.log('--- версии Zapret:', JSON.stringify(versionsInfo));
  console.log('--- переключатели/кнопки:', JSON.stringify(interactionInfo));
  console.log('--- кастомизация:', JSON.stringify(customizationInfo));
  if (!interactionInfo || interactionInfo.ipset.some(x => x.mode !== x.selected) || interactionInfo.stagedGame !== 'all' || interactionInfo.gamePersisted !== 'all' || interactionInfo.strategyPersisted !== 'general (ALT11).bat') bad++;
  if (!customizationInfo || customizationInfo.theme !== 'neon' || customizationInfo.themeApplied !== 'neon'
    || customizationInfo.background !== 'grid' || customizationInfo.holidayTheme !== 'newyear'
    || customizationInfo.holidayBackground !== 'snow' || customizationInfo.holidayApplied.theme !== 'newyear'
    || customizationInfo.holidayApplied.background !== 'snow' || !customizationInfo.randomTheme
    || customizationInfo.expanded.surface !== 'solid' || customizationInfo.expanded.fontScale !== 'large'
    || customizationInfo.expanded.sidebar !== 'icons' || customizationInfo.expanded.density !== 'spacious'
    || customizationInfo.applied.surface !== 'solid' || customizationInfo.applied.fontScale !== 'large'
    || customizationInfo.applied.sidebar !== 'icons' || customizationInfo.applied.density !== 'spacious'
    || customizationInfo.resetTheme !== 'dream' || customizationInfo.resetBackground !== 'nebula'
    || customizationInfo.resetSurface !== 'glass' || customizationInfo.resetFontScale !== 'normal'
    || customizationInfo.resetSidebar !== 'full' || customizationInfo.resetDensity !== 'cozy'
    || customizationInfo.resetAccent.join(',') !== '#b9a2ff,#ff9fcb') bad++;
  if (consoleErrors.length) { console.log('--- ошибки:', consoleErrors.slice(0, 5).join('\n')); bad++; }
  console.log(bad ? `\n✗ ИНТЕРФЕЙС: проблем ${bad}` : `\n✓ ИНТЕРФЕЙС: все ${report.length} разделов отрисованы и заполнены`);
  c.close();
  app.kill('SIGTERM');
  process.exit(bad ? 1 : 0);
})().catch(e => {
  console.error('ОШИБКА:', e.message);
  console.log(consoleErrors.slice(0, 5).join('\n'));
  app.kill('SIGTERM');
  process.exit(2);
});
