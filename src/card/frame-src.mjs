// Backd's card screen: shown inside the Support popup (an iframe on Backd's own address) when a
// supporter taps "Pay by Card". Built into frame.js by tools/build-card.mjs (npm run build:card).
//
// One screen: the code Coinbase emailed + (first time only) a US mobile and its texted code; then
// "Pay by Card" unlocks. Apple Pay opens in a short Backd tab (/card/pay) that closes itself; then
// "Send to <app>" signs the usual Backd payment with the supporter's own Coinbase wallet.
//
// Two separate flows: 1) FUNDING: Pay by Card buys USDC into the supporter's own wallet and ends there, on a finished
// "Added to your wallet" screen. 2) PAYMENT: only the supporter's own tap on "Send to <app>" signs the payment to the app.
// Nothing is ever sent on without that tap.
//
// Only Coinbase's own sign-in is used (email code). Never custom auth, never delegated signing: Backd
// can't act for the supporter's wallet. The amount and email come from Backd's server, not the host page.
// To the popup around it, this screen only ever says: its height, "back", "sent", and whether a paid card
// payment is still being sent ("busy", so the popup's X asks once before leaving).
//
// Never stuck (2026-12-09): after Apple Pay the USDC lands in the supporter's own wallet; sending it to the app is
// their own separate tap (above). If the supporter leaves first, the USDC waits in
// their own wallet: the next time they sign in here (or on your-backd.example.com/wallet, from the one reminder email)
// a waiting screen offers "Send to <app>" or "Take My Wallet With Me". Taking the wallet always asks a fresh
// Coinbase email code, then shows Coinbase's own export frame (secure-wallet.cdp.coinbase.com): the key goes
// from Coinbase's frame straight to the clipboard and never passes through this page's code.
// The same file runs your-backd.example.com/wallet (body data-page="wallet"): no popup, no payment link, email first.
// There any card supporter, after Coinbase's email code, sees their card wallet: its full address, the USDC in it,
// and Take My Wallet With Me, even when it is empty: it is theirs, so
// they can always see it and export its key. That screen also has Sign out, and on test money its address says
// "Solana devnet", so anyone who looks it up looks on the right network.
import { initialize, signInWithEmail, verifyEmailOTP, getCurrentUser, getAccessToken, signSolanaTransaction, signOut, isSignedIn, createSolanaKeyExportIframe } from "@coinbase/cdp-core";
import { ICON, DARK, baseCSS, cardCSS, CARD_ICON, SECURED, SECURED_AP, cardSkeleton } from "../widget/popup-style.mjs";
import { BACKD_LOGO, USDC, SOLANA } from "./wallet-marks.mjs";
import { waveCSS, waveHTML, setWave } from "../widget/wave-loader.mjs";
import { APPLE_PAY_SVG } from "../widget/apple-pay-mark.mjs";

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const money = (v) => { const n = Number(v); return Number.isInteger(n) ? String(n) : n.toFixed(2).replace(/0$/, ""); };
const showPhone = (p) => { const d = String(p).replace(/\D/g, "").slice(-10); return `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}`; };
// What this device remembers after a card payment, and for how long (a stated limit, shorter than Coinbase's own):
//  - the Coinbase sign-in (Coinbase keeps it in this site's storage; Backd signs it out when the limit passes)
//  - the confirmed mobile (Coinbase allows 60 days), tied to that email and shown only as its last 4 digits
// After REMEMBER_MS, or on "Not you?", both are forgotten and the next card payment asks for both codes again.
// It stays across closing Safari (it is in this site's storage), on this device only.
export const REMEMBER_MS = 24 * 3600e3;
const SEEN_KEY = "backd:card:seen";   // {who: hash of the email, at}: when this device last confirmed that email
const PHONE_KEY = "backd:card:phone"; // {who, phone, id, at, exp}
// Codes: Coinbase's email code works 10 minutes (wallets/authentication/overview), its texted code 10 minutes
// (Verification API: "within 10 minutes"). The screen says so, offers a new code, and says when one has run out.
const CODE_MS = 10 * 60e3;
// The order this device made for this payment, so a card is never asked to pay the same payment twice:
// once Apple Pay says it went through, going Back (or a reload) and tapping Pay by Card again waits for
// that order's USDC instead of making a second order. Forgotten when the USDC lands, when the order fails,
// or after the 15 minutes Backd waits for an order (src/card.mjs ORDER_TIMEOUT_MS).
const ORDER_KEY = "backd:card:order"; // {ref: this payment, id: Coinbase's order, at, paid}
const ORDER_MS = 15 * 60e3;
const hashOf = async (t) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`backd-card:${t}`)))].map((b) => b.toString(16).padStart(2, "0")).join("");
// A confirmed email is shown masked (first letter and the domain): enough to recognise, not to read off a shared screen.
const maskEmail = (e) => { const [n, d] = String(e).split("@"); return d ? `${n.slice(0, 1)}•••@${d}` : "•••"; };
const last4 = (p) => `••• ••• ${String(p).replace(/\D/g, "").slice(-4)}`;
const ls = { get: (k) => { try { return JSON.parse(localStorage.getItem(k) || "null"); } catch { return null; } },
  set: (k, v) => { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, JSON.stringify(v)); } catch {} } };

// What the popup handed over in the address's # part (never sent to any server), then cleared.
const P = Object.fromEntries(new URLSearchParams(location.hash.slice(1)));
history.replaceState(null, "", location.pathname);
const WALLET = document.body.dataset.page === "wallet"; // your-backd.example.com/wallet, from the reminder email
// Rehearsal (#backd-card-rehearsal on the demo page, test money only; the server refuses it anywhere else):
// Apple Pay is skipped and Backd's test wallet stands in for Coinbase's delivery. Said on screen, every step.
const REHEARSAL = P.rh === "1" && !WALLET;
// Test link on the demo (#backd-card-test, test money, Backd's demo app only; a tester 2026-12-09 "How can we truly
// test"): every card screen starts as a new supporter (this device forgets the codes it confirmed, so both codes and
// their checkmarks show every time), and under Coinbase's Apple Pay button a quiet link carries on on test money
// when Apple Pay can't finish yet (before Coinbase's onboarding): the rehearsal's stand-in, server-guarded as always.
const TESTLINK = P.ts === "1" && P.a === "app_demo" && !WALLET;
const REHEARSAL_LINE = `<p class="fine c rh">Rehearsal on test money: the card step is skipped and Backd's test wallet stands in for Coinbase.</p>`;
const parentOrigin = /^https?:\/\/[^/]+$/.test(P.o || "") ? P.o : null;
const tell = (msg) => { if (parentOrigin && parent !== window) parent.postMessage({ backd: "card", ...msg }, parentOrigin); };

const S = { phase: "load", amount: null, email: "", app: "", ev: false, flowId: null, pv: false, phone: null, smsId: null, smsTo: null,
  err: "", busy: false, orderId: null, link: null, terms: null,
  paid: false,     // Apple Pay said paid (or Coinbase did): the USDC is on its way to the supporter's own wallet
  remind: false,   // Backd keeps a record and emails one reminder if it isn't sent (server's switch)
  wait: null,      // what waits in the wallet: {held, record}
  target: null,    // sending a waiting card payment with another payment link: {a, r, c, app, amount}
  copied: false, addr: null, projectId: null };

