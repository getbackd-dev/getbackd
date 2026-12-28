// Backd Support widget: a drop-in web component.
//
//   <script type="module" src="https://<backd-api>/widget/backd-widget.mjs"></script>
//   <backd-support app-id="app_..."></backd-support>
//   <backd-unlock>Unlock dark mode</backd-unlock>        (optional, anywhere on the page)
//
// <backd-support> attributes:
//   app-id      required. The public app id from POST /v1/register (or the plug-in).
//   api         Backd API address. Default: where this script was loaded from.
//   app-name    Name shown in the popup. Default: the name the app registered with.
//   theme       light | dark | auto (default, follows the visitor's system setting).
//   presets     Preset amounts in USDC, comma separated. Default "5,10,20".
//   glow-color  One colour or a comma list (up to 5). Default: rainbow.
//   card-glow   static (default) | rotate | pulse | breathe | colorShift | flowHorizontal | none
//   position    bottom-right (default) | bottom-left
//   email       optional. Fills in the email box (the visitor can still change it).
//   amount      optional. Starts on this amount in USDC (the visitor can still change it).
//   page        for Backd's own support page (src/supportpage.mjs): the popup is part of the page, always open,
//               with no launcher button.
//   renew, for-email   for Backd's own renewal page (src/renewal.mjs): starts straight on paying `amount` for the
//               supporter behind that emailed link; for-email is their email, masked, only to show.
//   CSS vars    --backd-accent / --backd-accent-text set the plain buttons inside the popup
//               (default: neutral black on light, white on dark). Rainbow stays on the
//               launcher Support button and <backd-unlock> only; the popup keeps its glow.
//
// JavaScript:
//   el.open()            opens the Support popup
//   el.openUnlock()      opens straight on "Supporter access" (email, then 6-digit code)
//   el.unlockToken       the visitor's unlock token, or null. Send it to YOUR server, which asks
//                        Backd POST /v1/access with your secret key whether they are active.
//   events (bubble up to document):
//     backd:unlocked  detail {email, unlockToken}   after paying, or after entering a code
//
// Backd never touches money: the popup only builds a Solana Pay link (or, for a wallet in the browser,
// an unsigned transfer that the wallet itself signs and sends). The supporter's
// own wallet sends USDC straight to the developer's wallet.

import { rainbowButtonCSS } from "./rainbow-button.mjs";
import { glowEffectCSS, GLOW_MODES } from "./glow-effect.mjs";
import { setGlowColors, registerGlowProperties } from "./glow-colors.mjs";
import { getWallets } from "./wallet-standard.mjs";
import { ICON, DARK, baseCSS, cardCSS, cardDoneCSS, CARD_ICON, SECURED, SECURED_AP, cardSkeleton } from "./popup-style.mjs";
import { waveCSS, glassHTML } from "./wave-loader.mjs";
import { likelyDomain, withDomain } from "./email-typo.mjs";

const SCRIPT_ORIGIN = (() => { try { return new URL(import.meta.url).origin; } catch { return ""; } })();
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const POLL_MS = 3000;
const STEP_ORDER = ["amount", "pay", "card", "done", "unlock-email", "unlock-code", "unlocked"];
const POLL_FOR_MS = 30 * 60e3; // a payment link lives 30 minutes
const storeKey = (appId) => `backd:${appId}`;
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
// What someone typed as an amount, read the way they meant it. A comma is a decimal point in much of the world (and the
// only one some phone keyboards show): "5,50" is 5.50, never 550. "1,000" is a thousand. At most cents. "" if unclear.
export const typedAmount = (raw) => {
  let v = String(raw ?? "").replace(/[^0-9.,]/g, "");
  if (/^\d{1,3}(,\d{3})+(\.\d*)?$/.test(v)) v = v.replace(/,/g, "");
  else if (/^\d{1,3}(\.\d{3})+,\d*$/.test(v)) v = v.replace(/\./g, "").replace(",", ".");
  else if (/^\d*,\d*$/.test(v)) v = v.replace(",", ".");
  const m = /^(\d*)(?:\.(\d*))?$/.exec(v);
  return m && (m[1] || m[2]) ? `${m[1] || "0"}${m[2] ? `.${m[2].slice(0, 2)}` : ""}` : "";
};
const cleanEmail = (raw) => String(raw ?? "").trim().replace(/[,;.]+$/, ""); // a stray comma or full stop after a pasted address
const money = (v) => { const n = Number(v); return Number.isInteger(n) ? String(n) : n.toFixed(2).replace(/0$/, ""); };

const sheet = (css) => { const s = document.createElement("style"); s.textContent = css; return s; };

// A Solana wallet that lives in this browser: a wallet extension on a computer, or a wallet's own
// browser on a phone. With one, the supporter pays in one tap instead of scanning a QR code.
// Wallets are found through the open Wallet Standard (Phantom, Solflare, Backpack and any other
// wallet that can sign and send Solana transactions); Phantom's older window.phantom object is
// kept as a fallback for old versions.
const SIGN_AND_SEND = "solana:signAndSendTransaction";
// A wallet that can also sign without sending can pay with no SOL: Backd names Coinbase's x402 facilitator
// as fee payer, the wallet signs only the USDC transfer, and the facilitator pays the fee and sends it.
const SIGN_ONLY = "solana:signTransaction";
const canPay = (w) => !!(w?.features?.["standard:connect"] && w.features[SIGN_AND_SEND]) && (w.chains ?? []).some((c) => String(c).startsWith("solana:"));
const instances = new Set(); // open widgets, re-drawn when a wallet appears after the page loaded
let standardWallets = [];
try {
  const ws = getWallets();
  const refresh = () => { standardWallets = ws.get().filter(canPay); instances.forEach((el) => el.s.open && el.render()); };
  ws.on("register", refresh); ws.on("unregister", refresh); standardWallets = ws.get().filter(canPay);
} catch {}
const browserWallet = () => {
  // a wallet that is already connected to this site first, then the first one found
  const std = standardWallets.find((w) => w.accounts?.length) ?? standardWallets[0];
  if (std) return { standard: std };
  const legacy = window.phantom?.solana ?? (window.solana?.connect ? window.solana : null);
  return legacy ? { legacy } : null;
};
const fromBase64 = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
const toBase64 = (bytes) => { let s = ""; for (const b of bytes) s += String.fromCharCode(b); return btoa(s); };
const isPhone = () => /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
// On a phone browser (no wallet inside it), each wallet button asks that wallet app through its documented
// deeplinks (src/payphone.mjs): the app shows the payment, the supporter approves, and the app sends them
// back to this same page in their own browser, where the payment finishes. The first time it is two trips
// (connect, then approve); after that this browser remembers the wallet and it is one.
// If Backd can't prepare those links, the button falls back to opening this page inside the wallet app's
// own browser on the same payment (#backd-pay=<reference>: the reference is already in the public payment
// link; the claim secret never leaves this browser).
// Icons: the ones each wallet ships for "connect wallet" lists (same files as the dashboard sign-in).
const WALLET_APPS = [
  ["Phantom", "https://phantom.app/ul/browse/", "wallet-phantom.svg", "phantom"],
  ["Solflare", "https://solflare.com/ul/v1/browse/", "wallet-solflare.svg", "solflare"],
];
const ICONS = Object.fromEntries(WALLET_APPS.map(([, , icon, id]) => [id, icon]));
// What a wallet app adds to the way back (see src/payphone.mjs): read once, then cleared from the address bar.
const STEP_PARAM = "backd_wallet";
const ANSWER_PARAMS = ["errorCode", "errorMessage", "nonce", "data", "phantom_encryption_public_key", "solflare_encryption_public_key"];
const WALLET_KEY = "backd:wallet";     // the remembered wallet on this browser (sealed on Backd's side, key here)
const payKey = (appId, renew) => `backd:${appId}:${renew ? `renew:${renew}` : "pay"}`; // the payment in progress, so a reload or a new tab carries on
// "Email me when it's time to renew": a random key this browser keeps once it ticks the box, so only it is shown the box already ticked.
const remindKey = (appId) => `backd:${appId}:remind`;
const sayDay = (day) => new Date(`${day}T12:00:00Z`).toLocaleDateString("en-US", { month: "long", day: "numeric", timeZone: "UTC" });
const LINK_FRESH_MS = 45e3;            // a payment link to sign carries a blockhash the network takes for about a minute
const ls = { get: (k) => { try { return JSON.parse(localStorage.getItem(k) || "null"); } catch { return null; } },
  set: (k, v) => { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, JSON.stringify(v)); } catch {} } };
