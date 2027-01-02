'use strict';
/*
 * Самообновление оболочки.
 *
 * Обновление fail-closed: релиз читается из GitHub API, а режимно-зависимый
 * манифест проверяется встроенным Ed25519 public key. Манифест криптографически
 * связывает версию, канал, платформу, имя/URL и SHA-256 EXE. Затем сверяется
 * сам файл, создаётся backup, внешний PowerShell job делает замену/rollback.
 * Authenticode не подменяется и не отключается: доверие издателю задаётся
 * pinning-публичным Ed25519 ключом, который держится в приложении.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const {
  getJson, downloadWithMirrors, readJson, writeJson, paths, ensureDir, exec, execSyncSafe, copyDirSync
} = require('./util');
const config = require('./config');
const log = require('./logger');
const updateSecurity = require('./shell-update-security');

const PACKAGE = require('../package.json');
const UPDATE_MANIFESTS = { installed: 'yume-haze-update-setup.json', portable: 'yume-haze-update-portable.json' };
const SCRIPT = path.join(__dirname, 'shell-update-script.ps1');
const DEFAULT_REPO = 'NobuCraft/yume-haze-zapret';

function versionParts(value) {
  const raw = String(value == null ? '' : value).trim().replace(/^v/i, '').split('+')[0];
  const dash = raw.indexOf('-');
  const core = dash >= 0 ? raw.slice(0, dash) : raw;
  const pre = dash >= 0 ? raw.slice(dash + 1) : '';
  return {
    core: core.split('.').map(n => parseInt(n, 10) || 0),
    pre: pre ? pre.split('.') : []
  };
}

/* Семантическое сравнение также различает stable и prerelease одной версии. */
function compareVersions(a, b) {
  const pa = versionParts(a), pb = versionParts(b);
  for (let i = 0; i < Math.max(pa.core.length, pb.core.length); i++) {
    const x = pa.core[i] || 0, y = pb.core[i] || 0;
    if (x !== y) return x > y ? 1 : -1;
  }
  if (!pa.pre.length && !pb.pre.length) return 0;
  if (!pa.pre.length) return 1;
  if (!pb.pre.length) return -1;
  for (let i = 0; i < Math.max(pa.pre.length, pb.pre.length); i++) {
    const x = pa.pre[i], y = pb.pre[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (x === y) continue;
    const nx = /^\d+$/.test(x), ny = /^\d+$/.test(y);
    if (nx && ny) return Number(x) > Number(y) ? 1 : -1;
    if (nx !== ny) return nx ? -1 : 1;
    return x > y ? 1 : -1;
  }
  return 0;
}

function releaseVersion(release) {
  return String((release && (release.tag_name || release.name)) || '').replace(/^v/i, '');
}

function chooseAppRelease(releases, channel = 'stable') {
  const usable = (Array.isArray(releases) ? releases : []).filter(r => r && !r.draft);
  usable.sort((a, b) => compareVersions(releaseVersion(b), releaseVersion(a))
    || String(b.published_at || '').localeCompare(String(a.published_at || '')));
  if (channel === 'beta') return usable.find(r => r.prerelease) || usable.find(r => !r.prerelease) || null;
  return usable.find(r => !r.prerelease) || null;
}

function validRepo(repo) {
  const value = String(repo || DEFAULT_REPO);
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(value)) throw new Error('Некорректный GitHub репозиторий обновлений');
  return value;
}

async function fetchRelease({ repo, channel = 'stable', fetchJson = getJson } = {}) {
  const name = validRepo(repo);
  const releases = await fetchJson(`https://api.github.com/repos/${name}/releases?per_page=30`, false);
  const release = chooseAppRelease(releases, channel);
  if (!release) throw new Error(channel === 'beta' ? 'В Beta-канале нет релизов' : 'В Stable-канале нет релизов');
  return release;
}

function safeAssetUrl(value) {
  try {
    const url = new URL(String(value || ''));
    return url.protocol === 'https:' && !url.username && !url.password && (!url.port || url.port === '443')
      && ['github.com', 'objects.githubusercontent.com', 'release-assets.githubusercontent.com'].includes(url.hostname);
  } catch (_) { return false; }
}

function safeAssetName(value) {
  return typeof value === 'string' && /^[A-Za-z0-9._-]+$/.test(value) && !value.includes('..');
}

