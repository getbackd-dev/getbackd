// Backd's short Apple Pay tab (/card/pay). Apple lets Apple Pay run only where the page's own address is
// registered (Backd's, with Coinbase), so this one step can't sit inside a developer's popup. It shows the
// price and Coinbase's real Apple Pay button (Coinbase draws it in its own frame), then closes itself.
// Built into pay.js by tools/build-card.mjs.
//
// It works only when Backd's own card screen opened it: the Apple Pay link, price and app name come from
// that screen by message (same Backd address, from the window that opened this tab), never from the
// page address, so a link to this page can't show someone a made-up price over a real Coinbase order.
import { ICON, baseCSS, cardCSS, SECURED } from "../widget/popup-style.mjs";
import { APPLE_PAY_SVG } from "../widget/apple-pay-mark.mjs";

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const money = (v) => { const n = Number(v); return Number.isInteger(n) ? String(n) : n.toFixed(2).replace(/0$/, ""); };
// The theme only, from the address (it changes nothing that matters); then the address is cleared.
const P = Object.fromEntries(new URLSearchParams(location.hash.slice(1)));
history.replaceState(null, "", location.pathname);
// Only Coinbase's own payment pages may be shown here (the page's security policy says the same).
const coinbaseLink = (l) => { try { const u = new URL(String(l || "")); return u.protocol === "https:" && (u.hostname === "coinbase.com" || u.hostname.endsWith(".coinbase.com")) && !u.username && !u.password ? u : null; } catch { return null; } };

const host = document.getElementById("bk");
if (P.t === "dark" || P.t === "light") host.dataset.theme = P.t;
const root = host.attachShadow({ mode: "open" });
const style = document.createElement("style");
style.textContent = baseCSS + cardCSS + `
:host { position: static; display: block; max-width: 380px; margin: 0 auto; padding: 28px 16px; }
.brand { display: flex; justify-content: center; margin-bottom: 18px; color: var(--bk-text); }
.brand svg { width: 18px; height: 24px; }
.card { max-height: none; padding: 20px 16px 16px; }
.cbframe { display: block; width: 100%; height: 56px; border: 0; border-radius: 999px; background: transparent; }
/* Coinbase's button loads into a pill of its own final size: the arc turns there, then the button fades in
   over it, so nothing jumps (one job per loader: the wave is for the payment wait in the popup) */
.slot { display: grid; align-self: stretch; }
.slot > * { grid-area: 1 / 1; }
.ph { height: 56px; border-radius: 999px; border: 1px solid var(--bk-border); background: var(--bk-input); display: flex; align-items: center; justify-content: center; gap: 8px; font-size: 13px; color: var(--bk-muted); transition: opacity .3s ease; }
.cbframe { opacity: 0; transition: opacity .3s ease; }
.slot.on .cbframe { opacity: 1; }
.slot.on .ph { opacity: 0; pointer-events: none; }
.price.wait-p { visibility: hidden; }
.step > .fade { animation: bk-rise .3s var(--bk-ease) both; }
@media (prefers-reduced-motion: reduce) { .ph, .cbframe { transition: none; } .step > .fade { animation: none; } }
.trust { display: flex; align-items: center; justify-content: center; gap: 10px; min-height: 30px; font-size: 12px; color: var(--bk-muted); }
.trust .sec { margin: 0; }
.trust .apm { margin: 3px 0; }
.trust .dot { opacity: .6; }
`;
const view = document.createElement("div");
root.append(style, view);
const tellOpener = (status, more = {}) => { try { if (opener && !opener.closed) opener.postMessage({ backd: "card-tab", status, ...more }, location.origin); } catch {} };
// Coinbase's error code (letters, digits, _ only). Shown only on test money (the link asks for Coinbase's Apple Pay sandbox).
const codeOf = (d) => { const c = String(d?.data?.errorCode ?? d?.errorCode ?? ""); return /^[A-Z0-9_]{3,80}$/.test(c) ? c : ""; };
const shell = (inner, p) => `<div class="brand">${ICON.mark}</div><div class="card"><div class="step center">${p ? `<div class="price"><b>$${esc(money(p))}</b><span>USDC</span></div>` : ""}${inner}</div></div>`;