// ---------- the look: the popup's own CSS, in a shadow root like the widget ----------
const host = document.getElementById("bk");
if (WALLET) host.dataset.theme = "dark"; // Backd's own pages are dark only
else if (P.t === "dark" || P.t === "light") host.dataset.theme = P.t;
const root = host.attachShadow({ mode: "open" });
const style = document.createElement("style");
style.textContent = baseCSS + cardCSS + `
:host { position: static; display: block; background: var(--bk-card); }
.step { padding: 2px 2px 8px; }
.price { padding-right: 0; animation: none; } /* the screen itself eases in; the price must not rise again on every redraw */
.fine.c { text-align: center; padding: 0; }
.fine.rh { color: #e0a33a; font-weight: 600; margin: 2px 0 6px; }
.err.calm { color: var(--bk-muted); } /* test money: a refused test order is a note, not a red failure */
.fine.tst { margin: 2px 0 0; }
.otp-row { display: flex; gap: 8px; }
.fine.life { text-align: center; padding: 0; margin-top: -2px; }
.fine.life.skw { display: flex; align-items: center; justify-content: center; height: 1.4em; } /* the loading line holds the words' exact height */
.fine.life.fresh { animation: bk-show .3s ease both; }
.room { visibility: hidden; overflow: hidden; } /* held room for a line the next screen adds (see room()) */
.fine.life .link { padding: 0; font-size: 12px; }
.cfoot1 { gap: 8px; align-items: center; }
.cfoot1 .dot { color: var(--bk-muted); font-size: 13px; }
/* check lines don't rise again on every redraw; a freshly confirmed code closes into its line (closeInto) */
.done1 { animation: none; }
.done1.closing { position: relative; overflow: hidden; }
.done1 .ghost, .fld > .ghost { position: absolute; left: 0; right: 0; top: 0; pointer-events: none; transform-origin: 50% 0; }
.fld.swapping { position: relative; clip-path: inset(-4px); } /* the phone box turning into its code box (swapInto); room for the focus ring */
/* in a swap only the words change: the old field's box is see-through, so the new solid box shows the whole time */
.fld > .ghost.words input { background: transparent; border-color: transparent; outline: none; box-shadow: none; }
/* the mobile box is the code box's height, and both fields have one line under the box: the mobile number turning into its
   code (and back, Another number) changes no height, so nothing on the screen moves (2026-12-10, "not smooth") */
.fld input.mob { height: 48px; }
.fld input.ph-in::placeholder { animation: bk-ph .26s ease-out .07s both; } /* the new box's hint comes in with its words */
@keyframes bk-ph { from { color: transparent; } }
.kkeep { position: fixed; z-index: -1; margin: 0; padding: 0; border: 0; opacity: 0; pointer-events: none; font-size: 16px; color: transparent; caret-color: transparent; background: transparent; }
/* The handover pill (2026-12-10: the Apple Pay button "goes black for a second" before turning white). From
   "Getting Your Payment Ready" until Coinbase's button has drawn itself, that spot is one pill in our main button's
   colour (white in dark, black in light, like Coinbase's Apple Pay button), at Coinbase's button size (56px), with the
   same swirl and words. The screen under it changes, the pill doesn't: no dark pill, no blink. It grows from our 48px
   button into it as the codes finish. Coinbase's button then fades in over it while it stays solid underneath (so the
   cross-fade never dips darker), and only then does it go. */
.bk-btn.tall { height: 56px; }
.bk-btn.busy.tall:disabled, .slot .ph { opacity: 1; }
.bk-btn.tall.grow { animation: bk-tall .32s cubic-bezier(.3,.7,.2,1) both; }
@keyframes bk-tall { from { height: 48px; opacity: .85; } }
.slot { display: grid; align-self: stretch; }
.slot > * { grid-area: 1 / 1; }
.slot .ph { position: relative; z-index: 0; cursor: default; font-weight: 500; font-size: 15px; transition: opacity .2s ease .32s; will-change: opacity; }
.slot .ph:hover { opacity: 1; }
.slot .ph:active { transform: none; }
/* Coinbase's frame is always drawn above the pill (fixed order, both on their own layers): when the pill began to fade out,
   the browser could draw it over Coinbase's button for a frame or two, which showed as one more flicker */
.cbframe { position: relative; z-index: 1; display: block; width: 100%; height: 56px; border: 0; border-radius: 999px; background: transparent; opacity: 0; transition: opacity .3s ease; will-change: opacity; }
.slot.on .cbframe { opacity: 1; }
.slot.on .ph { opacity: 0; pointer-events: none; }
@keyframes bk-show { from { opacity: 0; } }
/* lines that only the Apple Pay button's screen has ease in, never snap in */
.cbpay-new { animation: bk-fade .34s var(--bk-ease) .05s both; }
/* a field whose keyboard is being held (texting or checking its code) keeps its focus ring and its look: it doesn't look
   dropped. (Named "kept": the old name "held" also matched the waiting screen's .held line, which pulled this box up 6px and
   centred its number in smaller type the moment "Texting a Code" began, a tester 2026-12-10.) */
input.solo.kept { outline: 2px solid var(--bk-muted); outline-offset: 1px; }
input.solo.kept:disabled { opacity: 1; color: var(--bk-text); -webkit-text-fill-color: var(--bk-text); }
@media (prefers-reduced-motion: reduce) { .slot .ph, .cbframe { transition: none; } .bk-btn.tall.grow, .cbpay-new, .fld input.ph-in::placeholder { animation: none; } }
${waveCSS}
.step.fade { animation: bk-fade .34s var(--bk-ease) both; }
.wslot > *, .wact > * { animation: bk-fade .34s var(--bk-ease) .12s both; } /* a new error line or button eases in after the words change */
@keyframes bk-fade { from { opacity: 0; transform: translateY(4px); } }
@media (prefers-reduced-motion: reduce) { .step.fade, .wslot > *, .wact > * { animation: none; } }
.wl { margin: 4px 0 2px; }
/* The wave screen keeps one height from the first stage to the check (2026-12-10, "no flashes"): the line under
   the words always has room for two lines and Back keeps its place (hidden while it can't be used), so the card never
   jumps as the stages change; a changed line eases in. */
.sub { position: relative; margin: -6px 0 0; min-height: 35px; font-size: 12.5px; line-height: 1.4; color: var(--bk-muted); text-align: center; text-wrap: balance; }
.sub > span { display: block; animation: bk-show .3s ease both; }
.sub > span.going { position: absolute; left: 50%; top: 0; translate: -50% 0; animation: none; pointer-events: none; }
.sub .link { padding: 0; font-size: 12.5px; }
.wact:empty, .wslot:empty, .pslot:empty { display: none; }
.fslot { transition: opacity .2s ease; }
.fslot.off { opacity: 0; visibility: hidden; transition: opacity .2s ease, visibility 0s linear .2s; }
.wact { display: grid; gap: 8px; align-self: stretch; }
.trust { display: flex; align-items: center; justify-content: center; gap: 10px; min-height: 30px; font-size: 12px; color: var(--bk-muted); }
.trust .sec { margin: 0; }
.trust .apm { margin: 3px 0; }
.trust .dot { opacity: .6; }
/* never stuck: the waiting screen, Take My Wallet With Me */
.held { margin: -6px 0 0; font-size: 14px; line-height: 1.45; color: var(--bk-muted); text-align: center; text-wrap: balance; }
.held b { color: var(--bk-text); font-weight: 600; }
.pair { display: flex; flex-direction: column; gap: 8px; align-self: stretch; }
.bk-btn.alt { background: var(--bk-input); color: var(--bk-text); border-color: var(--bk-border); }
.bk-btn.alt:hover { opacity: 1; border-color: var(--bk-muted); }
.wic { width: 18px; height: 18px; flex: none; margin-left: -2px; }
.under { margin-top: -4px; }
.take .head { padding: 0 6px; }
.keybox { align-self: stretch; display: flex; flex-direction: column; gap: 8px; padding: 12px; border-radius: 14px; background: var(--bk-input); border: 1px solid var(--bk-border); }
.addr2 { display: flex; align-items: center; justify-content: space-between; gap: 8px; font-size: 13px; color: var(--bk-muted); }
.addr2 code { font: 500 13px ui-monospace, SFMono-Regular, Menlo, monospace; color: var(--bk-text); }
.addrbox { gap: 6px; text-align: left; }
.addrbox .addr2 { font-size: 12.5px; }
.addrbox code.full { font: 500 12.5px/1.5 ui-monospace, SFMono-Regular, Menlo, monospace; color: var(--bk-text); word-break: break-all; text-wrap: balance; -webkit-user-select: all; user-select: all; }
.cbf { min-height: 46px; border-radius: 999px; display: grid; place-items: center; }
.cbf iframe { width: 100%; border: 0; background: transparent; color-scheme: normal; }
.cbf .wait { font-size: 13px; }
.cbnote { display: flex; align-items: center; justify-content: center; gap: 5px; font-size: 11.5px; color: var(--bk-muted); line-height: 1.3; margin: 0; }
.cbnote svg { width: 10px; height: 10px; flex: none; }
.warn { display: flex; gap: 8px; align-items: flex-start; align-self: stretch; text-align: left; font-size: 12.5px; line-height: 1.4; color: var(--bk-muted); padding: 0 2px; margin: 0; }
.warn svg { width: 15px; height: 15px; flex: none; margin-top: 1px; color: var(--bk-text); }
.warn b { color: var(--bk-text); font-weight: 600; }
.next { align-self: stretch; display: flex; flex-direction: column; gap: 8px; animation: bk-rise .32s var(--bk-ease) both; }
.next .how { font-size: 13px; color: var(--bk-muted); text-align: center; margin: 0; }
.next .how b { color: var(--bk-text); font-weight: 600; }
.sigout { font-size: 12px; color: var(--bk-muted); text-align: center; margin: -4px 0 0; }
.bar { align-self: stretch; height: 4px; border-radius: 999px; background: var(--bk-input); overflow: hidden; margin: -2px 0; }
.bar i { display: block; height: 100%; width: 40%; border-radius: inherit; background: var(--bk-text); animation: bk-bar 2.6s var(--bk-ease) forwards; }
@keyframes bk-bar { from { width: 6%; } to { width: 96%; } }
[hidden] { display: none !important; }
@media (prefers-reduced-motion: reduce) { .bar i { animation: none; width: 70%; } .next { animation: none; } }
/* The demo's test payment sheet (#backd-card-test only): Backd's own sheet, clearly a test, never Apple's look.
   It rises from the bottom of the card screen over a soft veil; a thin light sits on its top edge (the edge light). */
.tsheet { position: fixed; inset: 0; z-index: 20; display: flex; align-items: flex-end; }
.tsheet .veil { position: absolute; inset: 0; background: color-mix(in srgb, var(--bk-card) 62%, transparent); -webkit-backdrop-filter: blur(3px); backdrop-filter: blur(3px);
  opacity: 0; transition: opacity .3s ease; }
.tsheet.on .veil { opacity: 1; }
.tsp { position: relative; width: 100%; max-height: 100%; overflow: auto; display: flex; flex-direction: column; align-items: center; gap: 8px; padding: 14px 16px 8px; text-align: center;
  background: var(--bk-card); border: 1px solid var(--bk-border); border-radius: 20px; box-shadow: 0 -12px 40px rgba(0,0,0,.28);
  transform: translateY(calc(100% + 24px)); transition: transform .3s cubic-bezier(.4,0,.6,1); }
.tsheet.on .tsp { transform: none; transition: transform .46s cubic-bezier(.2,.9,.25,1.06); }
.tsp::before { content: ""; position: absolute; top: 0; left: 18%; right: 18%; height: 1px; background: linear-gradient(90deg, transparent, var(--bk-text), transparent); opacity: .55; }
.tsp .tag { display: flex; align-items: center; gap: 7px; margin: 0; font-size: 11.5px; font-weight: 600; letter-spacing: .06em; text-transform: uppercase; color: #e0a33a; }
.tsp .tag i { width: 6px; height: 6px; border-radius: 999px; background: currentColor; box-shadow: 0 0 8px currentColor; }
.tsp .price { padding: 0; animation: none; }
.tsrows { align-self: stretch; margin: 0; padding: 0 12px; border-radius: 14px; background: var(--bk-input); border: 1px solid var(--bk-border); }
.tsrows > div { display: flex; justify-content: space-between; gap: 12px; padding: 8px 0; font-size: 13.5px; }
.tsrows > div + div { border-top: 1px solid var(--bk-border); }
.tsrows dt { color: var(--bk-muted); }
.tsrows dd { margin: 0; color: var(--bk-text); font-weight: 500; text-align: right; overflow-wrap: anywhere; }
.tsp .why { font-size: 12px; line-height: 1.4; color: var(--bk-muted); margin: 0; padding: 0 4px; text-wrap: balance; overflow-wrap: anywhere; }
.tsp .err { margin: 0; text-align: center; overflow-wrap: anywhere; text-wrap: pretty; }
.tsp .err:not(:empty) { animation: bk-fade .3s ease both; }
.tsp .err.stale { opacity: .4; transition: opacity .2s ease; }
.tsp .link { padding: 2px 0 4px; }
.tsp.one { padding-bottom: 16px; } /* one way out (Back), no link under it: the same space below the button as above the tag */
@media (prefers-reduced-motion: reduce) { .tsheet .veil, .tsp, .tsheet.on .tsp { transition: none; } .tsp .err:not(:empty) { animation: none; } }
` + (WALLET ? `
/* your-backd.example.com/wallet (2026-12-12, "use logo and icons where you can"): Backd's full logo on top, the USDC mark
   beside the balance, the Solana mark on the network, Phantom and Solflare's own icons, a copy icon, Coinbase's wordmark
   and Sign out on one quiet line at the foot. The card wears the popup's soft static glow. */
:host { max-width: 400px; margin: 0 auto; padding: 36px 16px 28px; background: transparent; }
.brand { display: flex; justify-content: center; width: max-content; margin: 0 auto 28px; color: var(--bk-text); text-decoration: none; border-radius: 6px; }
.brand:focus-visible { outline: 2px solid var(--bk-muted); outline-offset: 6px; }
.brand .wordmark { height: 26px; width: auto; display: block; }
.shell { position: relative; isolation: isolate; }
.shell::before { content: ""; position: absolute; inset: 6px; z-index: -1; border-radius: 18px; filter: blur(14px); opacity: .55;
  background: linear-gradient(120deg, hsl(0 100% 63%), hsl(270 100% 63%), hsl(210 100% 63%), hsl(195 100% 63%), hsl(90 100% 63%)); }
.card { max-height: none; padding: 24px 20px 14px; }
.wbal { display: flex; align-items: center; justify-content: center; gap: 12px; padding: 4px 0 2px; }
.wbal .usdc { width: 36px; height: 36px; flex: none; }
.wbal .price { padding: 0; }
.wbal .price b { font-size: 40px; }
.addrbox { gap: 10px; padding: 12px 12px 12px 14px; }
.addrbox .addr2 { font-size: 12.5px; }
.net { display: inline-flex; align-items: center; gap: 6px; color: var(--bk-text); font-weight: 500; white-space: nowrap; }
.net .sol { width: 13px; height: 13px; flex: none; }
.arow { display: flex; align-items: center; gap: 10px; }
.arow code.full { flex: 1; min-width: 0; }
.icbtn { flex: none; display: grid; place-items: center; width: 36px; height: 36px; border-radius: 10px; border: 1px solid var(--bk-border);
  background: var(--bk-card); color: var(--bk-text); cursor: pointer; padding: 0; transition: border-color .15s ease, color .15s ease; }
.icbtn:hover { border-color: var(--bk-muted); }
.icbtn:active { transform: translateY(1px); }
.icbtn:focus-visible { outline: 2px solid var(--bk-muted); outline-offset: 2px; }
.icbtn svg { width: 16px; height: 16px; }
.icbtn.done { color: #4ADE80; }
.apps { display: flex; align-items: center; justify-content: center; flex-wrap: wrap; gap: 6px 14px; margin: 0; font-size: 12.5px; color: var(--bk-muted); }
.apps span.app { display: inline-flex; align-items: center; gap: 6px; color: var(--bk-text); font-weight: 500; }
.apps img { width: 18px; height: 18px; border-radius: 5px; display: block; }
.wfoot { align-self: stretch; display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-top: 4px; padding-top: 12px; border-top: 1px solid var(--bk-border); }
.wfoot .sec { margin: 0; }
.wfoot .out { display: inline-flex; align-items: center; gap: 6px; padding: 6px 2px; border: none; background: transparent; color: var(--bk-muted);
  font: inherit; font-size: 13px; font-weight: 500; cursor: pointer; border-radius: 6px; transition: color .15s ease; }
.wfoot .out:hover { color: var(--bk-text); }
.wfoot .out:focus-visible { outline: 2px solid var(--bk-muted); outline-offset: 2px; }
.wfoot .out svg { width: 15px; height: 15px; }
@media (prefers-reduced-motion: reduce) { .icbtn, .wfoot .out { transition: none; } }
` : "");
const view = document.createElement("div");
root.append(style, view);
// the demo's test payment sheet (see openSheet), over the screen
const sheet = document.createElement("div");
sheet.className = "tsheet"; sheet.hidden = true;
root.append(sheet);
let sheetBusy = false, sheetTimer = null;
// The keyboard keeper (2026-12-10: the step from the phone number to its code "could be smoother"). On iPhone a
// field that is disabled or redrawn while it has focus drops the keyboard, and a new field can't bring it back without a
// tap. So while a field is redrawn or busy (texting the code, checking it), focus moves straight to this invisible field
// laid over it, and from there straight to the next field: the keyboard stays up the whole way. Nothing typed into it is used.
const keeper = document.createElement("input");
keeper.className = "kkeep"; keeper.tabIndex = -1; keeper.autocomplete = "off"; keeper.setAttribute("aria-label", "Please wait");
root.append(keeper);
keeper.addEventListener("input", () => { keeper.value = ""; });
const holdKeys = (el) => {
  const r = el.getBoundingClientRect();
  Object.assign(keeper.style, { top: `${r.top}px`, left: `${r.left}px`, width: `${r.width}px`, height: `${r.height}px` });
  keeper.setAttribute("inputmode", el.getAttribute("inputmode") || "text");
  keeper.dataset.for = el.id || "";
  keeper.focus({ preventScroll: true });
};
// The popup sizes the frame to fit; the X in the popup's corner sits over the top right.
// "ready" once the first real screen (not the loading look) is drawn: until then the popup keeps its own loading look.
let shown = false;
let heightHeld = 0;
const sayHeight = () => { if (performance.now() < heightHeld) return; tell({ h: Math.ceil(view.getBoundingClientRect().height) + 4, ready: shown }); };
// A field easing into another (swapInto, closeInto) changes this screen's height over a few hundred ms. Said frame by frame,
// the popup chased it a step behind: the bottom of the card was cut off, then the card jumped (2026-12-10, the
// mobile number into its code "could be smoother"). So the final height is said once, at the start, with the ease's
// length, and the popup eases the card on the same curve, in step with the field.
// Both eases run on one clock (2026-12-11, "make sure card never jumps"): this screen's field eases are pinned to start
// at this moment of the page clock (pin), and the popup is told that moment (as a wall-clock time) and pins its own ease to it.
// Left to start by themselves, the two began a frame apart, and everything under the closing box shook 6-7px and settled back.
// The moment is set a couple of frames ahead (LEAD), holding the first look till then, because on a computer the popup can
// hear the message a frame after it was sent: a start in the past let this screen move one frame before the popup did.
const LEAD = 34;
let glideAt = null; // the moment this redraw's field eases start (page clock)
const pin = (a) => {
  try {
    const now = document.timeline?.currentTime;
    if (glideAt == null && now != null) glideAt = now + LEAD;
    if (glideAt != null) {
      const f = a.effect.getTiming().fill;
      a.effect.updateTiming({ fill: f === "forwards" || f === "both" ? "both" : "backwards" });
      a.startTime = glideAt;
    }
  } catch {}
  return a;
};
const glideHeight = (h, ms) => { heightHeld = performance.now() + ms + 60 + LEAD; setTimeout(sayHeight, ms + 80 + LEAD);
  tell({ h, ready: shown, ms, at: performance.timeOrigin + (glideAt ?? document.timeline?.currentTime ?? performance.now()) }); };
