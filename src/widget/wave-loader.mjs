// The liquid wave loader: a round glass that fills as a payment moves along, with two waves
// drifting opposite ways, and one short line under it that morphs letter by letter when the
// stage changes. Plain SVG + CSS + a few lines of JS (no libraries). Look taken from a pasted
// 21st.dev "liquid wave spinner" (the owner, 2026-12-09), redrawn for the popup.
//
//   root.innerHTML = waveHTML();                    // once, inside the popup's shadow root
//   setWave(root.querySelector(".wl"), { level: .34, cap: .64, text: "Coinbase is sending your USDC" });
//   setWave(el, { level: 1, text: "Sent to Acme", done: true });   // fills to the top, then a check draws in
//   setWave(el, { level: 1, done: true, check: false });           // fills to the top and stays a plain full circle
//   el.innerHTML = glassHTML({ full: true });                       // the same glass, drawn full (the thank-you's circle)
//
// One smooth fill (2026-12-09: "go from empty to all the way up in one go ... a smooth progression,
// not jump in once in a while"). A new glass is always born empty. The liquid is moved by script, frame by
// frame (a soft spring), never by a CSS transition, so it can't be skipped or finished before it is seen:
//   - level: how far the payment has really got (the stage it is in). The liquid rises to it smoothly.
//   - cap:   while the stage waits, the liquid keeps creeping up toward cap (slower and slower), from wherever it
//            already is, so the glass never looks stuck. cap stays below the next stage's cap, so it never claims a
//            step early.
//   - done:  only when the payment has really finished. Only then does it reach the top and the check draw in.
// It never drains: a later stage with a lower level just holds the liquid where it is.
// The liquid takes the host's accent (--backd-accent), else the popup's button colour. Under
// prefers-reduced-motion the waves stand still, the level is set without the rise and the words swap without the blur.

let n = 0;
// One wave period is 60 units; the path is 4 periods wide so sliding it by one period loops seamlessly.
const WAVE = "M0 5 Q15 -5 30 5 T60 5 T90 5 T120 5 T150 5 T180 5 T210 5 T240 5 V140 H0 Z";

export const waveCSS = `
.wl { display: grid; justify-items: center; gap: 12px; --wl-size: 76px; --wl-level: 0; }
.wl svg { width: var(--wl-size); height: var(--wl-size); display: block; overflow: visible; }
.wl .glass { fill: var(--bk-input); stroke: var(--bk-border); stroke-width: 1; }
.wl .liquid { fill: var(--backd-accent, var(--bk-seg-on)); }
.wl .back { opacity: .32; }
/* at level 1 the waves' lowest points sit just above the glass's top edge, so a full glass is one solid disc (the same disc
   as the thank-you's circle, with no hairline of the glass's edge peeking through at the top) */
.wl .rise { transform: translateY(calc((1 - var(--wl-level)) * 128px - 10px)); }
.wl .rise.b { transform: translateY(calc((1 - var(--wl-level)) * 128px - 14px)); }
.wl .drift { animation: wl-drift 2.4s linear infinite; }
.wl .drift.b { animation-duration: 3.6s; animation-direction: reverse; }
.wl .sheen { fill: none; stroke: var(--bk-card); stroke-opacity: .18; stroke-width: 2; stroke-linecap: round; }
.wl .tick { fill: none; stroke: var(--backd-accent-text, var(--bk-seg-on-text)); stroke-width: 7; stroke-linecap: round; stroke-linejoin: round;
  stroke-dasharray: 70; stroke-dashoffset: 70; transition: stroke-dashoffset .45s ease .1s; }
.wl.done .tick { stroke-dashoffset: 0; }
/* No pop when the check lands (2026-12-10: the full circle and the thank-you's circle are one circle, the same
   size the whole way; only the check draws in). */
@keyframes wl-drift { to { transform: translateX(-60px); } }
.wl-say { display: grid; min-height: 20px; font-size: 14px; font-weight: 500; color: var(--bk-text); text-align: center; }
.wl-say > span { grid-area: 1 / 1; white-space: nowrap; }
.wl-say i { font-style: normal; display: inline-block; animation: wl-in .34s var(--bk-ease, ease) both; }
.wl-say .out { animation: wl-out .22s ease forwards; }
@keyframes wl-in { from { opacity: 0; transform: translateY(5px); filter: blur(5px); } }
@keyframes wl-out { to { opacity: 0; transform: translateY(-5px); filter: blur(4px); } }
.wl .sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
@media (prefers-reduced-motion: reduce) {
  .wl .drift, .wl-say i, .wl-say .out { animation: none; }
  .wl .tick { transition: none; }
  .wl-say .out { display: none; }
}
`;

