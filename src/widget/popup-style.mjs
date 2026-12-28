// The Support popup's look, shared by the widget (backd-widget.mjs) and Backd's own card screens
// (src/card/: the card screen inside the popup and the short Apple Pay tab), so they match exactly.

import { SWIRL_HTML, SWIRL_CSS } from "./swirl.mjs";
import { APPLE_PAY_SVG } from "./apple-pay-mark.mjs";

export const ICON = {
  close: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><line x1="6" y1="6" x2="18" y2="18"/><line x1="18" y1="6" x2="6" y2="18"/></svg>',
  check: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6L9 17l-5-5"/></svg>',
  // the Backd B logo mark: follows the text colour
  mark: '<svg class="mark" viewBox="-3 -3 86 116" aria-hidden="true"><path d="M20 10 L60 10 L80 30 L80 50 L70 60 L80 70 L80 90 L60 110 L20 110 Z M40 30 L40 50 L60 50 L60 30 Z M40 70 L40 90 L60 90 L60 70 Z" fill="currentColor" fill-rule="evenodd"/><path d="M20 10 L0 0 L0 100 L20 110 Z" fill="currentColor" fill-opacity=".5"/><path d="M20 10 L0 0 L40 0 L60 10 Z" fill="currentColor" fill-opacity=".26"/><path d="M40 30 L40 50 L60 50 Z M40 70 L40 90 L60 90 Z" fill="currentColor" fill-opacity=".5"/></svg>',
  heart: '<svg class="heart" width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 21s-7.5-4.6-9.6-9.1C.9 8.6 2.9 4.5 6.9 4.5c2.2 0 3.7 1.2 5.1 3 1.4-1.8 2.9-3 5.1-3 4 0 6 4.1 4.5 7.4C19.5 16.4 12 21 12 21z"/></svg>',
  // the small "working on it" mark everywhere in the popup is the shared Swirl (src/widget/swirl.mjs); the wave is only for the real payment wait
  spin: SWIRL_HTML,
};

