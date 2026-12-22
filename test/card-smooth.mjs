// Card flow smoothness (2026-12-11, after trying the test link on a phone: "make sure card never jumps and
// nothing comes in unsmooth"). Walks the whole Pay by Card flow on the demo test link, as a tester does on an iPhone, with
// Coinbase stood in, and records every animation frame: the popup card's size and place, every visible thing in the popup
// and the card screen, and where the card screen's button row sits on screen. Then checks that every step change is one
// smooth move: the card never shrinks then grows back, nothing jumps in one frame, nothing under a closing code box moves,
// and the wave's changing line cross-fades. Phone (dark, $5) and computer (light, $10, where a test-money line opens too).
// Also: "Not you?" under Coinbase's Apple Pay button starts the codes over.
import fs from 'fs';
import crypto from 'crypto';
process.env.BACKD_DB = 'db-card-smooth.json';
process.env.BACKD_SECRET ??= 'test-secret-' + Math.random();
process.env.BACKD_QUIET = '1';
for (const k of ['RESEND_API_KEY', 'BACKD_EMAIL', 'VERCEL', 'CDP_API_KEY_ID', 'CDP_API_KEY_SECRET', 'BACKD_CARD_CHECKOUT', 'BACKD_CARD_TEST_FUNDER_KEY', 'BACKD_CARD_DOMAIN_FILE', 'BACKD_NETWORK']) delete process.env[k];
process.env.BACKD_CDP_PROJECT_ID ??= '00000000-0000-4000-8000-000000000000'; // a stand-in Coinbase project id (copies run elsewhere have none in site.config.mjs)
fs.existsSync(process.env.BACKD_DB) && fs.unlinkSync(process.env.BACKD_DB);

const { chain, usdcAccountOf } = await import('../src/solana.mjs');
const { startServer } = await import('../src/server.mjs');
const { _resetCounts, sql, kvDel } = await import('../src/store.mjs');
const card = await import('../src/card.mjs');
const { setFacilitator, X402_NETWORK } = await import('../src/x402.mjs');
const { _coverUp } = await import('../src/feecover.mjs');
const { generateKeyPairSigner } = await import('@solana/kit');

const balances = new Map(), ataOwner = new Map();
chain.tokenBalance = async ata => balances.get(ataOwner.get(String(ata))) ?? 0n;
const fund = async (owner, units) => { ataOwner.set(String(await usdcAccountOf(owner)), owner); balances.set(owner, units); };
const DEV = '9vq69Wbkwx1t3apaCvpCAe1vhfXLyP38iX3A57ojSZNa';
const SUP = '2cZm31HMBKWMr6MiM6G4px3ooPkR9uMnXh1aHyuEXu58';
await fund(SUP, 0n); await fund(DEV, 50_000_000n);
const FEE_PAYER = String((await generateKeyPairSigner()).address);
setFacilitator({
  getSupported: async () => ({ kinds: [{ x402Version: 2, scheme: 'exact', network: X402_NETWORK, extra: { feePayer: FEE_PAYER } }], extensions: [], signers: {} }),
  verify: async () => ({ isValid: false, invalidReason: 'stand-in' }), settle: async () => ({ success: false, errorReason: 'stand-in', transaction: '' }),
}); _coverUp();
chain.accountOwner = async () => 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
chain.solBalance = async () => 0n;
chain.recentPriorityFees = async () => [];
chain.latestBlockhash = async () => ({ blockhash: '11111111111111111111111111111111', lastValidBlockHeight: 1n });
const user = (email, wallet = SUP, id = 'user-1') => ({ userId: id, authenticationMethods: [{ type: 'email', email }], solanaAccounts: [wallet], solanaAccountObjects: [{ address: wallet }], createdAt: '2026-12-09T00:00:00Z' });
const users = { 'tok-sam-000000000000000': user('sam@example.com') };
let orderN = 0;
card._setCoinbase(async (method, p, body) => {
  if (p === '/platform/v2/end-users/auth/validate-token') { const u = users[body.accessToken]; return u ? { status: 200, body: u } : { status: 401, body: { errorType: 'unauthorized' } }; }
  if (p === '/platform/v2/onramp/verifications') return { status: 201, body: { verificationId: `onramp_verification_00000000-0000-4000-8000-${String(body.destination).replace(/\D/g, '').slice(-12).padStart(12, '0')}`, otpExpiresAt: new Date(Date.now() + 600e3).toISOString() } };
  if (/\/verifications\/onramp_verification_[^/]+\/submit$/.test(p)) return body.otpCode === '000000'
    ? { status: 200, body: { verificationId: p.split('/').at(-2), verificationExpiresAt: new Date(Date.now() + 60 * 864e5).toISOString() } }
    : { status: 400, body: { errorType: 'otp_verification_code_invalid' } };
  if (p === '/platform/v2/onramp/orders' && method === 'POST') { const id = `ord-${++orderN}-0000`;
    return { status: 201, body: { order: { orderId: id, status: 'ONRAMP_ORDER_STATUS_PENDING_PAYMENT', destinationAddress: body.destinationAddress },
      paymentLink: { url: `https://pay.coinbase.com/v2/api-onramp/apple-pay?sessionToken=x${id}`, paymentLinkType: 'PAYMENT_LINK_TYPE_APPLE_PAY_BUTTON' } } }; }
  if (p.startsWith('/platform/v2/onramp/orders/')) return { status: 200, body: { order: { orderId: p.split('/').pop(), status: 'ONRAMP_ORDER_STATUS_PROCESSING' } } };
  return { status: 404, body: { errorType: 'not_found' } };
});
card._setTestUsdc(async (to, units) => { await fund(to, (balances.get(to) ?? 0n) + units); return 'sig'; });
process.env.BACKD_CARD_INPOPUP_HOSTS = 'localhost'; process.env.BACKD_CARD_CHECKOUT = 'on'; process.env.CDP_API_KEY_ID = 'k'; process.env.CDP_API_KEY_SECRET = 's';
const srv = await startServer({ port: 0, watchEveryMs: 0, log: () => {} });
const base = `http://localhost:${srv.port}`;
process.env.BACKD_DEMO_WALLET = DEV; await (await import('../src/demo.mjs')).ensureDemoApp(() => {});
const freshHolds = () => kvDel(`card:userorders:${crypto.createHash('sha256').update('backd-card-user:user-1').digest('hex')}`);

