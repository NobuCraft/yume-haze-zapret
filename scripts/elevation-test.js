'use strict';
/* Behavioral tests for UAC, preference persistence and window handoff.
   These tests use the production modules, not copies of their logic. */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const elevation = require('../src/elevation');
const persistent = require('../src/persistent-admin');
const handoff = require('../src/handoff');

let passed = 0;
let failed = 0;
async function t(name, fn) {
  try {
    await fn();
    passed++;
    console.log('  ✓ ' + name);
  } catch (e) {
    failed++;
    console.log('  ✗ ' + name + ' — ' + (e.stack || e.message));
  }
}

const EXE = String.raw`C:\Program Files\Yume Haze Zapret\Yume Haze Zapret.exe`;
const INSTALL_DIR = String.raw`C:\Program Files\Yume Haze Zapret`;
const TOKEN = '0123456789abcdef0123456789abcdef';

function encodedElevationError(message, code = '-214702') {
  const payload = Buffer.from(message, 'utf8').toString('base64');
  return {
    ok: false,
    code: 1,
    stdout: Buffer.from(`#< CLIXML\r\n${elevation.MARKERS.elevateError}:${payload}\r\n${elevation.MARKERS.elevateErrorCode}:${code}\r\n`, 'utf8'),
    stderr: Buffer.from('#< CLIXML\r\n', 'latin1')
  };
}

function preferenceConfig(initial = false, onPatch = null) {
  let value = initial;
  return {
    config: {
      get: () => ({ app: { alwaysAdmin: value } }),
      patch: patch => {
        if (onPatch) onPatch(patch);
        value = Boolean(patch.app.alwaysAdmin);
      }
    },
    value: () => value
  };
}