// Colours and type for the card, launcher and fields. Light by default; dark when the host
// says so or the system prefers dark (same rule the rainbow button follows).
export const DARK = `--bk-card:#17171A;--bk-border:#303036;--bk-text:#F4F4F5;--bk-muted:#A1A1AA;--bk-input:#0B0B0C;--bk-seg-on:#F4F4F5;--bk-seg-on-text:#17171A;--bk-err:#FCA5A5;`;
export const baseCSS = `
:host { all: initial; position: fixed; z-index: 2147483000; bottom: 20px; right: 16px;
  font-family: Inter, ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
  --bk-ease: cubic-bezier(.2,.8,.2,1); --bk-spring: cubic-bezier(.34,1.4,.5,1);
  --bk-card:#FFFFFF;--bk-border:#E4E4E7;--bk-text:#18181B;--bk-muted:#5B5B63;--bk-input:#F4F4F5;--bk-seg-on:#18181B;--bk-seg-on-text:#FFFFFF;--bk-err:#B91C1C;
  color: var(--bk-text); }
:host([position="bottom-left"]) { right: auto; left: 16px; }
:host([page]) { position: static; display: block; }
:host([page]) .root { align-items: center; }
:host([page]) .ok + .head { padding-bottom: 8px; }
:host([page]) .launcher, :host([page]) .x, :host([page]) .foot .link, :host([page]) [data-act="done"] { display: none; }
:host([data-theme="dark"]) { ${DARK} }
@media (prefers-color-scheme: dark) { :host(:not([data-theme="light"])) { ${DARK} } }
*, *::before, *::after { box-sizing: border-box; }
[hidden] { display: none !important; }
button { font: inherit; }
.root { display: flex; flex-direction: column; align-items: flex-end; gap: 12px; }
:host([position="bottom-left"]) .root { align-items: flex-start; }

.launcher { display: flex; align-items: center; gap: 10px; height: 48px; padding: 0 6px 0 10px; border-radius: 999px; max-width: calc(100vw - 32px);
  background: var(--bk-card); border: 1px solid var(--bk-border); box-shadow: 0 8px 24px rgba(0,0,0,.18); }
.dots { display: flex; flex: none; max-width: 40px; overflow: hidden;
  transition: max-width .32s var(--bk-ease), margin .32s var(--bk-ease), opacity .2s ease; }
.launcher.tight .dots { max-width: 0; margin-right: -10px; opacity: 0; } /* narrow phones: the dots step aside so the label fits */
.dots span { flex: none; width: 18px; height: 18px; border-radius: 999px; border: 2px solid var(--bk-card); }
.dots span + span { margin-left: -7px; }
.count { font-size: 13px; font-weight: 500; line-height: 1.3em; color: var(--bk-muted); white-space: nowrap; flex: none; }
/* One button that morphs between the rainbow "♥ Support" and a plain "Close": the width eases to the
   new label, the labels crossfade, and a plain layer fades in over the rainbow (a gradient can't be
   animated). JS sets the width from the label it shows (fitLauncher). */
.launcher .launch { position: relative; height: 36px; padding: 0; font-size: 14px; font-weight: 600; flex: none;
  transition: width .38s var(--bk-ease), color .24s ease, transform .1s ease; }
.launcher .launch:active { transform: scale(.97); }
.launch .face { position: absolute; top: 0; bottom: 0; left: 50%; display: flex; align-items: center; gap: 7px; white-space: nowrap;
  transform: translateX(-50%); transition: opacity .24s ease .06s, filter .24s ease .06s, transform .38s var(--bk-ease); }
.launch .face-support { padding: 0 18px 0 15px; }
.launch .face-close { padding: 0 18px; }
.launch .face[aria-hidden="true"] { opacity: 0; filter: blur(2px); transform: translateX(-50%) scale(.85); pointer-events: none;
  transition: opacity .12s ease, filter .12s ease, transform .3s var(--bk-ease); }
.launch::after { content: ""; position: absolute; z-index: -1; inset: -1.6px; /* a hair past the 1.28px rainbow border, so no colour peeks at the curves */ border-radius: inherit; pointer-events: none;
  background: var(--bk-card); border: 1px solid var(--bk-border); box-shadow: 0 0 0 1px var(--bk-card); opacity: 0; transition: opacity .24s ease; }
.launcher .launch::before { transition: opacity .24s ease; }
.launcher .launch.is-close.backd-rainbow { color: var(--bk-text); }
.launcher .launch.is-close::after { opacity: 1; }
.launcher .launch.is-close::before { opacity: 0; }
.heart { flex: none; }

/* Motion: the popup rises out of the launcher, steps slide in while the card eases to its new
   height, the amount pill slides. Quick (under 0.35s) and all of it off under reduced motion. */
.panel { width: min(340px, calc(100vw - 32px)); border-radius: 18px; transform-origin: calc(100% - 48px) calc(100% + 36px);
  opacity: 0; transform: translateY(10px) scale(.96); visibility: hidden;
  transition: opacity .16s ease, transform .16s ease, visibility 0s .16s; }
:host([position="bottom-left"]) .panel { transform-origin: 48px calc(100% + 36px); }
.panel.open { opacity: 1; transform: none; visibility: visible;
  transition: opacity .22s var(--bk-ease), transform .28s var(--bk-ease), visibility 0s; }
.panel .backd-glow { opacity: var(--backd-card-glow-opacity, .7); }
.panel .backd-glow.flash { animation: bk-flash 1.1s ease; }
@keyframes bk-flash { 30% { opacity: 1; filter: blur(22px); } }
.card { position: relative; border-radius: 18px; padding: 16px 16px 10px; background: var(--bk-card);
  border: 1px solid var(--bk-border); box-shadow: 0 20px 50px rgba(0,0,0,.28);
  max-height: calc(100vh - 110px); overflow: auto; overscroll-behavior: contain; }
.views { position: relative; transition: height .28s var(--bk-ease); }
.views.moving { overflow: hidden; }
.x { position: absolute; z-index: 2; top: 12px; right: 12px; width: 32px; height: 32px; border-radius: 999px; cursor: pointer;
  /* a faint red close: the error red, tinted */
  border: 1px solid color-mix(in srgb, var(--bk-err) 30%, transparent); background: color-mix(in srgb, var(--bk-err) 10%, transparent);
  color: var(--bk-err); display: flex; align-items: center; justify-content: center;
  transition: background .15s, transform .1s; }
.x:hover { background: color-mix(in srgb, var(--bk-err) 18%, transparent); }
.x:active { transform: scale(.92); }
.x svg { width: 14px; height: 14px; }
.step { display: flex; flex-direction: column; gap: 12px; }
.step.in-r { animation: bk-in-r .28s var(--bk-ease) both; }
.step.in-l { animation: bk-in-l .28s var(--bk-ease) both; }
@keyframes bk-in-r { from { opacity: 0; transform: translateX(14px); } }
@keyframes bk-in-l { from { opacity: 0; transform: translateX(-14px); } }
.head { display: flex; flex-direction: column; gap: 3px; padding-right: 40px; }
h2 { margin: 0; font-size: 18px; font-weight: 600; letter-spacing: -0.01em; }
p { margin: 0; font-size: 14px; line-height: 1.45; color: var(--bk-muted); }
.center { align-items: center; text-align: center; }
.center .head { padding: 0 24px; align-items: center; }
.sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }

/* Amounts: presets plus "Other" (type your own price) in one pill row; a thumb slides under the pick. */
.seg { position: relative; display: grid; grid-auto-flow: column; grid-auto-columns: minmax(0,1fr); gap: 4px; padding: 4px; border-radius: 999px;
  background: var(--bk-input); border: 1px solid var(--bk-border); }
.thumb { position: absolute; top: 4px; left: 4px; height: 40px; border-radius: 999px; background: var(--bk-seg-on);
  width: calc((100% - 8px - (var(--n) - 1) * 4px) / var(--n)); transform: translateX(calc(var(--i) * (100% + 4px)));
  transition: transform .32s var(--bk-spring); }
.seg button, .seg .other { position: relative; z-index: 1; height: 40px; border-radius: 999px; border: none; background: transparent; color: var(--bk-text);
  font-size: 15px; font-weight: 600; cursor: pointer; transition: color .2s; -webkit-tap-highlight-color: transparent; }
.seg button[aria-pressed="true"], .seg .other.on { color: var(--bk-seg-on-text); }
.seg button:focus-visible { outline: 2px solid var(--bk-muted); outline-offset: -2px; }
.seg .other { display: flex; align-items: center; justify-content: center; cursor: text; padding: 0 6px; }
.seg .other:focus-within { outline: 2px solid var(--bk-muted); outline-offset: -2px; }
.seg .other input { width: 100%; min-width: 0; border: none; background: transparent; outline: none; padding: 0; text-align: center;
  font-size: 16px; font-weight: 600; color: inherit; }
.seg .other input::placeholder { color: var(--bk-muted); opacity: 1; font-size: 15px; font-weight: 500; }
.seg .other .cur { display: none; }
.seg .other.on .cur { display: inline; }
.seg .other.on input { width: 3.6ch; text-align: left; }
.seg .other.on input::placeholder { color: var(--bk-seg-on-text); opacity: .55; }
.mail { display: flex; flex-direction: column; gap: 6px; }
label { font-size: 13px; font-weight: 500; color: var(--bk-muted); }
.box { display: flex; align-items: center; gap: 8px; height: 46px; padding: 0 14px; border-radius: 12px;
  background: var(--bk-input); border: 1px solid var(--bk-border); }
.box:focus-within, input.solo:focus { outline: 2px solid var(--bk-muted); outline-offset: 1px; }
.box input { flex: 1; min-width: 0; border: none; background: transparent; outline: none; }
input { font: inherit; font-size: 16px; color: var(--bk-text); }
input::placeholder { color: var(--bk-muted); opacity: .8; }
input.solo { height: 44px; padding: 0 14px; border-radius: 12px; background: var(--bk-input); border: 1px solid var(--bk-border); width: 100%; }
input.code { height: 54px; font-size: 26px; font-weight: 600; letter-spacing: .4em; text-align: center; }
.unit { font-size: 12px; font-weight: 600; color: var(--bk-muted); }
.err { font-size: 13px; color: var(--bk-err); min-height: 0; margin: -4px 0 0 2px; }
.shake { animation: bk-shake .32s ease; }
@keyframes bk-shake { 25% { transform: translateX(-4px); } 50% { transform: translateX(4px); } 75% { transform: translateX(-2px); } }
.err:empty { display: none; }
/* Buttons inside the popup are plain: the card glow is the only colour effect there.
   Solid neutral pill, or the host's accent via --backd-accent / --backd-accent-text. */
.bk-btn { display: flex; align-items: center; justify-content: center; width: 100%; height: 48px; padding: 0 24px;
  border-radius: 999px; border: 1px solid transparent; cursor: pointer; font: inherit; font-size: 16px; font-weight: 600;
  text-decoration: none; background: var(--backd-accent, var(--bk-seg-on)); color: var(--backd-accent-text, var(--bk-seg-on-text));
  gap: 8px; line-height: 1.3em; transition: opacity .15s, transform .1s ease; -webkit-tap-highlight-color: transparent; }
.bk-btn:active { transform: scale(.98); }
.roll { display: inline-flex; overflow: hidden; height: 1.3em; line-height: 1.3em; vertical-align: top; }
.roll > span { display: block; animation: bk-roll .26s var(--bk-ease); }
@keyframes bk-roll { from { transform: translateY(70%); opacity: 0; } }
.bk-btn:hover { opacity: .88; }
.bk-btn:focus-visible { outline: 2px solid var(--bk-muted); outline-offset: 2px; }
.bk-btn:disabled { opacity: .5; cursor: default; }
.bk-btn.busy:disabled { opacity: .85; }
.foot { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-top: -2px; }
.link { padding: 6px 0; border: none; background: transparent; color: var(--bk-muted); font-size: 13px; text-decoration: underline; cursor: pointer; }
.fine { margin: 0; padding-left: 2px; font-size: 12px; line-height: 1.4; color: var(--bk-muted); }
.fine a { color: inherit; }
/* "Did you mean gmail.com?" takes the small line's place under the email box: same spot, same size, a soft swap. */
.note { display: grid; align-items: center; }
.note > * { grid-area: 1 / 1; transition: opacity .2s ease; }
.note > span { opacity: 0; pointer-events: none; }
.note.typo > .fine { opacity: 0; pointer-events: none; }
.note.typo > span { opacity: 1; pointer-events: auto; }
.hint { display: block; margin: -11px 0; padding: 11px 12px 11px 2px; border: none; background: transparent; color: var(--bk-text); font: inherit; font-size: 13px; font-weight: 500;
  line-height: 16.8px; text-align: left; cursor: pointer; -webkit-tap-highlight-color: transparent; }
.hint u { font-weight: 600; text-underline-offset: 2px; }
.hint:focus-visible { outline: 2px solid var(--bk-muted); outline-offset: -6px; border-radius: 12px; }
input.fixed { animation: bk-fixed .7s ease; }
@keyframes bk-fixed { 30% { border-color: var(--bk-text); } }
.powered { display: flex; align-items: center; gap: 6px; font-size: 12px; color: var(--bk-muted); text-decoration: none; }
.powered .mark { width: 12px; height: 16px; flex: none; color: var(--bk-text); } /* the Backd B, 16px tall (its smallest size) */
.paid { display: flex; flex-direction: column; align-items: center; gap: 2px; }
.big { font-size: 30px; line-height: 1.1; font-weight: 700; letter-spacing: -0.02em; color: var(--bk-text); }
.big small { font-size: 14px; font-weight: 600; color: var(--bk-muted); }
.qr { width: 132px; height: 132px; padding: 8px; border-radius: 12px; background: #fff; }
.wallets { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; align-self: stretch; }
.wal { display: flex; align-items: center; justify-content: center; gap: 10px; height: 56px; border-radius: 14px; border: 1px solid var(--bk-border);
  background: var(--bk-input); color: var(--bk-text); font-size: 15px; font-weight: 600; text-decoration: none;
  transition: transform .1s ease, border-color .15s; -webkit-tap-highlight-color: transparent; }
.wal img { width: 28px; height: 28px; border-radius: 8px; flex: none; }
.wal:hover { border-color: var(--bk-muted); }
.wal:active { transform: scale(.97); }
.wal:focus-visible { outline: 2px solid var(--bk-muted); outline-offset: 2px; }
.wbtn img { width: 24px; height: 24px; border-radius: 7px; flex: none; }
.bk-btn.ghost { background: var(--bk-input); color: var(--bk-text); border-color: var(--bk-border); cursor: default; font-size: 15px; }
.fine.conn { text-align: center; margin-top: -4px; }
.links { display: flex; align-items: center; justify-content: center; gap: 6px; font-size: 13px; color: var(--bk-muted); }
.links .link { padding: 4px 0; }
.qrbox { display: grid; justify-items: center; gap: 8px; animation: bk-in-r .28s var(--bk-ease) both; }
.qr svg { display: block; width: 100%; height: 100%; }
.wait { display: flex; align-items: center; justify-content: center; gap: 8px; min-height: 28px; font-size: 13px; color: var(--bk-muted); }
.wait .link { padding: 0; }
.ok { width: 44px; height: 44px; border-radius: 999px; background: var(--bk-seg-on); color: var(--bk-seg-on-text); display: flex; align-items: center; justify-content: center;
  animation: bk-pop .5s var(--bk-spring) both; }
.ok path { stroke-dasharray: 24; stroke-dashoffset: 24; animation: bk-draw .38s .18s ease forwards; }
@keyframes bk-pop { from { transform: scale(.4); opacity: 0; } }
@keyframes bk-draw { to { stroke-dashoffset: 0; } }
/* "Email me when it's time to renew" on the thank-you screen: a box that starts empty. Both of its small lines sit in the same
   place, so ticking it changes nothing's size. */
.remind { position: relative; display: flex; align-items: center; gap: 10px; align-self: stretch; min-height: 64px; padding: 10px 12px; border-radius: 14px;
  border: 1px solid var(--bk-border); background: var(--bk-input); color: var(--bk-text); text-align: left; cursor: pointer;
  -webkit-tap-highlight-color: transparent; transition: border-color .15s; }
.remind:hover { border-color: var(--bk-muted); }
.remind:has(:focus-visible) { outline: 2px solid var(--bk-muted); outline-offset: 2px; }
.remind input { position: absolute; opacity: 0; width: 1px; height: 1px; margin: 0; }
.rtick { flex: none; width: 24px; height: 24px; border-radius: 8px; border: 1.5px solid var(--bk-muted); display: grid; place-items: center; color: transparent;
  transition: background .18s, border-color .18s; }
.rtick svg { width: 15px; height: 15px; }
.rtick path { stroke-width: 3; stroke-dasharray: 24; stroke-dashoffset: 24; transition: stroke-dashoffset .28s ease .05s; }
.remind input:checked + .rtick { background: var(--bk-seg-on); border-color: var(--bk-seg-on); color: var(--bk-seg-on-text); }
.remind input:checked + .rtick path { stroke-dashoffset: 0; }
.rt { display: grid; gap: 1px; min-width: 0; font-size: 15px; font-weight: 600; line-height: 1.35; }
.rs { display: grid; font-size: 13px; font-weight: 400; color: var(--bk-muted); }
.rs span { grid-area: 1 / 1; transition: opacity .2s; }
.rs .on, .remind input:checked ~ .rt .off { opacity: 0; }
.remind input:checked ~ .rt .on { opacity: 1; }
.forw { font-size: 13px; color: var(--bk-muted); margin-top: 4px; overflow-wrap: anywhere; }
.wal.off { pointer-events: none; opacity: .55; }
.qr.off { display: grid; place-items: center; color: #18181B; }
${SWIRL_CSS}.bk-swirl { --bk-swirl-size: 15px; }
@media (prefers-reduced-motion: reduce) {
  .panel, .panel.open, .views, .thumb, .x, .bk-btn { transition: none; }
  .launcher .launch, .launcher .launch .face, .launcher .launch .face[aria-hidden="true"], .launcher .launch::before, .launcher .launch::after, .launcher .dots { transition: none; }
  .step.in-r, .step.in-l, .roll > span, .shake, .ok, .backd-glow.flash, .qrbox, input.fixed { animation: none; }
  .wal, .note > *, .remind, .rtick, .rtick path, .rs span { transition: none; }
  .ok path { animation: none; stroke-dashoffset: 0; }
}
`;

