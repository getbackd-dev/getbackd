// Usage: node tools/register-developer.mjs "My App" <developer USDC wallet address>
import { registerDeveloper } from '../src/access.mjs';
import { _closeDb } from '../src/store.mjs';
const [name, wallet] = process.argv.slice(2);
if (!name || !wallet) { console.log('usage: node tools/register-developer.mjs "App name" <wallet>'); process.exit(1); }
const r = await registerDeveloper({ name, wallet });
console.log(`App id (public, goes in the widget): ${r.appId}\nAPI key (secret, shown once):       ${r.apiKey}`);
await _closeDb(); // close the database (a PGlite folder) so the program ends
