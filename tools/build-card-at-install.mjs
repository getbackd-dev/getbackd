// Runs after `npm install` or `npm ci` (package.json "postinstall"). Builds the Pay by Card pages' scripts,
// src/card/frame.js and src/card/pay.js, from src/card/*-src.mjs with Coinbase's browser SDK (@coinbase/cdp-core,
// pinned in package.json) bundled in, so the pages load nothing from anyone else's servers.
// They are not in this repository: Coinbase's npm package states no licence, so your install fetches it from npm
// and builds the pages here instead. Pay by Card stays off until you switch it on (SELF-HOSTING.md, "Pay by Card").
// Installed without dev dependencies (npm ci --omit=dev) or with --ignore-scripts? Then nothing is built and
// Pay by Card stays off. Run `npm install` and `npm run build:card` if you want it.
let buildCard;
try { ({ buildCard } = await import('./build-card.mjs')); }
catch (e) {
  if (e?.code !== 'ERR_MODULE_NOT_FOUND') throw e;
  console.log('backd: Pay by Card pages not built (dev dependencies not installed); Pay by Card stays off. To build them: npm install && npm run build:card');
  process.exit(0);
}
await buildCard();
console.log('backd: built src/card/frame.js and src/card/pay.js (Pay by Card pages)');