// Pay by Card (src/card.mjs): the card option, the one-screen email + mobile check, the price row.
// Coinbase's wordmark and lock are Coinbase's own artwork, unaltered, from @coinbase/cdp-react 0.0.135
// dist/icons (the "Secured by Coinbase" footer Coinbase ships for this; rules: 10-brand/design.md log).
export const CARD_ICON = '<svg class="cic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><rect x="2.5" y="5" width="19" height="14" rx="3"/><path d="M2.5 10h19M6.5 15h4"/></svg>';
export const SECURED = `<p class="sec"><svg class="cbl" viewBox="0 0 11 11" aria-hidden="true"><path d="M2.98877 4.49512V3.49512C2.98877 1.83826 4.33192 0.495117 5.98877 0.495117C7.64562 0.495117 8.98877 1.83826 8.98877 3.49512V4.49512H10.9888V10.4951H0.98877V4.49512H2.98877ZM7.78877 3.49512C7.78877 2.501 6.98288 1.69512 5.98877 1.69512C4.99466 1.69512 4.18877 2.501 4.18877 3.49512V4.49512H7.78877V3.49512Z" fill="currentColor"/></svg><span>Secured by</span><svg class="cbw" viewBox="0 0 65 12" role="img" aria-label="Coinbase"><path d="M13.1187 3.24731C10.7574 3.24731 8.91239 5.04297 8.91239 7.44683C8.91239 9.8507 10.7108 11.631 13.1187 11.631C15.5266 11.631 17.3563 9.81996 17.3563 7.43147C17.3563 5.05834 15.5579 3.24731 13.1187 3.24731ZM13.1346 9.89857C11.79 9.89857 10.8046 8.85239 10.8046 7.44742C10.8046 6.0265 11.774 4.98091 13.1187 4.98091C14.4793 4.98091 15.4641 6.04246 15.4641 7.44742C15.4641 8.85239 14.4793 9.89857 13.1346 9.89857ZM17.872 5.0743H19.045V11.4755H20.9213V3.40336H17.872V5.0743ZM4.19039 4.98032C5.17574 4.98032 5.95753 5.58912 6.25431 6.49463H8.24035C7.88043 4.55889 6.28558 3.24731 4.20632 3.24731C1.84502 3.24731 0 5.04297 0 7.44742C0 9.85188 1.79841 11.6316 4.20632 11.6316C6.23897 11.6316 7.86509 10.32 8.22501 8.3683H6.25431C5.97287 9.27382 5.19108 9.89857 4.20573 9.89857C2.84512 9.89857 1.89163 8.85239 1.89163 7.44742C1.89222 6.0265 2.83037 4.98032 4.19039 4.98032ZM53.5227 6.66663L52.1468 6.46389C51.4901 6.3705 51.021 6.15181 51.021 5.6364C51.021 5.0743 51.6311 4.79354 52.4595 4.79354C53.3664 4.79354 53.9452 5.18364 54.0703 5.82377H55.884C55.6805 4.20011 54.4296 3.2479 52.5067 3.2479C50.5207 3.2479 49.2073 4.26276 49.2073 5.69905C49.2073 7.07269 50.0675 7.86945 51.8028 8.11888L53.1788 8.32161C53.8514 8.415 54.2266 8.68098 54.2266 9.18043C54.2266 9.82055 53.5699 10.0859 52.6631 10.0859C51.5526 10.0859 50.9272 9.63319 50.8334 8.94637H48.9884C49.1607 10.5233 50.3956 11.6316 52.6471 11.6316C54.6957 11.6316 56.0557 10.6947 56.0557 9.08645C56.0557 7.65016 55.071 6.90069 53.5227 6.66663ZM19.9831 0.0780206C19.2951 0.0780206 18.7789 0.577471 18.7789 1.26429C18.7789 1.95111 19.2945 2.45056 19.9831 2.45056C20.6711 2.45056 21.1874 1.95111 21.1874 1.26429C21.1874 0.577471 20.6711 0.0780206 19.9831 0.0780206ZM47.5186 6.16718C47.5186 4.41881 46.4554 3.2479 44.2038 3.2479C42.0774 3.2479 40.889 4.32542 40.6542 5.9804H42.5152C42.609 5.34028 43.1093 4.8095 44.1726 4.8095C45.1266 4.8095 45.5957 5.23093 45.5957 5.74634C45.5957 6.41779 44.7354 6.5892 43.6722 6.69855C42.2337 6.85459 40.4512 7.35404 40.4512 9.22771C40.4512 10.68 41.5304 11.6162 43.2503 11.6162C44.595 11.6162 45.4393 11.0541 45.8618 10.164C45.9243 10.9601 46.5185 11.4755 47.3475 11.4755H48.442V9.80519H47.5192V6.16718H47.5186ZM45.6736 8.19689C45.6736 9.27441 44.7354 10.0706 43.5937 10.0706C42.8898 10.0706 42.2957 9.77386 42.2957 9.14969C42.2957 8.35353 43.2497 8.13483 44.1253 8.04145C44.9697 7.96343 45.4388 7.77606 45.6736 7.41669V8.19689ZM35.7133 3.24731C34.6654 3.24731 33.7898 3.6847 33.1644 4.41821V0H31.2881V11.4755H33.1331V10.414C33.7585 11.1788 34.6501 11.6316 35.7133 11.6316C37.9649 11.6316 39.6694 9.85188 39.6694 7.44742C39.6694 5.04297 37.9336 3.24731 35.7133 3.24731ZM35.4319 9.89857C34.0872 9.89857 33.1018 8.85239 33.1018 7.44742C33.1018 6.04246 34.1025 4.98091 35.4472 4.98091C36.8078 4.98091 37.7613 6.02709 37.7613 7.44742C37.7613 8.85239 36.7765 9.89857 35.4319 9.89857ZM26.8003 3.24731C25.5807 3.24731 24.783 3.74676 24.3139 4.44954V3.40336H22.453V11.4749H24.3293V7.08806C24.3293 5.8545 25.1111 4.98032 26.2681 4.98032C27.3473 4.98032 28.0193 5.74516 28.0193 6.85399V11.4755H29.8956V6.71391C29.8962 4.6836 28.8489 3.24731 26.8003 3.24731ZM65 7.18204C65 4.87156 63.3113 3.2479 61.0438 3.2479C58.6359 3.2479 56.8688 5.05893 56.8688 7.44742C56.8688 9.96123 58.761 11.6316 61.0751 11.6316C63.0299 11.6316 64.5622 10.476 64.9528 8.83702H62.998C62.7166 9.55516 62.0286 9.96123 61.1058 9.96123C59.9016 9.96123 58.9947 9.21176 58.7917 7.90018H64.9994V7.18204H65ZM58.9015 6.55728C59.1988 5.43307 60.0432 4.88693 61.0126 4.88693C62.0758 4.88693 62.8889 5.49573 63.0765 6.55728H58.9015Z" fill="currentColor"/></svg></p>`;
// Under our own "Pay by Card" button. Apple's rule (HIG, Apple Pay): a custom button that starts Apple Pay must
// not show its name or logo, and the same page must say Apple Pay is accepted, in words or with the mark.
// Under our own Pay by Card button: Apple's mark (never the words, a tester 2026-12-09), which also meets Apple's
// rule that a page with a custom button must show the mark or name Apple Pay. Our button itself never shows either.
export const SECURED_AP = SECURED.replace('<p class="sec">', `<p class="sec">${APPLE_PAY_SVG}<span class="sdot" aria-hidden="true">·</span>`);
// The card screen's first look, while it loads (2026-12-09: the popup sat almost empty, "it's so blank").
// Drawn by the widget the moment Pay by Card is tapped, and by the card screen itself while it starts: the same
// layout as the screen that follows (amount, email code box, mobile box and its line, the button, Secured by Coinbase
// (no Apple Pay mark on the codes screen since 2026-12-10), room for the fine print, Back), so the popup is its final size at once and the real screen
// simply fills in over it. 2026-12-10 (the owner: "a better skeleton loader", picked "Edge light"): no grey bars and no
// fake 000000 or placeholder words; the boxes are empty and a thin light runs round each one in turn. Only true
// words: the amount, "US mobile, first time only", the button's "Setting Up Pay by Card" with the swirl, the marks,
// Back. amount = the payment's amount, or null when not known yet.
// 2026-12-10 (the owner: "can we not include real text until everything is ready just use skeleton loader lines?"): only
// the amount (known and true) is real; the label, the button's words, the marks line and Back are fine skeleton lines in
// the same places, each with a soft light passing along it in step with the edge light. The popup's X still closes.
export const cardSkeleton = (amount, back = "back") => `<div class="step center skel">
      ${amount == null ? `<div class="price"><i class="sk-price"></i></div>` : `<div class="price"><b>$${String(amount).replace(/[^0-9.]/g, "")}</b><span>USDC</span></div>`}
      <div class="fld" aria-hidden="true"><span class="skl"><i class="sl" style="width:168px"></i></span><span class="skbox code"></span><span class="skl c"><i class="sl" style="width:196px"></i></span></div>
      <div class="fld" aria-hidden="true"><span class="skl lbl"><i class="sl" style="width:132px"></i></span><span class="skbox b2"></span><span class="skl c"><i class="sl" style="width:150px"></i></span></div>
      <div class="cardopt"><div class="skbox pill" role="status" aria-label="Setting up Pay by Card"><i class="sl" style="width:120px"></i></div><div class="skmarks" aria-hidden="true"><i class="sl" style="width:145px"></i></div></div>
      <div class="skterms" aria-hidden="true"></div>
      <div class="cfoot1 skfoot" aria-hidden="true"><i class="sl" style="width:34px"></i></div>
    </div>`;
