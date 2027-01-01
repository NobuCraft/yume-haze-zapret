'use strict';
/* Create both signed update manifests and upload them to an existing GitHub release.
 * The release and its two EXE assets must already be published. The private key is
 * read only from YH_UPDATE_PRIVATE_KEY (path or PEM text) and is never written here. */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const security = require('../src/shell-update-security');

const [version, channel, repo = 'NobuCraft/yume-haze-zapret'] = process.argv.slice(2);
const pkg = require('../package.json');
function die(message) { console.error(`Publish stopped: ${message}`); process.exit(1); }
if (!version || !['stable', 'beta'].includes(channel) || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
  die('Usage: YH_UPDATE_PRIVATE_KEY=/protected/key.pem node scripts/publish-shell-manifests.js <version> <stable|beta> [owner/repo]');
}
if (version !== pkg.version) die(`version must match package.json (${pkg.version})`);
const tag = `v${version}`;
const releaseDir = path.resolve(__dirname, '..', 'release');
const modes = [
  { mode: 'installed', suffix: 'setup', manifest: 'yume-haze-update-setup.json' },
  { mode: 'portable', suffix: 'portable', manifest: 'yume-haze-update-portable.json' }
];
const rawKey = process.env.YH_UPDATE_PRIVATE_KEY;
if (!rawKey) die('set YH_UPDATE_PRIVATE_KEY to a protected Ed25519 private-key file path (never commit the key)');
let privateKey;
try { privateKey = crypto.createPrivateKey(rawKey.includes('BEGIN PRIVATE KEY') ? rawKey : fs.readFileSync(rawKey, 'utf8')); }
catch (_) { die('cannot read the protected signing key'); }
if (privateKey.asymmetricKeyType !== 'ed25519') die('the pinned updater requires an Ed25519 key');

let releaseInfo;
const view = spawnSync('gh', ['release', 'view', tag, '--repo', repo, '--json', 'isDraft,isPrerelease,assets'], { encoding: 'utf8' });
if (view.error) die(`GitHub CLI (gh) is unavailable: ${view.error.message}`);
if (view.status !== 0) die(`release ${tag} was not found or gh is not authenticated; create/publish the release first`);
try { releaseInfo = JSON.parse(view.stdout); } catch (_) { die('could not read release metadata from gh'); }
if (releaseInfo.isDraft) die('release is still a draft; publish it before adding update manifests');
if (!!releaseInfo.isPrerelease !== (channel === 'beta')) die('GitHub prerelease flag does not match the requested channel');
const releaseAssets = new Set((releaseInfo.assets || []).map(a => a.name));
const outputs = [];
for (const item of modes) {
  const fileName = `YumeHazeZapret-${version}-x64-${item.suffix}.exe`;
  const filePath = path.join(releaseDir, fileName);
  if (!fs.existsSync(filePath)) die(`missing local build: ${filePath}`);
  if (!releaseAssets.has(fileName)) die(`upload ${fileName} to release ${tag} before signing manifests`);
  if (releaseAssets.has(item.manifest)) die(`${item.manifest} already exists on ${tag}; refusing to replace a published signature`);
  const sha256 = crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
  const payload = {
    schema: 1, appId: 'app.yumehaze.zapret', version, channel, platform: 'win32-x64', mode: item.mode,
    fileName,
    url: `https://github.com/${repo}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(fileName)}`,
    sha256
  };
  const envelope = { payload, signature: crypto.sign(null, Buffer.from(security.canonicalJson(payload), 'utf8'), privateKey).toString('base64') };
  try { security.verifyManifest(envelope, { publicKey: security.bundledPublicKey(), channel, mode: item.mode, repo }); }
  catch (_) { die('signing key does not match the public key pinned in this app build'); }
  const outPath = path.join(releaseDir, item.manifest);
  fs.writeFileSync(outPath, JSON.stringify(envelope, null, 2) + '\n');
  outputs.push({ path: outPath, manifest: item.manifest, sha256 });
}
const upload = spawnSync('gh', ['release', 'upload', tag, ...outputs.map(o => o.path), '--repo', repo], { encoding: 'utf8' });
if (upload.error || upload.status !== 0) die(`manifest upload failed${upload.stderr ? `: ${upload.stderr.trim()}` : ''}`);
for (const o of outputs) console.log(`Uploaded ${o.manifest} (installer SHA-256 ${o.sha256})`);
console.log(`Done. ${tag} now has signed ${channel} update manifests for setup and portable.`);