(async () => {
  console.log('PowerShell diagnostics и UAC:');
  await t('elevated launcher uses an ASCII UTF-8 Base64 error marker and suppresses progress', async () => {
    const built = elevation.buildElevatedRelaunchCommand(['--elevated'], '.', { executable: EXE });
    const decoded = Buffer.from(built.encoded, 'base64').toString('utf16le');
    assert.match(decoded, /YH_ELEVATE_ERROR_B64/);
    assert.match(decoded, /UTF8\.GetBytes/);
    assert.match(decoded, /\$ProgressPreference='SilentlyContinue'/);
    assert.ok(!decoded.includes('[Console]::Error.WriteLine'));
  });

  await t('successful UAC launch returns the actual PID and one RunAs request', async () => {
    let invocation;
    const result = await elevation.relaunchElevated(['--elevated'], INSTALL_DIR, {
      executable: EXE,
      execImpl: async (cmd, args) => {
        invocation = { cmd, args };
        return { ok: true, code: 0, stdout: Buffer.from('YH_ELEVATE_OK:4321\r\n'), stderr: Buffer.alloc(0) };
      }
    });
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.pid, 4321);
    assert.strictEqual(invocation.cmd, 'powershell.exe');
    const script = Buffer.from(invocation.args[invocation.args.length - 1], 'base64').toString('utf16le');
    assert.match(script, /Start-Process/);
    assert.match(script, /-Verb RunAs/);
  });

  await t('Russian PowerShell error is decoded from Base64 instead of CLIXML mojibake', async () => {
    const message = 'Не удалось запустить elevated-копию: доступ запрещён.';
    const result = await elevation.relaunchElevated(['--elevated'], INSTALL_DIR, {
      executable: EXE,
      execImpl: async () => encodedElevationError(message)
    });
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.error, message);
    assert.ok(!result.error.includes('Ã') && !result.error.includes('�'));
  });

  await t('UAC cancellation is mapped to a clear Russian reason', async () => {
    const result = await elevation.relaunchElevated(['--elevated'], INSTALL_DIR, {
      execImpl: async () => encodedElevationError('The operation was canceled by the user.')
    });
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.error, 'Запрос UAC был отменён.');
  });

  await t('raw non-ASCII output without a marker is never shown as a decoded error', async () => {
    const result = await elevation.relaunchElevated(['--elevated'], INSTALL_DIR, {
      execImpl: async () => ({
        ok: false,
        code: 1,
        stdout: Buffer.from([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2]),
        stderr: Buffer.alloc(0)
      })
    });
    assert.strictEqual(result.ok, false);
    assert.match(result.error, /PowerShell|код/);
    assert.ok(!result.error.includes('Ð') && !result.error.includes('�'));
  });

  await t('UAC WorkingDirectory is the EXE directory and contains no task or ACL operation', async () => {
    const built = elevation.buildElevatedRelaunchCommand(['--elevated'], INSTALL_DIR, { executable: EXE });
    const decoded = Buffer.from(built.encoded, 'base64').toString('utf16le');
    assert.ok(decoded.includes(`-WorkingDirectory '${INSTALL_DIR}'`));
    assert.match(decoded, /-Verb RunAs/);
    for (const forbidden of ['Register-ScheduledTask', 'Unregister-ScheduledTask', 'Get-Acl', 'schtasks', 'RunLevel Highest']) {
      assert.ok(!decoded.includes(forbidden), forbidden);
    }
  });

  console.log('Постоянный режим и сохранение настройки:');
  await t('enable saves and verifies alwaysAdmin', async () => {
    const { config, value } = preferenceConfig(false);
    const result = persistent.savePersistentAdmin(true, { config, isWindows: true });
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.enabled, true);
    assert.strictEqual(result.previous, false);
    assert.strictEqual(value(), true);
  });

  await t('disable saves false without requiring an elevated operation', async () => {
    const { config, value } = preferenceConfig(true);
    const result = persistent.savePersistentAdmin(false, { config, isWindows: true });
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.enabled, false);
    assert.strictEqual(value(), false);
  });

  await t('non-Windows enables are rejected but disabling remains possible', async () => {
    const { config, value } = preferenceConfig(true);
    const enabled = persistent.savePersistentAdmin(true, { config, isWindows: false });
    assert.strictEqual(enabled.ok, false);
    assert.match(enabled.error, /Windows/);
    assert.strictEqual(value(), true);
    const disabled = persistent.savePersistentAdmin(false, { config, isWindows: false });
    assert.strictEqual(disabled.ok, true);
    assert.strictEqual(value(), false);
  });

  await t('a failed save restores the previous in-memory preference', async () => {
    let calls = 0;
    let value = false;
    const config = {
      get: () => ({ app: { alwaysAdmin: value } }),
      patch: patch => {
        calls++;
        value = Boolean(patch.app.alwaysAdmin);
        if (calls === 1) throw new Error('disk full');
      }
    };
    const result = persistent.savePersistentAdmin(true, { config, isWindows: true });
    assert.strictEqual(result.ok, false);
    assert.match(result.error, /disk full/);
    assert.strictEqual(value, false);
    assert.strictEqual(calls, 2);
  });

  await t('a failed verification also rolls back the preference', async () => {
    let calls = 0;
    let value = false;
    const config = {
      get: () => ({ app: { alwaysAdmin: value } }),
      patch: patch => {
        calls++;
        // Simulate a broken persistence backend on the first write only.
        value = calls === 1 ? !Boolean(patch.app.alwaysAdmin) : Boolean(patch.app.alwaysAdmin);
      }
    };
    const result = persistent.savePersistentAdmin(true, { config, isWindows: true });
    assert.strictEqual(result.ok, false);
    assert.match(result.error, /не сохранилась/);
    assert.strictEqual(value, false);
  });

  console.log('Handoff и восстановление single-instance:');
  await t('handoff protocol carries Russian errors as authenticated ASCII Base64', async () => {
    const wire = handoff.encodeMessage('ERROR', TOKEN, 'Ошибка UAC: доступ запрещён');
    assert.match(wire, /^[A-Z]+:[a-f0-9]{32}:[A-Za-z0-9+/=]+\n$/);
    assert.deepStrictEqual(handoff.decodeMessage(wire, TOKEN), { type: 'ERROR', token: TOKEN, message: 'Ошибка UAC: доступ запрещён' });
    assert.throws(() => handoff.decodeMessage(wire, 'f'.repeat(32)), /токен/);
  });

  await t('real named-pipe-compatible channel confirms READY and ERROR', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yh-handoff-'));
    const pipe = path.join(dir, 'pipe.sock');
    const server = new handoff.HandoffServer(TOKEN, { pipePath: pipe });
    const client = new handoff.HandoffClient(TOKEN, { pipePath: pipe });
    try {
      await server.listen();
      await client.connect(1000);
      const waiting = server.wait(2000);
      await client.sendReady();
      assert.strictEqual((await waiting).ok, true);
      client.close();
      server.close();

      const server2 = new handoff.HandoffServer(TOKEN, { pipePath: pipe + '2' });
      const client2 = new handoff.HandoffClient(TOKEN, { pipePath: pipe + '2' });
      await server2.listen();
      await client2.connect(1000);
      const waiting2 = server2.wait(2000);
      await client2.sendError('Ошибка инициализации');
      const result = await waiting2;
      assert.strictEqual(result.ok, false);
      assert.strictEqual(result.error, 'Ошибка инициализации');
      client2.close();
      server2.close();
    } finally {
      try { client.close(); } catch (_) {}
      try { server.close(); } catch (_) {}
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await t('UAC launch failure restores lock and never quits the original', async () => {
    const state = { release: 0, restore: 0, quit: 0, abort: 0 };
    const channel = {
      wait: async () => ({ ok: true }),
      sendAbort: async () => { state.abort++; },
      close: () => {}
    };
    const result = await handoff.runOutgoingHandoff({
      token: TOKEN,
      createServer: async () => channel,
      launch: async () => ({ ok: false, error: 'Запрос UAC был отменён.' }),
      releaseLock: async () => { state.release++; },
      restoreLock: async () => { state.restore++; return true; },
      quit: async () => { state.quit++; }
    });
    assert.strictEqual(result.ok, false);
    assert.strictEqual(state.release, 1);
    assert.strictEqual(state.restore, 1);
    assert.strictEqual(state.quit, 0);
    assert.strictEqual(state.abort, 1);
    assert.match(result.error, /отменён/);
  });

  await t('failed handoff and timeout restore lock without closing the window', async () => {
    for (const mode of ['error', 'timeout']) {
      const state = { restore: 0, quit: 0, abort: 0 };
      const channel = {
        wait: async () => mode === 'timeout'
          ? { ok: false, timedOut: true, error: 'Таймаут handoff' }
          : { ok: false, error: 'Renderer не инициализировался' },
        sendAbort: async () => { state.abort++; },
        close: () => {}
      };
      const result = await handoff.runOutgoingHandoff({
        token: TOKEN,
        createServer: async () => channel,
        launch: async () => ({ ok: true }),
        releaseLock: async () => {},
        restoreLock: async () => { state.restore++; return true; },
        quit: async () => { state.quit++; }
      });
      assert.strictEqual(result.ok, false, mode);
      assert.strictEqual(state.restore, 1, mode);
      assert.strictEqual(state.quit, 0, mode);
      assert.strictEqual(state.abort, 1, mode);
    }
  });

  await t('successful handoff quits only after READY', async () => {
    const state = { restore: 0, quit: 0 };
    const result = await handoff.runOutgoingHandoff({
      token: TOKEN,
      createServer: async () => ({
        wait: async () => ({ ok: true }),
        sendAbort: async () => { throw new Error('must not abort'); },
        close: () => {}
      }),
      launch: async () => ({ ok: true }),
      releaseLock: async () => {},
      restoreLock: async () => { state.restore++; return true; },
      quit: async () => { state.quit++; }
    });
    assert.strictEqual(result.ok, true);
    assert.strictEqual(state.quit, 1);
    assert.strictEqual(state.restore, 0);
  });

  console.log(`\n${failed ? '✗' : '✓'} Elevation/handoff: ${passed} успешно, ${failed} с ошибками\n`);
  process.exit(failed ? 1 : 0);
})().catch(e => {
  console.error(e);
  process.exit(1);
});
