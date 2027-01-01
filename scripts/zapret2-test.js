'use strict';
/* Проверка режимов Zapret 2.x без Windows и без запуска winws2.exe. */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'yh-zapret2-test-'));
const util = require('../src/util');
util.setPaths({
  userData: path.join(TMP, 'data'), logs: path.join(TMP, 'logs'),
  cache: path.join(TMP, 'cache'), downloads: path.join(TMP, 'downloads'), temp: path.join(TMP, 'temp')
});
Object.values(util.paths()).forEach(util.ensureDir);
const config = require('../src/config');
config.load();
const zapret = require('../src/zapret');

const d = path.join(TMP, 'zapret');
for (const sub of ['bin', 'lua', 'lists', 'utils']) fs.mkdirSync(path.join(d, sub), { recursive: true });
fs.writeFileSync(path.join(d, 'bin', 'winws2.exe'), 'fixture');
fs.writeFileSync(path.join(d, 'lua', 'wssize-retry.lua'), '-- fixture');
fs.writeFileSync(path.join(d, 'lua', 'zapret-lib.lua'), '-- fixture');
fs.writeFileSync(path.join(d, 'service.bat'), [
  '@echo off',
  'set "LOCAL_VERSION=2.0.0"',
  'call :youtube_ws_mode disabled',
  'call :youtube_ws_mode ws-fake "--lua-desync=fake:blob=gz:tcp_seq=-10000:tcp_ack=-66000:ip_id=zero:repeats=5 --lua-desync=multidisorder:pos=1,midsld:ip_id=zero" "--blob=gz:0x00000000"',
  'call :youtube_ws_mode ws-disorder "--lua-desync=multidisorder:pos=1,midsld-1:ip_id=zero"',
  'call :youtube_ws_mode ws-disorder2 "--lua-desync=multidisorder:pos=1,sld+2,midsld+2,endhost-3:ip_id=zero"'
].join('\r\n'));
fs.writeFileSync(path.join(d, 'general.bat'), [
  'start "zapret" /min "%BIN%winws2.exe" --wf-tcp=443 %YoutubeWSOptions% ^',
  '--lua-init=@"%LUA%zapret-lib.lua" ^',
  '%YoutubeWSProfile% ^',
  '--name="Discord" --dpi-desync=fake --dpi-desync-fake-discord="%BIN%ACTIVE_DISCORD_UDP.bin"'
].join('\r\n'));
config.patch({ zapret: { installDir: d, channel: '2.0.0', strategy: 'general.bat' } });

async function main() {
  for (const mode of zapret.YOUTUBE_WS_MODES) {
    const result = await zapret.setYoutubeWsMode(mode);
    assert.strictEqual(result.ok, true, mode + ': ' + (result.error || ''));
    assert.strictEqual(zapret.readYoutubeWsMode(d), mode);
    assert.match(fs.readFileSync(path.join(d, 'utils', 'youtube_ws.enabled'), 'utf8'), new RegExp('mode=' + mode));
    const args = zapret.parseBatArgs('general.bat', d);
    assert.ok(Array.isArray(args));
    assert.ok(!args.some(a => /%[A-Za-z_]+%/.test(a)), mode + ': не раскрыта переменная');
    if (mode === 'disabled') {
      assert.ok(!args.some(a => a.includes('GooglevideoWS')), 'disabled не должен добавлять профиль');
      assert.ok(!args.some(a => a.includes('wssize-retry')), 'disabled не должен добавлять Lua WS');
    } else {
      assert.ok(args.some(a => a === '--name=GooglevideoWS'), mode + ': нет GooglevideoWS');
      assert.ok(args.some(a => a.includes('wssize-retry.lua')), mode + ': нет wssize-retry.lua');
      assert.ok(args.some(a => a.includes('wssize_first_retry')), mode + ': нет WS payload');
    }
    console.log('  ✓ YouTube WS', mode);
  }

  const bin = path.join(d, 'bin');
  const originalDiscord = Buffer.from('original discord');
  const originalGame = Buffer.from('original game');
  fs.writeFileSync(path.join(bin, 'ACTIVE_DISCORD_UDP.bin'), originalDiscord);
  fs.writeFileSync(path.join(bin, 'ACTIVE_GAME_UDP.bin'), originalGame);
  fs.writeFileSync(path.join(bin, 'fake-a.bin'), 'fake a');
  fs.writeFileSync(path.join(bin, 'fake-b.bin'), 'fake b');
  const before = zapret.activeFakesState(d, { force: true });
  assert.deepStrictEqual(before.files.map(f => f.name), ['fake-a.bin', 'fake-b.bin']);
  const replaced = await zapret.setActiveFakes({ discord: 'fake-a.bin', game: 'fake-b.bin' });
  assert.strictEqual(replaced.ok, true, replaced.error || '');
  assert.strictEqual(fs.readFileSync(path.join(bin, 'ACTIVE_DISCORD_UDP.bin'), 'utf8'), 'fake a');
  assert.strictEqual(fs.readFileSync(path.join(bin, 'ACTIVE_GAME_UDP.bin'), 'utf8'), 'fake b');
  assert.ok(fs.existsSync(path.join(bin, 'ACTIVE_DISCORD_UDP.bin.yume-backup')));
  assert.ok(fs.existsSync(path.join(bin, 'ACTIVE_GAME_UDP.bin.yume-backup')));
  const after = zapret.activeFakesState(d, { force: true });
  assert.strictEqual(after.discord.current, 'fake-a.bin');
  assert.strictEqual(after.game.current, 'fake-b.bin');
  console.log('  ✓ Replace Active Fakes: копирование, SHA-256 и резервные копии');

  const restored = await zapret.restoreActiveFakes();
  assert.strictEqual(restored.ok, true, restored.error || '');
  assert.deepStrictEqual(fs.readFileSync(path.join(bin, 'ACTIVE_DISCORD_UDP.bin')), originalDiscord);
  assert.deepStrictEqual(fs.readFileSync(path.join(bin, 'ACTIVE_GAME_UDP.bin')), originalGame);
  console.log('  ✓ Replace Active Fakes: возврат исходников');
  await assert.rejects(zapret.setActiveFakes({ discord: '../fake-a.bin' }), /bin/);
  const serviceBin = 'C:\\Program Files\\Zapret\\bin\\winws2.exe';
  const serviceArgs = ['--chdir', '--name=Discord Voice', '--lua-init=@C:\\Program Files\\Zapret\\lua\\wssize-retry.lua'];
  assert.deepStrictEqual(zapret.tokenizeArgs(zapret.serviceCommandLine(serviceBin, serviceArgs)), [serviceBin, ...serviceArgs]);
  console.log('  ✓ service.bat binPath: пробелы в путях и именах сохраняются');
  console.log('✓ Zapret 2.x: все проверки пройдены');
}

main().catch(e => { console.error('✗', e.stack || e); process.exitCode = 1; });