new ResizeObserver(sayHeight).observe(view);

// Every call names this popup's payment link, unless a waiting card payment is being sent with its own (S.target).
// On your-backd.example.com/wallet there is no link at all: the server then goes by the Coinbase sign-in alone.
const api = async (path, body, link = S.target) => {
  const own = link ? { appId: link.a, reference: link.r, claim: link.c } : { appId: P.a, reference: P.r, claim: P.c };
  const r = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...own, ...body }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(j.message || "Something went wrong. Try again"), { code: j.error });
  return j;
};
const set = (patch) => { Object.assign(S, patch); render(); };
const still = () => matchMedia("(prefers-reduced-motion: reduce)").matches;
// Every swirl turns in step with the page's own clock, so a swirl drawn again (a button redrawn, the handover pill) carries
// on where the last one was instead of starting its turn over (a small visible twitch).
const syncSwirls = () => { try { for (const a of view.getAnimations({ subtree: true })) if (a.animationName === "bk-swirl-fade") a.startTime = 0; } catch {} };
const price = () => `<div class="price"><b>$${esc(money(S.amount))}</b><span>USDC</span></div>`;
const tick = (text, k = "") => `<p class="done1"${k ? ` data-k="${k}"` : ""}><span class="tick">${ICON.check}</span><span>${esc(text)}</span></p>`; // (words in their own span: they fade in with the check, never show through the closing box)
const calm = () => S.sandbox && S.orderFailed ? " calm" : "";
const err = () => `<div class="err${calm()}" role="alert">${esc(S.err)}</div>`;
// Test money: Coinbase's sandbox takes orders up to $5 only, so a bigger test payment's Coinbase order is $5 (src/card.mjs sandboxOrder).
const testOrderLine = (usd = S.testOrderUsd) => usd ? `<p class="fine c tst">Test money: Coinbase's test system stops at $${esc(money(usd))}, so its order shows $${esc(money(usd))}. All $${esc(money(S.amount))} of test USDC still goes to ${esc(S.app)}.</p>` : "";
// Room held, unseen, for a line that the next screen adds in that same place (2026-12-11, "make sure card never
// jumps"): the card takes its final height once, instead of shrinking and then growing back when the line arrives.
const room = (html) => html ? html.replace(/^<p class="/, '<p aria-hidden="true" inert class="room ').replace(/ data-act="[^"]*"/g, "") : "";
// The email code's line waits for Coinbase to send the code: until then a thin loading line holds its place (same height),
// so the card doesn't shrink and grow back the moment the code is sent; the words then fade in (render: "fresh").
const LIFE_WAIT = `<p class="fine life skw" aria-hidden="true"><i class="sl" style="width:196px"></i></p>`;
// "Not you? · Back" under the codes and under Coinbase's Apple Pay button: the same line on both screens, so nothing in it moves.
const foot = () => `<div class="cfoot1">${S.ev || S.pv ? `<button type="button" class="link" data-act="not-you">Not you?</button><span class="dot" aria-hidden="true">·</span>` : ""}<button type="button" class="link" data-act="back">Back</button></div>`;
const back = `<div class="cfoot1"><button type="button" class="link" data-act="back">Back</button></div>`;
// your-backd.example.com/wallet: the way out of the signed-in wallet screen (Coinbase sign-out, back to the email step)
const OUT_IC = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 4h3a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-3"/><path d="M10 17l-5-5 5-5"/><path d="M5 12h11"/></svg>`;
const COPY_IC = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="8.5" y="8.5" width="12" height="12" rx="2.5"/><path d="M15.5 8.5V6a2.5 2.5 0 0 0-2.5-2.5H6A2.5 2.5 0 0 0 3.5 6v7A2.5 2.5 0 0 0 6 15.5h2.5"/></svg>`;
// your-backd.example.com/wallet: Backd's full logo (back to the home page) over the glowing card
const WALLET_WRAP = (inner) => `<a class="brand" href="/" aria-label="Backd home">${BACKD_LOGO}</a><div class="shell"><div class="card">${inner}</div></div>`;
// your-backd.example.com/wallet's foot: Secured by Coinbase on the left, Sign out (Coinbase sign-out, back to the email step) on the right
const WFOOT = `<div class="wfoot">${SECURED}<button type="button" class="out" data-act="other-email">${OUT_IC}Sign out</button></div>`;
const PHANTOM_SOLFLARE = `<span class="app"><img src="/widget/wallet-phantom.svg" alt="" width="18" height="18">Phantom</span><span class="app"><img src="/widget/wallet-solflare.svg" alt="" width="18" height="18">Solflare</span>`;

// After a wrong code, that field is emptied so the next try starts clean.
const clearField = () => { if (!S.clear) return; const i = view.querySelector(`input[name="${S.clear}"]`); if (i) i.value = ""; S.clear = null; };
const WALLET_IC = `<svg class="wic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M19 7V5.5A1.5 1.5 0 0 0 17.5 4H5a2 2 0 0 0 0 4h14a1.5 1.5 0 0 1 1.5 1.5v8A2.5 2.5 0 0 1 18 20H5.5A2.5 2.5 0 0 1 3 17.5V6"/><path d="M16.5 14h.01"/></svg>`;
const LOCK = `<svg viewBox="0 0 11 11" aria-hidden="true"><path d="M2.98877 4.49512V3.49512C2.98877 1.83826 4.33192 0.495117 5.98877 0.495117C7.64562 0.495117 8.98877 1.83826 8.98877 3.49512V4.49512H10.9888V10.4951H0.98877V4.49512H2.98877ZM7.78877 3.49512C7.78877 2.501 6.98288 1.69512 5.98877 1.69512C4.99466 1.69512 4.18877 2.501 4.18877 3.49512V4.49512H7.78877V3.49512Z" fill="currentColor"/></svg>`;
const SHIELD = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3l7.5 3v5.5c0 4.5-3.2 8.3-7.5 9.5-4.3-1.2-7.5-5-7.5-9.5V6z"/><path d="M12 8.5v4M12 15.8h.01"/></svg>`;
const shortAddr = (a) => a ? `${String(a).slice(0, 4)}…${String(a).slice(-4)}` : "";
const dayOf = (t) => { try { return new Date(t).toLocaleDateString("en-US", { month: "short", day: "numeric" }); } catch { return ""; } };
// What waits in the wallet: the card payment Backd kept a record of (sent to the app it was for), else, in this
// app's popup, USDC enough for this payment (sent to this app).
const heldInfo = () => {
  const w = S.wait || {}, rec = w.record;
  if (rec) return { amount: rec.amount, app: rec.appName, when: rec.paidAt, send: true };
  return { amount: WALLET ? w.held : S.amount, app: S.app, send: !WALLET && w.held >= Number(S.amount) };
};
const codeField = (label) => `<div class="fld"><label for="ccode">${label}</label>
      <input class="solo code" id="ccode" name="ecode" inputmode="numeric" autocomplete="one-time-code" maxlength="6" placeholder="000000" ${S.busy || !S.flowId ? "disabled" : ""}>
      ${S.flowId ? `<p class="fine life">Code works for 10 minutes · <button type="button" class="link" data-act="new-email-code">Send a new code</button></p>` : LIFE_WAIT}</div>`;
// The take screen is drawn once and then only switched (Coinbase's frame inside it must not be redrawn).
const takeHTML = () => `<div class="step center take"><span class="sr" role="heading" aria-level="2">Take your wallet with you</span>
      <div class="head"><h2>Take your wallet with you</h2><p>Add it to Phantom or Solflare.${Number(heldInfo().amount) > 0 ? ` Your <b style="color:var(--bk-text);font-weight:600">$${esc(money(heldInfo().amount))} USDC</b> comes with it.` : ""}</p></div>
      <div class="keybox">
        <div class="addr2"><span>Your wallet</span><code>${esc(shortAddr(S.addr))}</code></div>
        <div class="cbf"><div class="wait" role="status">${ICON.spin} Asking Coinbase</div></div>
        <p class="cbnote">${LOCK}Shown by Coinbase. Backd never sees your key.</p>
      </div>
      <div class="err" role="alert"></div>
      <p class="warn">${SHIELD}<span><b>Anyone with this key can spend your USDC.</b> Paste it only into your own wallet app. Backd and Coinbase will never ask for it.</span></p>
      <div class="next" hidden>
        <p class="how">Now open your wallet app: <b>Add wallet › Import private key</b>, then paste.</p>
        <div class="wallets" role="group" aria-label="Open a wallet app">
          <a class="wal" href="https://phantom.com/download" target="_blank" rel="noopener"><img src="/widget/wallet-phantom.svg" alt="" width="28" height="28">Phantom</a>
          <a class="wal" href="https://solflare.com/download" target="_blank" rel="noopener"><img src="/widget/wallet-solflare.svg" alt="" width="28" height="28">Solflare</a></div>
        <button type="button" class="bk-btn" data-act="kept">I've Added It</button>
      </div>
      <div class="cfoot1"><button type="button" class="link" data-act="take-back">Back</button></div></div>`;
const syncTake = () => {
  if (S.phase !== "take") return;
  const q = (sel) => view.querySelector(sel);
  q(".next").hidden = !S.copied; q(".warn").hidden = S.copied;
  q(".err").textContent = S.err || "";
  mountExport();
};
// Busy = a paid card payment's USDC is still on its way to the supporter's wallet: the popup's X then asks once, and
// leaving the page asks too. Once it has landed nothing is asked: sending it on is the supporter's own choice.
const isBusy = () => S.phase === "apple" && S.paid;
let wasBusy = false;
const tellBusy = () => { const b = isBusy(); if (b !== wasBusy) { wasBusy = b; tell({ busy: b, remind: S.remind }); } };
addEventListener("beforeunload", (e) => { if (isBusy()) { e.preventDefault(); e.returnValue = ""; } });
// One job per loader (2026-12-09, "professional look"): the short wait while Coinbase loads gets the
// popup's small arc spinner; the payment itself (Apple Pay, Coinbase delivering, Send, confirming) shares one liquid
// wave loader that stays in place: the glass rises a fixed step as the payment really moves on, and the
// line under it morphs. A tester 2026-12-09: never the words "Apple Pay" on screen, Apple's mark instead. Apple's
// rules allow the mark to show Apple Pay as the chosen way to pay (before and after Face ID), never in a sentence.
// Coinbase keeps its "Secured by" line.
const TRUST_MARK = `${APPLE_PAY_SVG}<span class="dot" aria-hidden="true">·</span>${SECURED}`;
// After Face ID the mark shows Apple Pay as the way this was paid. A test payment on the demo (or a rehearsal) never went
// through Apple Pay, so it shows only Secured by Coinbase (the supporter's wallet is still Coinbase's).
const TRUST_PAID_CARD = TRUST_MARK;
let TRUST_PAID = TRUST_MARK; // refreshed by waiting() on every draw
// One smooth fill (2026-12-09): the glass is born empty and rises without jumps. Each stage gives the
// level the payment has really reached and a cap the liquid may creep toward while that stage waits (always below
// the next stage's level, so the glass never claims a step early). It is full, with the check, only once the
// popup has confirmed the payment (phase "confirmed", told by the popup after Backd says paid).
// A tester 2026-12-10: it must "truly start very low and go all the way to full". On Backd's own pages the glass is
// born at "Coinbase is adding your USDC" (Apple Pay was in the popup), where it used to rise straight to a third, so
// every first level is now a sliver at the bottom and the liquid climbs from there, slowly, the whole way up.
function waiting() {
  const app = esc(S.app);
  TRUST_PAID = REHEARSAL || S.rhNow ? SECURED : TRUST_PAID_CARD;
  if (S.phase === "apple" && !S.paid) return { k: "apple", level: .04, cap: .16, creep: 25, text: "Waiting for your payment", trust: TRUST_MARK, foot: true,
    sub: S.link ? `<button type="button" class="link" data-act="reopen">Open the payment again</button>` : "" };
  // paid: the USDC is on its way to the supporter's OWN wallet; this funding flow ends there (nothing is sent on by itself)
  if (S.phase === "apple") return { k: "paid", level: .08, cap: .5, creep: 14, text: REHEARSAL || S.rhNow ? "Test wallet is adding your USDC" : "Coinbase is adding your USDC", sub: REHEARSAL ? "Rehearsal: the card step is skipped. It goes to your own wallet." : S.rhNow ? "Test payment. It goes to your own wallet." : "Payment done. It goes to your own wallet.", trust: TRUST_PAID, foot: true };
  if (S.phase === "sending") { const to = S.target?.app || S.app, amt = S.target?.amount ?? S.amount;
    return { k: "sending", level: .56, cap: .84, creep: 5, text: `Sending $${money(amt)} to ${to}`, sub: "From your wallet. Keep this open a few seconds.", trust: SECURED }; }
  // Funding done: the USDC is in the supporter's own wallet. Paying the app is a separate step, their own tap.
  if (S.phase === "ready") { const sending = S.busy;
    return sending ? { k: "sending", level: .56, cap: .84, creep: 5, text: `Sending $${money(S.amount)} to ${S.app}`, sub: "From your wallet. Keep this open a few seconds.", trust: SECURED }
    : { k: "ready", level: .5, text: "Added to your wallet", sub: `$${money(S.amount)} USDC is yours. Send it when you're ready.`, trust: SECURED,
    act: `<button type="button" class="bk-btn" data-act="send">Send to ${app}</button><p class="fine c">From your wallet · No network fee</p>` }; }
  if (S.phase === "sent") return { k: "sent", level: .87, cap: .95, creep: 4, text: "Confirming payment", trust: TRUST_PAID, onShow: "sent" };
  if (S.phase === "confirmed") return { k: "done", level: 1, done: true, text: `Sent to ${S.target?.app || S.app}`, trust: TRUST_PAID };
  return null;
}
const part = (sel, html) => { const el = view.querySelector(sel); if (el && el.dataset.h !== html) { el.dataset.h = html; el.innerHTML = html; } };
// The line under the wave's words (2026-12-11, "nothing comes in unsmooth"): the old line fades out where it is
// while the new one fades in over it, instead of vanishing in one frame. Its box keeps room for two lines, so nothing moves.
const subLine = (html) => {
  const el = view.querySelector(".sub");
  if (!el || el.dataset.h === html) return;
  el.dataset.h = html;
  for (const o of [...el.children]) {
    if (o.classList.contains("going")) continue;
    if (still()) { o.remove(); continue; }
    o.style.width = `${o.getBoundingClientRect().width}px`; // keeps its own line breaks while it fades (the box may narrow to the new line)
    o.classList.add("going"); o.setAttribute("aria-hidden", "true"); o.inert = true;
    o.animate([{ opacity: getComputedStyle(o).opacity }, { opacity: 0 }], { duration: 220, easing: "ease", fill: "forwards" }).finished.catch(() => {}).then(() => o.remove());
  }
  const fading = el.children.length > 0;
  if (html) el.insertAdjacentHTML("beforeend", html);
  if (html && fading) el.lastElementChild.style.animationDelay = ".12s"; // comes in as the old line goes
};
// Pacing (2026-12-09: quick steps made the popup "flash through the flow"). Every loader stage stays on
// screen at least STAGE_MS and is shown in order, even when the payment moves on faster; a form, error or
// done screen follows as soon as the stage before it has had its time. Only what is shown waits: the payment,
// the polling and the sending all run at their own pace.
const STAGE_MS = 1200, SPIN_MS = 700;
// The full glass is seen plain and full this long, then the popup's thank-you takes it over in place (FULL_HOLD_MS):
// its circle is drawn exactly over this glass, the same circle, and the check draws in there (2026-12-10: "it
// looks like the circle fills up and then a checkmark appears in it").
const FULL_HOLD_MS = 420;
let cur = null, pending = [], paceTimer = null;
const keyOf = (w) => (w ? `w${w.k}` : `v${S.phase}`);
function render() {
  tellBusy();
  if (S.phase !== "cbpay" && S.phase !== "verify" && !sheetBusy) closeSheet(); // the screen under the test sheet moved on by itself: it slides away
  const w = waiting(), key = keyOf(w), e = S.err ? err() : ""; // each stage keeps its own error line, so a held stage never shows the next one's
  const last = pending.length ? pending[pending.length - 1] : cur;
  if (!last || last.key !== key) {
    if (!w) pending = pending.filter((x) => x.w); // only the newest screen that isn't a loader stage is kept
    pending.push({ key, w, e });
  } else { last.w = w; last.e = e; } // same stage: keep its latest look (an error, a busy button)
  pump();
}
function pump() {
  clearTimeout(paceTimer);
  while (pending.length) {
    const left = cur ? cur.at + (cur.w ? STAGE_MS : cur.key === "vload" && WALLET ? SPIN_MS : 0) - Date.now() : 0; // in the popup, the popup's own loading look has the minimum time (CARD_SKEL_MS)
    if (left > 0) { paceTimer = setTimeout(pump, left); break; }
    const next = pending.shift();
    if (!next.w && waiting()) continue; // that screen was already left again: skip to what follows
    cur = { ...next, at: Date.now() };
    if (cur.w?.onShow === "sent") tell({ status: "sent" });
  }
  if (cur) draw(cur.w, cur.e);
  if (cur && !shown && cur.key !== "vload") { shown = true; sayHeight(); }
}
// The button under the codes (2026-12-09): a loading state with the small swirl while the codes are
// being typed and checked (never a greyed-out Pay by Card), then Pay by Card once both are confirmed.
function payButton(ok) {
  // On Backd's own pages nothing more is tapped here: once both codes are in, the payment is made ready by itself
  // and Coinbase's Apple Pay button takes this button's place (2026-12-09, "drop the extra tap").
  // It is the handover pill (see .bk-btn.tall): from here until Coinbase's button has drawn itself, the same solid pill.
  if (ok && autoHere() && !S.autoFailed) return `<button type="button" class="bk-btn busy codes tall grow" data-act="pay" disabled aria-label="Getting your payment ready">${ICON.spin}<span class="roll"><span>Getting Your Payment Ready</span></span></button>`;
  if (ok) return `<button type="button" class="bk-btn live" data-act="pay" ${S.busy ? "disabled" : ""}>${S.busy ? ICON.spin : CARD_ICON}Pay by Card</button>`;
  const say = !S.busy ? "Waiting for Your Codes" : S.ev && !S.smsId ? "Texting a Code" : "Checking Code";
  return `<button type="button" class="bk-btn busy codes" data-act="pay" disabled aria-label="Pay by Card, after your codes">${ICON.spin}<span class="roll"><span>${say}</span></span></button>`;
}
// The same screen with Coinbase's Apple Pay button in our button's place. Drawn once; after that only its error line
// and the button's arrival change (Coinbase's frame inside it must never be redrawn).
const cbHTML = () => { const t = S.terms || {};
  return `<div class="step center"><span class="sr" role="heading" aria-level="2">Pay by Card</span>${price()}${tick(maskEmail(S.email), "mail")}${tick(last4(S.phone), "phone")}<div class="err" role="alert"></div>
      <div class="cardopt"><div class="slot"><div class="ph bk-btn busy codes tall" role="status">${ICON.spin}<span>Getting Your Payment Ready</span></div></div>${SECURED}</div>${S.testOrderUsd ? testOrderLine().replace('class="fine c tst"', 'class="fine c tst cbpay-new"') : ""}
      <p class="fine terms">Your USDC goes to your own wallet. Then you send it to ${esc(S.app)}. By paying you agree to Coinbase's <a href="${esc(t.guest)}" target="_blank" rel="noopener">Guest Checkout Terms</a>, <a href="${esc(t.user)}" target="_blank" rel="noopener">User Agreement</a> and <a href="${esc(t.privacy)}" target="_blank" rel="noopener">Privacy Policy</a>.</p>
      ${TESTLINK ? RHGO.replace('class="fine c rhgo"', 'class="fine c rhgo cbpay-new"') : ""}
      ${foot()}</div>`; };
const RHGO = `<p class="fine c rhgo">Card step not working yet? <button type="button" class="link" data-act="rehearse">Continue on test money</button></p>`;
let cbFrame = null, cbSite = "", cbReveal = () => {};
function syncCb() {
  if (S.phase !== "cbpay") { cbFrame = null; return; }
  const e = view.querySelector(".err"); if (e && e.textContent !== (S.err || "")) e.textContent = S.err || "";
  const slot = view.querySelector(".slot");
  if (!slot || (cbFrame && slot.contains(cbFrame))) return;
  const link = coinbaseLink(S.link);
  if (!link) { S.err = "Coinbase didn't return a payment button. Nothing was charged. Go back and try again."; e && (e.textContent = S.err); return; }
  // Coinbase's rules for its payment link: these exact frame settings, and the supporter taps the button themselves.
  const f = document.createElement("iframe");
  f.className = "cbframe"; f.title = "Apple Pay, by Coinbase";
  f.setAttribute("sandbox", "allow-scripts allow-same-origin"); f.setAttribute("referrerpolicy", "no-referrer"); f.setAttribute("allow", "payment");
  f.src = link.href;
  cbFrame = f; cbSite = "";
  slot.append(f);
  // The button fades in over the swirl only once Coinbase says it is drawn and ready (onramp_api.load_success), and the
  // swirl has had a moment (never a flicker). A tester 2026-12-10: the button "goes dark for a second before going back to
  // white": shown as soon as Coinbase's page loaded, it showed Coinbase's own first paint, which then redrew. Coinbase's
  // button itself is never touched; ours simply stays in front until Coinbase's is finished. If Coinbase never says so,
  // it shows anyway 3 s after its page loaded (or 10 s after it was asked for). Coinbase's button itself shows Apple Pay;
  // the line under it is just Secured by Coinbase, as it was all through the codes (the mark comes only with the button).
  const at = Date.now(); let on = false;
  const reveal = () => { if (on || cbFrame !== f) return; on = true; setTimeout(() => { if (cbFrame !== f) return; slot.classList.add("on"); slot.querySelector(".ph")?.setAttribute("aria-hidden", "true"); },
    Math.max(0, at + 600 - Date.now())); };
  cbReveal = reveal;
  f.addEventListener("load", () => setTimeout(reveal, 3000)); setTimeout(reveal, 10000);
}
// Coinbase's frame reports what happened (Headless Onramp "post message events").
window.addEventListener("message", (e) => {
  if (!cbFrame || e.source !== cbFrame.contentWindow) return;
  const link = coinbaseLink(S.link);
  if (!link || e.origin !== link.origin) return;
  let d = e.data; if (typeof d === "string") { try { d = JSON.parse(d); } catch { return; } }
  const name = String(d?.eventName ?? ""), code = String(d?.data?.errorCode ?? d?.errorCode ?? "");
  if (name === "onramp_api.load_success") return cbReveal(); // Coinbase's button is drawn and ready: it may show now
  if (name === "onramp_api.load_error") { cbReveal(); return set({ err: "Coinbase's payment button didn't load. Nothing was charged. Go back and try again." + codeNote(code) }); }
  if (name === "onramp_api.commit_success" || name === "onramp_api.polling_success") { markPaid(); set({ paid: true, phase: "apple", err: "" }); poll(0); }
  // The demo's test link (2026-12-10, "a fake Apple Pay sandbox for this demo"): the card step can't finish on
  // your-backd.example.com until Coinbase's onboarding, so when Coinbase's button reports that it closed or failed, Backd's own test
  // payment sheet rises in place of the red message. Coinbase's button itself is untouched: it still does exactly what
  // Coinbase made it do, and Apple's sheet opens only from it.
  else if (TESTLINK && (name === "onramp_api.validate_merchant_error" || name === "onramp_api.cancel" || name === "onramp_api.commit_error")) {
    if (name === "onramp_api.validate_merchant_error") cbSite = code || "MERCHANT_VALIDATION";
    else if (name === "onramp_api.cancel" && cbSite) { cbSite = ""; return; }
    openSheet();
  }
  else if (name === "onramp_api.validate_merchant_error") { cbSite = code || "MERCHANT_VALIDATION"; set({ err: "This site isn't confirmed for card payments yet. Nothing was charged." + codeNote(cbSite) }); }
  else if (name === "onramp_api.cancel") { if (cbSite) { cbSite = ""; return; } set({ err: "The payment didn't finish. Nothing was charged. Tap the button to try again." }); }
  else if (/_error$/.test(name)) set({ err: "Coinbase couldn't take that card. Nothing was charged. Try another card." + codeNote(code) });
});
// A code box that has just been confirmed closes smoothly into its check line: the box (with the code still in
// it) fades and blurs out while the line's height eases from the box's height down to its own, then the line fades in.
function closeInto(t, was) {
  const h = t.offsetHeight, g = was.node, m = getComputedStyle(t);
  g.classList.add("ghost"); g.setAttribute("aria-hidden", "true"); g.removeAttribute("data-k");
  g.querySelectorAll("[id]").forEach((x) => x.removeAttribute("id"));
  g.querySelectorAll("input, button").forEach((x) => { x.disabled = true; x.tabIndex = -1; });
  const kids = [...t.children];
  t.classList.add("closing"); t.append(g);
  const ease = "cubic-bezier(.3,.7,.2,1)";
  // the line starts exactly as the box was (its height, and none of the line's own -2px margins), so nothing under it moves
  // until the ease begins (2026-12-11, "make sure card never jumps": the margins alone snapped the screen 4px)
  pin(t.animate([{ height: `${was.hb ?? was.h}px`, marginTop: "0px", marginBottom: "0px" }, { height: `${h}px`, marginTop: m.marginTop, marginBottom: m.marginBottom }], { duration: 460, easing: ease }));
  pin(g.animate([{ opacity: 1, filter: "blur(0)", transform: "scale(1)" }, { opacity: 0, filter: "blur(4px)", transform: "scale(.97)" }], { duration: 300, easing: "ease", fill: "forwards" }));
  for (const k of kids) pin(k.animate([{ opacity: 0, transform: "translateY(4px)" }, { opacity: 1, transform: "none" }], { duration: 300, delay: 220, easing: ease, fill: "backwards" }));
  setTimeout(() => { g.remove(); t.classList.remove("closing"); }, 480);
}
// A field that turns into another in the same place: the mobile number into "Code texted to ...", and back (Another number).
// A tester 2026-12-10, a third time: the step "is not smooth". Both fields now have the same height, with the box in the
// same place, so nothing on the screen moves and the popup keeps its size. The box itself stays solid the whole time; only
// its words change: the old label, number and line fade out exactly where they are while the new ones fade in. (Before, the
// old field lifted and blurred away while a taller one rose in and the popup grew 47px upward, all at once.)
// Returns how long the field's height eases (0 when, as it should be, the two fields are the same height).
// A line that opens from nothing where it stands, over ms (its gap in the column included), so what is under it glides down.
function growIn(el, ms) {
  const h = el.offsetHeight, gap = parseFloat(getComputedStyle(el.parentElement).rowGap) || 0, mt = parseFloat(getComputedStyle(el).marginTop) || 0;
  pin(el.animate([{ height: "0px", marginTop: `${-gap}px` }, { height: `${h}px`, marginTop: `${mt}px` }], { duration: ms, easing: "cubic-bezier(.3,.7,.2,1)" }));
}
function swapInto(t, was) {
  const h = t.offsetHeight, g = was.node, box = t.querySelector("input");
  g.classList.add("ghost", "words"); g.setAttribute("aria-hidden", "true"); g.removeAttribute("data-k");
  g.querySelectorAll("[id]").forEach((x) => x.removeAttribute("id"));
  g.querySelectorAll("[for]").forEach((x) => x.removeAttribute("for"));
  g.querySelectorAll("input, button").forEach((x) => { x.disabled = true; x.tabIndex = -1; });
  const kids = [...t.children].filter((k) => k !== box);
  t.classList.add("swapping"); t.append(g);
  const ease = "cubic-bezier(.3,.7,.2,1)";
  const grow = was.h !== h ? pin(t.animate([{ height: `${was.h}px` }, { height: `${h}px` }], { duration: 420, easing: ease })) : null;
  const fade = g.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 200, easing: "ease", fill: "forwards" });
  kids.forEach((k) => k.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 260, delay: 70, easing: "ease-out", fill: "backwards" }));
  // the new box's hint (000000) comes in with them, under the fading number
  box?.classList.add("ph-in");
  Promise.all([grow?.finished, fade.finished]).catch(() => {}).then(() => { g.remove(); t.classList.remove("swapping"); });
  return grow ? 420 : 0;
}
function draw(w, e = "") {
  const act = root.activeElement, focused = act === keeper ? keeper.dataset.for : act?.id;
  if (w) {
    if (act === keeper) keeper.blur();
    cbFrame = null; // Coinbase's button (if it was on screen) is replaced by the loader
    if (S.phase !== "take") dropExport();
    // Under the demo's test sheet the wave screen is drawn first, at its own size, so the sheet slides away from a finished
    // screen (never a blank or half-drawn card); the glass waits there, empty, until the sheet has started to leave.
    const covered = sheet.classList.contains("on");
    if (!view.querySelector(".wl")) {
      const step = `<div class="step center"><span class="sr" role="heading" aria-level="2">Pay by Card</span><div class="pslot"></div>${waveHTML()}<p class="sub"></p><div class="wslot"></div><div class="wact"></div><div class="trust"></div><div class="fslot"></div></div>`;
      view.innerHTML = WALLET ? WALLET_WRAP(step) : step;
      if (!covered) view.querySelector(".step").classList.add("fade");
      view.dataset.html = "";
    }
    part(".pslot", S.amount ? price() : "");
    // A new glass is born empty and fills smoothly by script (src/widget/wave-loader.mjs). Once a finished payment has
    // filled it, the full glass stays in view a moment (FULL_HOLD_MS), then the popup's thank-you takes it over: the popup
    // is told where the glass is on this screen, draws its own identical circle exactly there, and the check draws in on it
    // while the words around it change (2026-12-10: one circle that fills up, then a checkmark appears in it).
    // The glass itself never draws the check (check: false), so the check appears once, on the thank-you.
    const glassAt = () => { const r = view.querySelector(".wl svg")?.getBoundingClientRect();
      return r && r.width > 0 ? { top: +r.top.toFixed(2), left: +r.left.toFixed(2), size: +r.width.toFixed(2) } : null; };
    setWave(view.querySelector(".wl"), covered ? { ...w, level: 0, cap: 0, done: false }
      : { ...w, check: !w.done, onFull: w.done ? () => setTimeout(() => tell({ status: "filled", glass: glassAt() }), FULL_HOLD_MS) : undefined });
    subLine(w.sub ? `<span>${w.sub}</span>` : ""); part(".wslot", e); part(".wact", w.act || ""); part(".trust", w.trust); part(".fslot", back);
    view.querySelector(".fslot").classList.toggle("off", !w.foot);
    return;
  }
  let html = "";
  if (S.phase === "load") html = WALLET ? `<div class="step center"><div class="wait" role="status">${ICON.spin} Setting up Pay by Card</div></div>` : cardSkeleton(null);
  else if (S.phase === "fail") html = `<div class="step center">${S.amount ? price() : ""}<p>${esc(S.err)}</p>${WALLET ? "" : back}</div>`;
  else if (S.phase === "cbpay") html = cbHTML();
  else if (S.phase === "verify") {
    const ok = S.ev && S.pv;
    const life = (act) => `<p class="fine life">Code works for 10 minutes · <button type="button" class="link" data-act="${act}">Send a new code</button></p>`;
    const mail = S.ev ? tick(maskEmail(S.email), "mail") : `<div class="fld" data-k="mail"><label for="ccode">Code sent to <b>${esc(S.email)}</b></label>
      <input class="solo code" id="ccode" name="ecode" inputmode="numeric" autocomplete="one-time-code" maxlength="6" placeholder="000000" ${S.busy || !S.flowId ? "disabled" : ""}>${S.flowId ? life("new-email-code") : LIFE_WAIT}</div>`;
    const phone = S.pv ? tick(last4(S.phone), "phone") : !S.smsId
      ? `<div class="fld" data-k="phone"><label for="cphone">US mobile, first time only</label>
        <input class="solo mob" id="cphone" name="phone" type="tel" inputmode="tel" autocomplete="tel-national" placeholder="${S.ev ? "(555) 000-0000" : "After the email code"}" ${S.busy || !S.ev ? "disabled" : ""}>
        <p class="fine life">Coinbase will text you a code</p></div>`
      : `<div class="fld" data-k="phone"><label for="pcode">Code texted to <b>${esc(showPhone(S.smsTo))}</b></label>
        <input class="solo code" id="pcode" name="pcode" inputmode="numeric" autocomplete="one-time-code" maxlength="6" placeholder="000000" ${S.busy ? "disabled" : ""}>
        <p class="fine life"><button type="button" class="link" data-act="new-sms-code">Send a new code</button> · <button type="button" class="link" data-act="other-phone">Another number</button></p></div>`;
    const t = S.terms || {};
    // Both codes in, Coinbase's Apple Pay button on its way (the handover pill): the lines that button's screen adds under it
    // (test money only) already have their room here, so the card closes the code box once and then holds still.
    const pill = ok && autoHere() && !S.autoFailed;
    html = `<div class="step center"><span class="sr" role="heading" aria-level="2">Pay by Card</span>${price()}${mail}${phone}${err()}
      ${REHEARSAL || S.rhNow ? REHEARSAL_LINE : ""}<div class="cardopt">${payButton(ok)}${ok && !pill ? SECURED_AP : SECURED}</div>${pill ? room(testOrderLine(Number(S.amount) > S.testMax ? S.testMax : 0)) : ""}
      ${TESTLINK && ok && S.orderFailed && S.err && !S.rhNow ? RHGO : ""}
      <p class="fine terms">Your USDC goes to your own wallet. Then you send it to ${esc(S.app)}. By continuing you agree to Coinbase's <a href="${esc(t.guest)}" target="_blank" rel="noopener">Guest Checkout Terms</a>, <a href="${esc(t.user)}" target="_blank" rel="noopener">User Agreement</a> and <a href="${esc(t.privacy)}" target="_blank" rel="noopener">Privacy Policy</a>.</p>
      ${pill && TESTLINK ? room(RHGO) : ""}
      ${foot()}</div>`;
  }
  else if (S.phase === "waiting") {
    const w = heldInfo(), some = Number(w.amount) > 0;
    // your-backd.example.com/wallet shows the whole address (tap selects it all): the wallet's details, not only what waits in it
    // (Copy writes only this public address; the key itself is only ever in Coinbase's own frame.)
    const addr = WALLET && S.addr ? `<div class="keybox addrbox"><div class="addr2"><span>Wallet address</span><span class="net">${SOLANA}Solana${S.sandbox ? " devnet" : ""}</span></div>
      <div class="arow"><code class="full">${esc(S.addr)}</code><button type="button" class="icbtn${S.addrCopied ? " done" : ""}" data-act="copy-addr" aria-label="${S.addrCopied ? "Address copied" : "Copy address"}">${S.addrCopied ? ICON.check : COPY_IC}</button></div></div>` : "";
    const bal = `<div class="price"><b>$${esc(money(w.amount))}</b><span>USDC</span></div>`;
    html = `<div class="step center"><span class="sr" role="heading" aria-level="2">${WALLET ? "Your card wallet" : "Your USDC is waiting"}</span>${WALLET ? `<div class="wbal">${USDC}${bal}</div>` : bal}
      <p class="held">${w.when ? `is still in your wallet from your card payment to ${esc(w.app)} on ${esc(dayOf(w.when))}. It's yours.` : some ? `is in your wallet from a card payment. It's yours.` : `in your card wallet right now. The wallet is yours to keep.`}</p>${addr}${err()}
      ${w.send ? `<div class="pair">
        <button type="button" class="bk-btn" data-act="send-waiting" ${S.busy ? "disabled" : ""}>${S.busy ? `${ICON.spin} Sending to ${esc(w.app)}` : `Send to ${esc(w.app)}`}</button>
        <p class="fine c under">No network fee · Supporter access for 30 days</p>
      </div>
      <div class="or">or</div>` : ""}
      <div class="pair">
        <button type="button" class="bk-btn alt" data-act="take" ${S.busy ? "disabled" : ""}>${WALLET_IC}Take My Wallet With Me</button>
        ${WALLET ? `<p class="apps">${some ? "Keep it in" : "Use it in"} ${PHANTOM_SOLFLARE}</p>` : `<p class="fine c under">${some ? "Keep the USDC in Phantom or Solflare" : "Use it in Phantom or Solflare"}</p>`}
      </div>
      ${WALLET ? WFOOT : SECURED + back}</div>`;
  } else if (S.phase === "wsign") html = `<div class="step center"><div class="head"><h2>Your card wallet</h2><p>Confirm it's you to see your card wallet.</p></div>
      ${S.flowId ? codeField(`Code sent to <b>${esc(S.email)}</b>`) : `<form class="fld" data-form="wmail"><label for="wmail">The email you paid with</label>
      <input class="solo" id="wmail" name="wmail" type="email" autocomplete="email" placeholder="you@example.com" ${S.busy ? "disabled" : ""}>
      <button type="submit" class="bk-btn" ${S.busy ? "disabled" : ""}>${S.busy ? `${ICON.spin} Sending` : "Send code"}</button></form>`}${err()}
      ${S.flowId ? `<div class="cfoot1"><button type="button" class="link" data-act="other-email">Another email</button></div>` : ""}${SECURED}</div>`;
  else if (S.phase === "tcode") html = `<div class="step center"><div class="head"><h2>Confirm it's you</h2><p>Coinbase emailed a new code. It's asked every time, before your key can be shown.</p></div>
      ${codeField(`Code sent to <b>${esc(S.email)}</b>`)}${err()}${SECURED}
      <div class="cfoot1"><button type="button" class="link" data-act="take-back">Back</button></div></div>`;
  else if (S.phase === "take") html = takeHTML();
  else if (S.phase === "kept") html = `<div class="step center"><span class="ok">${ICON.check}</span><div class="head"><h2>It's in your wallet app now</h2><p>${Number(heldInfo().amount) > 0 ? `Your wallet app shows the same $${esc(money(heldInfo().amount))} USDC.${heldInfo().app ? ` Use it to support ${esc(heldInfo().app)} whenever you like.` : ""}` : "Same wallet, same address, now in your own wallet app."}</p></div>
      <button type="button" class="bk-btn" data-act="finish">Done</button>
      <p class="sigout">For safety, this device is signed out of the card wallet.</p></div>`;
  else if (S.phase === "done") html = `<div class="step center"><span class="ok">${ICON.check}</span><div class="head"><h2>Sent to ${esc(S.target?.app || S.app)}</h2><p>Thank you for your support. Supporter access is on for 30 days: in ${esc(S.target?.app || S.app)}, unlock it with your email.</p></div>
      <button type="button" class="bk-btn" data-act="finish">Done</button></div>`;
  if (WALLET && html) html = WALLET_WRAP(html);
  if (html === view.dataset.html) { clearField(); syncTake(); syncCb(); return; }
  const typed = Object.fromEntries([...view.querySelectorAll("input")].map((i) => [i.name, i.value]));
  if (S.phase !== "take") dropExport();
  // a new screen eases in, never snaps; but when Coinbase's Apple Pay button takes our button's place, only the button changes
  const ease = !!view.querySelector(".wl") || (view.dataset.phase !== S.phase && !(view.dataset.phase === "verify" && S.phase === "cbpay"));
  // code boxes on screen now, to close smoothly into their check lines if this redraw confirms them
  const was = !ease && S.phase === "verify" ? Object.fromEntries([...view.querySelectorAll(".fld[data-k]")].map((f) => {
    const node = f.cloneNode(true), i = f.querySelector("input"), c = node.querySelector("input");
    if (i && c) c.value = i.value;
    return [f.dataset.k, { h: f.offsetHeight, hb: f.getBoundingClientRect().height, node, name: i?.name }];
  })) : {};
  if (act && act !== keeper && act.tagName === "INPUT" && view.contains(act)) holdKeys(act); // the keyboard stays up through the redraw
  const hadTall = !!view.querySelector(".bk-btn.tall"); // the handover pill grows in once, not on every redraw
  const hadWait = !!view.querySelector(".skw"); // a code's line was still a loading line
  const hadRoom = !!view.querySelector(".room");
  const oldFoot = !ease && view.querySelector(".cfoot1"), footWas = oldFoot ? { html: oldFoot.innerHTML, back: oldFoot.querySelector('[data-act="back"]')?.getBoundingClientRect().left } : null;
  view.dataset.html = html; view.dataset.phase = S.phase; view.innerHTML = html;
  if (hadWait && !still()) for (const l of view.querySelectorAll(".fld .fine.life:not(.skw)")) if (l.querySelector('[data-act="new-email-code"]')) l.classList.add("fresh");
  // A tester 2026-12-11 ("nothing comes in unsmooth"): when the line under the codes changes (Back becomes "Not you? · Back"),
  // the new words fade in and Back glides to its new place instead of jumping there
  const newFoot = footWas && !still() && view.querySelector(".cfoot1");
  if (newFoot && newFoot.innerHTML !== footWas.html) {
    const b = newFoot.querySelector('[data-act="back"]'), dx = b && footWas.back != null ? footWas.back - b.getBoundingClientRect().left : 0;
    if (Math.abs(dx) > .5) b.animate([{ transform: `translateX(${dx.toFixed(1)}px)` }, { transform: "none" }], { duration: 340, easing: "cubic-bezier(.3,.7,.2,1)" });
    for (const k of newFoot.children) if (k !== b) k.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 260, delay: 140, easing: "ease-out", fill: "backwards" });
  }
  if (hadTall) view.querySelector(".bk-btn.tall.grow")?.classList.remove("grow");
  syncSwirls();
  // this screen's height once every field has eased in (the handover pill is still growing from 48px to its 56px here)
  const growing = view.querySelector(".bk-btn.tall.grow");
  const endH = Math.ceil(view.getBoundingClientRect().height + (growing ? Math.max(0, 56 - growing.offsetHeight) : 0)) + 4;
  let glide = 0;
  glideAt = null;
  if (!still()) for (const t of view.querySelectorAll(".done1[data-k]")) if (was[t.dataset.k]) { closeInto(t, was[t.dataset.k]); glide = Math.max(glide, 460); }
  if (!still()) for (const t of view.querySelectorAll(".fld[data-k]")) { const o = was[t.dataset.k]; if (o && o.name && o.name !== t.querySelector("input")?.name) glide = Math.max(glide, swapInto(t, o)); }
  // room held for the Apple Pay screen's lines opens in step with the code box closing (one smooth change, nothing pushed)
  if (glide && !hadRoom && !still()) for (const r of view.querySelectorAll(".room")) growIn(r, glide);
  if (glide) glideHeight(endH, glide);
  if (ease) view.querySelector(".step")?.classList.add("fade");
  view.querySelectorAll("input").forEach((i) => { if (typed[i.name] && i.name !== S.clear) i.value = typed[i.name]; });
  clearField();
  syncTake();
  syncCb();
  const back1 = focused && root.getElementById(focused);
  const f = (back1 && !back1.disabled && view.contains(back1) ? back1 : null) || view.querySelector("input:not([disabled])");
  if (f) f.focus({ preventScroll: true });
  else if (root.activeElement === keeper && !S.busy) keeper.blur(); // nothing left to type: the keyboard may go
  // while its code is texted or checked, the field keeps its focus ring and its words (it isn't dropped, only waiting)
  if (root.activeElement === keeper && keeper.dataset.for) root.getElementById(keeper.dataset.for)?.classList.add("kept");
}

