// Answer a privacy request for one email.
//   node tools/privacy.mjs export someone@example.com   -> prints everything Backd holds about it (JSON)
//   node tools/privacy.mjs forget someone@example.com   -> deletes it (asks you to type the email again)
// Point it at the live database with DATABASE_URL from the Vercel project (Neon):
//   DATABASE_URL=... node tools/privacy.mjs export someone@example.com
// Without it it uses a local in-memory database (useful for trying it out only).
// Note: daily backups (Redis, kept 8 days) still hold the email until they expire.
import readline from 'readline/promises';
import { exportEmail, forgetEmail } from '../src/privacy.mjs';
import { usingPostgres, _closeDb } from '../src/store.mjs';

const [cmd, email] = process.argv.slice(2);
if (!['export', 'forget'].includes(cmd) || !email) {
  console.log('usage: node tools/privacy.mjs export|forget <email>'); process.exit(1);
}
console.error(`database: ${usingPostgres() ? 'Postgres (DATABASE_URL)' : 'local, in memory'}`);
if (cmd === 'export') console.log(JSON.stringify(await exportEmail(email), null, 2));
else {
  const found = await exportEmail(email);
  const count = ['requests', 'payments', 'supporters', 'rejected', 'codes'].reduce((a, t) => a + found[t].length, 0);
  console.error(`${count} records hold ${found.email}. Their Supporter access will end.`);
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  const again = (await rl.question('Type the email again to delete: ')).trim().toLowerCase();
  rl.close();
  if (again !== found.email) { console.error('Not the same email. Nothing deleted.'); process.exit(1); }
  console.log(JSON.stringify(await forgetEmail(email)));
}
await _closeDb();