function selectShellAsset(release, mode = 'portable', arch = process.arch) {
  const suffix = mode === 'installed' ? /-setup\.exe$/i : /-portable\.exe$/i;
  const assets = ((release && release.assets) || []).filter(a => a && safeAssetName(a.name)
    && suffix.test(a.name) && safeAssetUrl(a.browser_download_url));
  if (!assets.length) return null;
  if (assets.length === 1) return assets[0];
  const archName = arch === 'x64' ? 'x64' : arch === 'ia32' ? '(x86|win32|ia32)' : arch;
  const exact = assets.filter(a => new RegExp(`-${archName}(?:-|$)`, 'i').test(a.name));
  if (exact.length === 1) return exact[0];
  throw new Error(`Несколько ${mode === 'installed' ? 'установщиков' : 'portable-сборок'}; уточните архитектуру релиза`);
}

function updateManifestAssetFor(release, mode = 'portable') {
  const name = UPDATE_MANIFESTS[mode];
  if (!name) return null;
  return ((release && release.assets) || []).find(a => a && a.name === name && safeAssetUrl(a.browser_download_url)) || null;
}

async function verifyReleaseManifest(release, { mode, channel, repo, fetchJson = getJson, publicKey } = {}) {
  const asset = updateManifestAssetFor(release, mode);
  if (!asset) throw new Error(`В релизе нет подписанного манифеста ${UPDATE_MANIFESTS[mode] || ''}`);
  const envelope = await fetchJson(asset.browser_download_url, false);
  const payload = updateSecurity.verifyManifest(envelope, { channel, mode, repo: validRepo(repo), publicKey });
  const tagVersion = releaseVersion(release);
  if (payload.version !== tagVersion) throw new Error('Версия в GitHub tag не совпадает с подписанным манифестом');
  if (payload.fileName !== (selectShellAsset(release, mode, 'x64') || {}).name) throw new Error('Имя EXE в подписанном манифесте не совпадает с asset релиза');
  if (channel === 'stable' && release.prerelease || channel === 'beta' && !release.prerelease) throw new Error('Канал GitHub релиза не совпадает с выбранным каналом');
  return { asset, envelope, payload };
}

function detectInstallMode(executable = process.execPath, env = process.env, platform = process.platform, defaultApp = process.defaultApp) {
  if (env && (env.PORTABLE_EXECUTABLE_DIR || env.PORTABLE_EXECUTABLE_FILE || env.PORTABLE_APP_DATA_DIR)) return 'portable';
  /* NSIS allows a custom installation directory, so a path regex is not safe.
     In a packaged Windows build the default is installed; electron-builder
     portable sets PORTABLE_* variables. Dev and Linux stay file-mode. */
  if (platform === 'win32' && !defaultApp) return 'installed';
  return 'portable';
}

function executableForMode(mode, options = {}) {
  if (options.currentPath) return options.currentPath;
  const env = options.env || process.env;
  if (mode === 'portable' && env && env.PORTABLE_EXECUTABLE_FILE) {
    try { if (fs.existsSync(env.PORTABLE_EXECUTABLE_FILE)) return env.PORTABLE_EXECUTABLE_FILE; } catch (_) {}
  }
  return process.execPath;
}

function describeRelease(release, options = {}) {
  const current = options.current || PACKAGE.version;
  const channel = options.channel === 'beta' ? 'beta' : 'stable';
  const latest = releaseVersion(release);
  let portable = null, installed = null, assetError = '';
  try { portable = selectShellAsset(release, 'portable', options.arch || process.arch); } catch (e) { assetError = e.message; }
  try { installed = selectShellAsset(release, 'installed', options.arch || process.arch); } catch (e) { assetError = assetError || e.message; }
  const mode = options.mode || detectInstallMode(options.currentPath || process.execPath, options.env || process.env, options.platform || process.platform, options.defaultApp);
  const payload = mode === 'installed' ? installed : portable;
  const manifestAsset = updateManifestAssetFor(release, mode);
  return {
    current,
    latest,
    status: compareVersions(latest, current) > 0 ? 'update' : 'ok',
    tag: release && release.tag_name || '',
    channel,
    url: release && release.html_url || '',
    prerelease: !!(release && release.prerelease),
    publishedAt: release && release.published_at || null,
    notes: String(release && release.body || '').slice(0, 4000),
    assets: { portable: portable && portable.name || null, setup: installed && installed.name || null },
    hasSignedManifest: !!manifestAsset,
    signatureConfigured: true,
    canInstall: !!(payload && manifestAsset),
    installMode: mode,
    assetError
  };
}