const { chromium } = (await import('module')).createRequire(import.meta.url)('playwright');
const browser = await chromium.launch();
const SIGNED_IN = { accessToken: 'tok-sam-000000000000000', validUntil: new Date(Date.now() + 3600e3).toISOString(), isNewEndUser: false,
  endUser: { userId: 'user-1', authenticationMethods: [{ type: 'email', email: 'sam@example.com' }], evmAccounts: [], evmSmartAccounts: [], solanaAccounts: [SUP], solanaAccountObjects: [{ address: SUP, createdAt: '2026-12-09T00:00:00Z' }], createdAt: '2026-12-09T00:00:00Z' } };
const phone = (scheme) => ({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, colorScheme: scheme,
  userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1' });
const desk = (scheme) => ({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 1, colorScheme: scheme });
const LOOKS = { 'phone-dark': phone('dark'), 'phone-light': phone('light'), 'desk-dark': desk('dark'), 'desk-light': desk('light') };

// The recorder, run in the demo page. Walks the popup's shadow root and the card screen (same origin here).
const RECORDER = () => {
  const W = window; W.__ev = []; W.__card = []; W.__stage = 'start'; W.__frames = 0;
  const ids = new WeakMap(); let nid = 0; const idOf = (el) => { let i = ids.get(el); if (!i) { i = ++nid; ids.set(el, i); } return i; };
  const host = document.querySelector('backd-support');
  const label = (el) => { let s = el.tagName.toLowerCase(); if (el.id) s += '#' + el.id; const c = el.getAttribute?.('class'); if (c) s += '.' + c.trim().split(/\s+/).slice(0, 3).join('.');
    const d = el.getAttribute?.('data-act') || el.getAttribute?.('data-sheet') || el.getAttribute?.('data-k'); if (d) s += `[${d}]`; return s; };
  const ownText = (el) => { let t = ''; for (const n of el.childNodes) if (n.nodeType === 3) t += n.nodeValue; return t.replace(/\s+/g, ' ').trim(); };
  const isx = (a, b) => { const x0 = Math.max(a[0], b[0]), y0 = Math.max(a[1], b[1]), x1 = Math.min(a[0] + a[2], b[0] + b[2]), y1 = Math.min(a[1] + a[3], b[1] + b[3]); return x1 > x0 && y1 > y0 ? [x0, y0, x1 - x0, y1 - y0] : null; };
  const SKIP = new Set(['STYLE', 'SCRIPT', 'TEMPLATE', 'LINK', 'META', 'HEAD', 'TITLE']);
  function kids(root, ox, oy, op, clip, out) { for (const c of root.children) walk(c, ox, oy, op, clip, out); }
  function walk(el, ox, oy, op, clip, out) {
    if (SKIP.has(el.tagName)) return;
    const win = el.ownerDocument.defaultView, cs = win.getComputedStyle(el);
    if (cs.display === 'none') return;
    const o = op * parseFloat(cs.opacity);
    const b = el.getBoundingClientRect(), r = [b.left + ox, b.top + oy, b.width, b.height];
    const tx = ownText(el), tag = el.tagName.toUpperCase();
    let thing = !!tx || ['INPUT', 'BUTTON', 'IMG', 'IFRAME', 'CANVAS', 'SVG'].includes(tag);
    const bg = cs.backgroundColor; if (bg && bg !== 'rgba(0, 0, 0, 0)' && bg !== 'transparent') thing = true;
    if (cs.backgroundImage !== 'none') thing = true;
    if (parseFloat(cs.borderTopWidth) > 0 && !/rgba\(0, 0, 0, 0\)/.test(cs.borderTopColor)) thing = true;
    if (cs.visibility === 'hidden') thing = false;
    const area = r[2] * r[3];
    if (thing && area >= 4) {
      const v = clip ? isx(r, clip) : r, frac = v ? (v[2] * v[3]) / area : 0;
      const val = tag === 'INPUT' ? el.value : '';
      els.set(idOf(el), el);
      out.set(idOf(el), { l: label(el), o: +(o * frac).toFixed(3), r: r.map((x) => +x.toFixed(1)), t: (tx || val || el.getAttribute?.('placeholder') || '').slice(0, 60) });
    }
    if (tag === 'SVG') return;
    let c2 = clip;
    if (cs.overflowX !== 'visible' || cs.overflowY !== 'visible' || cs.clipPath !== 'none') c2 = clip ? (isx(clip, r) || [0, 0, 0, 0]) : r;
    if (tag === 'IFRAME') { let d = null; try { d = el.contentDocument; } catch {}
      if (d?.documentElement) walk(d.documentElement, r[0] + el.clientLeft, r[1] + el.clientTop, o, clip ? (isx(clip, r) || [0, 0, 0, 0]) : r, out); return; }
    if (el.shadowRoot) kids(el.shadowRoot, ox, oy, o, c2, out); else kids(el, ox, oy, o, c2, out);
  }
  // the thing a person sees at a point: through shadow roots and same-origin frames (ignores pointer-events:none layers)
  const topAt = (x, y) => { let doc = document, ox = 0, oy = 0, el = null;
    for (let i = 0; i < 6; i++) { let e = doc.elementFromPoint(x - ox, y - oy); if (!e) break;
      while (e?.shadowRoot) { const inner = e.shadowRoot.elementFromPoint(x - ox, y - oy); if (!inner || inner === e) break; e = inner; }
      el = e;
      if (e.tagName === 'IFRAME') { let d = null; try { d = e.contentDocument; } catch {} if (!d) break; const b = e.getBoundingClientRect(); ox += b.left + e.clientLeft; oy += b.top + e.clientTop; doc = d; continue; }
      break; }
    return el; };
  const up = (e) => e.parentNode instanceof ShadowRoot ? e.parentNode.host : e.parentNode?.nodeType === 9 ? e.parentNode.defaultView?.frameElement : e.parentNode;
  const covers = (a, b) => { for (let e = b, i = 0; e && i < 60; e = up(e), i++) if (e === a) return true; return false; };
  const els = new Map(); // id -> element (this frame)
  let prev = new Map(), prevT = performance.now(), lastMove = new Map(), pend = [];
  const sig = (x) => x.l + '|' + x.t;
  const near = (a, b, d = 3) => Math.abs(a[0] - b[0]) <= d && Math.abs(a[1] - b[1]) <= d && Math.abs(a[2] - b[2]) <= d && Math.abs(a[3] - b[3]) <= d;
  let lastCard = '';
  const loop = () => {
    const t = performance.now(), dt = t - prevT; prevT = t; W.__frames++;
    const cur = new Map(); els.clear();
    const clip0 = [0, 0, innerWidth, innerHeight];
    try { kids(host.shadowRoot, 0, 0, 1, clip0, cur); } catch (e) { W.__err = String(e); }
    const cardEl = host.shadowRoot.querySelector('.card');
    if (cardEl) { const b = cardEl.getBoundingClientRect(), fr = host.shadowRoot.querySelector('iframe.cframe')?.getBoundingClientRect();
      const k = [b.left, b.top, b.width, b.height].map((v) => +v.toFixed(1)).join(',') + (fr ? '|' + [fr.top, fr.height].map((v) => +v.toFixed(1)).join(',') : '');
      if (k !== lastCard) { W.__card.push({ t: +t.toFixed(0), stage: W.__stage, r: [b.left, b.top, b.width, b.height].map((v) => +v.toFixed(1)), f: fr ? [fr.top, fr.height].map((v) => +v.toFixed(1)) : null }); lastCard = k; } }
    // confirm single-frame jumps from the last frame (moved then, still now)
    for (const j of pend) { const c = cur.get(j.id); if (c && Math.abs(c.r[0] - j.to[0]) < .6 && Math.abs(c.r[1] - j.to[1]) < .6 && Math.abs(c.r[3] - j.to[3]) < .6) W.__ev.push(j.ev); }
    pend = [];
    const prevBySig = new Map(); for (const [, x] of prev) if (x.o > .5) (prevBySig.get(sig(x)) || prevBySig.set(sig(x), []).get(sig(x))).push(x);
    const curBySig = new Map(); for (const [, x] of cur) if (x.o > .5) (curBySig.get(sig(x)) || curBySig.set(sig(x), []).get(sig(x))).push(x);
    const prevByPlace = [...prev.values()].filter((x) => x.o > .85);
    const ev = (kind, x, extra = {}) => W.__ev.push({ kind, t: +t.toFixed(0), dt: +dt.toFixed(0), stage: W.__stage, l: x.l, txt: x.t, r: x.r, ...extra });
    if (dt < 70) {
      for (const [id, c] of cur) {
        const p = prev.get(id), ps = p ? p.o : 0;
        if (c.o > .85 && ps < .15) {
          // a redraw of the same thing in the same place is not an entrance
          if ((prevBySig.get(sig(c)) || []).some((x) => near(x.r, c.r))) continue;
          const same = prevByPlace.find((x) => x.l.split('.')[0] === c.l.split('.')[0] && near(x.r, c.r, 4));
          if (same) { if (same.t !== c.t && c.t) ev('swap', c, { from: same.t }); continue; }
          const el = els.get(id), cx = c.r[0] + c.r[2] / 2, cy = c.r[1] + c.r[3] / 2, top = topAt(cx, cy);
          const seen = top && (covers(el, top) || covers(top, el));
          ev(seen ? 'pop-in' : 'hidden-in', c, { was: ps, top: top ? label(top) : null });
        }
        if (p && p.o > .5 && c.o > .5) {
          const d = Math.max(Math.abs(c.r[0] - p.r[0]), Math.abs(c.r[1] - p.r[1]), Math.abs(c.r[3] - p.r[3]));
          const lm = lastMove.get(id) || 0;
          if (d >= 6 && lm < .6) pend.push({ id, to: c.r, ev: { kind: 'jump', t: +t.toFixed(0), stage: W.__stage, l: c.l, txt: c.t, from: p.r, r: c.r, d: +d.toFixed(1) } });
          lastMove.set(id, d);
          if (p.o > .85 && c.o > .85 && p.t !== c.t && p.t && c.t && !/^INPUT/i.test(c.l) && !c.l.startsWith('input')) ev('swap', c, { from: p.t });
        }
      }
      for (const [id, p] of prev) {
        const c = cur.get(id);
        if (p.o > .85 && (!c || c.o < .15)) {
          if ((curBySig.get(sig(p)) || []).some((x) => near(x.r, p.r))) continue;
          if ([...cur.values()].some((x) => x.o > .85 && x.l.split('.')[0] === p.l.split('.')[0] && near(x.r, p.r, 4))) continue; // swapped in place (counted above)
          const top = topAt(p.r[0] + p.r[2] / 2, p.r[1] + p.r[3] / 2), tid = top ? ids.get(top) : null;
          const under = top && tid && prev.get(tid)?.o > .85 && cur.get(tid)?.o > .85; // something that was already on top of it there
          ev(under ? 'hidden-out' : 'pop-out', p, { now: c ? c.o : null, top: top ? label(top) : null });
        }
      }
    }
    // the same measure taken inside the card screen's own frame callback (after both documents have updated this frame)
    try { const fr = host.shadowRoot.querySelector('iframe.cframe'), cw = fr?.contentWindow;
      if (cw && cw.document?.getElementById("bk") && !cw.document.__inner) { cw.document.__inner = true; const pf = fr;
        const tick = () => { try { const st = cw.document.getElementById('bk')?.shadowRoot?.querySelector('.step'), co = st?.querySelector('.cardopt');
          if (co && pf.isConnected) (W.__scr2 ||= []).push([+performance.now().toFixed(0), W.__stage.slice(0, 1), +(pf.getBoundingClientRect().top + co.getBoundingClientRect().top).toFixed(1)]); } catch {}
          if (!W.__stop && pf.isConnected) cw.requestAnimationFrame(tick); };
        cw.requestAnimationFrame(tick); } } catch {}
    // layout trace: the card screen's top-level blocks, every frame
    try { const fr = host.shadowRoot.querySelector('iframe.cframe'); const st = fr?.contentDocument?.getElementById('bk')?.shadowRoot?.querySelector('.step');
      if (st) { const ft = fr.getBoundingClientRect().top, co = st.querySelector('.cardopt'), cf = st.querySelector('.cfoot1');
        (W.__scr ||= []).push([+t.toFixed(0), W.__stage.slice(0, 1), co ? +(ft + co.getBoundingClientRect().top).toFixed(1) : null, cf ? +(ft + cf.getBoundingClientRect().top).toFixed(1) : null]);
        const k = [...st.children].map((c) => (c.className || c.tagName).toString().split(' ')[0] + ':' + c.getBoundingClientRect().top.toFixed(1) + '/' + c.getBoundingClientRect().height.toFixed(1)).join(' ');
        if (k !== W.__lastTrace) { (W.__trace ||= []).push({ t: +t.toFixed(0), stage: W.__stage, k }); W.__lastTrace = k; } } } catch {}
    prev = cur;
    if (!W.__stop) requestAnimationFrame(loop);
  };
  requestAnimationFrame(loop);
};

const out = []; const log = (s) => { out.push(s); console.log(s); };
let pass = 0, fail = 0;
const check = (name, ok, detail = '') => { ok ? pass++ : fail++; log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  (' + detail + ')' : ''}`); };

// the wave's changing line, every frame inside the card screen: each line's words and how strongly it shows
const SUBWATCH = () => { const r = document.getElementById('bk')?.shadowRoot; const log = parent.__sub = []; // (kept in the page: the card screen is gone by the thank-you)
  const s = () => { const sub = r?.querySelector('.step .sub'); if (sub) for (const sp of sub.querySelectorAll(':scope > span')) log.push([Math.round(performance.now()), sp.textContent.trim(), +getComputedStyle(sp).opacity, sp.classList.contains('going') ? 1 : 0]);
    if (!parent.__subStop) requestAnimationFrame(s); }; requestAnimationFrame(s); };

async function walk(look, preset) {
  await freshHolds(); _resetCounts(); await sql('delete from limit_hits'); await fund(SUP, 0n);
  const ctx = await browser.newContext(LOOKS[look]);
  await standIns(ctx, preset);
  const p = await ctx.newPage();
  p.on('pageerror', (e) => log('  page error: ' + e.message));
  await p.goto(`${base}/demo?app=app_demo#backd-card-test`);
  await p.waitForFunction(() => !!document.querySelector('backd-support')?.shadowRoot?.querySelector('.launch'));
  await p.evaluate(RECORDER);
  const stage = (s) => p.evaluate((s) => { window.__stage = s; }, s);
  const sr = 'backd-support >> ';
  await stage('0 open popup');
  await p.evaluate(() => document.querySelector('backd-support').open());
  await p.waitForTimeout(900);
  await stage('1 pick amount + email');
  await p.locator(sr + '.seg button').nth(preset).click();
  await p.waitForTimeout(300);
  await p.locator(sr + '#bk-email').fill('sam@example.com');
  await p.waitForTimeout(300);
  await stage('2 continue -> pay step');
  await p.locator(sr + '[data-form="amount"] .bk-btn').click();
  await p.locator(sr + '.cardopt [data-act="card"]').waitFor({ timeout: 15000 });
  await p.waitForTimeout(1200);
  await stage('3 tap Pay by Card -> card screen');
  await p.locator(sr + '[data-act="card"]').click();
  const f = p.frameLocator(sr + 'iframe.cframe');
  await f.locator('#bk >> #ccode:not([disabled])').waitFor({ timeout: 15000 });
  await p.waitForTimeout(1200);
  await stage('4 email code typed');
  await f.locator('#bk >> #ccode').pressSequentially('000000', { delay: 90 });
  await f.locator('#bk >> #cphone:not([disabled])').waitFor({ timeout: 10000 });
  await p.waitForTimeout(1500);
  await stage('5 mobile typed -> texted code box');
  await f.locator('#bk >> #cphone').pressSequentially('0005550100', { delay: 90 });
  await f.locator('#bk >> #pcode').waitFor({ timeout: 10000 });
  await p.waitForTimeout(1500);
  await stage('6 texted code typed -> Apple Pay button');
  await f.locator('#bk >> #pcode').pressSequentially('000000', { delay: 90 });
  await f.locator('#bk >> iframe.cbframe').waitFor({ timeout: 10000, state: 'attached' });
  await p.waitForTimeout(2500);
  const shown = { test: await f.locator('#bk >> .tst').count(), rhgo: await f.locator('#bk >> .rhgo [data-act="rehearse"]').count() };
  await stage('7 Apple Pay cannot finish -> test sheet');
  await f.frameLocator('#bk >> iframe.cbframe').locator('body').evaluate(() => {
    parent.postMessage(JSON.stringify({ eventName: 'onramp_api.validate_merchant_error', data: { errorCode: 'ERROR_CODE_GUEST_APPLE_PAY_MERCHANT_VALIDATION_FAILED' } }), '*');
    setTimeout(() => parent.postMessage(JSON.stringify({ eventName: 'onramp_api.cancel' }), '*'), 150); });
  await f.locator('#bk >> .tsheet.on [data-sheet="go"]').waitFor({ timeout: 8000 });
  await p.waitForTimeout(1500);
  await stage('8 Confirm -> wave');
  const cardFrame = p.frames().find((x) => x.url().includes('/card/frame'));
  await cardFrame.evaluate(SUBWATCH);
  await f.locator('#bk >> [data-sheet="go"]').click();
  // two separate flows (2026-12-21): the funding ends on "Added to your wallet"; the supporter's own tap sends it
  await f.locator('#bk >> [data-act="send"]:not([disabled])').waitFor({ timeout: 30000 }).catch(() => {});
  await p.waitForTimeout(1500);
  const funded = (await f.locator('#bk >> .step').innerText().catch(() => '')).replace(/\s+/g, ' ');
  await stage('8b Send to the app tap -> sending');
  await f.locator('#bk >> [data-act="send"]').click().catch(() => {});
  const thanked = await p.locator(sr + 'h2:has-text("Thank you for your support")').waitFor({ timeout: 60000 }).then(() => true).catch(() => false);
  await stage('9 thank-you');
  await p.waitForTimeout(1500);
  const sub = await p.evaluate(() => { window.__subStop = true; return window.__sub || []; });
  const res = await p.evaluate(() => { window.__stop = true; return { ev: window.__ev, card: window.__card, frames: window.__frames, err: window.__err, scr: window.__scr, scr2: window.__scr2 }; });
  await ctx.close();
  return { ...res, sub, shown, thanked, funded };
}

async function standIns(ctx, preset) {
  await ctx.route('https://api.cdp.coinbase.com/**', (r) => {
    const u = new URL(r.request().url());
    if (/\/config$/.test(u.pathname)) return r.fulfill({ json: {} });
    if (/\/auth\/init$/.test(u.pathname)) return setTimeout(() => r.fulfill({ json: { flowId: 'flow-test' } }), 600);
    if (/\/auth\/refresh$/.test(u.pathname)) return r.fulfill({ status: 401, json: {} });
    if (/\/auth\/verify\/email$/.test(u.pathname)) return setTimeout(() => r.request().postDataJSON()?.otp === '000000' ? r.fulfill({ json: SIGNED_IN }) : r.fulfill({ status: 400, json: { errorType: 'invalid_otp' } }), 500);
    if (/\/wallet-secrets(\?|$)/.test(u.pathname) || /\/auth\/mfa(\?|$)/.test(u.pathname)) return r.fulfill({ json: {} });
    if (/\/solana\/sign\/transaction(\?|$)/.test(u.pathname)) return setTimeout(() => r.fulfill({ json: { signedTransaction: r.request().postDataJSON()?.transaction } }), 700);
    return r.fulfill({ status: 404, json: {} });
  });
  // Coinbase's Apple Pay button, stood in: grey while loading, white once drawn (as Coinbase's)
  await ctx.route('https://pay.coinbase.com/**', (r) => r.fulfill({ contentType: 'text/html',
    body: `<body style="margin:0;background:#333;color:#fff;font:600 16px sans-serif;display:grid;place-items:center;height:100vh">loading</body><script>const say = (n, d) => parent.postMessage(JSON.stringify({ eventName: n, data: d }), "*"); say("onramp_api.load_pending");
      setTimeout(() => { document.body.style.background = "#fff"; document.body.style.color = "#000"; document.body.textContent = "Apple Pay (stand-in)"; say("onramp_api.load_success"); }, 900);</script>` }));
  await ctx.addInitScript(() => { window.ApplePaySession = { canMakePayments: () => true }; });
  // after the test sheet's Confirm: the rehearsal order is "paid", then Coinbase is "arriving", then the USDC is "ready" (as on test money)
  let statusN = 0, sentAt = 0;
  await ctx.route('**/v1/card/order', (r) => r.request().postDataJSON()?.rehearsal ? setTimeout(() => r.fulfill({ json: { orderId: 'rehearsal-smooth', paid: true, rehearsal: true } }), 300) : r.continue());
  await ctx.route('**/v1/card/order-status', async (r) => { statusN++; if (statusN >= 2) await fund(SUP, BigInt([5, 10, 20][preset]) * 1_000_000n); return r.fulfill({ json: { status: statusN >= 2 ? 'ready' : 'arriving' } }); });
  await ctx.route('**/v1/pay-covered', (r) => { sentAt = Date.now(); return setTimeout(() => r.fulfill({ json: { ok: true } }), 400); });
  await ctx.route('**/v1/pay-status', (r) => sentAt && Date.now() - sentAt > 2500 ? r.fulfill({ json: { status: 'paid', email: 'sam@example.com', unlockToken: 'tok-unlock' } }) : r.continue());
}

// the card's height within one stage: how far it grew and how far it shrank in all (a smooth step goes one way only)
const heightWays = (res, st) => { const c = res.card.filter((x) => x.stage.startsWith(st)); let up = 0, down = 0;
  const all = res.card; const i0 = all.indexOf(c[0]); const seq = i0 > 0 ? [all[i0 - 1], ...c] : c;
  for (let i = 1; i < seq.length; i++) { const d = seq[i].r[3] - seq[i - 1].r[3]; if (d > 0) up += d; else down -= d; }
  const steps = seq.slice(1).map((x, i) => Math.abs(x.r[3] - seq[i].r[3]));
  return { up: +up.toFixed(1), down: +down.toFixed(1), frames: steps.length, maxStep: +Math.max(0, ...steps).toFixed(1) }; };
// the card screen's button row on screen, frame by frame, within one stage (both the popup's and the card screen's own frames)
const rowMoves = (res, st) => { const m = {}; for (const [k, s] of [['popup', res.scr || []], ['card', res.scr2 || []]]) { const w = s.filter((x) => x[1] === st && x[2] != null); let mx = 0;
  for (let i = 1; i < w.length; i++) mx = Math.max(mx, Math.abs(w[i][2] - w[i - 1][2])); m[k] = +mx.toFixed(1); m[k + 'Frames'] = w.length; } return m; };
const evs = (res, kind, stages) => res.ev.filter((e) => e.kind === kind && stages.includes(e.stage[0]));
const brief = (list) => list.slice(0, 4).map((e) => `${e.stage[0]} ${e.l} "${e.txt}"`).join('; ');

for (const [look, preset] of [['phone-dark', 0], ['desk-light', 1]]) {
  const usd = [5, 10, 20][preset];
  log(`\n-- ${look}, $${usd} on the test link --`);
  const res = await walk(look, preset);
  check('funding ends on its own screen: "Added to your wallet", Send to Acme waits for a tap (two separate flows)', /Added to your wallet/.test(res.funded) && /Send to Acme/.test(res.funded), res.funded.slice(0, 120));
  const sendMove = heightWays(res, '8b');
  check('Send tap -> sending: the card never shrinks then grows back', Math.min(sendMove.up, sendMove.down) < 1, JSON.stringify(sendMove));
  check('the whole flow ran to the thank-you', res.thanked && !res.err && res.frames > 600, `${res.frames} frames${res.err ? ' ' + res.err : ''}`);
  const open = heightWays(res, '3');
  check('card screen opens in one move: the card only grows (it used to shrink ~20px and grow back when the email code arrived)', open.up > 20 && open.down < 1, JSON.stringify(open));
  const email = heightWays(res, '4'), emailRow = rowMoves(res, '4');
  check('email code confirmed: the card eases one way only', email.down > 20 && email.up < 1 && email.frames > 8, JSON.stringify(email));
  check('...and nothing under the closing code box moves on screen: the button row holds still in every frame (it shook 6-7px and settled back)', emailRow.cardFrames > 20 && emailRow.card <= .6 && emailRow.popup <= .6, JSON.stringify(emailRow));
  const mob = heightWays(res, '5'), mobRow = rowMoves(res, '5');
  check('mobile number into its code box: the card keeps its size and the button row never moves', mob.up < .5 && mob.down < .5 && mobRow.card <= .3 && mobRow.popup <= .3, JSON.stringify({ mob, mobRow }));
  const ap = heightWays(res, '6');
  check(`both codes in -> Coinbase's Apple Pay button: the card changes size once, one way, eased (it shrank ~75px then grew ~50px back)`, Math.min(ap.up, ap.down) < 1 && Math.max(ap.up, ap.down) > 5 && ap.maxStep < Math.max(ap.up, ap.down) / 2, JSON.stringify(ap));
  check(`...with "Continue on test money" under it${usd > 5 ? ' and the test-money line above it' : ''} (opened in the same move)`, res.shown.rhgo === 1 && res.shown.test === (usd > 5 ? 1 : 0), JSON.stringify(res.shown));
  const jumps = evs(res, 'jump', '34567');
  check('nothing on the card screen jumps in one frame (the Back link jumped 37px sideways when "Not you?" came in)', jumps.length === 0, brief(jumps));
  const popIn = evs(res, 'pop-in', '456').filter((e) => !/\.kept\b|\.ph-in\b|^i\b/.test(e.l));
  check('no words or lines appear in one frame on the codes screen (a confirmed box\'s check line and words fade in)', popIn.length === 0, brief(popIn));
  // the wave's line: each line that leaves fades out first (it used to vanish in one frame)
  const gone = []; const byText = new Map(); for (const [t, txt, o] of res.sub) byText.set(txt, [t, o]);
  const lastT = res.sub.at(-1)?.[0] ?? 0; for (const [txt, [t, o]] of byText) if (t < lastT - 50 && o > .3) gone.push(`${txt} @${o}`);
  check('wave screen: its line under the circle cross-fades when it changes (never vanishes in one frame)', byText.size >= 2 && gone.length === 0, `${byText.size} lines${gone.length ? '; vanished: ' + gone.join(', ') : ''}`);
}

log('\n-- "Not you?" under Coinbase\'s Apple Pay button --');
{
  await freshHolds(); _resetCounts(); await sql('delete from limit_hits'); await fund(SUP, 0n);
  const ctx = await browser.newContext(LOOKS['phone-light']);
  await standIns(ctx, 0);
  const p = await ctx.newPage();
  await p.goto(`${base}/demo?app=app_demo#backd-card-test`);
  await p.waitForFunction(() => !!document.querySelector('backd-support')?.shadowRoot?.querySelector('.launch'));
  const sr = 'backd-support >> ';
  await p.evaluate(() => document.querySelector('backd-support').open());
  await p.locator(sr + '.seg button').first().click();
  await p.locator(sr + '#bk-email').fill('sam@example.com');
  await p.locator(sr + '[data-form="amount"] .bk-btn').click();
  await p.locator(sr + '.cardopt [data-act="card"]').waitFor({ timeout: 15000 });
  await p.locator(sr + '[data-act="card"]').click();
  const f = p.frameLocator(sr + 'iframe.cframe');
  await f.locator('#bk >> #ccode:not([disabled])').waitFor({ timeout: 15000 });
  await f.locator('#bk >> #ccode').fill('000000');
  await f.locator('#bk >> #cphone:not([disabled])').waitFor({ timeout: 10000 });
  await f.locator('#bk >> #cphone').fill('0005550100');
  await f.locator('#bk >> #pcode').waitFor({ timeout: 10000 });
  await f.locator('#bk >> #pcode').fill('000000');
  await f.locator('#bk >> iframe.cbframe').waitFor({ timeout: 10000, state: 'attached' });
  await p.waitForTimeout(1500);
  const before = { frame: await f.locator('#bk >> iframe.cbframe').count(), notYou: await f.locator('#bk >> [data-act="not-you"]').count(), back: await f.locator('#bk >> [data-act="back"]').count() };
  check('under Coinbase\'s Apple Pay button: one footer, "Not you? · Back", as on the codes screen', before.frame === 1 && before.notYou === 1 && before.back === 1, JSON.stringify(before));
  await f.locator('#bk >> [data-act="not-you"]').click({ timeout: 5000 }).catch(() => {});
  await f.locator('#bk >> #ccode').waitFor({ timeout: 10000 }).catch(() => {});
  await p.waitForTimeout(1200);
  const after = { frame: await f.locator('#bk >> iframe.cbframe').count(), email: await f.locator('#bk >> #ccode').count(), ticks: await f.locator('#bk >> .done1').count(), notYou: await f.locator('#bk >> [data-act="not-you"]').count(),
    order: await f.locator("body").evaluate(() => JSON.parse(localStorage.getItem("backd:card:order") || "null") ? 1 : 0, null, { timeout: 5000 }).catch(() => -1) };
  check('..."Not you?" there takes the button away and starts the codes over (email code asked again, nothing remembered, no order kept)', after.frame === 0 && after.email === 1 && after.ticks === 0 && after.notYou === 0 && after.order === 0, JSON.stringify(after));
  await ctx.close();
}

log(`\n${pass}/${pass + fail} passed`);
fs.writeFileSync('test/card-smooth-log.txt', out.join('\n') + '\n');
await browser.close();
await srv.close();
fs.existsSync(process.env.BACKD_DB) && fs.unlinkSync(process.env.BACKD_DB);
process.exit(fail ? 1 : 0);
