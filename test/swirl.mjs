// Checks the shared Swirl loader (src/widget/swirl.mjs): CSP-safe, credit kept, reduced motion kept, demo up to date.
// Run: npm run test:swirl
import fs from 'node:fs';
import { SWIRL_CSS, SWIRL_HTML } from '../src/widget/swirl.mjs';
import { swirlDemo } from '../tools/build-swirl-demo.mjs';

let fails = 0;
const check = (ok, msg) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${msg}`); if (!ok) fails++; };
const src = fs.readFileSync(new URL('../src/widget/swirl.mjs', import.meta.url), 'utf8');

check((SWIRL_HTML.match(/<i><\/i>/g) || []).length === 8 && /aria-hidden="true"/.test(SWIRL_HTML), 'markup: eight cells, hidden from screen readers');
check(!/style=/.test(SWIRL_HTML), 'markup has no style attributes (works under a strict CSP)');
for (let n = 1; n <= 8; n++) check(new RegExp(`nth-child\\(${n}\\) \\{ --r: \\d; --c: \\d; --k: ${n - 1}; \\}`).test(SWIRL_CSS), `cell ${n} has its place and its turn`);
check(/background: currentColor/.test(SWIRL_CSS), 'paints with the text colour');
check(/@media \(prefers-reduced-motion: reduce\)[\s\S]*bk-swirl-breathe[\s\S]*paused !important/.test(SWIRL_CSS), 'reduced motion: still pose that gently breathes, even under a page-wide "animation: none"');
check(/max\(var\(--_d\), 800ms\)/.test(SWIRL_CSS), 'reduced motion breathe never faster than 800ms (no flashing)');
check(/Pedro Lunet/.test(src) && /Permission is hereby granted/.test(src) && /loadsv/.test(SWIRL_CSS), 'MIT credit and notice for loadsv kept');
check(fs.readFileSync(new URL('../examples/swirl.html', import.meta.url), 'utf8') === swirlDemo(), 'examples/swirl.html is up to date (run node tools/build-swirl-demo.mjs)');

const dashHtml = fs.readFileSync(new URL('../src/dashboard/index.html', import.meta.url), 'utf8');
const dashJs = fs.readFileSync(new URL('../src/dashboard/dashboard.mjs', import.meta.url), 'utf8');
check(/href="\/dashboard\/swirl\.css"/.test(dashHtml) && /class="bk-swirl"/.test(dashHtml), 'dashboard: first "Loading" screen shows the swirl');
check(/class: 'wait', role: 'status' \}, swirl\(\)/.test(dashJs), 'dashboard: "Waiting for your app to connect" shows the swirl');

console.log(fails ? `\n${fails} check(s) failed` : '\nAll swirl checks passed');
process.exit(fails ? 1 : 0);