function stateFile() { return path.join(paths().userData, 'shell-update', 'state.json'); }
function backupRoot() { return path.join(paths().userData, 'shell-update', 'backups'); }
function jobRoot() { return path.join(paths().userData, 'shell-update', 'jobs'); }

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/* Читаем machine из PE/COFF, а не доверяем x64 в имени файла. */
function peMachine(file) {
  const b = fs.readFileSync(file);
  if (b.length < 0x40 || b.toString('ascii', 0, 2) !== 'MZ') throw new Error('Файл не является PEEXE');
  const offset = b.readUInt32LE(0x3c);
  if (offset + 6 > b.length || b.toString('ascii', offset, offset + 4) !== 'PE\0\0') throw new Error('PE-заголовок отсутствует');
  const machine = b.readUInt16LE(offset + 4);
  return ({ 0x14c: 'ia32', 0x8664: 'x64', 0xaa64: 'arm64' })[machine] || `unknown-${machine.toString(16)}`;
}

function assertPortableArchitecture(file, expected = process.arch) {
  const actual = peMachine(file);
  if (actual !== expected) throw new Error(`Архитектура payload (${actual}) не соответствует текущей (${expected})`);
}

function backupExists(backup) {
  if (!backup) return false;
  try {
    if (backup.file) return fs.existsSync(backup.file);
    if (!backup.dir || !fs.existsSync(backup.dir)) return false;
    return !backup.executable || fs.existsSync(backup.executable);
  } catch (_) { return false; }
}