// your-backd.example.com/wallet: Copy puts the wallet's public address on the clipboard (write only, never a read), then the icon
// shows a check for a moment.
let copyTimer = null;
async function copyAddr() {
  try { await navigator.clipboard.writeText(S.addr); } catch { return; }
  clearTimeout(copyTimer); set({ addrCopied: true });
  copyTimer = setTimeout(() => set({ addrCopied: false }), 1600);
}

// ---------- start ----------
async function start() {
  try {
    const info = await api("/v1/card/start", {});
    Object.assign(S, { amount: info.amount, email: info.email, app: info.appName || "this app", terms: info.terms, remind: !!info.reminders, projectId: info.projectId, sandbox: !!info.sandbox, testMax: Number(info.testOrderMaxUsd) || Infinity,
      inPopup: applePayHere(info.applePayHosts) });
    await initialize({ projectId: info.projectId, solana: { createOnLogin: true }, disableAnalytics: true });
    // Confirmed on this device within the last 24 hours, with this same email: no codes again. Otherwise forget it all.
    S.who = await hashOf(S.email.toLowerCase());
    if (TESTLINK) { ls.set(SEEN_KEY, null); ls.set(PHONE_KEY, null); } // a new supporter every time (signed out just below)
    const seen = ls.get(SEEN_KEY), fresh = seen?.who === S.who && Date.now() - seen.at < REMEMBER_MS;
    if (await isSignedIn()) {
      const u = await getCurrentUser();
      if (fresh && emailOf(u) === S.email.toLowerCase()) S.ev = true; else await signOut();
    }
    const saved = ls.get(PHONE_KEY);
    if (fresh && saved?.who === S.who && saved.id && saved.exp && Date.parse(saved.exp) > Date.now() + 3600e3 && Date.now() - Date.parse(saved.at) < REMEMBER_MS)
      Object.assign(S, { pv: true, phone: saved.phone, smsId: saved.id, verifiedAt: saved.at });
    else ls.set(PHONE_KEY, null);
    set({ phase: "verify" });
    if (!S.ev) await sendEmailCode();
    else if (!(await checkWaiting())) autoPay();
  } catch (e) { set({ phase: S.amount ? "verify" : "fail", err: plain(e) }); }
}
// your-backd.example.com/wallet: no payment link. Email first, then Coinbase's code (always asked again on this page).
async function startWallet() {
  try {
    const info = await api("/v1/card/wallet-info", {});
    Object.assign(S, { terms: info.terms, projectId: info.projectId, sandbox: !!info.sandbox });
    await initialize({ projectId: info.projectId, solana: { createOnLogin: true }, disableAnalytics: true });
    if (await isSignedIn()) await signOut();
    set({ phase: "wsign" });
  } catch (e) { set({ phase: "fail", err: e?.code === "not_found" ? "Paying by card isn't switched on right now." : plain(e) }); }
}
// After Coinbase's email code: is a card payment's USDC waiting in this wallet? Then that comes first (no
// mobile, no new order). Returns true when the waiting screen is shown.
async function checkWaiting() {
  try {
    const w = await api("/v1/card/waiting", { accessToken: await getAccessToken() });
    S.wait = w;
    // your-backd.example.com/wallet: always the wallet, empty or not (its address comes from Coinbase's sign-in, as for Take My Wallet)
    if (WALLET) { S.addr = walletOf(await getCurrentUser()); set({ phase: "waiting", err: "" }); return true; }
    if (w.record || w.held >= Number(S.amount)) { set({ phase: "waiting", err: "" }); return true; }
  } catch (x) {
    if (x.code === "signed_out") { await signInAgain(x); return false; }
    if (WALLET) set({ phase: "wsign", flowId: null, err: x.code === "no_wallet" ? "Your Coinbase wallet isn't ready yet. Try again in a minute." : plain(x) });
  }
  return false;
}
// Coinbase emails the code (its own sign-in). Its errors are technical, so they're said plainly here.
async function sendEmailCode() {
  try { const { flowId } = await signInWithEmail({ email: S.email }); S.emailSentAt = Date.now(); set({ flowId, err: "" }); }
  catch { set({ err: "Coinbase couldn't send the email code. Tap Back and try again in a minute." }); }
}
const emailOf = (u) => {
  const m = u?.authenticationMethods;
  const list = Array.isArray(m) ? m : Object.entries(m ?? {}).map(([type, v]) => ({ type, ...v }));
  return String(list.find((x) => x?.type === "email")?.email ?? "").toLowerCase();
};
const walletOf = (u) => u?.solanaAccountObjects?.[0]?.address ?? u?.solanaAccounts?.[0] ?? null;
// Only Backd's own words reach the screen (a server answer, or a line written here), never a library's raw error.
const plain = (e) => (e?.code && e.message ? e.message : "Something went wrong. Nothing was charged. Try again");
// Coinbase says the sign-in ended (or it was someone else's): back to the email code.
const signInAgain = async (x) => { await signOut().catch(() => {}); ls.set(SEEN_KEY, null); set({ ev: false, flowId: null, busy: false, err: x.message, ...(WALLET ? { phase: "wsign" } : S.phase === "verify" ? {} : { phase: "verify" }) }); return sendEmailCode(); };
const said = (m) => Object.assign(new Error(m), { code: "said" });