const HANDOFF = "backd-pay=";
const handoffUrl = (reference) => { const u = new URL(location.href); u.hash = HANDOFF + reference; return u.href; };
const browseLink = (base, reference) => `${base}${encodeURIComponent(handoffUrl(reference))}?ref=${encodeURIComponent(location.origin)}`;
// 1,234 -> "1.2k": keeps the button bar short
// Pay by Card (Apple Pay through Coinbase, src/card.mjs): offered when Backd has it switched on, the visitor
// is in the US and the browser has Apple Pay. Anywhere else the pay step stays wallets only, as before.
// A tester outside the US adds #backd-card-test to the page address (test money only; remembered for this tab).
const CARD_TEST = "backd:card-test";
const CARD_SENT_HOLD_MS = 1200;
// The card screen's loading look stays at least this long after Pay by Card is tapped, so it never flashes past.
const CARD_SKEL_MS = 600;
// A busy button ("Getting your payment link", "Sending", "Checking") stays at least this long, so a fast answer never
// flashes past and the next screen takes over calmly (2026-12-10: "takes a split second... make it last longer
// so it hides the real loading"). Display only: the request itself starts at once and is never held. An error shows
// sooner (BUSY_ERR_MS), so a mistake isn't kept waiting.
const BUSY_HOLD_MS = 1200, BUSY_ERR_MS = 500;
const holdFrom = (t0, ms) => { const w = t0 + ms - Date.now(); return w > 0 ? new Promise(r => setTimeout(r, w)) : null; };
// After a card payment is confirmed, the card screen's glass fills to the top and a check draws in before the
// thank-you; it says "filled" when it has. If it doesn't answer, the thank-you comes anyway after this long.
const REMIND_AFTER_MS = 1100; // after a card payment: the thank-you stands still this long before the reminder box comes in
const CARD_FILL_MAX_MS = 5500; // the rise to the top, plus the full glass with its check held in view (frame-src FULL_HOLD_MS)
const cardTest = () => { try { if (/(?:^#|&)backd-card-(?:test|rehearsal)(?:&|$)/.test(location.hash)) { sessionStorage.setItem(CARD_TEST, "1"); cardRehearsal(); } return sessionStorage.getItem(CARD_TEST) === "1"; } catch { return false; } };
// #backd-card-rehearsal: test money, Backd's demo app only (the server refuses it anywhere else). The card
// screen skips Apple Pay and Backd's test wallet stands in for Coinbase; every step after Apple Pay is real.
const CARD_REHEARSAL = "backd:card-rehearsal";
// Opening the page with #backd-card-test turns a remembered rehearsal off in this tab (the owner kept landing in the
// rehearsal, which never shows the Apple Pay button, after switching links in the same tab).
const cardRehearsal = () => { try {
  if (/(?:^#|&)backd-card-rehearsal(?:&|$)/.test(location.hash)) sessionStorage.setItem(CARD_REHEARSAL, "1");
  else if (/(?:^#|&)backd-card-test(?:&|$)/.test(location.hash)) sessionStorage.removeItem(CARD_REHEARSAL);
  return sessionStorage.getItem(CARD_REHEARSAL) === "1"; } catch { return false; } };
const hasApplePay = () => { try { return !!window.ApplePaySession?.canMakePayments?.(); } catch { return false; } };
const shortCount = (n) => n >= 1000 ? `${(Math.round(n / 100) / 10).toString().replace(/\.0$/, "")}k` : String(n);

class BackdSupport extends HTMLElement {
  static get observedAttributes() { return ["theme", "glow-color", "card-glow", "app-name", "presets"]; }

  constructor() {
    super();
    this.s = { open: false, step: "amount", amount: null, custom: "", email: "", code: "", error: "", busy: false,
      pay: null, appName: "", supporters: null };
    this.attachShadow({ mode: "open" });
    this.shadowRoot.append(sheet(rainbowButtonCSS + glowEffectCSS + baseCSS + cardCSS + waveCSS + cardDoneCSS));
    this.view = document.createElement("div");
    this.view.className = "root";
    this.shadowRoot.append(this.view);
    this.view.addEventListener("click", (e) => this.onClick(e));
    this.view.addEventListener("input", (e) => this.onInput(e));
    this.view.addEventListener("focusin", (e) => { if (e.target.name === "custom") this.pickOther(true); });
    this.view.addEventListener("focusout", (e) => { if (e.target.name === "custom" && !this.s.custom) this.pickOther(false);
      if (e.target.name === "email") this.showTypo(likelyDomain(cleanEmail(e.target.value))); });
    this.view.addEventListener("submit", (e) => { e.preventDefault(); this.onSubmit(e.target.dataset.form); });
    this.addEventListener("keydown", (e) => { if (e.key === "Escape" && this.s.open) this.close(); });
    // Backd's card screen (an iframe on Backd's own address) says only: its height, "back", "sent", and "busy"
    // (a paid card payment is still being sent on: the X then asks once before leaving).
    this.onCardMessage = (e) => {
      const f = this.shadowRoot.querySelector(".cframe");
      if (!f || e.source !== f.contentWindow || e.origin !== new URL(this.api).origin || e.data?.backd !== "card") return;
      const h = Number(e.data.h);
      if (h > 60 && h < 2000) f.dataset.h = String(Math.round(h));
      // the card screen is easing a field into another over ms: the frame's height follows on the same curve, in step
      // (said once with the final height; never chased frame by frame, which cut the card's bottom off, then jumped)
      const ms = Number(e.data.ms), glide = "h" in e.data && ms > 0 && ms < 2000;
      if ("h" in e.data && !glide && !this.frameGlide) f.style.transition = "";
      // The loading look stays until the card screen says its first real screen is drawn ("ready"), then the screen
      // fades in over it at the loading look's height and eases to its own (a card screen from before "ready"
      // existed is shown on its first height, as it used to be).
      if (!f.classList.contains("on") && (e.data.ready || ("h" in e.data && !("ready" in e.data)))) this.showCard(f);
      else if (f.classList.contains("on") && f.dataset.h) { if (glide) this.glideFrame(f, Number(f.dataset.h), ms, Number(e.data.at)); else if (!this.frameGlide) f.style.height = `${f.dataset.h}px`; }
      if (e.data.status === "back") { this.set({ step: "pay", error: "" }); }
      if (e.data.status === "sent") { this.s.sent = true; this.s.sentAt = Date.now(); this.poll(0); }
      // "filled": the card screen's glass is full; it says where that glass is on its screen, so the thank-you's circle can be
      // drawn exactly over it (numbers only, checked; anything else and the thank-you comes the usual way)
      if (e.data.status === "filled") { const g = e.data.glass, ok = (v, lo, hi) => Number.isFinite(v) && v >= lo && v <= hi;
        this.cardGlass = g && ok(g.top, -50, 2000) && ok(g.left, -50, 2000) && ok(g.size, 20, 200) ? { top: g.top, left: g.left, size: g.size } : null;
        this.cardFilled?.(); }
      // the card screen's test sheet sits at its bottom: if the card is cut by the screen's height, scroll the card (only
      // the card, never the page) so that bottom shows
      if (e.data.reveal === "bottom") {
        const c = f.closest(".card"), over = c ? f.getBoundingClientRect().bottom - (c.getBoundingClientRect().bottom - 8) : 0;
        if (over > 0) c.scrollBy({ top: over, behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
      }
      if (typeof e.data.busy === "boolean") { this.s.cardBusy = e.data.busy; this.s.cardRemind = !!e.data.remind; if (!e.data.busy && this.s.leaveAsk) this.set({ leaveAsk: false }); }
    };
  }

  // The card payment's thank-you takes over the card screen in place (2026-12-10: once the wave's circle is
  // completely white it should "line up with the checkmark white circle so it looks like the circle fills up and then a
  // checkmark appears in it"). The card screen stays exactly where it is, underneath, and fades out; the thank-you is
  // drawn over it at the same height, its circle (the same full glass, same size and colours) exactly where the card
  // screen's glass is, so that circle never cuts, fades, moves or changes size. Only the check draws in on it, and the
  // words and the Done button around it fade in. The card is as tall as before, so nothing above or below moves either.
  takeOverGlass(views, html, frame, glass, reduce) {
    const old = views.firstElementChild, oldH = old?.offsetHeight || 0, fr = frame.getBoundingClientRect();
    if (old) {
      const ob = old.getBoundingClientRect(), r = glass.size / 2;
      // the card screen fades out with a round hole where its glass is, so only the thank-you's circle is drawn there (two
      // identical circles stacked would double their soft edge into a slightly brighter rim for a moment)
      const hole = `radial-gradient(circle at ${(fr.left - ob.left + glass.left + r).toFixed(2)}px ${(fr.top - ob.top + glass.top + r).toFixed(2)}px, transparent ${(r + 1).toFixed(2)}px, #000 ${(r + 1.75).toFixed(2)}px)`;
      old.style.webkitMaskImage = old.style.maskImage = hole;
      old.classList.add("leaving"); old.inert = true; old.setAttribute("aria-hidden", "true");
    }
    views.insertAdjacentHTML("beforeend", html);
    const step = views.lastElementChild, wl = step.querySelector(".wl");
    step.classList.add("taking");
    // The reminder box needs room the card screen didn't have. The circle fills, takes its check and is seen, all standing
    // still; only then does the card make room for the box, in one ease (never at the same moment as the circle).
    const box = reduce ? null : step.querySelector(".remind"), room = box?.offsetHeight;
    if (box) {
      box.hidden = true;
      setTimeout(() => {
        if (!box.isConnected) return;
        box.hidden = false;
        box.animate([{ minHeight: 0, height: 0, paddingTop: 0, paddingBottom: 0, marginTop: "-12px", opacity: 0, overflow: "hidden" }, { opacity: 0, overflow: "hidden", offset: .35 },
          { minHeight: 0, height: `${room}px`, paddingTop: "10px", paddingBottom: "10px", marginTop: 0, opacity: 1, overflow: "hidden" }], { duration: 460, easing: "cubic-bezier(.4,0,.2,1)" });
      }, REMIND_AFTER_MS);
    }
    step.style.minHeight = `${oldH}px`;
    wl.style.setProperty("--wl-size", `${glass.size}px`);
    // built to sit where the card screen's glass is (same layout as the wave screen); any leftover difference (fonts) is
    // measured and closed, so the two circles are on the very same pixels
    const at = wl.querySelector("svg").getBoundingClientRect();
    const dx = fr.left + glass.left - at.left, dy = fr.top + glass.top - at.top;
    if (Math.abs(dy) > .1) { step.style.top = `${dy.toFixed(2)}px`; step.style.minHeight = `${Math.max(0, oldH - dy)}px`; }
    if (Math.abs(dx) > .1) wl.style.translate = `${dx.toFixed(2)}px 0`;
    if (reduce) { old?.remove(); wl.classList.add("done"); return; }
    void wl.offsetWidth; // the check draws in (from nothing) on the circle that is already there
    wl.classList.add("done");
    const fade = old?.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 180, easing: "ease-out", fill: "forwards" });
    if (fade) fade.finished.catch(() => {}).then(() => old.remove()); else old?.remove();
  }

  // The card screen eases a field into another over ms and says the final height once, with the moment its ease started (wall
  // clock): the frame follows on the same curve from that same moment, so the two move as one. A tester 2026-12-11 ("make sure
  // card never jumps"): started on its own, this ease ran a frame ahead of the card screen's, so everything under a closing
  // code box shook 6-7px and settled back.
  glideFrame(f, to, ms, at) {
    const from = f.getBoundingClientRect().height;
    this.frameGlide?.cancel(); this.frameGlide = null;
    f.style.transition = "opacity .28s ease"; f.style.height = `${to}px`;
    if (Math.abs(to - from) < .5 || matchMedia("(prefers-reduced-motion: reduce)").matches) { f.style.transition = ""; return; }
    const a = f.animate([{ height: `${from}px` }, { height: `${to}px` }], { duration: ms, easing: "cubic-bezier(.3,.7,.2,1)", fill: "backwards" });
    const start = at - performance.timeOrigin, now = document.timeline?.currentTime ?? performance.now();
    if (Number.isFinite(start) && start > now - ms && start < now + 100) a.startTime = start;
    this.frameGlide = a;
    a.finished.catch(() => {}).then(() => { if (this.frameGlide !== a) return; this.frameGlide = null; f.style.transition = "";
      if (f.dataset.h && f.isConnected) f.style.height = `${f.dataset.h}px`; });
  }

  // The card screen takes over from its loading look: at least CARD_SKEL_MS after Pay by Card was tapped (never a flash),
  // starting at the loading look's height so nothing jumps, then easing to the screen's own height.
  showCard(f) {
    if (f.dataset.showing) return;
    f.dataset.showing = "1";
    const wait = Math.max(0, (this.cardAt || 0) + CARD_SKEL_MS - Date.now());
    setTimeout(() => {
      if (!f.isConnected) return;
      const ph = f.parentElement?.querySelector(".cph");
      f.style.transition = "none"; f.style.height = `${ph?.offsetHeight || f.offsetHeight}px`; void f.offsetHeight; f.style.transition = "";
      f.classList.add("on");
      if (f.dataset.h) f.style.height = `${f.dataset.h}px`;
    }, wait);
  }

  connectedCallback() {
    registerGlowProperties(window);
    this.onResize ??= () => this.fitLauncher();
    window.addEventListener("resize", this.onResize);
    window.addEventListener("message", this.onCardMessage);
    instances.add(this);
    this.applyTheme(); this.applyGlow();
    this.s.amount = this.presets[1] ?? this.presets[0];
    try { this.s.email = JSON.parse(localStorage.getItem(storeKey(this.appId)) || "{}").email || ""; } catch {}
    const asked = this.getAttribute("amount"); // a link that says how much
    if (asked && Number(asked) > 0) { if (this.presets.includes(Number(asked))) this.s.amount = Number(asked); else this.s.custom = asked; }
    if (this.inPage) this.s.open = true;
    if (EMAIL_RE.test(this.getAttribute("email") ?? "")) this.s.email = this.getAttribute("email"); // a page that knows the email (Backd's supporter page)
    // a renewal is drawn on the pay step from the first frame (startPayment below), never on the amounts first
    if (this.renewLink && this.amountChosen) Object.assign(this.s, { step: "pay", waitFor: ls.get(this.payKey)?.amount ?? this.amountChosen });
    this.render();
    this.loadAppInfo();
    const handed = location.hash.includes(HANDOFF);
    this.takeHandoff();
    if (!this.takeWalletReturn() && !this.resumePay() && !handed && this.renewLink && this.amountChosen) this.startPayment();
    this.onVisible ??= () => { if (document.visibilityState !== "visible" || !this.s.pay || this.s.pay.handoff) return;
      this.poll(0); if (this.s.pay.token && Date.now() - (this.s.pay.linkAt || 0) > LINK_FRESH_MS) this.refreshSignLink(); };
    document.addEventListener("visibilitychange", this.onVisible);
  }
  // A payment this browser started and hasn't seen land yet (the page was reloaded, or this is a new tab):
  // keep watching it quietly; if it lands, the popup opens on "Thank you".
  resumePay() {
    const pay = ls.get(this.payKey);
    if (!pay?.reference || !pay.claim || Date.now() - pay.startedAt > POLL_FOR_MS) { ls.set(this.payKey, null); return false; }
    if (this.s.pay) return true;
    Object.assign(this.s, { pay, step: "pay", sent: false });
    this.poll(0);
    // A resumed payment offers Pay by Card too, exactly as when it was started (it was left out before:
    // after a reload, or supporting a second time, the popup came back with wallets only).
    this.checkCard().then(() => { if (this.s.pay === pay) this.render(); });
    return true;
  }
  savePay() { const p = this.s.pay; if (p && !p.handoff) ls.set(this.payKey, p); }
  // Back from the wallet app (Phantom, Solflare), on the page the supporter was on: carry on with the payment.
  takeWalletReturn() {
    const q = new URLSearchParams(location.search), step = q.get(STEP_PARAM);
    if (step !== "connect" && step !== "sign") return false;
    const answer = {};
    ANSWER_PARAMS.forEach((k) => { if (q.has(k)) answer[k] = q.get(k); q.delete(k); });
    q.delete(STEP_PARAM);
    const rest = q.toString();
    history.replaceState(history.state, "", location.pathname + (rest ? `?${rest}` : "") + location.hash);
    const pay = ls.get(this.payKey);
    if (!pay?.token || Date.now() - pay.startedAt > POLL_FOR_MS) {
      this.set({ open: true, step: "amount", error: "This payment was started in another browser or took too long. Start again here" });
      return true;
    }
    this.s.pay = pay;
    this.set({ open: true, step: "pay", sent: false, busy: true, phase: step, error: "" });
    this.poll(0);
    this.checkCard().then(() => { if (this.s.pay === pay) this.render(); });
    step === "connect" ? this.walletConnected(answer) : this.walletSigned(answer);
    return true;
  }
  // Ask Backd for the wallet apps' links for this payment (connect, or straight to the payment for a wallet
  // this browser paid with before). If it fails, the buttons open the page inside the wallet app instead.
  async phoneStart(pay) {
    try {
      const r = await this.call("/v1/pay-phone/start", { reference: pay.reference, claim: pay.claim, back: location.href, remembered: ls.get(WALLET_KEY) });
      if (r.forget) ls.set(WALLET_KEY, null);
      Object.assign(pay, { token: r.token, links: r.links, remembered: r.remembered, conn: null, linkAt: Date.now() });
      if (r.remembered) await this.refreshSignLink(pay, false);
    } catch { Object.assign(pay, { token: null, links: null, remembered: null, conn: null }); }
    if (this.s.pay === pay) this.savePay();
  }
  // A fresh "approve this payment" link for the connected (or remembered) wallet.
  async refreshSignLink(pay = this.s.pay, draw = true) {
    if (!pay?.token || !(pay.conn || pay.remembered) || this.s.sent) return;
    pay.linkAt = Date.now();
    try {
      const r = await this.call("/v1/pay-phone/sign-link", { reference: pay.reference, claim: pay.claim, token: pay.token });
      if (pay.conn) pay.conn = { ...pay.conn, link: r.link }; else pay.links = { ...pay.links, [r.wallet]: r.link };
    } catch {}
    if (this.s.pay !== pay) return;
    this.savePay();
    if (draw) this.render();
    clearTimeout(this.freshTimer);
    this.freshTimer = setTimeout(() => { if (!document.hidden && this.s.step === "pay" && !this.s.busy) this.refreshSignLink(); }, LINK_FRESH_MS);
  }
  async walletConnected(answer) {
    const pay = this.s.pay, t0 = Date.now();
    try {
      const r = await this.call("/v1/pay-phone/connect", { reference: pay.reference, claim: pay.claim, token: pay.token, answer });
      pay.conn = { wallet: r.wallet, name: r.name, address: r.address, link: r.link }; pay.linkAt = Date.now();
      this.savePay();
      await holdFrom(t0, BUSY_HOLD_MS); // "Connecting your wallet" never flashes past
      this.set({ busy: false, phase: null });
      this.refreshSignLink(pay, false).catch(() => {}); // only starts the freshness timer once the link ages
    } catch (err) { await this.walletFailed(err); }
  }
  async walletSigned(answer) {
    const pay = this.s.pay;
    try {
      const r = await this.call("/v1/pay-phone/finish", { reference: pay.reference, claim: pay.claim, token: pay.token, answer, remembered: ls.get(WALLET_KEY) });
      if (r.forget) { ls.set(WALLET_KEY, null); await this.phoneStart(pay); return this.set({ busy: false, phase: null, error: "Your wallet asked to connect again. Tap it once more" }); }
      if (r.remembered) ls.set(WALLET_KEY, r.remembered);
      this.set({ busy: false, phase: null, sent: true });
      this.poll(0);
    } catch (err) { await this.walletFailed(err); }
  }
  // Cancelled or too slow: the same wallet can be asked again in one tap. Anything else starts the wallet step over.
  async walletFailed(err) {
    const pay = this.s.pay;
    if (!pay) return;
    if ((err.code === "cancelled" || err.code === "too_slow" || err.code === "cover_unavailable" || err.code === "cover_refused") && (pay.conn || pay.remembered)) await this.refreshSignLink(pay, false);
    else if (err.code !== "cancelled" || !pay.links) await this.phoneStart(pay);
    if (err.code === "not_pending") return this.set({ busy: false, phase: null, step: "amount", pay: null, error: err.message });
    this.set({ busy: false, phase: null, error: err.message });
  }
  // Opened inside a wallet app from a phone browser: continue that same payment here.
  async takeHandoff() {
    const m = /(?:^#|&)backd-pay=([1-9A-HJ-NP-Za-km-z]{32,44})(?:&|$)/.exec(location.hash);
    if (!m || !this.appId) return;
    history.replaceState(null, "", location.pathname + location.search);
    try {
      const info = await this.call("/v1/pay-info", { reference: m[1] });
      if (info.status !== "pending") return this.set({ open: true, step: "amount", error: info.status === "paid" ? "" : "That payment link expired. Try again" });
      this.set({ open: true, step: "pay", sent: false, pay: { reference: m[1], amount: info.amount, handoff: true } });
    } catch (err) { this.set({ open: true, step: "amount", error: err.message }); }
  }
  disconnectedCallback() { clearTimeout(this.pollTimer); clearTimeout(this.earlierTimer); clearTimeout(this.freshTimer); instances.delete(this); window.removeEventListener("resize", this.onResize);
    document.removeEventListener("visibilitychange", this.onVisible); window.removeEventListener("message", this.onCardMessage); }
  attributeChangedCallback(name) {
    if (!this.isConnected) return;
    if (name === "theme") this.applyTheme();
    if (name === "glow-color") this.applyGlow();
    this.render();
  }

  get renewLink() { return this.getAttribute("renew") || ""; }
  get payKey() { return payKey(this.appId, this.renewLink); }
  get inPage() { return this.hasAttribute("page"); }
  get appId() { return this.getAttribute("app-id") || ""; }
  get api() { return (this.getAttribute("api") || SCRIPT_ORIGIN).replace(/\/$/, ""); }
  get presets() {
    const list = (this.getAttribute("presets") || "5,10,20").split(",").map((x) => Number(x.trim())).filter((n) => n > 0);
    // presets under the app's minimum are left out (the minimum itself shows instead if none is left)
    const min = this.s.minAmount || 0, ok = (list.length ? list : [5, 10, 20]).filter((n) => n >= min);
    return (ok.length ? ok : [min]).slice(0, 4);
  }
  get unlockToken() {
    try { return JSON.parse(localStorage.getItem(storeKey(this.appId)) || "{}").unlockToken || null; } catch { return null; }
  }
  get amountChosen() { return this.s.custom.trim() ? typedAmount(this.s.custom) : (this.s.otherOn || this.s.amount == null ? "" : String(this.s.amount)); }

  applyTheme() {
    const t = this.getAttribute("theme");
    if (t === "dark" || t === "light") this.dataset.theme = t; else delete this.dataset.theme;
  }
  applyGlow() { setGlowColors(this, this.getAttribute("glow-color")); }

  open() { this.set({ open: true, step: this.s.step === "pay" || this.s.step === "card" ? this.s.step : "amount", error: "" }); this.focusFirst(); }
  // Under every email box: what the email is for, and a link to Backd's privacy policy.
  privacyNote() {
    const typo = this.s.typo;
    return `<div class="note${typo ? " typo" : ""}"><p class="fine">Your email is used only for Supporter access. <a href="${esc(this.api)}/privacy" target="_blank" rel="noopener"${typo ? ` tabindex="-1"` : ""}>Privacy</a></p>
      <span role="status">${typo ? this.typoHint(typo) : ""}</span></div>`;
  }
  typoHint(domain) { return `<button type="button" class="hint" data-act="fix-email">Did you mean <u>${esc(domain)}</u>?</button>`; }
  // A likely slip in the email ("gmial.com") swaps the small line under it for "Did you mean gmail.com?", in the same
  // spot, so nothing moves. Shown once the field is left, never while typing. The popup isn't redrawn: the field keeps its focus.
  showTypo(domain) {
    if (domain === (this.s.typo ?? "")) return;
    this.s.typo = domain;
    const note = this.shadowRoot.querySelector(".note");
    if (!note) return;
    note.classList.toggle("typo", !!domain);
    if (domain) { note.querySelector("[role=status]").innerHTML = this.typoHint(domain); note.querySelector(".fine a").tabIndex = -1; }
    else { note.querySelector(".fine a").removeAttribute("tabindex"); note.querySelector(".hint")?.setAttribute("tabindex", "-1"); }
  }
  // The first press with a likely slip shows the hint and waits; pressing again goes on with the address as typed.
  typoStops(email, at) {
    const domain = likelyDomain(email);
    if (!domain || this.typoKept === email) return false;
    this.typoKept = email;
    if (this.s.error) this.set({ error: "" });
    this.showTypo(domain); this.fail("", at);
    return true;
  }
  openUnlock() { this.set({ open: true, step: "unlock-email", error: "", code: "" }); this.focusFirst(); }
  close() {
    if (this.inPage) return; // there is nothing behind it to go back to
    // A card payment is paid but not sent on yet: ask once. (The card screen keeps sending while this page
    // stays open, even with the popup closed; it can't once the page is left.)
    if (this.s.open && this.s.step === "card" && this.s.cardBusy && !this.s.leaveAsked) {
      this.s.leaveAsked = true; this.set({ leaveAsk: true });
      requestAnimationFrame(() => this.shadowRoot.querySelector('.leave [data-act="stay"]')?.focus({ preventScroll: true }));
      return;
    }
    this.s.leaveAsk = false;
    // keep watching a payment in progress even if the popup is closed
    this.set({ open: false, error: "", step: this.s.step === "pay" || this.s.step === "card" ? this.s.step : "amount" });
    this.shadowRoot.querySelector(".launcher button")?.focus();
  }
  set(patch) { Object.assign(this.s, patch); this.render(); }
  // the picked amount first (no phone keyboard pops up), else the first field or button
  focusFirst() { requestAnimationFrame(() => this.shadowRoot.querySelector('.seg button[aria-pressed="true"], .card input.solo, .card .bk-btn')?.focus({ preventScroll: true })); }

  async call(path, body, opts = {}) {
    const r = await fetch(this.api + path, { ...opts, method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ appId: this.appId, ...body }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(j.message || "Something went wrong. Try again"), { code: j.error });
    return j;
  }
  async loadAppInfo() {
    if (!this.appId) return;
    try { const i = await this.call("/v1/app-info", {}); this.s.minAmount = i.minAmount || 0;
      const amount = this.presets.includes(this.s.amount) ? this.s.amount : (this.presets[1] ?? this.presets[0]);
      this.set({ appName: i.name, supporters: i.supporters, amount }); } catch {}
  }

  onClick(e) {
    const b = e.target.closest("[data-act]");
    if (!b) return;
    const act = b.dataset.act;
    if (act === "open") this.open();
    else if (act === "close") this.close();
    else if (act === "preset") {
      Object.assign(this.s, { amount: Number(b.dataset.v), custom: "", error: "" });
      const c = this.shadowRoot.querySelector("#bk-custom"); if (c) c.value = "";
      this.shadowRoot.querySelector('[data-form="amount"] .err')?.replaceChildren();
      this.pickOther(false);
    }
    else if (act === "fix-email") {
      if (!this.s.typo) return;
      const f = this.shadowRoot.querySelector('.mail input');
      f.value = this.s.email = withDomain(this.s.email.trim(), this.s.typo); this.showTypo("");
      if (this.s.error) this.shadowRoot.querySelector(".step .err")?.replaceChildren();
      f.classList.remove("fixed"); void f.offsetWidth; f.classList.add("fixed");
    }
    else if (act === "to-unlock") this.openUnlock();
    else if (act === "to-amount") { clearTimeout(this.pollTimer); this.watchEarlier(this.s.pay); this.s.card = false; clearTimeout(this.freshTimer); ls.set(this.payKey, null); this.set({ step: "amount", pay: null, sent: false, error: "" }); this.focusFirst(); }
    else if (act === "resend") this.sendCode(true);
    else if (act === "done") this.close();
    else if (act === "pay-wallet") this.payWithWallet();
    else if (act === "qr") this.set({ showQr: !this.s.showQr });
    else if (act === "card") { this.cardAt = Date.now(); this.set({ step: "card", error: "", leaveAsked: false, cardBusy: false }); }
    else if (act === "back" && this.s.step === "card") this.set({ step: "pay", error: "" }); // Back on the card screen's loading look
    else if (act === "stay") this.set({ leaveAsk: false });
    else if (act === "leave") { this.s.leaveAsk = false; this.close(); }
  }
  onInput(e) {
    const n = e.target.name;
    if (n === "remind") return this.setRemind(e.target.checked);
    if (n === "custom") { const v = e.target.value.replace(/[^0-9.,]/g, "").slice(0, 9); if (v !== e.target.value) e.target.value = v; this.s.custom = v; this.pickOther(true); }
    if (n === "email") { this.s.email = e.target.value; if (this.s.typo && likelyDomain(cleanEmail(this.s.email)) !== this.s.typo) this.showTypo(""); }
    if (n === "code") { const v = e.target.value.replace(/\D/g, "").slice(0, 6); if (v !== e.target.value) e.target.value = v; this.s.code = v; }
  }
  // Slides the pill to "Other" (on) or back to the picked preset, without redrawing the popup.
  pickOther(on) {
    const seg = this.shadowRoot.querySelector(".seg");
    if (!seg) return;
    this.s.otherOn = on;
    const i = on ? this.presets.length : Math.max(0, this.presets.indexOf(this.s.amount));
    seg.style.setProperty("--i", i);
    seg.querySelectorAll("button").forEach((x, j) => x.setAttribute("aria-pressed", String(!on && j === i)));
    const o = seg.querySelector(".other"); o.classList.toggle("on", on);
    o.querySelector("input").placeholder = on ? `${money(this.s.minAmount || 1)}+` : "Other";
    this.updatePayLabel();
  }
  payLabel() {
    const a = this.amountChosen;
    return a && Number(a) > 0 ? `<span>Support with $<span class="roll"><span>${esc(money(a))}</span></span></span>` : "Support";
  }
  updatePayLabel() {
    const b = this.shadowRoot.querySelector('[data-form="amount"] .bk-btn');
    if (b && !this.s.busy) b.innerHTML = this.payLabel();
  }
  // An error the visitor can fix: say it and give the field a small shake.
  fail(error, at) { this.set({ error }); const el = at && this.shadowRoot.querySelector(at);
    if (el) { el.classList.remove("shake"); void el.offsetWidth; el.classList.add("shake"); } }
  onSubmit(form) {
    if (form === "amount") this.startPayment();
    if (form === "unlock-email") this.sendCode(false);
    if (form === "unlock-code") this.verifyCode();
  }

  async startPayment() {
    const email = this.s.email = cleanEmail(this.s.email), amount = this.amountChosen;
    if (!amount || !(Number(amount) > 0)) return this.fail("Pick an amount", ".seg");
    if (this.s.minAmount && Number(amount) < this.s.minAmount) return this.fail(`The minimum is $${money(this.s.minAmount)}`, ".seg");
    if (!this.renewLink && this.typoStops(email, "#bk-email")) return;
    if (!this.renewLink && !EMAIL_RE.test(email)) return this.fail("Enter your email so you can unlock Supporter access", "#bk-email");
    // a renewal opens on the pay step itself, its wallets waiting for the link; Change amount and back is the usual busy button
    this.set({ busy: true, error: "", ...(this.renewLink && !this.started ? { step: "pay", waitFor: amount } : {}) });
    this.started = true;
    const t0 = Date.now();
    try {
      const got = this.renewLink ? await this.call("/v1/renew-link", { link: this.renewLink, amount }) : await this.call("/v1/pay-link", { email, amount });
      const pay = { reference: got.reference, claim: got.claim, amount: got.amount, url: got.url, qrSvg: got.qrSvg, startedAt: Date.now() };
      this.s.pay = pay; this.savePay();
      if (isPhone() && !browserWallet()) await this.phoneStart(pay);
      await this.checkCard();
      await holdFrom(t0, BUSY_HOLD_MS);
      this.set({ busy: false, step: "pay", sent: false, showQr: false, waitFor: null });
      this.poll();
    } catch (err) { await holdFrom(t0, BUSY_ERR_MS); this.set({ busy: false, error: err.message, ...(this.s.waitFor ? { step: "amount", waitFor: null } : {}) }); }
  }
  // Asks Backd once whether Pay by Card can be offered here (switched on, US visitor or tester); the
  // browser must also have Apple Pay. Any failure: no card option, the popup is as it always was.
  async checkCard() {
    const test = cardTest();
    if (!test && !hasApplePay()) return;
    try {
      this.cardInfo ??= this.call("/v1/card/available", { test });
      const r = await this.cardInfo;
      this.s.card = !!r.card;
      this.s.cardMin = Number(r.min) || 0;
      this.s.cardMax = Number(r.max) || Infinity;
    } catch { this.cardInfo = null; this.s.card = false; }
  }
  cardOn() { const p = this.s.pay; return !!(this.s.card && p && !p.handoff && p.claim && p.amount && Number(p.amount) >= (this.s.cardMin || 0) && Number(p.amount) <= (this.s.cardMax || Infinity)); }
  // Backd's card screen, inside this popup. What it needs rides in the # part of its address (never sent
  // to a server): this app, this payment and its claim, where to answer, and the popup's theme.
  cardFrameUrl() {
    const p = this.s.pay, t = this.dataset.theme || (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
    return `${this.api}/card/frame#${new URLSearchParams({ a: this.appId, r: p.reference, c: p.claim, o: location.origin, t, ...(cardRehearsal() && this.appId === "app_demo" ? { rh: "1" } : cardTest() && this.appId === "app_demo" ? { ts: "1" } : {}) })}`;
  }
  poll(wait = POLL_MS) {
    clearTimeout(this.pollTimer);
    const pay = this.s.pay;
    if (!pay || !pay.claim || Date.now() - pay.startedAt > POLL_FOR_MS) return;
    this.pollTimer = setTimeout(async () => {
      if (this.s.pay !== pay) return;
      try {
        const st = await this.call("/v1/pay-status", { reference: pay.reference, claim: pay.claim, remindKey: ls.get(remindKey(this.appId)) });
        if (st.status === "paid") {
          const remind = st.remind && { ...st.remind, reference: pay.reference, claim: pay.claim };
          // After a card payment, "Confirming payment" stays up a moment (no flash), then the card screen is told
          // it's confirmed: its glass fills to the top and the check draws in, and then the thank-you.
          if (this.s.step === "card" && this.s.sentAt) {
            const hold = Math.max(0, this.s.sentAt + CARD_SENT_HOLD_MS - Date.now());
            this.pollTimer = setTimeout(() => {
              const f = this.shadowRoot.querySelector(".cframe");
              // the thank-you after a card payment keeps the price and the card screen's circle (now full); with the glass's
              // place known, render() lays the thank-you over the card screen so that circle never moves (takeOverGlass)
              const amount = this.s.pay?.amount; this.cardGlass = null;
              let done = false; const go = () => { if (done) return; done = true; this.cardFilled = null; clearTimeout(cap);
                this.unlocked(st.email, st.unlockToken, "done", remind, { amount, glass: this.cardGlass }); };
              const cap = setTimeout(go, CARD_FILL_MAX_MS);
              this.cardFilled = go;
              try { f?.contentWindow?.postMessage({ backd: "card-paid" }, new URL(this.api).origin); } catch { go(); }
              if (!f) go();
            }, hold);
            return;
          }
          return this.unlocked(st.email, st.unlockToken, "done", remind);
        }
        if (st.status === "expired") { ls.set(this.payKey, null); return this.set({ step: "amount", pay: null, open: true, error: "That payment link expired. Already paid? Tap \u201cAlready a supporter?\u201d" }); }
      } catch {}
      this.poll();
    }, wait);
  }
  // "Change amount" after the first code was already scanned: that payment can still land, so the last two links are
  // watched too, more slowly. Without this the page waits for the new one forever while the person has paid.
  watchEarlier(pay) {
    if (pay?.claim) this.earlier = [...(this.earlier ?? []), pay].slice(-2);
    clearTimeout(this.earlierTimer);
    this.earlier = (this.earlier ?? []).filter((p) => Date.now() - p.startedAt < POLL_FOR_MS);
    if (!this.earlier.length) return;
    this.earlierTimer = setTimeout(async () => {
      const free = () => this.isConnected && this.s.step !== "card" && !this.s.busy; // never cut into a payment being approved
      for (const p of [...this.earlier]) {
        if (!free()) break;
        try {
          const st = await this.call("/v1/pay-status", { reference: p.reference, claim: p.claim, remindKey: ls.get(remindKey(this.appId)) });
          if (!free() || !this.earlier.includes(p)) break;
          if (st.status === "paid") return this.unlocked(st.email, st.unlockToken, "done", st.remind && { ...st.remind, reference: p.reference, claim: p.claim });
          if (st.status === "expired") this.earlier = this.earlier.filter((x) => x !== p);
        } catch {}
      }
      if (this.isConnected) this.watchEarlier();
    }, POLL_MS * 3);
  }
  // Backd builds the unsigned transfer (supporter's wallet -> developer's wallet); the wallet signs and sends it.
  // Fee-free when it can be: the wallet only signs, and Coinbase's facilitator pays the SOL fee and sends it.
  // If that service isn't answering, the wallet is asked once more for the usual payment (it pays the fee).
  async payWithWallet() {
    const pay = this.s.pay, w = browserWallet();
    if (!pay || !w) return;
    this.set({ busy: true, error: "" });
    try {
      if (w.standard) {
        const wallet = w.standard;
        let account = wallet.accounts?.[0];
        if (!account) ({ accounts: [account] } = await wallet.features["standard:connect"].connect());
        if (!account) throw new Error("The wallet did not share an account");
        const ask = (covered) => this.call("/v1/pay-tx", { reference: pay.reference, claim: pay.claim, account: account.address, covered });
        const send = ({ transaction, chain }) => wallet.features[SIGN_AND_SEND].signAndSendTransaction({ account, chain, transaction: fromBase64(transaction) });
        const built = await ask(!!wallet.features[SIGN_ONLY]?.signTransaction);
        if (!built.covered) await send(built);
        else {
          const [{ signedTransaction }] = await wallet.features[SIGN_ONLY].signTransaction({ account, chain: built.chain, transaction: fromBase64(built.transaction) });
          try { await this.call("/v1/pay-covered", { reference: pay.reference, claim: pay.claim, transaction: toBase64(signedTransaction) }); }
          catch (err) { if (err.code !== "cover_unavailable") throw err; await send(await ask(false)); }
        }
      } else {
        const { publicKey } = await w.legacy.connect();
        const { message } = await this.call("/v1/pay-tx", { reference: pay.reference, claim: pay.claim, account: publicKey.toString() });
        await w.legacy.request({ method: "signAndSendTransaction", params: { message } });
      }
      this.set({ busy: false, sent: true });
      if (!pay.handoff) this.poll();
    } catch (err) {
      const msg = err?.code === 4001 || /reject|cancel|denied|declined/i.test(err?.message || "") ? "Payment cancelled in the wallet" : (err?.message || "The wallet could not send the payment");
      this.set({ busy: false, error: msg });
    }
  }
  unlocked(email, unlockToken, step, remind = null, cardDone = null) {
    if (!this.renewLink) try { localStorage.setItem(storeKey(this.appId), JSON.stringify({ email, unlockToken })); } catch {}
    clearTimeout(this.freshTimer); clearTimeout(this.earlierTimer); clearTimeout(this.pollTimer); this.earlier = []; ls.set(this.payKey, null);
    this.set({ step, open: true, pay: null, sent: false, phase: null, code: "", error: "", busy: false, cardDone, remind });
    if (step === "done" && this.s.supporters != null) this.loadAppInfo();
    this.dispatchEvent(new CustomEvent("backd:unlocked", { detail: { email, unlockToken }, bubbles: true, composed: true }));
  }

  // The box on the thank-you screen. It answers the tap at once and saves behind it; if that fails, it goes back and says so.
  remindBox() {
    const r = this.s.remind;
    if (!r) return "";
    return `<label class="remind"><input type="checkbox" name="remind" aria-labelledby="bk-rt" aria-describedby="bk-roff" ${r.on ? "checked" : ""}><span class="rtick">${ICON.check}</span>
            <span class="rt"><span id="bk-rt">Email me when it's time to renew</span><span class="rs"><span class="off" id="bk-roff">One email, the day before access ends</span><span class="on" aria-hidden="true">We'll email you on ${esc(sayDay(r.mailOn))}</span></span></span></label>
          <span class="sr" role="status" id="bk-rsay"></span>`;
  }
  setRemind(on) {
    const r = this.s.remind, box = this.shadowRoot.querySelector(".remind");
    if (!r || !box) return;
    const input = box.querySelector("input"), off = box.querySelector(".off"), yes = box.querySelector(".on"), say = this.shadowRoot.querySelector("#bk-rsay");
    const words = () => { off.textContent = "One email, the day before access ends"; yes.textContent = `We'll email you on ${sayDay(r.mailOn)}`; };
    words(); say.textContent = on ? yes.textContent : "No reminder";
    if (on && !ls.get(remindKey(this.appId))) ls.set(remindKey(this.appId), [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join(""));
    // one at a time and only the latest choice, so quick taps end on what the box shows; it still goes out if the page is left right away
    this.reminding = (this.reminding ?? Promise.resolve()).then(async () => {
      if (input.checked !== on) return;
      try { await this.call("/v1/remind", { reference: r.reference, claim: r.claim, on, key: ls.get(remindKey(this.appId)) }, { keepalive: true }); }
      catch { if (input.checked !== on) return; input.checked = !on; (on ? off : yes).textContent = say.textContent = "That didn't save. Tap to try again"; }
    });
  }
  async sendCode(resend) {
    const email = this.s.email = cleanEmail(this.s.email);
    if (!resend && this.typoStops(email, "#bk-uemail")) return;
    if (!EMAIL_RE.test(email)) return this.fail("Enter the email you used to support", "#bk-uemail");
    this.set({ busy: true, error: "" });
    const t0 = Date.now();
    try {
      await this.call("/v1/unlock/start", { email });
      await holdFrom(t0, BUSY_HOLD_MS);
      this.set({ busy: false, step: "unlock-code", code: "", error: resend ? "New code sent" : "" });
      this.focusFirst();
    } catch (err) { await holdFrom(t0, BUSY_ERR_MS); this.set({ busy: false, error: err.message }); }
  }
  async verifyCode() {
    if (this.s.code.length !== 6) return this.fail("Enter the 6-digit code", "#bk-code");
    this.set({ busy: true, error: "" });
    const t0 = Date.now();
    try {
      const r = await this.call("/v1/unlock/verify", { email: this.s.email.trim(), code: this.s.code });
      await holdFrom(t0, BUSY_HOLD_MS);
      // the code was right but that email doesn't support this app now (another address, or its 30 days are over): say so
      if (r.active === false) return this.set({ busy: false, step: "unlock-email", code: "", error: `No Supporter access for ${r.email} right now. Try the email you paid with` });
      this.unlocked(r.email, r.unlockToken, "unlocked");
    } catch (err) { await holdFrom(t0, BUSY_ERR_MS); this.set({ busy: false, error: err.message }); }
  }

  // The phone pay step (no wallet in this browser). Three looks, one card:
  //  - the wallet buttons (Phantom, Solflare), Other wallet and the QR code: as approved, unchanged
  //  - back from the wallet's connect: one button that opens the wallet on this payment
  //  - back with the approved payment (or connecting): a quiet busy line while it is sent and confirmed
  phonePay(err) {
    const s = this.s, p = s.pay, img = (id) => `<img src="${esc(this.api)}/widget/${ICONS[id]}" alt="" width="28" height="28">`;
    if (s.sent || s.phase === "sign") return "";
    if (s.phase === "connect") return `<div class="bk-btn ghost busy" role="status">${ICON.spin} Connecting your wallet</div>`;
    if (p.conn?.link) return `
          <a class="bk-btn wbtn" href="${esc(p.conn.link)}" data-w="${esc(p.conn.wallet)}">${img(p.conn.wallet)}Approve in ${esc(p.conn.name)}</a>
          <p class="fine conn">${esc(p.conn.name)} connected · ${esc(p.conn.address)}</p>
          ${err}`;
    const qr = p.qrSvg ? `<div class="qr" role="img" aria-label="QR code of the payment link">${p.qrSvg}</div>` : "";
    return `
          <div class="wallets" role="group" aria-label="Pay with">
            ${WALLET_APPS.map(([n, base, icon, id]) => `<a class="wal" href="${esc(p.links?.[id] || browseLink(base, p.reference))}" data-w="${n}"><img src="${esc(this.api)}/widget/${icon}" alt="" width="28" height="28">${n}</a>`).join("")}
          </div>
          ${err}
          <div class="links"><a class="link" href="${esc(p.url)}" data-w="other">Other wallet</a><span aria-hidden="true">·</span><button type="button" class="link" data-act="qr" aria-expanded="${!!s.showQr}">${s.showQr ? "Hide QR code" : "Show QR code"}</button></div>
          ${s.showQr ? `<div class="qrbox">${qr}<p>Scan with another device.</p></div>` : ""}`;
  }

  render() {
    const s = this.s;
    const name = esc(this.getAttribute("app-name") || s.appName || "this app");
    const mode = this.getAttribute("card-glow") || "static";
    const glowKey = mode === "none" ? "" : (GLOW_MODES.includes(mode) ? mode : "static");
    const err = `<div class="err" role="alert">${esc(s.error)}</div>`;
    const busy = s.busy ? "disabled" : "";
    const presets = this.presets, other = !!s.custom.trim() || !!s.otherOn;
    const pick = other ? presets.length : Math.max(0, presets.indexOf(s.amount));
    const minNote = s.minAmount ? `, ${esc(money(s.minAmount))} or more` : "";
    const forWho = this.renewLink ? `<span class="forw">for ${esc(this.getAttribute("for-email"))}</span>` : "";
    const waiting = `<div class="wait" role="status">${ICON.spin} Waiting for payment · <button type="button" class="link" data-act="to-amount">Change amount</button></div>`;
    const steps = {
      amount: () => `
        <form class="step" data-form="amount" novalidate>
          <div class="head"><h2 id="bk-title">Support ${name}</h2><p>Name your price in USDC. Supporter access lasts 30 days.</p></div>
          <div class="seg" role="group" aria-label="Amount in USDC" style="--n:${presets.length + 1};--i:${pick}">
            <span class="thumb" aria-hidden="true"></span>
            ${presets.map((v, j) => `<button type="button" data-act="preset" data-v="${v}" aria-pressed="${!other && j === pick}">$${v}</button>`).join("")}
            <label class="other${other ? " on" : ""}"><span class="cur" aria-hidden="true">$</span><input id="bk-custom" name="custom" inputmode="decimal" autocomplete="off"
              aria-label="Other amount in USDC${minNote}" placeholder="${other ? `${esc(money(s.minAmount || 1))}+` : "Other"}" value="${esc(s.custom)}"></label>
          </div>
          ${this.renewLink ? forWho : `<div class="mail"><label class="sr" for="bk-email">Email for Supporter access</label>
            <input class="solo" id="bk-email" name="email" type="email" autocomplete="email" placeholder="Email for Supporter access" value="${esc(s.email)}">
            ${this.privacyNote()}</div>`}
          ${err}
          <button class="bk-btn${s.busy ? " busy" : ""}" type="submit" ${busy}>${s.busy ? `${ICON.spin} Getting your payment link` : this.payLabel()}</button>
          <div class="foot"><button type="button" class="link" data-act="to-unlock">Already a supporter?</button>
            <a class="powered" href="${esc(this.api)}/" target="_blank" rel="noopener">${ICON.mark}Powered by Backd</a></div>
        </form>`,
      pay: () => {
        if (!s.pay && !s.waitFor) return "";
        const head = `<div class="paid"><span class="sr" id="bk-title">Pay from your wallet</span><div class="big">$${esc(money(s.pay?.amount ?? s.waitFor))} <small>USDC</small></div>${forWho}</div>`;
        // A renewal while its payment link is made: the same step at its final size, not tappable yet.
        if (!s.pay) return `
        <div class="step center">${head}
          ${browserWallet() ? `<p>Your wallet will ask you to approve.</p>
          <button type="button" class="bk-btn" disabled>Pay with wallet</button>` : isPhone() ? `
          <div class="wallets" aria-hidden="true">${WALLET_APPS.map(([n, , icon]) => `<span class="wal off"><img src="${esc(this.api)}/widget/${icon}" alt="" width="28" height="28">${n}</span>`).join("")}</div>
          <div class="links" aria-hidden="true"><span class="link">Other wallet</span><span>·</span><span class="link">Show QR code</span></div>` : `
          <div class="qr off">${ICON.spin}</div>
          <p>Scan with your phone's wallet app.</p>`}
          <div class="wait" role="status">${ICON.spin} Getting your payment link</div>
        </div>`;
        const qr = s.pay.qrSvg ? `<div class="qr" role="img" aria-label="QR code of the payment link">${s.pay.qrSvg}</div>` : "";
        // Opened inside a wallet from a phone: pay here, then go back to where you started.
        if (s.pay.handoff) return `
        <div class="step center">${head}
          ${s.sent ? `<span class="ok">${ICON.check}</span><p>Payment sent. Go back to the app where you started: it unlocks there in a few seconds.</p>` : browserWallet() ? `
          <p>Your wallet will ask you to approve.</p>
          ${err}
          <button type="button" class="bk-btn${s.busy ? " busy" : ""}" data-act="pay-wallet" ${busy}>${s.busy ? `${ICON.spin} Approve in your wallet` : "Pay with wallet"}</button>` : `<p>Open this page in your wallet app to pay.</p>`}
        </div>`;
        const card = this.cardOn() && !s.sent && !s.phase;
        return `
        <div class="step center">${card ? `<span class="sr" id="bk-title">Pay</span><div class="price"><b>$${esc(money(s.pay.amount))}</b><span>USDC</span></div>${forWho}
          <div class="cardopt">${this.renewLink ? `<a class="bk-btn" href="${esc(this.api)}/support/${esc(encodeURIComponent(this.appId))}?amount=${esc(encodeURIComponent(s.pay.amount))}">${CARD_ICON}Pay by Card</a>` : `<button type="button" class="bk-btn" data-act="card">${CARD_ICON}Pay by Card</button>`}${SECURED_AP}</div>
          <div class="or">or pay from a wallet</div>` : head}
          ${browserWallet() ? `
          ${s.sent ? `<p>Payment sent. It takes a few seconds to confirm.</p>` : `
          <p>Your wallet will ask you to approve.</p>
          ${err}
          <button type="button" class="bk-btn${s.busy ? " busy" : ""}" data-act="pay-wallet" ${busy}>${s.busy ? `${ICON.spin} Approve in your wallet` : "Pay with wallet"}</button>`}` : isPhone() ? this.phonePay(err) : `
          ${qr}
          <p>Scan with your phone's wallet app.</p>`}
          ${s.sent || s.phase === "sign" ? `<div class="wait" role="status">${ICON.spin} Confirming payment</div>` : waiting}
        </div>`;
      },
      card: () => s.pay && this.cardOn() ? `
        <div class="step"><span class="sr" id="bk-title">Pay by Card</span><div class="cwrap"><iframe class="cframe" title="Pay by Card" allow="clipboard-write; payment" src="${esc(this.cardFrameUrl())}"></iframe><div class="cph">${cardSkeleton(money(s.pay.amount))}</div></div></div>` : steps.pay(),
      // After a card payment: the price and the card screen's own circle, full, where the wave screen had them; the check
      // draws in on it (2026-12-10: the circle fills up, then a checkmark appears in it). Wallet payments as before.
      done: () => s.cardDone ? `
        <div class="step center cdone">
          <div class="price"><b>$${esc(money(s.cardDone.amount ?? ""))}</b><span>USDC</span></div>
          <div class="wl">${this.doneGlass ??= glassHTML({ full: true })}</div>
          <div class="head"><h2 id="bk-title">Thank you for your support</h2><p>Supporter access is on for 30 days.</p></div>
          ${this.remindBox()}
          <button type="button" class="bk-btn" data-act="done">Done</button>
        </div>` : `
        <div class="step center">
          <span class="ok">${ICON.check}</span>
          <div class="head"><h2 id="bk-title">Thank you for your support</h2><p>${this.renewLink && s.remind ? `Your access is on until ${esc(sayDay(s.remind.endsOn))}.` : "Supporter access is on for 30 days."}</p></div>
          ${this.remindBox()}
          <button type="button" class="bk-btn" data-act="done">Done</button>
        </div>`,
      "unlock-email": () => `
        <form class="step" data-form="unlock-email" novalidate>
          <div class="head"><h2 id="bk-title">Supporter access</h2><p>Enter the email you used to support ${name}. We'll send you a 6-digit code.</p></div>
          <div class="mail"><label class="sr" for="bk-uemail">Email</label>
            <input class="solo" id="bk-uemail" name="email" type="email" autocomplete="email" placeholder="you@example.com" value="${esc(s.email)}">
            ${this.privacyNote()}</div>
          ${err}
          <button class="bk-btn${s.busy ? " busy" : ""}" type="submit" ${busy}>${s.busy ? `${ICON.spin} Sending` : "Send code"}</button>
          <button type="button" class="link" data-act="to-amount">Not a supporter yet? Support ${name}</button>
        </form>`,
      "unlock-code": () => `
        <form class="step" data-form="unlock-code" novalidate>
          <div class="head"><h2 id="bk-title">Check your email</h2><p>Enter the 6-digit code sent to ${esc(s.email)}.</p></div>
          <label class="sr" for="bk-code">6-digit code</label>
          <input class="solo code" id="bk-code" name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="6" placeholder="000000" value="${esc(s.code)}">
          ${err}
          <button class="bk-btn${s.busy ? " busy" : ""}" type="submit" ${busy}>${s.busy ? `${ICON.spin} Checking` : "Unlock"}</button>
          <button type="button" class="link" data-act="resend">Send a new code</button>
        </form>`,
      unlocked: () => `
        <div class="step center">
          <span class="ok">${ICON.check}</span>
          <div class="head"><h2 id="bk-title">Supporter access unlocked</h2><p>Welcome back. Your extras are ready.</p></div>
          <button type="button" class="bk-btn" data-act="done">Continue</button>
        </div>`,
    };

    // The frame is built once; later renders only change what changed, so the CSS motion can run.
    if (!this.frame) {
      this.view.innerHTML = `
        <div class="panel backd-glow-wrap" role="dialog" aria-modal="false" aria-labelledby="bk-title" inert>
          <span class="glow-slot"></span>
          <div class="card">
            <button type="button" class="x" data-act="close" aria-label="Close">${ICON.close}</button>
            <div class="views"></div>
            <div class="leave" role="alertdialog" aria-modal="true" aria-labelledby="bk-leave" hidden><div class="step center">
              <div class="price"><b></b><span>USDC</span></div>
              <div class="head"><h2 id="bk-leave">Leave now?</h2><p></p></div>
              <button type="button" class="bk-btn" data-act="stay">Stay Until It Arrives</button>
              <button type="button" class="link" data-act="leave">Leave anyway</button></div></div>
          </div>
        </div>
        <div class="launcher"><span class="dots" aria-hidden="true"><span style="background:var(--backd-glow-1)"></span><span style="background:var(--backd-glow-3)"></span><span style="background:var(--backd-glow-5)"></span></span><span hidden></span><button type="button" class="backd-rainbow launch" data-act="open" aria-expanded="false"><span class="face face-support">${ICON.heart}<span class="lbl">Support</span></span><span class="face face-close" aria-hidden="true">Close</span></button></div>`;
      const q = (sel) => this.view.querySelector(sel);
      this.frame = { panel: q(".panel"), views: q(".views"), launcher: q(".launcher"), glowSlot: q(".glow-slot"), leave: q(".leave"),
        count: q(".launcher > [hidden]"), btn: q(".launch"), faces: [q(".face-support"), q(".face-close")] };
      // labels change size when the web font arrives: keep the button fitted
      if (window.ResizeObserver) { const ro = new ResizeObserver(() => this.fitLauncher()); this.frame.faces.forEach((x) => ro.observe(x)); }
    }
    const f = this.frame, reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;

    if (f.glowKey !== glowKey) {
      f.glowKey = glowKey;
      const g = glowKey ? Object.assign(document.createElement("div"), { className: "backd-glow" }) : document.createElement("span");
      if (glowKey) { g.dataset.mode = glowKey; g.dataset.blur = "strong"; }
      f.glowSlot.replaceWith(g); f.glowSlot = g;
    }

    // Popup content: drawn while open (left as it was while it fades out on close).
    const wasOpen = f.panel.classList.contains("open");
    if (s.open) {
      const html = (steps[s.step] || steps.amount)();
      const frame = wasOpen && f.step === "card" && s.step === "done" && s.cardDone?.glass ? f.views.querySelector(".cframe.on") : null;
      if (html !== f.html && frame) { this.takeOverGlass(f.views, html, frame, s.cardDone.glass, reduce); f.html = html; }
      else if (html !== f.html) {
        const moved = wasOpen && f.step !== s.step;
        const from = f.views.offsetHeight;
        f.views.innerHTML = html; f.html = html;
        const cw = f.views.querySelector(".cdone .wl"); // a card thank-you shown without the takeover: its check draws in too
        if (cw) { void cw.offsetWidth; cw.classList.add("done"); }
        if (wasOpen && !reduce) {
          const to = f.views.scrollHeight;
          if (moved) {
            const back = STEP_ORDER.indexOf(s.step) < STEP_ORDER.indexOf(f.step);
            f.views.firstElementChild?.classList.add(back ? "in-l" : "in-r");
          }
          if (from && Math.abs(to - from) > 1) {
            clearTimeout(f.heightTimer);
            f.views.classList.add("moving"); f.views.style.height = from + "px"; void f.views.offsetHeight;
            f.views.style.height = to + "px";
            f.heightTimer = setTimeout(() => { f.views.style.height = ""; f.views.classList.remove("moving"); }, 300);
          }
        }
      }
      if (wasOpen && f.step !== s.step && (s.step === "done" || s.step === "unlocked") && !reduce) {
        const g = f.glowSlot; g.classList.remove("flash"); void g.offsetWidth; g.classList.add("flash");
      }
      f.step = s.step;
    }
    // "Leave now?" sits over the card screen (which must keep running underneath, so it isn't redrawn)
    const asking = !!(s.open && s.leaveAsk && s.step === "card");
    if (f.leave.hidden === asking) {
      f.leave.hidden = !asking;
      f.views.style.minHeight = "";
      if (asking) {
        f.leave.querySelector(".price b").textContent = `$${money(s.pay?.amount ?? "")}`;
        f.leave.querySelector(".head p").textContent = s.cardRemind
          ? "Your USDC is still on its way to your own wallet. If you leave, it lands there anyway and we email you a link to it."
          : "Your USDC is still on its way to your own wallet. If you leave, it lands there anyway: open Pay by Card here again to see it.";
        // room for the question even over a short card screen (the screen underneath keeps running, unchanged)
        f.views.style.minHeight = `${f.leave.firstElementChild.scrollHeight + 24}px`;
      }
    }
    f.panel.classList.toggle("open", s.open);
    f.panel.inert = !s.open;

    // Launcher: dots, "Backd by N" (short; the full sentence for screen readers), and one button that
    // morphs from the rainbow ♥ Support into a plain Close while open (the same element, so it can animate).
    const rolled = f.supporters != null && s.supporters > f.supporters;
    const short = s.supporters > 0 ? shortCount(s.supporters) : "";
    const n = short ? (rolled ? `<span class="roll"><span>${short}</span></span>` : short) : "";
    const full = `Backd by ${Number(s.supporters).toLocaleString("en-US")} supporter${s.supporters === 1 ? "" : "s"}`;
    const chtml = n ? `<span aria-hidden="true">Backd by ${n}</span><span class="sr">${full}</span>` : "";
    let fit = false;
    if (chtml !== f.chtml) {
      f.chtml = chtml; f.supporters = s.supporters; fit = true;
      const c = document.createElement("span");
      if (chtml) { c.className = "count"; c.innerHTML = chtml; } else c.hidden = true;
      f.count.replaceWith(c); f.count = c;
    }
    if (f.open !== s.open) {
      f.open = s.open; fit = true;
      const b = f.btn;
      b.classList.toggle("is-close", s.open);
      b.dataset.act = s.open ? "close" : "open";
      b.setAttribute("aria-expanded", String(s.open));
      const [shown, gone] = s.open ? [f.faces[1], f.faces[0]] : f.faces;
      shown.removeAttribute("aria-hidden"); gone.setAttribute("aria-hidden", "true");
    }
    if (fit) this.fitLauncher();
  }
  // The button takes the width of the label it shows (CSS eases between the two). On a narrow
  // phone the three dots step aside when the count and the button don't both fit.
  fitLauncher() {
    const f = this.frame;
    if (!f) return;
    const l = f.launcher, face = f.faces[f.open ? 1 : 0];
    if (!face.offsetWidth) return; // not shown yet
    const w = face.offsetWidth + 2.56; // + the 1.28px border each side
    f.btn.style.width = w.toFixed(2) + "px";
    const cs = getComputedStyle(l), gap = parseFloat(cs.columnGap) || 0;
    const max = parseFloat(cs.maxWidth) || innerWidth - 32;
    const edges = parseFloat(cs.paddingLeft) + parseFloat(cs.paddingRight) + parseFloat(cs.borderLeftWidth) + parseFloat(cs.borderRightWidth);
    const count = f.count.hidden ? 0 : f.count.offsetWidth + gap;
    l.classList.toggle("tight", edges + 40 + gap + count + w > max + 0.5);
  }
}

// A rainbow "unlock" button for a supporter-only feature. Opens the Support popup on the
// name-your-price screen (most people tapping it haven't paid yet); returning supporters on a
// new device tap "Already a supporter?" there for the email code. Its label is whatever you put inside it.
//   <backd-unlock for="my-widget-id">Unlock dark mode</backd-unlock>   (for= is optional)
class BackdUnlock extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    this.shadowRoot.append(sheet(rainbowButtonCSS + `:host{display:inline-block;}:host([hidden]){display:none}:host{font-family:Inter,ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
      .backd-rainbow{font-weight:600}`));
    const b = document.createElement("button");
    b.type = "button"; b.className = "backd-rainbow"; b.part = "button";
    b.innerHTML = "<slot>Unlock with Supporter access</slot>";
    b.addEventListener("click", () => this.target()?.open());
    this.shadowRoot.append(b);
  }
  connectedCallback() {
    const w = this.target();
    const theme = this.getAttribute("theme") || w?.getAttribute("theme");
    if (theme === "dark" || theme === "light") this.dataset.theme = theme; else delete this.dataset.theme;
    const glow = this.getAttribute("glow-color") || w?.getAttribute("glow-color");
    setGlowColors(this, glow);
  }
  target() {
    const id = this.getAttribute("for");
    return id ? document.getElementById(id) : document.querySelector("backd-support");
  }
}

if (!customElements.get("backd-support")) customElements.define("backd-support", BackdSupport);
if (!customElements.get("backd-unlock")) customElements.define("backd-unlock", BackdUnlock);
export { BackdSupport, BackdUnlock };