function createBackup(options = {}) {
  const mode = options.mode || 'portable';
  const currentPath = options.currentPath || process.execPath;
  const currentVersion = options.currentVersion || PACKAGE.version;
  if (!fs.existsSync(currentPath)) throw new Error(`Текущий исполняемый файл не найден: ${currentPath}`);
  const root = options.backupRoot || backupRoot();
  ensureDir(root);
  const id = `${currentVersion.replace(/[^a-z0-9.-]/gi, '_')}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  if (mode === 'installed') {
    const installDir = options.installDir || path.dirname(currentPath);
    if (!installDir || installDir === path.parse(installDir).root) throw new Error('Некорректная папка установки');
    const dir = path.join(root, `${id}-install`);
    try {
      // robocopy robust на Windows: справляется с junction/symlink/null-entries
      const r = execSyncSafe('robocopy', [installDir, dir, '/E', '/COPY:DAT', '/R:1', '/W:1', '/NFL', '/NDL', '/NJH', '/NJS', '/NP'], { timeout: 300000 });
      // robocopy: 0-7 = успех, 8+ = ошибка
      if (r.code !== null && r.code > 7) throw new Error('robocopy failed: ' + (r.stderr || r.stdout || ('code=' + r.code)));
    }
    catch (e) { fs.rmSync(dir, { recursive: true, force: true }); throw e; }
    const executable = path.join(dir, path.basename(currentPath));
    if (!fs.existsSync(executable)) { fs.rmSync(dir, { recursive: true, force: true }); throw new Error('Резервная копия установки неполна'); }
    return { mode, dir, executable, sha256: sha256File(executable), version: currentVersion, createdAt: Date.now() };
  }
  const file = path.join(root, `${id}.exe`);
  try { fs.copyFileSync(currentPath, file); }
  catch (e) { fs.rmSync(file, { force: true }); throw e; }
  return { mode, file, sha256: sha256File(file), version: currentVersion, createdAt: Date.now() };
}

function makeJob(options = {}) {
  const id = `${Date.now()}-${crypto.randomBytes(5).toString('hex')}`;
  const root = options.jobRoot || jobRoot();
  const dir = path.join(root, id);
  ensureDir(dir);
  const currentPath = options.currentPath || process.execPath;
  const mode = options.mode || 'portable';
  const action = options.action === 'rollback' ? 'rollback' : 'update';
  return {
    schema: 1,
    id,
    action,
    mode,
    currentPath,
    installDir: options.installDir || path.dirname(currentPath),
    payloadPath: options.payloadPath || null,
    payloadSha256: options.payloadSha256 || null,
    payloadDir: options.payloadDir || null,
    backupPath: options.backupPath || null,
    previousVersion: options.previousVersion || PACKAGE.version,
    targetVersion: options.targetVersion || 'previous',
    channel: options.channel || 'stable',
    pid: options.pid || process.pid,
    restartPath: options.restartPath || currentPath,
    jobFile: path.join(dir, 'job.json'),
    resultFile: path.join(dir, 'result.json'),
    createdAt: Date.now()
  };
}

function progress(options, stage, percent, extra = {}) {
  if (typeof options.onProgress !== 'function') return;
  try { options.onProgress({ stage, percent, ...extra }); } catch (_) {}
}

function materializeScript(job, source = SCRIPT) {
  /* ASAR is a virtual filesystem for Electron, but not for powershell.exe.
     Always place a real copy next to the job JSON in userData/temp. */
  const destination = path.join(path.dirname(job.jobFile), 'shell-update-script.ps1');
  fs.writeFileSync(destination, fs.readFileSync(source));
  return destination;
}

async function launchJob(job, options = {}) {
  writeJson(job.jobFile, job);
  if (options.launch) return options.launch(job, job.jobFile);
  const platform = options.platform || process.platform;
  if (platform !== 'win32') throw new Error('Внешний updater доступен только в Windows');
  const scriptPath = materializeScript(job, options.script || SCRIPT);
  const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden',
    '-File', scriptPath, '-JobFile', job.jobFile];
  if (job.mode === 'installed') {
    /* NSIS often needs elevation. Start-Process -Verb RunAs shows the normal
       Windows UAC prompt and does not embed credentials in the job file. */
    const quote = s => `'${String(s).replace(/'/g, "''")}'`;
    const list = args.map(quote).join(',');
    const command = `Start-Process -FilePath 'powershell.exe' -ArgumentList @(${list}) -Verb RunAs`;
    const r = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', command], { timeout: 30000 });
    if (!r.ok) throw new Error(`Не удалось запустить updater с правами administrators: ${String(r.stderr || r.stdout || '').slice(0, 400)}`);
    return;
  }
  const child = spawn('powershell.exe', args, { detached: true, stdio: 'ignore', windowsHide: true });
  await new Promise((resolve, reject) => { child.once('error', reject); child.once('spawn', resolve); });
  child.unref();
}

function readState(file = stateFile()) { return readJson(file, null); }

function status(options = {}) {
  const file = options.stateFile || stateFile();
  let state = readState(file);
  let lastResult = null;
  if (state && state.resultFile) {
    lastResult = readJson(state.resultFile, null);
    if (lastResult && lastResult.ok && (state.status === 'pending' || state.status === 'rollback-pending')) {
      state.status = state.action === 'rollback' ? 'rolled-back' : 'installed';
      state.completedAt = lastResult.at || Date.now();
      writeJson(file, state);
    }
  }
  let appConfig = {};
  try { appConfig = config.get().app || {}; } catch (_) {}
  const channel = options.channel || (appConfig.updateChannel === 'beta' && appConfig.canaryEnabled !== false ? 'beta' : 'stable');
  const currentVersion = options.currentVersion || PACKAGE.version;
  const mode = options.mode || detectInstallMode(options.currentPath || process.execPath, options.env || process.env, options.platform || process.platform, options.defaultApp);
  const canRollback = !!(state && state.action === 'update' && state.status !== 'rollback-pending'
    && state.status !== 'rolled-back' && backupExists(state.backup));
  return {
    version: currentVersion,
    channel,
    mode,
    signatureConfigured: true,
    state: state ? {
      status: state.status, action: state.action, previousVersion: state.previousVersion,
      targetVersion: state.targetVersion, createdAt: state.createdAt, completedAt: state.completedAt || null
    } : null,
    rollback: canRollback ? { version: state.previousVersion, mode: state.mode, createdAt: state.createdAt } : null,
    lastResult: lastResult ? { ok: !!lastResult.ok, error: lastResult.error || '', at: lastResult.at || null } : null
  };
}

