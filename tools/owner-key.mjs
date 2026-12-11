// Makes a new owner key for the locked numbers feed (src/owner.mjs). Prints the key ONCE (keep it where only
// its tool can read it, e.g. the owner's dashboard's .env) and its SHA-256 (put that in site.config.mjs OWNER_KEYS).
//   node tools/owner-key.mjs            -> key + hash
//   node tools/owner-key.mjs --hash-only -> writes the key to ./owner-key.txt (never overwrites) and prints only the hash
import fs from 'fs';
import crypto from 'crypto';
const key = 'bo_' + crypto.randomBytes(32).toString('base64url');
const hash = crypto.createHash('sha256').update(key).digest('hex');
if (process.argv.includes('--hash-only')) {
  fs.writeFileSync('owner-key.txt', key + '\n', { mode: 0o600, flag: 'wx' });
  console.log(hash);
} else console.log(`key:  ${key}\nhash: ${hash}`);