// ---------- inputs: each code checks itself as soon as it is complete ----------
view.addEventListener("input", async (e) => {
  const el = e.target, digits = el.value.replace(/\D/g, "");
  if (el.name === "ecode" || el.name === "pcode") { if (el.value !== digits.slice(0, 6)) el.value = digits.slice(0, 6); }
  if (el.name === "ecode" && digits.length === 6 && !S.busy) {
    set({ busy: true, err: "" });
    try {
      await verifyEmailOTP({ flowId: S.flowId, otp: digits });
      if (S.phase === "tcode") return openTake();
      if (!WALLET) ls.set(SEEN_KEY, { who: S.who, at: Date.now() });
      set({ busy: false, ev: true, flowId: null });
      if (!(await checkWaiting())) autoPay();
    }
    catch { set({ busy: false, clear: "ecode", err: Date.now() - (S.emailSentAt || 0) > CODE_MS ? "That code has run out (codes work for 10 minutes). Tap Send a new code." : "That code didn't work. Check the newest email from Coinbase." }); }
  }
  if (el.name === "phone" && S.ev && (digits.length === 10 || (digits.length === 11 && digits[0] === "1")) && !S.busy) {
    const phone = `+1${digits.slice(-10)}`, at = Date.now();
    set({ busy: true, err: "" });
    try { const r = await api("/v1/card/verify-sms", { phone, accessToken: await getAccessToken() });
      const left = at + STAGE_MS - Date.now(); if (left > 0) await new Promise((ok) => setTimeout(ok, left)); // "Texting a Code" never flashes past
      set({ busy: false, smsId: r.verificationId, smsTo: phone, phone, smsUntil: Date.parse(r.expiresAt) || Date.now() + CODE_MS }); }
    catch (x) { if (x.code === "signed_out") return signInAgain(x); set({ busy: false, err: plain(x) }); }
  }
  if (el.name === "pcode" && digits.length === 6 && !S.busy) {
    set({ busy: true, err: "" });
    try {
      const r = await api("/v1/card/verify-sms/submit", { verificationId: S.smsId, otpCode: digits, phone: S.phone, accessToken: await getAccessToken() });
      const at = new Date().toISOString();
      ls.set(PHONE_KEY, { who: S.who, phone: S.phone, id: r.verificationId, at, exp: r.expiresAt });
      set({ busy: false, pv: true, smsId: r.verificationId, verifiedAt: at });
      autoPay();
    } catch (x) { if (x.code === "signed_out") return signInAgain(x); set({ busy: false, clear: "pcode", err: Date.now() > (S.smsUntil || Infinity) ? "That code has run out (codes work for 10 minutes). Tap Send a new code." : plain(x) }); }
  }
});