let shown = false;
if (!opener) view.innerHTML = shell(`<p>Open Pay by Card from the Support button.</p>`);
else {
  // While Coinbase's Apple Pay button loads: its space is held at its final size with the popup's small arc in it,
  // and the Apple Pay mark (Apple Pay is the chosen way to pay here) beside Secured by Coinbase. The price row is
  // held too, so when the price and the button arrive nothing below them moves.
  view.innerHTML = `<div class="brand">${ICON.mark}</div><div class="card"><div class="step center">
    <div class="price wait-p" aria-hidden="true"><b>$0</b><span>USDC</span></div>
    <div class="slot"><div class="ph" role="status">${ICON.spin} Getting your payment ready</div></div><div class="err" role="alert"></div>
    <div class="trust">${APPLE_PAY_SVG}<span class="dot" aria-hidden="true">·</span>${SECURED}</div></div></div>`;
  // The card screen that opened this tab answers "ready" with the Apple Pay link (same Backd address only).
  window.addEventListener("message", (e) => {
    if (shown || e.origin !== location.origin || e.source !== opener || e.data?.backd !== "card-pay") return;
    const link = coinbaseLink(e.data.link);
    shown = true;
    if (!link) { view.innerHTML = shell(`<p>This payment link isn't from Coinbase, so it isn't shown. Close this tab.</p>`); return; }
    show(link, e.data.price, String(e.data.app || ""));
  });
  tellOpener("ready");
}
const SHOWN_AT = Date.now();
function show(link, price, app) {
  const p = view.querySelector(".price");
  p.outerHTML = `<span class="sr" role="heading" aria-level="1">Pay ${esc(app)} with Apple Pay</span><div class="price fade"><b>$${esc(money(price))}</b><span>USDC</span></div>`;
  // Coinbase's rules for its payment link: these exact frame settings, and the supporter taps the button themselves.
  const f = document.createElement("iframe");
  f.className = "cbframe"; f.title = "Apple Pay, by Coinbase";
  f.setAttribute("sandbox", "allow-scripts allow-same-origin"); f.setAttribute("referrerpolicy", "no-referrer"); f.setAttribute("allow", "payment");
  f.src = link.href;
  const slot = view.querySelector(".slot");
  slot.append(f);
  // the button fades in once Coinbase's frame has loaded and the arc has had a moment (never a flicker), or after 4s anyway
  let on = false; const reveal = () => { if (on) return; on = true; setTimeout(() => { slot.classList.add("on"); slot.querySelector(".ph").setAttribute("aria-hidden", "true"); view.querySelector(".trust").innerHTML = SECURED; }, Math.max(0, SHOWN_AT + 700 - Date.now())); };
  f.addEventListener("load", reveal); setTimeout(reveal, 4000);
  const say = (t) => { view.querySelector(".err").textContent = t; };
  const test = link.searchParams.get("useApplePaySandbox") === "true";
  const note = (c) => (test && c ? ` (Coinbase: ${c})` : "");
  let siteCode = ""; // Apple Pay couldn't confirm the site (Coinbase: validate_merchant_error, then cancel)
  const done = (html) => { const st = view.querySelector(".step"); st.innerHTML = html; st.firstElementChild?.classList.add("fade"); };
  // Coinbase's frame reports what happened (Headless Onramp "post message events").
  window.addEventListener("message", (e) => {
    if (e.origin !== link.origin || e.source !== f.contentWindow) return;
    let d = e.data; if (typeof d === "string") { try { d = JSON.parse(d); } catch { return; } }
    const name = String(d?.eventName ?? "");
    if (name === "onramp_api.commit_success" || name === "onramp_api.polling_success") {
      tellOpener("paid");
      done(`<span class="ok">${ICON.check}</span><div class="head"><h1 class="sr">Paid</h1><p>Paid. Taking you back${app ? ` to ${esc(app)}` : ""}.</p></div>`);
      setTimeout(() => { window.close(); }, 1200);
    } else if (name === "onramp_api.validate_merchant_error") {
      // Said at once (Coinbase also sends a cancel right after, which then adds nothing).
      siteCode = codeOf(d) || "MERCHANT_VALIDATION";
      tellOpener("cancel", { site: true, code: siteCode });
      say(`This site isn't confirmed for card payments yet. Nothing was charged.${note(siteCode)}`);
    } else if (name === "onramp_api.cancel") {
      if (siteCode) { siteCode = ""; return; } // the cancel that follows a site check failure: already said
      tellOpener("cancel"); say("The payment didn't finish. Nothing was charged. Tap the button to try again.");
    }
    // Coinbase's own error text isn't shown (it can be technical): one plain line instead.
    else if (/_error$/.test(name)) { const c = codeOf(d); tellOpener("error", { code: c }); say(`Coinbase couldn't take that card. Nothing was charged. Try another card.${note(c)}`); }
  });
}
