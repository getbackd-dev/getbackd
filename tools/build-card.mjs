// Builds Backd's two card pages' scripts (src/card/frame.js, src/card/pay.js) from their sources, with
// Coinbase's browser SDK (@coinbase/cdp-core, exact version pinned in package.json) bundled in, so the
// pages load nothing from anyone else's servers. Run after changing src/card/*-src.mjs or the widget look:
//   npm run build:card        (test/step17-card.mjs checks the built files are up to date)
import { build } from 'esbuild';
import path from 'path';
import { fileURLToPath } from 'url';
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const common = { bundle: true, format: 'esm', platform: 'browser', target: ['safari15', 'chrome100', 'firefox100'], minify: true,
  legalComments: 'none', define: { 'process.env.NODE_ENV': '"production"' },
  // Coinbase's SDK keeps its state with zustand's plain store; zustand's main entry also pulls in React, which isn't used
  alias: { zustand: 'zustand/vanilla' }, logLevel: 'warning' };
export async function buildCard(outDir = path.join(ROOT, 'src/card')) {
  for (const name of ['frame', 'pay'])
    await build({ ...common, entryPoints: [path.join(ROOT, `src/card/${name}-src.mjs`)], outfile: path.join(outDir, `${name}.js`),
      banner: { js: `// Built by tools/build-card.mjs from src/card/${name}-src.mjs. Do not edit. Includes Coinbase's browser SDK @coinbase/cdp-core (its npm package states no licence, checked 2026-12-09; used as Coinbase intends, inside an app's own page).` } });
}
if (import.meta.url === `file://${process.argv[1]}`) { await buildCard(); console.log('built src/card/frame.js and src/card/pay.js'); }
