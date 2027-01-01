'use strict';
/*
 * Diagnostics and process launch helpers for Windows elevation.
 *
 * Windows PowerShell can write localized errors through an OEM console or through
 * CLIXML progress records.  Node must never try to repair that stream with a
 * heuristic.  Every caught PowerShell exception is therefore encoded as UTF-8
 * Base64 and transported in an ASCII-only marker.  The marker is decoded here.
 */
const { execFile } = require('child_process');

const MARKERS = Object.freeze({
  elevateOk: 'YH_ELEVATE_OK:',
  elevateError: 'YH_ELEVATE_ERROR_B64',
  elevateErrorCode: 'YH_ELEVATE_ERROR_CODE',
  taskOk: 'YH_TASK_OK',
  taskError: 'YH_TASK_ERROR_B64',
  taskErrorCode: 'YH_TASK_ERROR_CODE'
});

function psQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function encodePowerShell(script) {
  return Buffer.from(String(script), 'utf16le').toString('base64');
}

function asLatin1(value) {
  if (Buffer.isBuffer(value)) return value.toString('latin1');
  return String(value == null ? '' : value);
}

function rawOutput(result) {
  return `${asLatin1(result && result.stderr)}\n${asLatin1(result && result.stdout)}`;
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function cleanMessage(value, max = 800) {
  return String(value == null ? '' : value)
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function decodeBase64Utf8(payload) {
  if (!payload || !/^[A-Za-z0-9+/]*={0,2}$/.test(payload) || payload.length % 4 !== 0) return null;
  const bytes = Buffer.from(payload, 'base64');
  // Reject malformed/non-canonical input instead of silently displaying a
  // replacement character or an unrelated string.
  if (bytes.toString('base64').replace(/=+$/, '') !== payload.replace(/=+$/, '')) return null;
  const message = bytes.toString('utf8');
  if (!message || message.includes('\uFFFD')) return null;
  return cleanMessage(message);
}

function markerValue(output, marker) {
  const re = new RegExp(`${escapeRegExp(marker)}:([A-Za-z0-9+/=]+)`, 'g');
  let match;
  let value = null;
  while ((match = re.exec(output))) value = match[1];
  return value;
}

function isCancellationText(value) {
  return /cancel(?:ed|led)|отмен|1223|0x80070525|ERROR_CANCELLED/i.test(String(value || ''));
}

function isCancellationCode(code) {
  if (code == null) return false;
  const text = String(code);
  return text === '1223' || /0x80070525/i.test(text) || text === '-214702' || text === '-214702?';
}

/* Decode a diagnostic without ever returning the raw OEM/CLIXML stream to the
   caller.  A missing marker is reported honestly, including the process code. */
/**
 * @param {any} result
 * @param {{errorMarker?: string, codeMarker?: string, fallback?: string, cancelMessage?: string|null}} [options]
 */
function decodeDiagnostic(result, {
  errorMarker,
  codeMarker,
  fallback = 'PowerShell не вернул читаемую причину ошибки.',
  cancelMessage = null
} = {}) {
  const output = rawOutput(result);
  const encoded = errorMarker ? markerValue(output, errorMarker) : null;
  const decoded = encoded ? decodeBase64Utf8(encoded) : null;
  const codeMatch = codeMarker ? output.match(new RegExp(`${escapeRegExp(codeMarker)}:(-?\\d+)`)) : null;
  const code = codeMatch ? codeMatch[1] : (result && result.code != null ? String(result.code) : null);
  let message = decoded;
  let cancelled = false;

  if (message && cancelMessage && isCancellationText(message)) {
    message = cancelMessage;
    cancelled = true;
  }
  if (!message && cancelMessage && (isCancellationText(output) || isCancellationCode(code))) {
    message = cancelMessage;
    cancelled = true;
  }
  if (!message) {
    const suffix = code != null && String(code) !== '0' ? ` (код PowerShell: ${cleanMessage(code, 40)})` : '';
    message = `${fallback}${suffix}`;
  }
  return { message: cleanMessage(message), cancelled, code, decoded: Boolean(decoded) };
}

/* Build a self-contained PowerShell diagnostic wrapper.  The command itself is
   passed to powershell.exe as UTF-16LE Base64; only ASCII markers are written to
   the console.  In particular, $_.Exception.Message is never written directly. */
/**
 * @param {string} commands
 * @param {{successMarker?: string, successValue?: string|null, errorMarker?: string, codeMarker?: string}} [options]
 */
function powerShellScript(commands, {
  successMarker = MARKERS.taskOk,
  successValue = null,
  errorMarker = MARKERS.taskError,
  codeMarker = MARKERS.taskErrorCode
} = {}) {
  for (const marker of [successMarker, errorMarker, codeMarker]) {
    if (!/^[A-Z0-9_:]+$/.test(marker)) throw new Error('Недопустимый маркер PowerShell');
  }
  const success = `[Console]::Out.WriteLine('${successMarker}'${successValue ? ' + ' + successValue : ''})`;
  return [
    "$ProgressPreference='SilentlyContinue'",
    "$ErrorActionPreference='Stop'",
    'try {',
    String(commands),
    success,
    'exit 0',
    '} catch {',
    '$message=[string]$_.Exception.Message',
    "if ($null -ne $_.Exception.InnerException) { $message=$message + ' | ' + [string]$_.Exception.InnerException.Message }",
    '$encoded=[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($message))',
    `[Console]::Out.WriteLine('${errorMarker}:' + $encoded)`,
    `[Console]::Out.WriteLine('${codeMarker}:' + [int]$_.Exception.HResult)`,
    'exit 1',
    '}'
  ].join('\n');
}

/* execFile with encoding=buffer preserves the original bytes.  Marker parsing
   uses latin1 only as an ASCII transport view; localized bytes are never shown. */
function execFileBuffer(cmd, args, opts = {}) {
  return new Promise(resolve => {
    try {
      execFile(cmd, args, { ...opts, encoding: 'buffer', windowsHide: true }, (err, stdout, stderr) => {
        resolve({
          ok: !err,
          code: err ? (err.code || 1) : 0,
          stdout: Buffer.isBuffer(stdout) ? stdout : Buffer.from(String(stdout || '')),
          stderr: Buffer.isBuffer(stderr) ? stderr : Buffer.from(String(stderr || '')),
          error: err ? err.message : undefined
        });
      });
    } catch (e) {
      resolve({ ok: false, code: 1, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), error: e.message });
    }
  });
}

function hasSuccessMarker(result, marker) {
  const output = rawOutput(result);
  const re = new RegExp(`(?:^|\\r?\\n)${escapeRegExp(marker)}(?::[^\\r\\n]*)?(?=\\r?$|\\r?\\n)`, 'm');
  return re.test(output);
}

/**
 * @param {string} script
 * @param {{execImpl?: any, timeout?: number, successMarker?: string, errorMarker?: string, codeMarker?: string, fallback?: string}} [options]
 */
async function runPowerShellScript(script, {
  execImpl = execFileBuffer,
  timeout = 60000,
  successMarker = MARKERS.taskOk,
  errorMarker = MARKERS.taskError,
  codeMarker = MARKERS.taskErrorCode,
  fallback = 'Windows не смог выполнить операцию.'
} = {}) {
  let result;
  try {
    result = await execImpl('powershell.exe', [
      '-NoProfile', '-NoLogo', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-WindowStyle', 'Hidden', '-EncodedCommand', encodePowerShell(script)
    ], { timeout, encoding: 'buffer' });
  } catch (e) {
    result = { ok: false, code: 1, stdout: '', stderr: '', error: e.message };
  }
  const success = hasSuccessMarker(result, successMarker);
  const diagnostic = decodeDiagnostic(result, { errorMarker, codeMarker, fallback });
  const ok = Boolean(result && result.ok && success);
  return {
    ...result,
    ok,
    success,
    diagnostic,
    error: ok ? undefined : diagnostic.message
  };
}

/**
 * @param {string[]} args
 * @param {string} cwd
 * @param {{pid?: number, executable?: string}} [options]
 */
function buildElevatedRelaunchCommand(args, cwd, { pid = process.pid, executable = process.execPath } = {}) {
  const argv = Array.isArray(args) ? args.map(String) : [];
  if (argv.some(a => !/^[A-Za-z0-9_:/.-]+$/.test(a))) throw new Error('Аргумент перезапуска содержит недопустимые символы');
  const commandLine = argv.join(' ');
  const inner = powerShellScript(
    `$p=Start-Process -FilePath ${psQuote(executable)} -ArgumentList ${psQuote(commandLine)} -WorkingDirectory ${psQuote(cwd || process.cwd())} -Verb RunAs -PassThru`,
    {
      successMarker: MARKERS.elevateOk,
      successValue: '$p.Id',
      errorMarker: MARKERS.elevateError,
      codeMarker: MARKERS.elevateErrorCode
    }
  );
  const encoded = encodePowerShell(inner);
  return { inner, encoded, outer: `powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand '${encoded}'` };
}

function elevationLaunchError(result) {
  return decodeDiagnostic(result, {
    errorMarker: MARKERS.elevateError,
    codeMarker: MARKERS.elevateErrorCode,
    fallback: 'PowerShell не подтвердил запуск повышенного экземпляра.',
    cancelMessage: 'Запрос UAC был отменён.'
  }).message;
}

/**
 * @param {string[]} args
 * @param {string} cwd
 * @param {{execImpl?: any, pid?: number, executable?: string}} [options]
 */
async function relaunchElevated(args, cwd, options = {}) {
  const built = buildElevatedRelaunchCommand(args, cwd, options);
  const run = options.execImpl || execFileBuffer;
  let result;
  try {
    result = await run('powershell.exe', [
      '-NoProfile', '-NoLogo', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-WindowStyle', 'Hidden', '-EncodedCommand', built.encoded
    ], { timeout: 60000, encoding: 'buffer' });
  } catch (e) {
    result = { ok: false, code: 1, stdout: '', stderr: '', error: e.message };
  }
  const output = rawOutput(result);
  const launched = output.match(/YH_ELEVATE_OK:(\d+)/);
  if (result.ok && launched) {
    return { ok: true, pid: Number(launched[1]) };
  }
  const diagnostic = decodeDiagnostic(result, {
    errorMarker: MARKERS.elevateError,
    codeMarker: MARKERS.elevateErrorCode,
    fallback: 'PowerShell не подтвердил запуск повышенного экземпляра.',
    cancelMessage: 'Запрос UAC был отменён.'
  });
  // Do not forward OEM/CLIXML bytes through IPC; only the decoded diagnostic
  // and its numeric code are safe for the renderer.
  return { ok: false, error: diagnostic.message, diagnostic };
}

module.exports = {
  MARKERS,
  psQuote,
  encodePowerShell,
  rawOutput,
  cleanMessage,
  decodeBase64Utf8,
  decodeDiagnostic,
  isCancellationText,
  powerShellScript,
  execFileBuffer,
  runPowerShellScript,
  buildElevatedRelaunchCommand,
  elevationLaunchError,
  relaunchElevated
};