async function install(options = {}) {
  const platform = options.platform || process.platform;
  if (platform !== 'win32' && !options.allowPlatform) {
    const e = new Error('Самообновление оболочки выполняется только в Windows'); e.code = 'UNSUPPORTED_PLATFORM'; throw e;
  }
  const defaultApp = options.defaultApp === undefined ? process.defaultApp : options.defaultApp;
  if (defaultApp && !options.allowDev) {
    const e = new Error('Сначала соберите приложение; в dev-режиме самообновление отключено'); e.code = 'DEV_BUILD'; throw e;
  }
  let appConfig = options.appConfig || {};
  if (!options.appConfig) { try { appConfig = config.get().app || {}; } catch (_) {} }
  const channel = options.channel === 'beta' || !options.channel
    && appConfig.updateChannel === 'beta' && appConfig.canaryEnabled !== false ? 'beta' : 'stable';
  // Trust is pinned to the Ed25519 public key shipped with the application.
  updateSecurity.bundledPublicKey();
  const release = options.release || await (options.fetchRelease
    ? options.fetchRelease({ repo: appConfig.repo, channel })
    : fetchRelease({ repo: appConfig.repo, channel, fetchJson: options.fetchJson || getJson }));
  if (!release) { const e = new Error('GitHub не вернул релиз оболочки'); e.code = 'NO_RELEASE'; throw e; }
  if (channel === 'stable' && release.prerelease) {
    const e = new Error('Stable-канал не может установить prerelease'); e.code = 'CHANNEL_MISMATCH'; throw e;
  }
  const currentVersion = options.currentVersion || PACKAGE.version;
  const targetVersion = releaseVersion(release);
  if (!targetVersion || compareVersions(targetVersion, currentVersion) <= 0) {
    const e = new Error(`Новая версия не найдена (текущая ${currentVersion}, релиз ${targetVersion || '—'})`); e.code = 'NO_UPDATE'; throw e;
  }
  const mode = options.mode || detectInstallMode(options.currentPath || process.execPath, options.env || process.env, options.platform || process.platform, options.defaultApp);
  const payloadAsset = selectShellAsset(release, mode, options.arch || process.arch);
  if (!payloadAsset) throw new Error(`В релизе нет ${mode === 'installed' ? 'NSIS setup' : 'portable EXE'} для обновления`);
  const repo = validRepo(appConfig.repo);
  const effectiveChannel = release.prerelease ? 'beta' : 'stable';
  const signed = await verifyReleaseManifest(release, {
    mode, channel: effectiveChannel, repo,
    fetchJson: options.fetchManifest || options.fetchJson || getJson,
    publicKey: options.updatePublicKey
  });
  if (signed.payload.fileName !== payloadAsset.name) throw new Error('Подписанный файл не совпадает с выбранным asset');
  const expected = signed.payload.sha256.toLowerCase();
  const currentPath = executableForMode(mode, options);
  const workDir = options.workDir || path.join(paths().temp, 'shell-update', `${Date.now()}`);
  ensureDir(workDir);
  const payloadPath = path.join(workDir, path.basename(payloadAsset.name));
  const download = options.downloadFile || ((url, dest, opts) => {
    let useMirror = true;
    try { useMirror = config.get().app.useMirror !== false; } catch (_) {}
    return downloadWithMirrors(url, dest, { ...opts, useMirror });
  });
  progress(options, 'download', 5, { version: targetVersion });
  await download(payloadAsset.browser_download_url, payloadPath, { onProgress: (pct) => progress(options, 'download', 5 + Math.round((pct || 0) * 75)) });
  const actual = sha256File(payloadPath);
  if (actual.toLowerCase() !== expected) {
    const e = new Error(`SHA-256 не совпал с подписанным манифестом: ожидался ${expected}, получен ${actual}`); e.code = 'HASH_MISMATCH'; throw e;
  }
  if (mode === 'portable' && options.checkArchitecture !== false) assertPortableArchitecture(payloadPath, options.expectedArch || process.arch);
  progress(options, 'signature', 85, { verified: true });
  progress(options, 'backup', 92);
  const backup = createBackup({ ...options, mode, currentPath, currentVersion });
  const job = makeJob({
    ...options, action: 'update', mode, currentPath, payloadPath, payloadSha256: expected, backupPath: backup.file || backup.dir,
    previousVersion: currentVersion, targetVersion, channel,
    installDir: options.installDir || path.dirname(currentPath)
  });
  const updateStateFile = options.stateFile || stateFile();
  writeJson(updateStateFile, {
    schema: 1, action: 'update', status: 'pending', mode, currentPath,
    installDir: job.installDir, previousVersion: currentVersion, targetVersion, channel,
    backup, jobFile: job.jobFile, resultFile: job.resultFile, createdAt: job.createdAt
  });
  try { await launchJob(job, { ...options, platform }); }
  catch (e) {
    writeJson(updateStateFile, { ...readState(updateStateFile), status: 'launch-failed', error: e.message });
    throw e;
  }
  progress(options, 'done', 100, { version: targetVersion });
  log.info('UPD', `Подготовлено самообновление оболочки ${currentVersion} → ${targetVersion} (${mode}); резервная копия создана`);
  return { ok: true, version: targetVersion, previousVersion: currentVersion, mode, jobId: job.id, backup };
}

