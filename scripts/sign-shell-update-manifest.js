'use strict';
/* Sign a shell-update payload; private key comes only from env or a protected path. */
const fs = require('fs');
const crypto = require('crypto');
const { canonicalJson } = require('../src/shell-update-security');
const input = process.argv[2];
if (!input) { console.error('Usage: YH_UPDATE_PRIVATE_KEY=/protected/key.pem node scripts/sign-shell-update-manifest.js payload.json [out.json]'); process.exit(2); }
const raw = process.env.YH_UPDATE_PRIVATE_KEY;
if (!raw) { console.error('YH_UPDATE_PRIVATE_KEY is required; never commit or package the private key.'); process.exit(2); }
let payload;
try { payload = JSON.parse(fs.readFileSync(input, 'utf8')); } catch (e) { console.error('Invalid payload JSON:', e.message); process.exit(2); }
const keyText = raw.includes('BEGIN PRIVATE KEY') ? raw : fs.readFileSync(raw, 'utf8');
const key = crypto.createPrivateKey(keyText);
if (key.asymmetricKeyType !== 'ed25519') { console.error('The update signing key must be Ed25519.'); process.exit(2); }
const envelope = { payload, signature: crypto.sign(null, Buffer.from(canonicalJson(payload), 'utf8'), key).toString('base64') };
const output = process.argv[3];
if (output) fs.writeFileSync(output, JSON.stringify(envelope, null, 2) + '\n', { mode: 0o600 });
else process.stdout.write(JSON.stringify(envelope, null, 2) + '\n');