view.addEventListener("submit", async (e) => {
  e.preventDefault();
  if (e.target.dataset.form !== "wmail" || S.busy) return;
  const email = String(new FormData(e.target).get("wmail") || "").trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return set({ err: "That doesn't look like an email" });
  set({ busy: true, email, err: "" });
  await sendEmailCode();
  set({ busy: false });
});

// Back to the popup's amounts and wallets. It also closes an Apple Pay tab left open, so nobody pays an order that no
// screen is watching any more.
function goBack() { closeSheet(true); stopPolling(); clearTimeout(autoTimer); try { tab?.close(); } catch {} tell({ status: "back" }); }
view.addEventListener("click", (e) => {
  const b = e.target.closest("[data-act]");
  if (!b) return;
  const act = b.dataset.act;
  if (act === "back") goBack();
  if (act === "other-phone") set({ smsId: null, smsTo: null, phone: null, err: "" });
  if (act === "new-email-code" && !S.busy) { set({ clear: "ecode", err: "" }); sendEmailCode().then(() => { if (!S.err) set({ err: "New code sent" }); }); }
  if (act === "new-sms-code" && !S.busy && S.phone) {
    set({ busy: true, clear: "pcode", err: "" });
    getAccessToken().then((accessToken) => api("/v1/card/verify-sms", { phone: S.phone, accessToken })).then((r) => set({ busy: false, smsId: r.verificationId, smsUntil: Date.parse(r.expiresAt) || Date.now() + CODE_MS, err: "New code sent" }))
      .catch((x) => set({ busy: false, err: plain(x) }));
  }
  // Someone else's card payment was remembered on this device: forget it all and start with fresh codes.
  if (act === "not-you") {
    ls.set(SEEN_KEY, null); ls.set(PHONE_KEY, null);
    // under Coinbase's Apple Pay button too: that unpaid order is left (as Back leaves it) and the codes start over
    if (S.phase === "cbpay") { stopPolling(); clearTimeout(autoTimer); closeSheet(true); ls.set(ORDER_KEY, null); Object.assign(S, { phase: "verify", orderId: null, link: null, paid: false, testOrderUsd: 0 }); }
    set({ ev: false, pv: false, flowId: null, phone: null, smsId: null, smsTo: null, err: "", autoFailed: false, orderFailed: false });
    signOut().catch(() => {}).then(sendEmailCode);
  }
  if (act === "pay") pay();
  // test link only: Apple Pay can't finish here yet, so Backd's test wallet stands in for Coinbase from here on
  if (act === "rehearse" && TESTLINK && !S.busy) openSheet();
  if (act === "send") send();
  if (act === "send-waiting") sendWaiting();
  if (act === "take") startTake();
  if (act === "copy-addr" && WALLET && S.addr) copyAddr();
  if (act === "take-back") { dropExport(); set({ phase: S.ev ? "waiting" : WALLET ? "wsign" : "verify", copied: false, err: "" }); }
  if (act === "kept") kept();
  if (act === "other-email") { dropExport(); signOut().catch(() => {}); set({ phase: "wsign", flowId: null, ev: false, wait: null, addr: null, err: "" }); }
  if (act === "finish") { if (WALLET) { S.target = null; set({ phase: "wsign", flowId: null, ev: false, wait: null, err: "" }); } else tell({ status: "back" }); }
  if (act === "reopen") { tab = window.open(payTab(), TAB_NAME); }
});