async function rollback(options = {}) {
  const platform = options.platform || process.platform;
  if (platform !== 'win32' && !options.allowPlatform) {
    const e = new Error('Откат доступен только в Windows'); e.code = 'UNSUPPORTED_PLATFORM'; throw e;
  }
  const defaultApp = options.defaultApp === undefined ? process.defaultApp : options.defaultApp;
  if (defaultApp && !options.allowDev) {
    const e = new Error('Откат недоступен в dev-режиме'); e.code = 'DEV_BUILD'; throw e;
  }
  const file = options.stateFile || stateFile();
  const state = readState(file);
  if (!state || !state.backup || state.action !== 'update' || !backupExists(state.backup)) {
    const e = new Error('Резервная копия для отката не найдена'); e.code = 'NO_ROLLBACK'; throw e;
  }
  const backupFile = state.backup.file || state.backup.executable;
  if (!state.backup.sha256 || !backupFile || !fs.existsSync(backupFile) || sha256File(backupFile) !== state.backup.sha256) {
    const e = new Error('Контрольная сумма резервной копии не совпала'); e.code = 'BACKUP_INVALID'; throw e;
  }
  const mode = state.mode || 'portable';
  const currentPath = options.currentPath || state.currentPath || executableForMode(mode, options);
  const currentVersion = options.currentVersion || PACKAGE.version;
  const currentBackup = createBackup({ ...options, mode, currentPath, currentVersion, installDir: state.installDir });
  const job = makeJob({
    ...options, action: 'rollback', mode, currentPath,
    payloadPath: mode === 'portable' ? state.backup.file : null,
    payloadSha256: state.backup.sha256,
    payloadDir: mode === 'installed' ? state.backup.dir : null,
    backupPath: currentBackup.file || currentBackup.dir,
    previousVersion: currentVersion, targetVersion: state.previousVersion,
    channel: state.channel, installDir: state.installDir || path.dirname(currentPath),
    restartPath: mode === 'installed' ? path.join(state.installDir || path.dirname(currentPath), path.basename(currentPath)) : currentPath
  });
  writeJson(file, {
    ...state, status: 'rollback-pending', action: 'rollback', rollbackOf: state.previousVersion,
    rollbackBackup: currentBackup, jobFile: job.jobFile, resultFile: job.resultFile
  });
  try { await launchJob(job, { ...options, platform }); }
  catch (e) {
    // Keep the original update backup actionable: a failed rollback must not
    // permanently hide the only way back to the previous version.
    writeJson(file, { ...readState(file), action: 'update', status: 'rollback-failed', error: e.message });
    throw e;
  }
  log.info('UPD', `Подготовлен откат оболочки ${currentVersion} → ${state.previousVersion}`);
  return { ok: true, version: state.previousVersion, previousVersion: currentVersion, mode, jobId: job.id };
}

module.exports = {
  compareVersions, chooseAppRelease, fetchRelease, releaseVersion, safeAssetUrl, safeAssetName, selectShellAsset, updateManifestAssetFor, verifyReleaseManifest,
  describeRelease, detectInstallMode, executableForMode, sha256File,
  peMachine, assertPortableArchitecture,
  createBackup, makeJob, materializeScript, launchJob, status, install, rollback, stateFile, backupRoot, jobRoot,
  updateSecurity, UPDATE_MANIFESTS
};