// The glass alone. full: drawn already full (no rise), as the thank-you's circle after a card payment, so it is the very
// same circle the wave screen filled (same drawing, size and colours), and its check draws in once .wl gets "done".
export function glassHTML({ full = false } = {}) {
  const id = `wl-clip-${++n}`;
  return `<svg viewBox="0 0 120 120" aria-hidden="true"${full ? ' style="--wl-level:1"' : ""}>
    <defs><clipPath id="${id}"><circle cx="60" cy="60" r="56"/></clipPath></defs>
    <circle class="glass" cx="60" cy="60" r="56"/>
    <g clip-path="url(#${id})">
      <g class="rise b"><g class="drift b"><path class="liquid back" d="${WAVE}"/></g></g>
      <g class="rise"><g class="drift"><path class="liquid" d="${WAVE}"/></g></g>
    </g>
    <path class="sheen" d="M24 38 A44 44 0 0 1 46 18"/>
    <path class="tick" d="M38 61 L53 76 L83 46"/>
  </svg>`;
}

export function waveHTML() {
  return `<div class="wl">
  ${glassHTML()}
  <div class="wl-say" aria-hidden="true"></div>
  <span class="sr" role="status" aria-live="polite"></span>
</div>`;
}

const still = () => typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;

// The liquid's motion, per glass: shown level x and its speed v, moved each frame toward the target.
// Spring stiffness W (a fill from empty to a stage takes about 1.5 s) and a top speed (never a whoosh). A finished
// payment may rise a little faster (VDONE), so the glass is seen full with its check before the thank-you.
const W = 2.4, VMAX = .24, VDONE = .45, CREEP_S = 14;
const fills = new WeakMap();
const clamp = (x) => Math.max(0, Math.min(1, x));
// While a stage waits, the liquid creeps on from where it already is (never from below it, so it never pauses at a new
// stage), toward that stage's cap.
const targetOf = (f, t) => { if (f.done) return 1; const from = Math.max(f.level, Math.min(f.from, f.cap));
  return from + (Math.max(from, f.cap) - from) * (1 - Math.exp(-Math.max(0, t - f.since) / 1000 / f.creep)); };
function tick(el, f, t) {
  if (!el.isConnected) { f.raf = 0; return; }
  const dt = Math.min(.05, Math.max(0, (t - (f.last || t)) / 1000)); f.last = t;
  const goal = targetOf(f, t);
  if (still()) { f.x = Math.max(f.x, goal); f.v = 0; }
  else {
    f.v += (W * W * (goal - f.x) - 2 * W * f.v) * dt;
    f.v = Math.max(0, Math.min(f.done ? VDONE : VMAX, f.v)); // never drains, never rushes
    f.x = Math.max(f.x, Math.min(goal, f.x + f.v * dt)); // never past the goal, never back down
  }
  // The check draws only once the glass is really full, and only for a finished payment (and not at all with check: false,
  // when the thank-you's circle takes over this full glass and draws the check itself).
  if (f.done && f.x > .985) f.x = 1;
  el.style.setProperty("--wl-level", f.x.toFixed(4));
  const full = f.done && f.x === 1;
  if (full !== el.classList.contains("full")) {
    el.classList.toggle("full", full); el.classList.toggle("done", full && f.check);
    if (full) f.onFull?.();
  }
  const resting = f.x >= goal - .0005 && (f.done || f.level >= f.cap || still());
  f.raf = resting ? 0 : requestAnimationFrame((n) => tick(el, f, n));
}

// Moves the loader to a stage: level 0..1 (where the payment really is), cap (how far it may creep while this
// stage waits), the line to show, done = the payment has finished (fills to the top + check).
// onFull: called once the glass is full (and the check, if any, is drawing). check: false keeps a full glass plain.
export function setWave(el, { level, cap, text, done = false, check = true, creep = CREEP_S, onFull } = {}) {
  if (!el) return;
  let f = fills.get(el);
  if (!f) { f = { x: 0, v: 0, level: 0, cap: 0, from: 0, since: 0, creep, raf: 0, done: false, check: true }; fills.set(el, f); el.style.setProperty("--wl-level", "0"); }
  f.check = check;
  if (typeof level === "number") {
    const lv = clamp(done ? 1 : level), cp = clamp(Math.max(lv, typeof cap === "number" ? cap : lv));
    if (lv !== f.level || cp !== f.cap || done !== f.done) {
      Object.assign(f, { level: lv, cap: cp, done: !!done, creep, since: performance.now(), from: f.x });
      el.dataset.level = String(lv); // the stage's real level (for tests and anyone reading the page)
    }
  }
  if (onFull) f.onFull = onFull;
  if (!f.raf) { f.last = 0; f.raf = requestAnimationFrame((n) => tick(el, f, n)); }
  if (text == null || el.dataset.text === text) return;
  el.dataset.text = text;
  el.querySelector(".sr").textContent = text;
  const say = el.querySelector(".wl-say");
  const word = el.ownerDocument.createElement("span");
  word.innerHTML = [...text].map((c, i) => `<i style="animation-delay:${i * 18}ms">${c === " " ? "&nbsp;" : c.replace(/[&<>]/g, (x) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[x])}</i>`).join("");
  for (const old of [...say.children]) {
    if (still()) { old.remove(); continue; }
    old.classList.add("out");
    setTimeout(() => old.remove(), 240);
  }
  say.append(word);
}
