// Writes examples/swirl.html: a self-contained page showing the Swirl loader (src/widget/swirl.mjs) at its sizes,
// speeds and in the places Backd uses or could use it. Run: node tools/build-swirl-demo.mjs
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { SWIRL_CSS, SWIRL_HTML } from '../src/widget/swirl.mjs';

const S = SWIRL_HTML;
const sized = px => `<span class="cell">${S.replace('class="bk-swirl"', `class="bk-swirl s${px}"`)}<small>${px}px</small></span>`;
const ARC = '<svg class="arc" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-9-9"/></svg>';
const waitBtn = icon => `<span class="wbtn" role="status">${icon}<span>Waiting for payment</span></span>`;

export function swirlDemo() {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark">
<title>Swirl loader</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Geist:wght@400;500;600&display=swap">
<style>
${SWIRL_CSS}
/* ---- demo page only ---- */
:root { --bg: #09090A; --card: #111113; --line: #1F1F23; --text: #F5F5F6; --muted: #A1A1AA; --faint: #8A8A93; }
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--text); font: 16px/1.6 "Geist", ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; -webkit-font-smoothing: antialiased; }
main { max-width: 760px; margin: 0 auto; padding: 56px 20px 96px; display: flex; flex-direction: column; gap: 56px; }
header { text-align: center; display: flex; flex-direction: column; align-items: center; gap: 18px; }
header .bk-swirl { --bk-swirl-size: 56px; }
h1 { margin: 6px 0 0; font-size: clamp(34px, 6vw, 48px); line-height: 1.05; letter-spacing: -.04em; font-weight: 600; }
h2 { margin: 0 0 18px; font-size: 20px; letter-spacing: -.02em; font-weight: 600; }
p { margin: 0; color: var(--muted); }
header p { max-width: 46ch; }
.panel { background: var(--card); border: 1px solid var(--line); border-radius: 16px; padding: 28px 24px; }
.row { display: flex; flex-wrap: wrap; align-items: flex-end; justify-content: center; gap: 28px 36px; }
.cell { display: flex; flex-direction: column; align-items: center; gap: 10px; }
.cell small { font-size: 13px; color: var(--faint); }
.s16 { --bk-swirl-size: 16px; } .s20 { --bk-swirl-size: 20px; } .s24 { --bk-swirl-size: 24px; } .s32 { --bk-swirl-size: 32px; } .s48 { --bk-swirl-size: 48px; }
.fast { --bk-swirl-duration: 700ms; } .slow { --bk-swirl-duration: 1400ms; }
.speeds .bk-swirl { --bk-swirl-size: 32px; }
.wait { display: flex; align-items: center; gap: 12px; font-size: 15px; color: var(--muted); }
.wait .bk-swirl { --bk-swirl-size: 18px; color: var(--text); }
.loading { display: flex; flex-direction: column; align-items: center; gap: 14px; color: var(--faint); font-size: 15px; padding: 18px 0; }
.loading .bk-swirl { --bk-swirl-size: 24px; color: var(--muted); }
.stack { display: flex; flex-direction: column; gap: 22px; }
.split { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 16px; }
.host { border-radius: 14px; padding: 22px 18px; display: flex; flex-direction: column; align-items: center; gap: 14px; }
.host.light { background: #FFFFFF; color: #18181B; } .host.dark { background: #17171A; color: #F4F4F5; border: 1px solid #303036; }
.host small { font-size: 13px; opacity: .7; }
.wbtn { display: inline-flex; align-items: center; justify-content: center; gap: 10px; height: 48px; padding: 0 22px; width: 100%; max-width: 260px;
  border-radius: 999px; font-weight: 600; font-size: 15px; }
.light .wbtn { background: #F4F4F5; color: #5B5B63; } .dark .wbtn { background: #0B0B0C; color: #A1A1AA; }
.wbtn .bk-swirl { --bk-swirl-size: 16px; }
.arc { animation: arc .9s linear infinite; } @keyframes arc { to { transform: rotate(360deg); } }
.inline { font-size: 17px; color: var(--text); } .inline .bk-swirl { margin: 0 .25em; --bk-swirl-size: 1.1em; color: var(--muted); }
label.toggle { display: inline-flex; align-items: center; gap: 10px; font-size: 15px; color: var(--muted); cursor: pointer; }
body:has(#pause:checked) { --bk-swirl-play: paused; }
.note { margin-bottom: 18px; }
footer { text-align: center; font-size: 13px; color: var(--faint); }
footer a { color: var(--muted); }
@media (prefers-reduced-motion: reduce) { .arc { animation: none; } }
</style>
</head>
<body>
<main>
  <header>
    ${S}
    <h1>Swirl loader</h1>
    <p>A bright cell glides round the edge of a small grid and leaves a fading trail. Plain CSS, no script. It takes the colour of the text around it.</p>
    <label class="toggle"><input type="checkbox" id="pause"> Pause every swirl</label>
  </header>

  <section>
    <h2>Sizes</h2>
    <div class="panel row">${[16, 20, 24, 32, 48].map(sized).join('')}</div>
  </section>

  <section>
    <h2>Speed</h2>
    <div class="panel row speeds">
      <span class="cell">${S.replace('bk-swirl"', 'bk-swirl fast"')}<small>700ms</small></span>
      <span class="cell">${S}<small>1000ms (default)</small></span>
      <span class="cell">${S.replace('bk-swirl"', 'bk-swirl slow"')}<small>1400ms</small></span>
    </div>
  </section>

  <section>
    <h2>On the dashboard</h2>
    <div class="panel stack">
      <div class="loading" role="status">${S}Loading</div>
      <div class="wait" role="status">${S}Waiting for your app to connect</div>
    </div>
  </section>

  <section>
    <h2>Idea: the widget's waiting button</h2>
    <p class="note">Today the Support popup shows a spinning arc while it waits. The swirl could take its place (not live; your pick).</p>
    <div class="split">
      <div class="host light"><small>Now</small>${waitBtn(ARC)}<small>Swirl</small>${waitBtn(S)}</div>
      <div class="host dark"><small>Now</small>${waitBtn(ARC)}<small>Swirl</small>${waitBtn(S)}</div>
    </div>
  </section>

  <section>
    <h2>Inside a line of text</h2>
    <div class="panel"><p class="inline">Checking the payment${S}this takes a few seconds.</p></div>
  </section>

  <footer>Look and timings from <a href="https://loadsv.pedrolu.net">loadsv</a> by Pedro Lunet (MIT). Source: src/widget/swirl.mjs</footer>
</main>
</body>
</html>
`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  fs.writeFileSync(new URL('../examples/swirl.html', import.meta.url), swirlDemo());
  console.log('wrote examples/swirl.html');
}