export const cardCSS = `
.price { display: flex; align-items: baseline; justify-content: center; gap: 6px; padding: 2px 0 4px; animation: bk-rise .36s var(--bk-ease) both; }
/* The loading look (cardSkeleton), "Edge light": empty boxes, true words only, and a thin light running round each box
   in turn (a turning conic light under the box, seen only through its 1px edge). No grey bars, no fake code. */
.skel { padding: 2px 2px 8px; }
.skl { display: flex; align-items: center; height: 16px; padding-left: 2px; font-size: 13px; color: var(--bk-muted); }
.skl.c { justify-content: center; padding: 0; height: 15.4px; }
.skl.lbl { font-weight: 500; }
.sk-price { display: block; width: 112px; height: 30px; margin: 3px 0 4px; }
.skbox { position: relative; display: block; height: 44px; border-radius: 12px; overflow: hidden; isolation: isolate; background: var(--bk-border); }
.skbox.code, .skbox.b2 { height: 48px; } /* the mobile box is the code box's height (the number turns into its code in place) */
.skbox::before { content: ""; position: absolute; z-index: -2; left: 50%; top: 50%; width: 400px; height: 400px; margin: -200px 0 0 -200px;
  background: conic-gradient(from 0deg, transparent 0deg 250deg, color-mix(in srgb, var(--bk-text) 55%, transparent) 320deg, var(--bk-text) 340deg, transparent 350deg);
  animation: bk-edge 2.4s linear infinite; }
.skbox.b2::before { animation-delay: -1.2s; }
.skbox::after { content: ""; position: absolute; z-index: -1; inset: 1px; border-radius: 11px; background: var(--bk-input); }
@keyframes bk-edge { to { transform: rotate(1turn); } }
.skterms { height: 46.2px; margin-top: -6px; }
/* skeleton lines: thin, rounded, a faint tint of the text colour; a soft light passes along each (no grey pills) */
.sl { display: block; height: 6px; max-width: 100%; border-radius: 999px; position: relative; overflow: hidden;
  background: color-mix(in srgb, var(--bk-text) 10%, transparent); }
.sl::after { content: ""; position: absolute; inset: 0; transform: translateX(-100%);
  background: linear-gradient(90deg, transparent, color-mix(in srgb, var(--bk-text) 28%, transparent), transparent);
  animation: bk-line 2.4s ease-in-out infinite; }
@keyframes bk-line { 55%, 100% { transform: translateX(100%); } }
.skbox.pill { height: 48px; border-radius: 999px; display: flex; align-items: center; justify-content: center; }
.skbox.pill::after { border-radius: 999px; }
.skbox.pill::before { animation-delay: -.6s; }
.skbox.pill .sl { height: 7px; }
/* The button's place is already the button's colour (white in dark, black in light), as the busy button that follows:
   an empty dark pill that then turned white read as a flash (2026-12-10, "no flashes"). Its words stay a line. */
.skbox.pill { background: var(--backd-accent, var(--bk-seg-on)); opacity: .85; }
.skbox.pill::before, .skbox.pill::after { display: none; }
.skbox.pill .sl { background: color-mix(in srgb, var(--backd-accent-text, var(--bk-seg-on-text)) 22%, transparent); }
.skbox.pill .sl::after { background: linear-gradient(90deg, transparent, color-mix(in srgb, var(--backd-accent-text, var(--bk-seg-on-text)) 45%, transparent), transparent); }
.skmarks { height: 34px; display: flex; align-items: center; justify-content: center; }
.skfoot { height: 26.5px; align-items: center; }
.skel .bk-btn.busy { cursor: default; opacity: .85; } /* as the real button while it waits */
.bk-btn.codes { font-weight: 500; font-size: 15px; }
@media (prefers-reduced-motion: reduce) { .skbox::before { animation: none; opacity: .35; } .sl::after { animation: none; display: none; } }
.price b { font-size: 36px; line-height: 1.05; font-weight: 700; letter-spacing: -.03em; color: var(--bk-text); font-variant-numeric: tabular-nums; }
.price span { font-size: 15px; font-weight: 600; color: var(--bk-muted); letter-spacing: .01em; }
@keyframes bk-rise { from { opacity: 0; transform: translateY(6px); } }
.cardopt { display: flex; flex-direction: column; gap: 8px; align-self: stretch; }
.cic { width: 18px; height: 18px; flex: none; margin-left: -2px; }
.sec { display: flex; align-items: center; justify-content: center; gap: 5px; font-size: 12px; color: var(--bk-muted); line-height: 1; margin: 0; }
.sec .cbl { width: 10px; height: 10px; }
/* under the card button the line keeps one height with or without the Apple Pay mark beside it (2026-12-10: no mark
   on the codes screen; the mark comes only with Apple Pay's own button), so nothing moves when it is or isn't there */
.cardopt .sec { min-height: 34px; }
.sec .sdot { margin: 0 3px; opacity: .6; }
/* Apple Pay mark: height only (both sides set to keep Apple's shape), taller than any other mark beside it, 1/10 clear space */
.apm { display: block; flex: none; height: 28px; width: 43.74px; margin: 3px; } /* as tall as the wallet icons on the pay step (28px), never smaller */
.sec .apm { margin-right: 2px; }
.sec .cbw { height: 11px; width: auto; margin-left: 1px; color: var(--bk-muted); }
.or { display: flex; align-items: center; gap: 10px; align-self: stretch; margin: 2px 0; font-size: 12px; color: var(--bk-muted); }
.or::before, .or::after { content: ""; flex: 1; height: 1px; background: var(--bk-border); }
.fld { display: flex; flex-direction: column; gap: 6px; align-self: stretch; }
.fld label { font-size: 13px; color: var(--bk-muted); text-align: left; padding-left: 2px; }
.fld label b { color: var(--bk-text); font-weight: 600; }
.fld input.code { height: 48px; font-size: 22px; }
.done1 { margin: -2px 0; align-self: stretch; display: flex; align-items: center; gap: 6px; justify-content: center; font-size: 14px; color: var(--bk-text); animation: bk-rise .3s var(--bk-ease) both; }
.tick { display: inline-grid; place-items: center; width: 16px; height: 16px; color: #22C55E; }
.tick svg { width: 14px; height: 14px; }
.bk-btn:disabled { opacity: .35; }
.bk-btn.live { animation: bk-live .5s var(--bk-ease); }
@keyframes bk-live { 40% { transform: scale(1.025); } }
.terms { font-size: 11px; opacity: .85; margin-top: -6px; text-align: center; padding: 0; }
.lead { margin: -4px 0 0; font-size: 14px; line-height: 1.45; color: var(--bk-muted); text-align: center; }
.cfoot1 { display: flex; justify-content: center; margin-top: -8px; }
.cframe { display: block; width: 100%; height: 120px; border: 0; background: transparent; opacity: 0;
  transition: height .3s var(--bk-ease), opacity .28s ease; }
.cframe.on { opacity: 1; }
/* While the card screen loads, its loading look (cardSkeleton) holds the popup at the screen's size; once the screen
   says it is ready, it fades in over it at that same height and the loading look fades away (never a blank box). */
.cwrap { display: grid; position: relative; } .cwrap > * { grid-area: 1 / 1; }
.cph { align-self: start; padding-bottom: 4px; transition: opacity .24s ease, visibility 0s linear .24s; }
/* Once hidden, the loading look is held to the screen's own box (inset 0, clipped): at its full height it stayed in the card
   invisibly, so a shorter screen (the wave) left the card room to scroll into empty space, cutting off its top (2026-12-10). */
.cframe.on ~ .cph { position: absolute; inset: 0; align-self: stretch; height: auto; overflow: hidden; opacity: 0; visibility: hidden; pointer-events: none; }
.cframe.on ~ .cph .skbox::before, .cframe.on ~ .cph .sl::after { animation: none; } /* hidden under the real screen: the edge light stops */
@media (prefers-reduced-motion: reduce) { .cframe, .cph { transition: none; } }
.leave { position: absolute; inset: 0; z-index: 3; display: flex; align-items: center; justify-content: center; padding: 16px; border-radius: inherit; background: var(--bk-card); animation: bk-rise .24s var(--bk-ease) both; }
.leave[hidden] { display: none; }
.leave .step { width: 100%; }
@media (prefers-reduced-motion: reduce) { .price, .done1, .bk-btn.live, .leave { animation: none; } }
`;

