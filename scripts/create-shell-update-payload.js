'use strict';
/* Build the exact payload signed for a shell release. No secrets are read here. */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const [version, channel, mode, file, repo = 'NobuCraft/yume-haze-zapret'] = process.argv.slice(2);
if (!version || !['stable', 'beta'].includes(channel) || !['installed', 'portable'].includes(mode) || !file || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
  console.error('Usage: node scripts/create-shell-update-payload.js <version> <stable|beta> <installed|portable> <installer.exe> [owner/repo]'); process.exit(2);
}
const fileName = path.basename(file), suffix = mode === 'installed' ? 'setup' : 'portable';
const expected = `YumeHazeZapret-${version}-x64-${suffix}.exe`;
if (fileName !== expected || !fs.existsSync(file) || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) {
  console.error(`Installer missing or wrong filename; expected ${expected}`); process.exit(2);
}
const sha256 = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const payload = { schema: 1, appId: 'app.yumehaze.zapret', version, channel, platform: 'win32-x64', mode, fileName,
  url: `https://github.com/${repo}/releases/download/${encodeURIComponent('v' + version)}/${encodeURIComponent(fileName)}`, sha256 };
process.stdout.write(JSON.stringify(payload, null, 2) + '\n');
