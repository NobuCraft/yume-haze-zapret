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
const photoPath = path.join(userData, 'backgrounds', 'test.png');
fs.mkdirSync(path.dirname(photoPath), { recursive: true });
fs.copyFileSync(path.join(ROOT, 'res', 'icon.png'), photoPath);
const zapretFixture = path.join(userData, 'zapret-fixture');
fs.cpSync(path.join(ROOT, 'tests', 'fixtures', 'zapret'), zapretFixture, { recursive: true });
fs.mkdirSync(path.join(zapretFixture, 'lists'), { recursive: true });
const fixtureIpset = path.join(zapretFixture, 'lists', 'ipset-all.txt');
fs.writeFileSync(fixtureIpset, '1.2.3.4/32\n5.6.7.8/32\n');
fs.copyFileSync(fixtureIpset, fixtureIpset + '.backup');
fs.writeFileSync(path.join(userData, 'settings.json'), JSON.stringify({
  version: 4,
  zapret: { installDir: zapretFixture, channel: '1.10.4', strategy: 'general.bat', ipsetMode: 'loaded',
    gameFilter: { mode: 'off', tcp: '1024-65535', udp: '1024-65535' } }
}));
const app = spawn(BIN, ['.', '--no-sandbox', '--disable-gpu', `--user-data-dir=${userData}`,
  `--remote-debugging-port=${PORT}`], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });

let consoleErrors = [];
let appOutput = '';
app.stderr.on('data', d => {
  const s = String(d);
  appOutput += s;
  if (/Uncaught|TypeError|ReferenceError|is not a function|ERR_FAILED/i.test(s)) consoleErrors.push(s.trim());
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
  if (!pages || !pages.length) {
    const debug = await evaluate(`({ url: location.href, text: (document.body && document.body.innerText || '').slice(0, 1000), html: document.documentElement.outerHTML.slice(0, 1000) })`);
    console.error('DEBUG PAGE:', JSON.stringify(debug, null, 2));
    console.error('APP OUTPUT:', appOutput.slice(-5000));
    throw new Error('в интерфейсе нет пунктов меню');
  }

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
    const choose = async (key, value) => {
      const el = document.querySelector('[data-custom-select="'+key+'"]');
      if (!el) throw new Error('missing custom select '+key);
      el.value = value; el.dispatchEvent(new Event('change', { bubbles: true })); await sleep(450);
    };
    click('[data-go="settings"]'); await sleep(350);
    const presets = Array.from(document.querySelectorAll('[data-theme-preset]')).map(e => e.dataset.themePreset);
    click('[data-theme-preset="mono"]'); await sleep(500);
    const themed = await window.api.settings();
    const themeApplied = document.documentElement.dataset.theme;
    await choose('background', 'none');
    const background = (await window.api.settings()).settings.app.customization.background;
    const backgroundApplied = document.documentElement.dataset.bg;
    const backgroundOptions = Array.from(document.querySelectorAll('[data-custom-select="background"] option')).map(o => o.value);
    const densityOptions = Array.from(document.querySelectorAll('[data-custom-select="density"] option')).map(o => o.value);
    const radiusOptions = Array.from(document.querySelectorAll('[data-custom-select="radius"] option')).map(o => o.value);
    const paletteSwatches = Array.from(document.querySelectorAll('[data-palette-swatch]')).map(e => e.dataset.paletteSwatch);
    const paletteInput = document.querySelector('[data-palette-color="bg"]');
    paletteInput.value = '#ffffff';
    paletteInput.dispatchEvent(new Event('input', { bubbles: true }));
    paletteInput.dispatchEvent(new Event('change', { bubbles: true })); await sleep(500);
    const custom = (await window.api.settings()).settings.app;
    const paletteApplied = { theme: document.documentElement.dataset.theme, preset: document.documentElement.dataset.preset,
      bg: document.documentElement.style.getPropertyValue('--bg') };
    const beforeBlur = custom.customization.blur;
    click('[data-tgl="app.customization.blur"]'); await sleep(500);
    const blurred = (await window.api.settings()).settings.app.customization;
    const blurApplied = document.documentElement.dataset.blur;
    const solidPanel = getComputedStyle(document.querySelector('.card')).backgroundColor;
    const accentA = document.querySelector('[data-custom-color="a1"]');
    const accentB = document.querySelector('[data-custom-color="a2"]');
    accentA.value = '#112233'; accentA.dispatchEvent(new Event('change', { bubbles: true })); await sleep(350);
    accentB.value = '#445566'; accentB.dispatchEvent(new Event('change', { bubbles: true })); await sleep(500);
    const primaryButton = document.querySelector('.btn.pri');
    const navButton = document.querySelector('.nav button');
    const paletteSwatch = document.querySelector('[data-palette-swatch]');
    const badge = document.querySelector('.badge');
    const mark = document.querySelector('.mark');
    const accentApplied = {
      buttonA1: document.documentElement.style.getPropertyValue('--button-a1'),
      buttonA2: document.documentElement.style.getPropertyValue('--button-a2'),
      paletteA1: document.documentElement.style.getPropertyValue('--a1'),
      primaryA1: getComputedStyle(primaryButton).getPropertyValue('--a1').trim(),
      navA1: getComputedStyle(navButton).getPropertyValue('--a1').trim(),
      swatchA1: getComputedStyle(paletteSwatch).getPropertyValue('--a1').trim(),
      primaryBackground: getComputedStyle(primaryButton).backgroundImage,
      primaryColor: getComputedStyle(primaryButton).color,
      badgeColor: getComputedStyle(badge).color,
      paletteText: getComputedStyle(mark).color,
      panelSolid: document.documentElement.style.getPropertyValue('--panel-solid'),
      lineColor: document.documentElement.style.getPropertyValue('--line-color')
    };
    await window.api.patchSettings({ app: { customization: { background: 'photo', photoPath: ${JSON.stringify(photoPath)} } } });
    await sleep(800);
    const photoOn = {
      background: document.documentElement.dataset.bg,
      photo: document.documentElement.dataset.photo,
      opacity: getComputedStyle(document.querySelector('.haze')).opacity
    };
    await window.api.patchSettings({ app: { customization: { photoPath: null } } });
    await sleep(800);
    const photoOff = {
      background: document.documentElement.dataset.bg,
      photo: document.documentElement.dataset.photo,
      opacity: getComputedStyle(document.querySelector('.haze')).opacity
    };
    click('[data-act="resetCustomization"]'); await sleep(700);
    const reset = (await window.api.settings()).settings.app;
    const zapretTabs = Array.from(document.querySelectorAll('.tabs[data-tabs="z"] [data-tab]')).map(e => e.dataset.tab);
    return { presets, theme: themed.settings.app.customization.theme, themeApplied, background, backgroundApplied,
      backgroundOptions, densityOptions, radiusOptions, paletteSwatches, customTheme: custom.customization.theme,
      customBg: custom.customization.palette.bg, paletteApplied, beforeBlur, afterBlur: blurred.blur, blurApplied, solidPanel,
      accentApplied, photoOn, photoOff,
      resetTheme: reset.customization.theme, resetBackground: reset.customization.background,
      resetDensity: reset.customization.density, resetRadius: reset.customization.radius,
      resetAccent: reset.accent, zapretTabs };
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
  if (!customizationInfo
    || customizationInfo.presets.join(',') !== 'dream,mono,white,black'
    || customizationInfo.theme !== 'mono' || customizationInfo.themeApplied !== 'mono'
    || customizationInfo.background !== 'none' || customizationInfo.backgroundApplied !== 'none'
    || customizationInfo.backgroundOptions.join(',') !== 'grid,stars,snow,none,photo'
    || customizationInfo.backgroundOptions.includes('aurora') || customizationInfo.backgroundOptions.includes('nebula')
    || !customizationInfo.paletteSwatches.includes('#ffffff') || !customizationInfo.paletteSwatches.includes('#000000')
    || customizationInfo.densityOptions.join(',') !== 'compact'
    || customizationInfo.radiusOptions.join(',') !== 'round'
    || customizationInfo.customTheme !== 'custom' || customizationInfo.customBg !== '#ffffff'
    || customizationInfo.paletteApplied.preset !== 'custom' || customizationInfo.paletteApplied.theme !== 'white'
    || customizationInfo.accentApplied.buttonA1 !== '#112233' || customizationInfo.accentApplied.buttonA2 !== '#445566'
    || customizationInfo.accentApplied.paletteA1 === customizationInfo.accentApplied.buttonA1
    || customizationInfo.accentApplied.primaryA1 !== '#112233'
    || customizationInfo.accentApplied.navA1 !== customizationInfo.accentApplied.paletteA1
    || customizationInfo.accentApplied.swatchA1 !== customizationInfo.accentApplied.paletteA1
    || !customizationInfo.accentApplied.primaryBackground.includes('rgb(17, 34, 51)')
    || !customizationInfo.accentApplied.primaryBackground.includes('rgb(68, 85, 102)')
    || customizationInfo.accentApplied.primaryColor !== 'rgb(255, 255, 255)'
    || customizationInfo.accentApplied.badgeColor !== customizationInfo.accentApplied.paletteText
    || customizationInfo.accentApplied.badgeColor === customizationInfo.accentApplied.primaryColor
    || !customizationInfo.accentApplied.panelSolid || !customizationInfo.accentApplied.lineColor
    || customizationInfo.photoOn.background !== 'photo' || customizationInfo.photoOn.photo !== 'on' || customizationInfo.photoOn.opacity !== '1'
    || customizationInfo.photoOff.background !== 'photo' || customizationInfo.photoOff.photo !== 'off' || customizationInfo.photoOff.opacity !== '0'
    || customizationInfo.beforeBlur === customizationInfo.afterBlur
    || customizationInfo.blurApplied !== (customizationInfo.afterBlur ? 'on' : 'off')
    || customizationInfo.resetTheme !== 'dream' || customizationInfo.resetBackground !== 'grid'
    || customizationInfo.resetDensity !== 'compact' || customizationInfo.resetRadius !== 'round'
    || customizationInfo.resetAccent.join(',') !== '#b9a2ff,#ff9fcb'
    || !['youtube','fakes'].every(x => customizationInfo.zapretTabs.includes(x))) bad++;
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