// The thank-you after a card payment (backd-widget.mjs takeOverGlass): laid out like the card screen's wave screen
// (src/card/frame-src.mjs: .step padding, the price, .wl's margins), so its circle lands where that glass is. The circle
// is the wave's own glass drawn full (wave-loader.mjs glassHTML), in the card screen's colours (that screen never gets
// the host's accent, so neither does this circle). The card screen it replaces stays underneath and fades out.
export const cardDoneCSS = `
.cdone { padding: 2px 2px 8px; }
.cdone .price { animation: none; }
.cdone .wl { margin: 4px 0 2px; }
.cdone .wl .liquid { fill: var(--bk-seg-on); }
.cdone .wl .tick { stroke: var(--bk-seg-on-text); }
.cdone .bk-btn { margin-top: auto; }
.views > .leaving { position: absolute; top: 0; left: 0; right: 0; z-index: 0; pointer-events: none; }
.views > .taking { position: relative; z-index: 1; }
/* the old words are nearly gone (backd-widget.mjs fades them in .18s) before the new ones rise in, so they never overlap */
.taking .head { animation: bk-rise .34s var(--bk-ease) .14s both; }
.taking .bk-btn { animation: bk-rise .34s var(--bk-ease) .22s both; }
@media (prefers-reduced-motion: reduce) { .taking .head, .taking .bk-btn { animation: none; } }
`;
