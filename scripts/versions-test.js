'use strict';
/*
 * Тесты выбора версии Zapret (1.10.x на winws.exe и 2.0.x на winws2.exe + Lua).
 * Запуск: node scripts/versions-test.js
 *
 * Проверяем на НАСТОЯЩИХ архивах Flowseal: если их нет, тест сам скачивает
 * только .bat/bin/lua-обвязку (архив ~1.7 МБ) во временную папку.
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const https = require('https');

const ROOT = path.join(__dirname, '..');
const util = require(path.join(ROOT, 'src', 'util'));

const UD = fs.mkdtempSync(path.join(os.tmpdir(), 'yh-ver-'));
util.setPaths({
  userData: UD, cache: path.join(UD, 'cache'), logs: path.join(UD, 'logs'),
  downloads: path.join(UD, 'dl'), zapret: path.join(UD, 'zapret')
});
fs.mkdirSync(path.join(UD, 'cache'), { recursive: true });
fs.mkdirSync(path.join(UD, 'dl'), { recursive: true });

process.env.YH_ALLOW_INSTALL_ANY_OS = '1';   // установку гоняем и не в Windows

const config = require(path.join(ROOT, 'src', 'config'));
config.load();
config.patch({ app: { useMirror: false } });
const zap = require(path.join(ROOT, 'src', 'zapret'));
const versions = require(path.join(ROOT, 'src', 'zapret-versions'));

let pass = 0, fail = 0;
const failures = [];
const queue = [];
function t(name, fn) { queue.push([name, fn]); }
function ok(v, msg) { if (!v) throw new Error(msg || 'ложь'); }
function eq(a, b, msg) {
  if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error((msg || '') + ` ожидалось ${JSON.stringify(b)}, получено ${JSON.stringify(a)}`);
}
async function run() {
  for (const [name, fn] of queue) {
    try { await fn(); pass++; console.log('  ✓ ' + name); }
    catch (e) { fail++; failures.push(name + ' → ' + e.message); console.log('  ✗ ' + name + ' → ' + e.message); }
  }
}

console.log('\nКаналы версий');

t('2.x → winws2.exe (Lua), 1.x → winws.exe', () => {
  eq(versions.engineFor('2.0.0'), 'winws2.exe');
  eq(versions.engineFor('2.0.0-rc3'), 'winws2.exe');
  eq(versions.engineFor('1.10.4'), 'winws.exe');
  ok(versions.engineUsesLua('winws2.exe') === true && versions.engineUsesLua('winws.exe') === false);
});

t('список релизов содержит 2.0.0 и 1.10.4, у каждого свой движок', async () => {
  const c = await versions.list();
  ok(c.list.length >= 2, 'даже закреплённые релизы отсутствуют: ' + c.list.length);
  const v2 = c.list.find(r => r.version === '2.0.0');
  const v1 = c.list.find(r => r.version === '1.10.4');
  ok(v2 && v2.engine === 'winws2.exe', '2.0.0 должен ставиться на winws2.exe');
  ok(v1 && v1.engine === 'winws.exe', '1.10.4 должен ставиться на winws.exe');
  ok(c.list.every(r => /^https:\/\/github\.com\/.*\.zip$/.test(r.url)), 'ссылка не на zip');
  if (!c.fallback) ok(c.list.some(r => r.prerelease), 'предрелизы должны быть видны (2.0.0-rc)');
});

t('закреплённый набор есть на случай, если GitHub недоступен', () => {
  ok(versions.FALLBACK.length >= 2 && versions.FALLBACK[0].version === '2.0.0');
});

console.log('\nУстановка разных версий (настоящие архивы Flowseal)');

t('2.0.0: winws2.exe + lua, 24 стратегии, самообновление выключено', async () => {
  const r = await zap.install({ version: '2.0.0' });
  ok(r.ok && r.version === '2.0.0', JSON.stringify(r));
  const st = await zap.status();
  eq(st.engine, 'winws2.exe');
  ok(st.strategies.length >= 20, 'стратегий мало: ' + st.strategies.length);
  ok(fs.existsSync(path.join(UD, 'zapret', 'lua', 'zapret-antidpi.lua')), 'нет lua\\zapret-antidpi.lua');
  ok(!fs.existsSync(path.join(UD, 'zapret', 'utils', 'check_updates.enabled')), 'самообновление zapret не выключено');
  ok(zap.valid(), 'папка установки считается невалидной');
});

t('выбранный канал 2.x важнее устаревшего LOCAL_VERSION в service.bat', () => {
  const service = path.join(UD, 'zapret', 'service.bat');
  const original = fs.readFileSync(service, 'utf8');
  try {
    fs.writeFileSync(service, original.replace(/LOCAL_VERSION=[\d.]+/, 'LOCAL_VERSION=1.10.4'));
    eq(zap.engineName(path.join(UD, 'zapret')), 'winws2.exe');
    ok(zap.valid(path.join(UD, 'zapret')), 'устаревшая метка service.bat не должна выбирать старый движок');
  } finally { fs.writeFileSync(service, original); }
});

t('2.0.x всегда выбирает winws2.exe, даже если остался старый winws.exe', () => {
  const bin = path.join(UD, 'zapret', 'bin');
  const stale = path.join(bin, 'winws.exe');
  const v2 = path.join(bin, 'winws2.exe');
  ok(fs.existsSync(v2), 'нет движка winws2.exe');
  const createdStale = !fs.existsSync(stale);
  if (createdStale) fs.writeFileSync(stale, 'stale 1.x stub');
  try {
    eq(zap.engineName(path.join(UD, 'zapret')), 'winws2.exe');
    ok(zap.valid(path.join(UD, 'zapret')), 'старый winws.exe должен игнорироваться, когда установлен 2.0.x');
    const hidden = v2 + '.test-backup';
    fs.renameSync(v2, hidden);
    try {
      eq(zap.engineName(path.join(UD, 'zapret')), 'winws2.exe');
      ok(!zap.valid(path.join(UD, 'zapret')), 'старый winws.exe не должен маскировать отсутствие winws2.exe');
    } finally { fs.renameSync(hidden, v2); }
  } finally { if (createdStale) fs.rmSync(stale, { force: true }); }
});

t('аргументы 2.0.x: Lua-инициализация и профили', () => {
  const a = zap.parseBatArgs('general.bat', path.join(UD, 'zapret'));
  ok(a.length > 30, 'аргументов мало: ' + a.length);
  ok(a.filter(x => x.startsWith('--lua-init=')).length >= 3, 'нет --lua-init');
  ok(a.some(x => x.startsWith('--lua-desync=')), 'нет --lua-desync');
  ok(a.some(x => x === '--new'), 'нет разделителей --new');
  ok(!a.some(x => x.includes('"')), 'в аргументах остались кавычки');
  ok(!a.some(x => /%[A-Za-z_]+%/.test(x)), 'остались нераскрытые переменные');
  ok(a.some(x => x.includes('zapret-antidpi.lua')), 'путь к Lua не раскрыт');
});

t('все стратегии 2.0.x разбираются без мусора', () => {
  const files = zap.listStrategies();
  ok(files.length >= 20, 'файлов мало');
  const bad = [];
  for (const f of files) {
    const a = zap.parseBatArgs(f, path.join(UD, 'zapret'));
    if (!a.length || !a[0].startsWith('--') || a.some(x => /^(call|set|cd|echo|start)$/i.test(x))) bad.push(f);
  }
  eq(bad, [], 'сломанные стратегии');
});

t('можно выбрать стратегию 2.0.x, отсутствующую в метаданных 1.10.x', async () => {
  const current = zap.listStrategies();
  const file = current.find(f => f !== 'general.bat');
  ok(file, 'нет альтернативной стратегии');
  const result = await zap.setStrategy(file);
  ok(result.ok, 'выбор не прошёл');
  eq(require(path.join(ROOT, 'src', 'config')).get().zapret.strategy, file);
  await zap.setStrategy('general.bat');
});

t('пользовательский список выживает смену версии', async () => {
  zap.writeList('user', '# мои сайты\nrutracker.org\n');
  const r = await zap.install({ version: '1.10.4' });
  ok(r.ok && r.version === '1.10.4', JSON.stringify(r));
  ok(zap.readList('user').includes('rutracker.org'), 'список потерян при смене версии');
});

t('1.10.4: winws.exe, набор .bat заменён полностью', async () => {
  const st = await zap.status();
  eq(st.engine, 'winws.exe');
  const bats = fs.readdirSync(path.join(UD, 'zapret')).filter(f => /\.bat$/i.test(f));
  eq(bats.length, st.strategies.length + 1, 'в папке остались .bat от прошлой версии');
  ok(!fs.existsSync(path.join(UD, 'zapret', 'bin', 'winws2.exe')), 'остался winws2.exe от 2.0.0');
  ok(zap.installedVersion() === '1.10.4', 'версия: ' + zap.installedVersion());
});

t('аргументы 1.10.x: --dpi-desync без Lua', () => {
  const a = zap.parseBatArgs('general.bat', path.join(UD, 'zapret'));
  ok(a.some(x => x.startsWith('--dpi-desync=')), 'нет --dpi-desync');
  ok(!a.some(x => x.startsWith('--lua-init')), 'для 1.10.x не должно быть --lua-init');
});

t('действующая стратегия после смены версии существует', async () => {
  const st = await zap.status();
  ok(fs.existsSync(path.join(UD, 'zapret', st.strategy)), 'выбрана несуществующая стратегия: ' + st.strategy);
  ok(st.strategies.some(s => s.file === st.strategy), 'стратегии нет в списке для интерфейса');
});

t('setChannel запоминает выбор и переустанавливает версию', async () => {
  const r = await zap.setChannel('2.0.0');
  ok(r.ok, JSON.stringify(r));
  eq(zap.channel(), '2.0.0');
  eq(zap.installedVersion(), '2.0.0');
  eq(zap.engineName(), 'winws2.exe');
});

t('возврат на 1.10.x и обратно не оставляет смешанных папок', async () => {
  for (const v of ['1.10.4', '2.0.0', '1.10.4']) {
    await zap.setChannel(v);
    const bin = fs.readdirSync(path.join(UD, 'zapret', 'bin'));
    const exes = bin.filter(f => /^winws2?\.exe$/i.test(f));
    eq(exes.length, 1, `после ${v} движков в bin: ${exes.join(', ')}`);
  }
});

t('preflight предупреждает о смешанной папке', async () => {
  const d = path.join(UD, 'zapret');
  fs.writeFileSync(path.join(d, 'bin', 'winws2.exe'), 'stub');
  const pf = await zap.preflight();
  ok(pf.problems.some(p => /оба движка/.test(p)), 'нет предупреждения: ' + JSON.stringify(pf.problems));
  fs.rmSync(path.join(d, 'bin', 'winws2.exe'), { force: true });
});

run().then(() => {
  console.log(`\n${fail === 0 ? '✓' : '✗'} Тесты версий: ${pass} успешно, ${fail} с ошибками`);
  if (fail) { failures.forEach(f => console.log('  ! ' + f)); process.exit(1); }
  fs.rmSync(UD, { recursive: true, force: true });
});