// ---------- Apple Pay, in a short Backd tab ----------
// The tab is opened at once, on the tap (browsers block tabs opened later), then pointed at the
// Apple Pay button once Coinbase has made the order.
// The tab's address carries only the theme: it says "ready" and this screen hands it the Apple Pay link,
// price and app name by message (Backd's own address, to that tab only).
let tab = null, pollTimer = null;
const paidOrder = () => { const o = ls.get(ORDER_KEY); return o && o.ref === P.r && o.paid && o.id && Date.now() - o.at < ORDER_MS ? o : null; };
// Backd's server is told too, so no other link or device of this supporter is asked to pay again while the USDC
// is on its way (src/card.mjs, "one paid order per supporter"). It can only hold back their own next order.
const markPaid = () => { const o = ls.get(ORDER_KEY); if (o && o.ref === P.r && o.id === S.orderId) ls.set(ORDER_KEY, { ...o, paid: true });
  if (S.orderId) api("/v1/card/paid", { orderId: S.orderId }).catch(() => {}); };
// Already paid, USDC on its way: wait for it (no Apple Pay tab, no second order).
const waitForPaid = (id) => { S.orderId = id; S.link = null; set({ busy: false, phase: "apple", paid: true, err: "" }); poll(0); };
// The tab's name is random for each card screen. With a fixed name, the page around the popup could look the
// tab up by that name (window.open("", name)) and swap what it shows for a page of its own.
const TAB_NAME = `backd-card-${[...crypto.getRandomValues(new Uint8Array(12))].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
const payTab = () => `/card/pay#${new URLSearchParams({ t: P.t || "" })}`;
// Apple Pay right here in the popup (2026-12-09: once both codes are confirmed, the button becomes the Apple
// Pay button and opens Apple Pay directly). Apple checks the address of the whole page, so this works only where
// the page around the popup is Backd's own registered address (your-backd.example.com); on a developer's site Apple
// would refuse it, so there the Apple Pay button stays in the short Backd tab. Every frame up to the top must be
// Backd's (location.ancestorOrigins; a browser that can't say gets the tab).
function applePayHere(hosts) {
  try {
    const up = location.ancestorOrigins;
    return !REHEARSAL && !WALLET && Array.isArray(hosts) && hosts.includes(location.hostname) && !!up && up.length > 0
      && [...up].every((o) => o === location.origin) && parentOrigin === location.origin;
  } catch { return false; }
}
// Only Coinbase's own payment pages may be shown here (the frame's security policy says the same).
const coinbaseLink = (l) => { try { const u = new URL(String(l || "")); return u.protocol === "https:" && (u.hostname === "coinbase.com" || u.hostname.endsWith(".coinbase.com")) && !u.username && !u.password ? u : null; } catch { return null; } };
const feedTab = () => { if (tab && !tab.closed && S.link) tab.postMessage({ backd: "card-pay", link: S.link, price: S.amount, app: S.app }, location.origin); };
// Drop the extra tap (2026-12-09): on Backd's own pages, once both codes are confirmed (or this device
// already confirmed them today), the order is made by itself and Coinbase's Apple Pay button appears. The line
// "By continuing you agree to Coinbase's ..." sits on the same screen above the button the whole time, and Apple Pay
// itself still opens only on the supporter's own tap on Coinbase's button (Coinbase's rule). Developers' sites need a
// tap to open the Apple Pay tab (browsers block tabs opened without one), so there Pay by Card stays a tap.
// If the automatic try doesn't work, Pay by Card comes back as a normal button with the reason above it.
function autoHere() { return S.inPopup && !REHEARSAL && !WALLET; }
const AUTO_PAUSE_MS = 700; // lets the confirmed code box finish closing into its check line first (closeInto: 480 ms)
let autoTimer = null;
function autoPay() {
  clearTimeout(autoTimer);
  if (!autoHere() || S.autoFailed || !(S.ev && S.pv)) return;
  autoTimer = setTimeout(() => { if (S.phase === "verify" && S.ev && S.pv && !S.busy && !S.autoFailed) { S.auto1 = true; pay(); } }, AUTO_PAUSE_MS);
}
// o.sheet: called from the demo's test payment sheet (see openSheet): it holds the sheet until the answer is in, then lets
// it slide away over the wave; an error stays in the sheet.
async function pay(o = {}) {
  if (S.busy) return;
  const paid = paidOrder();
  if (paid) { if (o.sheet) await o.sheet.ok(); return waitForPaid(paid.id); }
  if (!REHEARSAL && !S.inPopup && !o.sheet) tab = window.open(payTab(), TAB_NAME); // rehearsal: no Apple Pay tab; on your-backd.example.com Apple Pay is right here
  set({ busy: true, err: "" });
  try {
    const accessToken = await getAccessToken();
    const r = await api("/v1/card/order", { accessToken, phone: S.phone, smsVerificationId: S.smsId, ...(REHEARSAL || S.rhNow ? { rehearsal: true } : {}) });
    if (o.sheet) await o.sheet.ok();
    if (r.ready) { tab?.close(); ls.set(ORDER_KEY, null); return set({ busy: false, phase: "ready" }); } // USDC already there: the Send tap
    // Coinbase says this payment's order is already finished: its USDC is on the way
    if (r.paid) { tab?.close(); ls.set(ORDER_KEY, { ref: P.r, id: r.orderId, at: Date.now(), paid: true }); return waitForPaid(r.orderId); }
    S.orderId = r.orderId; S.link = r.link; S.paid = false; S.testOrderUsd = Number(r.testOrderUsd) || 0;
    ls.set(ORDER_KEY, { ref: P.r, id: r.orderId, at: Date.now(), paid: false });
    if (REHEARSAL) return set({ busy: false, err: "Rehearsal runs on test money in Backd's demo app only." });
    // Coinbase's own Apple Pay button takes our button's place (the Pay by Card tap above was the agreement to
    // Coinbase's terms; Apple Pay itself opens only from Coinbase's button, on the supporter's own tap).
    S.auto1 = false;
    if (S.inPopup) { set({ busy: false, phase: "cbpay" }); poll(); return; }
    if (!tab || tab.closed) tab = window.open(payTab(), TAB_NAME);
    feedTab(); // if the tab is still loading, it says "ready" and gets it then
    set({ busy: false, phase: "apple" });
    poll();
  } catch (x) {
    tab?.close();
    if (S.auto1) { S.auto1 = false; S.autoFailed = true; }
    if (o.sheet && x.code !== "verify_phone" && x.code !== "signed_out") { S.busy = false; return o.sheet.fail(x); }
    if (o.sheet) { S.rhNow = false; closeSheet(true); } // a code to confirm again: the next try asks Confirm again
    if (x.code === "verify_phone") { ls.set(PHONE_KEY, null); return set({ busy: false, pv: false, smsId: null, err: "Confirm your mobile number again" }); }
    if (x.code === "signed_out") return signInAgain(x);
    set({ busy: false, err: plain(x), orderFailed: true });
  }
}
// ---------- the demo's test payment sheet (#backd-card-test, Backd's demo app, test money only) ----------
// A tester 2026-12-10: "make clicking the Apple Pay button open a fake Apple Pay sandbox for this demo". Apple's payment
// sheet can't be imitated (Apple's rules) and Coinbase's button can't be made to open anything else, so when Coinbase's
// button reports that it closed or failed (or "Continue on test money" is tapped), Backd's OWN sheet rises instead of a
// red message: plainly a test, the amount and who it goes to, one confirm tap. Confirming runs the existing rehearsal
// stand-in (server-guarded: test money, demo app only, rate limits; src/card.mjs "rehearsal"), so the wave, the send and
// the unlock that follow are the real ones. Nothing here can say "paid" by itself: only Backd's server answer moves on.
const sheetHTML = () => `<div class="veil" data-sheet="no"></div>
  <div class="tsp" role="dialog" aria-modal="true" aria-labelledby="tsh">
    <p class="tag" id="tsh"><i aria-hidden="true"></i>Test payment · Demo</p>
    ${price()}
    <dl class="tsrows"><div><dt>To</dt><dd>${esc(S.app)}</dd></div><div><dt>Card charged</dt><dd>Nothing</dd></div></dl>
    <p class="why">Coinbase hasn't approved this site for cards yet, so Backd's test wallet pays instead, on test money.</p>
    <div class="err calm" role="alert"></div>
    <button type="button" class="bk-btn" data-sheet="go">Confirm Test Payment</button>
    <button type="button" class="link" data-sheet="no">Not now</button>
  </div>`;
