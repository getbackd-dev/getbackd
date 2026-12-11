// Creates the three devnet test wallets in keys/ if missing and prints their SOL balance.
import fs from 'fs';
import { generateKeyPair, createKeyPairSignerFromBytes } from '@solana/kit';
import { chain } from '../src/solana.mjs';
fs.mkdirSync('keys', { recursive: true });
for (const n of ['developer', 'supporterA', 'supporterB']) {
  const p = `keys/${n}.json`;
  if (!fs.existsSync(p)) {
    const kp = await generateKeyPair(true); // extractable, so the test key can be saved
    const priv = new Uint8Array(await crypto.subtle.exportKey('pkcs8', kp.privateKey)).slice(-32);
    const pub = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey));
    fs.writeFileSync(p, JSON.stringify([...priv, ...pub]));
  }
  const s = await createKeyPairSignerFromBytes(Uint8Array.from(JSON.parse(fs.readFileSync(p))));
  console.log(n, s.address, Number(await chain.solBalance(s.address)) / 1e9);
}
