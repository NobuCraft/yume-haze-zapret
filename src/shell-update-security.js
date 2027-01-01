'use strict';
/* Offline verification for signed shell-update manifests. */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  return '{' + Object.keys(value).sort().map(k => JSON.stringify(k) + ':' + canonicalJson(value[k])).join(',') + '}';
}
function verifyManifest(envelope, { publicKey = bundledPublicKey(), channel, mode, repo = 'NobuCraft/yume-haze-zapret', platform = 'win32-x64' } = {}) {
  if (!envelope || typeof envelope !== 'object' || !envelope.payload || typeof envelope.payload !== 'object') throw new Error('Подписанный манифест имеет неверный формат');
  const p = envelope.payload;
  if (p.schema !== 1 || p.appId !== 'app.yumehaze.zapret') throw new Error('Манифест предназначен для другого приложения');
  if (!['stable', 'beta'].includes(p.channel) || p.channel !== channel) throw new Error('Канал в подписанном манифесте не совпадает с выбранным');
  if (p.platform !== platform || !['installed', 'portable'].includes(p.mode) || p.mode !== mode) throw new Error('Подписанная сборка не соответствует платформе или режиму установки');
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(String(p.version || ''))) throw new Error('Некорректная версия в манифесте');
  if (!/^[a-f0-9]{64}$/i.test(String(p.sha256 || ''))) throw new Error('В манифесте отсутствует SHA-256 установщика');
  const suffix = p.mode === 'installed' ? 'setup' : 'portable';
  const expectedFileName = `YumeHazeZapret-${p.version}-x64-${suffix}.exe`;
  if (typeof p.fileName !== 'string' || p.fileName !== expectedFileName) throw new Error('Недопустимое имя установщика');
  let u;
  try { u = new URL(p.url); } catch (_) { throw new Error('Некорректный URL установщика'); }
  const expectedPath = `/${repo}/releases/download/${encodeURIComponent('v' + p.version)}/${encodeURIComponent(p.fileName)}`;
  if (u.protocol !== 'https:' || u.hostname !== 'github.com' || u.pathname !== expectedPath || u.search || u.hash) throw new Error('Установщик должен быть из подписанного релиза GitHub этого репозитория');
  if (typeof envelope.signature !== 'string' || !/^[A-Za-z0-9+/]{86}==$/.test(envelope.signature)) throw new Error('Подпись манифеста отсутствует или повреждена');
  let ok = false;
  try { ok = crypto.verify(null, Buffer.from(canonicalJson(p), 'utf8'), publicKey, Buffer.from(envelope.signature, 'base64')); } catch (_) {}
  if (!ok) throw new Error('Криптографическая подпись манифеста недействительна');
  return p;
}
function verifyFile(file, expectedSha256) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r'), buf = Buffer.allocUnsafe(1024 * 1024);
  try { let n; while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) hash.update(buf.subarray(0, n)); }
  finally { fs.closeSync(fd); }
  return hash.digest('hex').toLowerCase() === String(expectedSha256 || '').toLowerCase();
}
function bundledPublicKey() {
  const key = fs.readFileSync(path.join(__dirname, 'shell-update-public-key.pem'), 'utf8');
  if (!key.includes('BEGIN PUBLIC KEY')) throw new Error('Встроенный ключ подписи оболочки отсутствует');
  return key;
}
module.exports = { canonicalJson, verifyManifest, verifyFile, bundledPublicKey };