function openSheet() {
  if (!TESTLINK || !S.sandbox || S.busy || S.amount == null || sheet.classList.contains("on")) return;
  clearTimeout(sheetTimer);
  if (S.err) set({ err: "" }); // the sheet takes the place of the red message
  sheet.innerHTML = sheetHTML();
  sheet.hidden = false;
  void sheet.offsetHeight; // start from below, then rise
  sheet.classList.add("on");
  const go = sheet.querySelector('[data-sheet="go"]');
  go.focus({ preventScroll: true, focusVisible: false });
  // A popup card taller than the screen scrolls: the popup brings this screen's bottom (the sheet's button) into view, inside
  // its own card only. Never scrollIntoView from here: on iPhone it also moved the host page and left the card scrolled
  // part-way, its top cut off (2026-12-10).
  tell({ reveal: "bottom" });
}
function closeSheet(now = false) {
  if (sheet.hidden) return;
  const leaving = !sheet.classList.contains("on");
  sheet.classList.remove("on"); sheetBusy = false;
  if (leaving && !now) return; // already sliding away: let it finish (cutting it short made it vanish in one frame)
  clearTimeout(sheetTimer);
  sheetTimer = setTimeout(() => { sheet.hidden = true; sheet.innerHTML = ""; }, now || still() ? 0 : 340);
}
async function testPay() {
  if (!TESTLINK || !S.sandbox || sheetBusy || S.busy) return;
  sheetBusy = true;
  const at = Date.now(), btn = sheet.querySelector('[data-sheet="go"]'), e = sheet.querySelector(".err");
  btn.disabled = true; btn.classList.add("busy"); btn.innerHTML = `${ICON.spin}<span class="roll"><span>Confirming</span></span>`;
  e.classList.add("stale"); // a line from an earlier try dims while this one is asked (emptying it made the sheet jump)
  stopPolling(); S.rhNow = true; // from here Backd's test wallet stands in for Coinbase (the server checks it may)
  await pay({ sheet: {
    // the confirm button holds at least 1.2 s (never a flash); the wave screen is then drawn under the sheet (below)
    ok: async () => { const left = at + 1200 - Date.now(); if (left > 0) await new Promise((r) => setTimeout(r, left)); },
    fail: async (x) => {
      const left = at + 500 - Date.now(); if (left > 0) await new Promise((r) => setTimeout(r, left));
      S.rhNow = false; sheetBusy = false;
      const stop = SHEET_STOPS.has(x?.code);
      easeSheet(() => {
        btn.disabled = false; btn.classList.remove("busy"); e.textContent = plain(x); e.classList.remove("stale");
        // A tester 2026-12-10 got stuck here: the test wallet was too low for $20, yet the sheet still offered Confirm (which
        // could only fail again) and "Not now" (back to Coinbase's button, which opens this sheet again). Now a refusal
        // that a retry can't fix leaves one way out: Back, to the amounts and wallets (a smaller amount, or a wallet).
        if (stop) { btn.textContent = "Back"; btn.dataset.sheet = "back"; sheet.querySelector('.link[data-sheet="no"]')?.remove(); sheet.querySelector(".tsp")?.classList.add("one"); }
        else btn.textContent = "Confirm Test Payment";
      });
      if (stop) btn.focus({ preventScroll: true, focusVisible: false });
      if (S.phase === "cbpay" && S.orderId) poll();
      render();
    } } });
  // Paid on test money: the wave screen is already drawn under the sheet, whole and at its own size, its glass empty.
  // Now the sheet slides away from it, and the glass starts to fill as it is uncovered (2026-12-10: no blank
  // card, no glass already a third full).
  if (sheetBusy && S.phase !== "cbpay" && S.phase !== "verify") { closeSheet(); render(); }
}
// Refusals a retry can't fix while this sheet is open: the test wallet is too low for this amount (until a top-up), or
// the test-money stand-in isn't allowed here at all.
const SHEET_STOPS = new Set(["test_wallet_low", "no_rehearsal"]);
// The sheet changes in place (a refusal's line, its way out): its height eases to the new one, never a jump.
function easeSheet(change) {
  const p = sheet.querySelector(".tsp");
  const h0 = p?.offsetHeight; change();
  if (!p || still()) return;
  const h1 = p.offsetHeight;
  if (Math.abs(h1 - h0) < 2) return;
  p.style.transition = "none"; p.style.overflow = "hidden"; p.style.height = h0 + "px"; void p.offsetHeight;
  p.style.transition = "height .32s cubic-bezier(.2,.8,.2,1)"; p.style.height = h1 + "px";
  setTimeout(() => { p.style.height = ""; p.style.overflow = ""; p.style.transition = ""; }, 360);
}
sheet.addEventListener("click", (e) => {
  const b = e.target.closest("[data-sheet]");
  if (!b) return;
  if (b.dataset.sheet === "no" && !sheetBusy) closeSheet();
  if (b.dataset.sheet === "go") testPay();
  if (b.dataset.sheet === "back") goBack();
});
sheet.addEventListener("keydown", (e) => { if (e.key === "Escape" && !sheetBusy) closeSheet(); });
// Test money only: Coinbase's own error code after the message, so a screenshot says exactly why.
const codeNote = (c) => S.sandbox && /^[A-Z0-9_]{3,80}$/.test(String(c || "")) ? ` (Coinbase: ${c})` : "";
const stopPolling = () => clearTimeout(pollTimer);
function poll(wait = 5000) {
  stopPolling();
  pollTimer = setTimeout(async () => {
    try {
      const st = await api("/v1/card/order-status", { orderId: S.orderId });
      if (st.status === "ready") { tab?.close(); ls.set(ORDER_KEY, null); return landed(); }
      if (st.status === "arriving" && !S.paid) set({ paid: true, ...(S.phase === "cbpay" ? { phase: "apple" } : {}) });
      if (st.status === "failed") { ls.set(ORDER_KEY, null); return set({ phase: "verify", err: st.message, autoFailed: true }); }
    } catch (x) {
      if (x.code === "not_pending") { ls.set(ORDER_KEY, null); return set({ phase: "fail", err: x.message }); }
      if (x.code === "unknown_order") { ls.set(ORDER_KEY, null); return set({ phase: "verify", err: "", autoFailed: true }); } // Backd no longer knows this order: start over
    }
    poll();
  }, wait);
}
// The popup says Backd has confirmed the payment (it asks Backd itself, as for every payment): only then does
// the glass fill to the top. Taken only from the popup that holds this screen, and only once Send went through.
window.addEventListener("message", (e) => {
  if (parent === window || e.source !== parent || e.origin !== parentOrigin || e.data?.backd !== "card-paid") return;
  if (S.phase === "sent") set({ phase: "confirmed" });
});
// The tab says when Apple Pay finished or was closed (same Backd address only).
window.addEventListener("message", (e) => {
  if (e.origin !== location.origin || !tab || e.source !== tab || e.data?.backd !== "card-tab") return;
  if (e.data.status === "ready") feedTab();
  if (e.data.status === "paid") { markPaid(); set({ paid: true, err: "" }); poll(0); }
  if (e.data.status === "cancel") set({ err: (e.data.site ? "This site isn't confirmed for card payments yet. Nothing was charged. Tap Open the payment again, or go back." : "The payment didn't finish. Nothing was charged. Tap Open the payment again, or go back.") + codeNote(e.data.code) });
  if (e.data.status === "error") set({ err: "Coinbase couldn't take that card. Try another card, or go back." + codeNote(e.data.code) });
});

// ---------- Send: the supporter's own wallet signs the usual Backd payment; Coinbase's x402 service pays the fee ----------
const CANT_SEND = "The fee-free service isn't answering right now. Wait a minute and tap Send again. Your USDC stays in your wallet.";
// After Apple Pay, the moment the USDC lands: the funding flow is finished. The screen says it is in their wallet and
// waits for the supporter's own "Send to <app>" tap (a separate payment); nothing is sent without it.
function landed() { S.target = null; set({ phase: "ready", paid: false, err: "" }); }
// fallback: the phase to show again (with the reason) if sending doesn't work
async function send(fallback = S.phase) {
  if (S.busy) return;
  set({ busy: true, err: "" });
  try {
    const account = walletOf(await getCurrentUser());
    if (!account) throw said("Your Coinbase wallet isn't ready. Go back and try again.");
    const built = await api("/v1/pay-tx", { account, covered: true });
    if (!built.covered) throw said(CANT_SEND);
    const { signedTransaction } = await signSolanaTransaction({ solanaAccount: account, transaction: built.transaction });
    await api("/v1/pay-covered", { transaction: signedTransaction });
    ls.set(ORDER_KEY, null);
    // Sent with this popup's own payment link: the popup confirms it and unlocks, as always.
    if (!S.target) set({ busy: false, phase: "sent" }); // the popup hears "sent" once that stage is on screen (pump)
    else set({ busy: false, phase: "done" });
  } catch (x) {
    // This wallet holds no SOL, so the server's advice for ordinary wallets ("swap some USDC to SOL",
    // "your wallet pays the fee itself next time") can't be followed here: say what is true instead.
    set({ busy: false, phase: fallback, err: x.code === "not_enough_sol" || x.code === "cover_unavailable" ? CANT_SEND
      : x.code ? x.message : "It couldn't be sent just now. Your USDC is safe in your own wallet. Tap Send to try again." });
  }
}
// "Send to <app>" on the waiting screen: the server says which payment link to use (this popup's own, when the
// card payment was for this app; else a fresh one for that app), then the usual fee-free send.
async function sendWaiting() {
  if (S.busy) return;
  set({ busy: true, err: "" });
  try {
    const r = await api("/v1/card/resume", { accessToken: await getAccessToken() }, null);
    S.target = r.same ? null : { a: r.appId, r: r.reference, c: r.claim, app: r.appName, amount: r.amount };
    S.amount = r.amount; // what is sent: the amount the card payment was for
    S.busy = false;
    set({ phase: "sending" });
    await send("waiting");
  } catch (x) {
    if (x.code === "signed_out") return signInAgain(x);
    set({ busy: false, err: plain(x) });
  }
}

// ---------- Take My Wallet With Me: Coinbase's own export frame, after a fresh email code ----------
let exportFrame = null, exportAsked = false;
const dropExport = () => { try { exportFrame?.cleanup(); } catch {} exportFrame = null; exportAsked = false; };
async function startTake() {
  if (S.busy) return;
  // Always a fresh Coinbase code, even on a device that remembers the sign-in: whoever holds this
  // screen must prove the inbox again before the key can be shown.
  dropExport();
  await signOut().catch(() => {});
  if (!WALLET) ls.set(SEEN_KEY, null);
  set({ phase: "tcode", ev: false, flowId: null, copied: false, err: "" });
  await sendEmailCode();
}
async function openTake() {
  try {
    S.addr = walletOf(await getCurrentUser());
    if (!S.addr) throw said("Your Coinbase wallet isn't ready. Try again in a minute.");
    S.ev = true;
    set({ busy: false, phase: "take", copied: false, err: "" });
  } catch (x) { set({ busy: false, err: plain(x) }); }
}
// The button colours of this screen, for Coinbase's frame (it draws its own button).
const btnTheme = () => {
  const b = document.createElement("button"); b.className = "bk-btn"; b.style.cssText = "position:absolute;visibility:hidden";
  view.append(b); const cs = getComputedStyle(b), box = getComputedStyle(view.querySelector(".keybox") || view); b.remove();
  return { pageBg: box.backgroundColor, buttonBg: cs.backgroundColor, buttonBgHover: cs.backgroundColor, buttonBgPressed: cs.backgroundColor, buttonBgFocus: cs.backgroundColor,
    buttonText: cs.color, buttonTextHover: cs.color, buttonTextPressed: cs.color, buttonTextFocus: cs.color,
    buttonBorder: cs.backgroundColor, buttonBorderHover: cs.backgroundColor, buttonBorderPressed: cs.backgroundColor, buttonBorderFocus: cs.color,
    buttonBorderRadius: 999, buttonFontSize: 15, buttonFontWeight: 600, buttonSize: "md", fontFamily: "Inter, -apple-system, system-ui, sans-serif" };
};
async function mountExport() {
  if (exportAsked || S.phase !== "take") return;
  const box = view.querySelector(".cbf");
  if (!box) return;
  exportAsked = true;
  try {
    exportFrame = await createSolanaKeyExportIframe({ address: S.addr, target: box, projectId: S.projectId, exportFormat: "private_key",
      label: "Copy Private Key", copiedLabel: "Copied", fullWidth: true, theme: btnTheme(),
      onStatusUpdate: (st) => {
        if (st === "ready") box.querySelector(".wait")?.remove();
        if (st === "success") set({ copied: true, err: "" });
        if (st === "error") set({ err: "Coinbase couldn't show the key just now. Tap Back and try again." });
        if (st === "expired") { dropExport(); set({ phase: "waiting", ev: false, err: "That took a while, so Coinbase closed it. Tap Take My Wallet With Me again." }); }
      } });
    exportFrame.iframe.title = "Copy Private Key (Coinbase)";
  } catch { exportAsked = false; box.querySelector(".wait")?.remove(); set({ err: "Coinbase couldn't show the key just now. Tap Back and try again." }); }
}
// "I've Added It": no more reminders for this payment, and this device lets go of the card wallet.
async function kept() {
  try { await api("/v1/card/kept", { accessToken: await getAccessToken() }, null); } catch {}
  dropExport();
  await signOut().catch(() => {});
  ls.set(SEEN_KEY, null); ls.set(PHONE_KEY, null); ls.set(ORDER_KEY, null);
  set({ phase: "kept", ev: false, pv: false, err: "" });
}

render();
if (WALLET) startWallet();
else if (!P.a || !P.r || !P.c) set({ phase: "fail", err: "Open Pay by Card from the Support button." });
else start();
