// Backd dashboard (browser). Four screens: sign in, supporters, settings, first visit.
// Wallets are found through the open Wallet Standard (Phantom, Solflare, Backpack and others).
// The wallet only ever signs plain text (see siws.mjs). This page never asks for a transaction.
// Everything from the server is put on the page as text (no HTML), so nothing in it can run.
import { getWallets } from '/widget/wallet-standard.mjs';
import { signInText } from '/dashboard/siws.mjs';

const root = document.getElementById('app');
const state = { me: null, appId: null, tab: 'supporters', app: null, wallet: null, poll: null, sample: false };

// ---------- sample dashboard ----------
// A look at a busy dashboard for a developer with no app yet. Made up in this page only: nothing is
// saved, nothing is sent to Backd, no app is registered, and it disappears when you leave it.
const SAMPLE_PEOPLE = [['maya.chen', 25, 2], ['jordan.lee', 10, 5], ['priya.n', 5, 8], ['sam.okafor', 50, 11], ['lucas.martin', 5, 14],
  ['ava.r', 15, 17], ['noah.k', 5, 21], ['emma.dubois', 20, 26], ['leo.santos', 5, 29], ['chloe.w', 10, 34], ['ben.ito', 5, 41], ['zoe.m', 25, 52]];
function sampleApp() {
  const D = 864e5, t = Date.now();
  const supporters = SAMPLE_PEOPLE.map(([who, amount, daysAgo]) => {
    const until = t - daysAgo * D + 30 * D;
    return { email: `${who}@example.com`, lastAmount: amount, active: until > t, activeUntil: new Date(until).toISOString() };
  });
  const live = supporters.filter(s => s.active);
  return { appId: 'sample', name: 'Sample app', wallet: state.me.wallet, minAmount: 1, accent: 'rainbow', setupPrompt: state.me.setupPrompt,
    activeSupporters: live.length, usdcLast30Days: live.reduce((n, s) => n + s.lastAmount, 0),
    paidLast30Days: live.map(s => [Date.parse(s.activeUntil) - 30 * D, s.lastAmount]).sort((x, y) => x[0] - y[0]), supporters, total: supporters.length };
}
function openSample() { stopPoll(); state.sample = true; state.app = sampleApp(); state.appId = 'sample'; state.tab = 'supporters'; setAccent('rainbow'); render(); window.scrollTo(0, 0); }
function closeSample() { state.sample = false; state.app = null; state.appId = null; setAccent('rainbow'); render(); window.scrollTo(0, 0); }
// In the sample, buttons that would change something just say so.
const sampleOnly = () => { if (state.sample) toast('Sample only. Nothing was changed.'); return state.sample; };

// ---------- small helpers ----------
function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const k of kids.flat()) if (k != null && k !== false) el.append(k instanceof Node ? k : String(k));
  return el;
}
// The shared Swirl loader (style: /dashboard/swirl.css, from src/widget/swirl.mjs). Hidden from screen readers: the words beside it say what is happening.
const swirl = () => h('span', { class: 'bk-swirl', 'aria-hidden': 'true' }, Array.from({ length: 8 }, () => h('i')));
function logo(id, cls, label) {
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg'), use = document.createElementNS(NS, 'use');
  svg.setAttribute('class', `logo ${cls}`); svg.setAttribute('role', 'img'); svg.setAttribute('aria-label', label ?? 'Backd');
  use.setAttribute('href', `#${id}`); svg.append(use); return svg;
}
// "Backd" inside a title drawn as the logo, like the public site's .inline-logo: the word stays as text
// (screen readers, search, copy-paste), only its ink is hidden and the logo is drawn over it.
function inlineLogo() {
  const svg = logo('logo', 'ink'); svg.removeAttribute('role'); svg.removeAttribute('aria-label'); svg.setAttribute('aria-hidden', 'true');
  return h('span', { class: 'inline-logo' }, 'Backd', svg);
}
const short = w => `${w.slice(0, 4)}…${w.slice(-4)}`;
const money = n => `$${Number.isInteger(n) ? n : n.toFixed(2)}`;
const day = iso => new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
// Accent: rainbow (default) keeps the black-and-white look with the rainbow glow; a colour tints the glow, tab and buttons.
const ACCENTS = ['rainbow', 'navy', 'blue', 'violet', 'green', 'orange', 'pink'];
const setAccent = a => { document.documentElement.dataset.accent = ACCENTS.includes(a) ? a : 'rainbow'; };
const initial = email => (email.match(/[a-z0-9]/i)?.[0] ?? '?').toUpperCase();
const b64 = u8 => { let s = ''; for (const c of u8) s += String.fromCharCode(c); return btoa(s); };
const store = { get: k => { try { return localStorage.getItem(k); } catch { return null; } }, set: (k, v) => { try { localStorage.setItem(k, v); } catch {} } };
function toast(text) {
  document.querySelector('.toast')?.remove();
  const t = h('div', { class: 'toast', role: 'status' }, text); document.body.append(t);
  setTimeout(() => t.remove(), 2600);
}
async function copy(text, btn, label) {
  try { await navigator.clipboard.writeText(text); btn.textContent = 'Copied'; }
  catch { btn.textContent = 'Select and copy'; }
  setTimeout(() => (btn.textContent = label), 1600);
}

async function api(name, body = {}) {
  const r = await fetch(`/v1/dash/${name}`, { method: 'POST', credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(j.message || 'Something went wrong. Try again'), { code: j.error, status: r.status });
  return j;
}

// ---------- wallets ----------
const walletsApi = getWallets();
const usable = () => walletsApi.get().filter(w => w.chains.some(c => c.startsWith('solana:'))
  && (w.features['solana:signMessage'] || w.features['solana:signIn']) && w.features['standard:connect']);
const pickRemembered = () => usable().find(w => w.name === store.get('backd-wallet')) ?? (usable().length === 1 ? usable()[0] : null);

async function accountOf(wallet, want) {
  const has = () => wallet.accounts.find(a => !want || a.address === want);
  let acct = has();
  if (!acct) { try { await wallet.features['standard:connect'].connect({ silent: true }); } catch {} acct = has(); }
  if (!acct) { await wallet.features['standard:connect'].connect(); acct = has(); }
  if (!acct) throw new Error(want ? `Switch ${wallet.name} to ${short(want)}, then try again` : `${wallet.name} did not share an account`);
  return acct;
}
// Sign Backd's message with this account. Plain text only: never a transaction.
async function signFields(wallet, account, fields) {
  if (!wallet.features['solana:signMessage']) throw new Error(`${wallet.name} can't sign messages. Try another wallet`);
  const message = new TextEncoder().encode(signInText({ ...fields, address: account.address }));
  const [out] = await wallet.features['solana:signMessage'].signMessage({ account, message });
  return { nonce: fields.nonce, signedMessage: b64(out.signedMessage), signature: b64(out.signature) };
}

async function signIn(wallet, note) {
  note.className = 'note'; note.textContent = `Check ${wallet.name}: sign the message to continue.`;
  try {
    let done = false;
    // One step where the wallet supports it (Sign In With Solana), else connect + sign the same text.
    if (wallet.features['solana:signIn']) {
      const { fields } = await api('nonce', { purpose: 'signin' });
      const [out] = await wallet.features['solana:signIn'].signIn(fields);
      try {
        await api('signin', { nonce: fields.nonce, account: out.account.address, signedMessage: b64(out.signedMessage), signature: b64(out.signature) });
        done = true;
      } catch (e) { if (e.code !== 'bad_signature' || !wallet.features['solana:signMessage']) throw e; }
    }
    if (!done) {
      const account = await accountOf(wallet);
      const { fields } = await api('nonce', { purpose: 'signin' });
      await api('signin', { account: account.address, ...(await signFields(wallet, account, fields)) });
    }
    store.set('backd-wallet', wallet.name);
    state.wallet = wallet;
    await start();
  } catch (e) {
    note.className = 'note err';
    note.textContent = /reject|denied|cancel/i.test(e.message) ? 'Sign-in cancelled. Nothing was signed.' : e.message;
  }
}

// Phones: a phone browser (Safari, Chrome) has no wallet inside it. The wallet app is asked through its
// documented links instead: it opens, the person approves, and it sends them back here (twice: once to
// share the address, once to sign). The pending sign-in is kept on Backd's server, tied to this browser
// by a cookie, so it survives the way back opening in a new tab. See phone-* in src/dash.mjs.
// Icons: the ones each wallet ships for "connect wallet" lists (from their official wallet-adapter packages), used only to name the wallet.
const WALLET_APPS = [['phantom', 'Phantom', '/dashboard/wallet-phantom.svg'], ['solflare', 'Solflare', '/dashboard/wallet-solflare.svg']];
const isPhone = () => /Android|iPhone|iPad|iPod/i.test(navigator.userAgent)
  || (navigator.maxTouchPoints > 1 && /Macintosh/.test(navigator.userAgent)); // iPadOS reports as a Mac
const PHONE_STEP = new URLSearchParams(location.search).get('wallet_step');
const ANSWER_KEYS = ['errorCode', 'errorMessage', 'nonce', 'data', 'phantom_encryption_public_key', 'solflare_encryption_public_key'];
const phoneNice = e => e.code === 'cancelled' || /reject|denied|cancel/i.test(e.message) ? 'Sign-in cancelled. Nothing was signed.' : e.message;

// Show the wallet apps. The links are real links (a tap on a link is what lets the phone open the app).
async function phoneWallets(list, note, go) {
  go.disabled = true;
  try {
    // Phantom's one-step sign-in is tried unless it failed on this phone before (see phone-start in src/dash.mjs)
    const { links, remembered } = await api('phone-start', { oneStep: store.get('backd-one-step') !== 'no' });
    const mark = () => store.set('backd-phone', String(Date.now()));
    const icon = name => WALLET_APPS.find(w => w[1] === name)?.[2];
    const all = () => WALLET_APPS.map(([id, name, src]) => h('a', { class: 'btn', href: links[id], onclick: mark }, h('img', { src, alt: '' }), name));
    if (remembered) {
      // This phone signed in with this wallet before: one trip to the wallet app, straight to signing.
      const other = h('button', { class: 'link', type: 'button', onclick: () => {
        list.replaceChildren(...all()); note.textContent = 'Your wallet app opens to confirm it\'s you, then brings you back here.'; } }, 'Use another wallet');
      list.replaceChildren(h('a', { class: 'btn', href: remembered.link, onclick: mark },
        icon(remembered.wallet) && h('img', { src: icon(remembered.wallet), alt: '' }), h('span', {}, `${remembered.wallet} · `, h('span', { class: 'nowrap' }, short(remembered.address)))), other);
      list.hidden = false; note.className = 'note in'; note.textContent = `${remembered.wallet} opens once to confirm it's you, then brings you back here.`;
      return;
    }
    list.replaceChildren(...all());
    list.hidden = false; note.className = 'note in'; note.textContent = 'Your wallet app opens to confirm it\'s you, then brings you back here.';
  } catch (e) { note.className = 'note err'; note.textContent = e.message; }
  finally { go.disabled = false; }
}

// Back from the wallet app. The answer is in the address bar: hand it to Backd, then clear the address bar.
async function phoneReturn() {
  const q = new URLSearchParams(location.search), body = {};
  for (const k of ANSWER_KEYS) if (q.has(k)) body[k] = q.get(k).slice(0, 4000);
  history.replaceState(null, '', location.pathname);
  try {
    if (PHONE_STEP === 'connect') {
      // a wallet error (not "cancel") on Phantom's one-step sign-in: use the two-step one on this phone from now on
      if (body.errorCode && body.errorCode !== '4001') store.set('backd-one-step', 'no');
      const r = await api('phone-connect', body);
      if (r.signedIn) { store.set('backd-phone', ''); return start(); }
      return phoneSignScreen(r);
    }
    if (PHONE_STEP === 'sign') { await api('phone-finish', body); store.set('backd-phone', ''); return start(); }
  } catch (e) { return signInScreen(phoneNice(e)); }
  return start();
}

// Between the two trips: the wallet shared its address; one tap to sign.
function phoneSignScreen({ wallet, address, link }) {
  const note = h('p', { class: 'note', role: 'status' }, 'Signing is not a payment and cannot move money.');
  root.replaceChildren(h('div', { class: 'signin phone' },
    logo('logo', 'full'),
    h('h1', {}, 'One more tap'),
    h('p', { class: 'lede' }, `${wallet} is connected as `, h('span', { class: 'nowrap' }, short(address)), '. Sign the message to finish.'),
    h('div', { class: 'go' }, h('a', { class: 'rb', href: link, onclick: () => store.set('backd-phone', String(Date.now())) }, h('span', {}, `Sign in with ${wallet}`)),
      h('div', { class: 'more' }, note)),
    h('p', { class: 'fine' }, 'By signing in you accept Backd\'s ', h('a', { href: '/terms' }, 'terms'), '.')));
}

// The way back from a wallet app can open in a new tab. When this older tab is looked at again, check
// whether that sign-in finished (same browser, same cookie) and catch up.
document.addEventListener('visibilitychange', async () => {
  const t = Number(store.get('backd-phone') || 0);
  if (document.visibilityState !== 'visible' || state.me || !t || Date.now() - t > 15 * 60e3) return;
  try { await api('me'); } catch { return; } // not signed in yet: leave this screen as it is
  start();
});

// ---------- screen 1: sign in ----------
function signInScreen(message, calm = false) {
  stopPoll();
  const note = h('p', { class: message ? (calm ? 'note in' : 'note err') : 'note', role: 'status' }, message ?? '');
  const list = h('div', { class: 'wallets', hidden: true });
  const go = h('button', { class: 'rb', type: 'button', onclick: () => {
    const ws = usable();
    if (!ws.length && isPhone()) return phoneWallets(list, note, go);
    if (!ws.length) { note.className = 'note err'; note.textContent = 'No Solana wallet found in this browser. Add a wallet extension, then try again.'; return; }
    if (ws.length === 1) return signIn(ws[0], note);
    list.replaceChildren(...ws.map(w => h('button', { class: 'btn', type: 'button', onclick: () => signIn(w, note) },
      w.icon ? h('img', { src: w.icon, alt: '' }) : null, w.name)));
    list.hidden = false; note.className = 'note in'; note.textContent = 'Pick the wallet you get paid into.';
  } }, h('span', {}, 'Sign in with your wallet'));
  // On a phone the wallet choices take their space from the start, so the whole stack is centred and nothing moves when they appear.
  root.replaceChildren(h('div', { class: isPhone() ? 'signin phone' : 'signin' },
    logo('logo', 'full'),
    h('h1', {}, 'Sign in'),
    h('p', { class: 'lede' }, 'Your wallet just confirms it\'s you. Nothing is paid.'),
    // wallet choices and notes sit under the button without taking space, so nothing above them moves
    h('div', { class: 'go' }, go, h('div', { class: 'more' }, list, note)),
    // one line of fine print at the foot of the page: signing in accepts the terms
    h('p', { class: 'fine' }, 'By signing in you accept Backd\'s ', h('a', { href: '/terms' }, 'terms'), '.')));
  if (!isPhone()) go.focus(); // no focus ring on a phone page that just opened
}

// ---------- shell ----------
function shell(content, { tabs = true } = {}) {
  const me = state.me, apps = me.apps;
  const name = !state.appId ? null : apps.length > 1
    ? h('select', { 'aria-label': 'App', onchange: e => openApp(e.target.value) },
      apps.map(a => h('option', { value: a.appId, selected: a.appId === state.appId }, a.name)))
    : h('span', { class: 'name' }, apps.find(a => a.appId === state.appId)?.name ?? '');
  const name2 = state.sample ? h('span', { class: 'name' }, state.app.name) : name;
  const tab = (id, label) => h('button', { type: 'button', role: 'tab', 'aria-selected': String(state.tab === id),
    onclick: () => { state.tab = id; render(); } }, label);
  root.replaceChildren(
    h('header', { class: 'top' }, h('div', { class: 'wrap' },
      h('div', { class: 'bar' }, logo('mark', 'mark'), name2 && h('span', { class: 'sep', 'aria-hidden': 'true' }, '/'), name2,
        h('span', { class: 'who', title: me.wallet }, short(me.wallet)),
        h('button', { class: 'link out', type: 'button', onclick: signOut }, 'Sign out')),
      tabs && h('nav', { class: 'tabs', role: 'tablist' }, tab('supporters', 'Supporters'), tab('settings', 'Settings')))),
    h('main', { class: 'wrap' }, state.sample && h('div', { class: 'sample', role: 'note' },
      h('p', {}, h('b', {}, 'Sample data. '), 'Made-up supporters so you can see the dashboard. Nothing here is real or saved.'),
      h('button', { class: 'btn', type: 'button', onclick: closeSample }, 'Back to setup')), content));
}

// ---------- screen 2: supporters ----------
function supportersScreen() {
  const a = state.app;
  const body = h('tbody');
  const fill = q => {
    const rows = a.supporters.filter(s => !q || s.email.includes(q.trim().toLowerCase()));
    body.replaceChildren(...rows.map(s => h('tr', {},
      h('td', { class: s.active ? '' : 'off' }, h('span', { class: 'av', 'aria-hidden': 'true' }, initial(s.email)), s.email),
      h('td', { class: s.active ? '' : 'off' }, s.lastAmount == null ? '' : money(s.lastAmount)),
      h('td', { class: s.active ? '' : 'off', title: s.active ? 'Access until' : 'Access ended' }, s.active ? h('span', { class: 'until' }, day(s.activeUntil)) : `Ended ${day(s.activeUntil)}`))));
    if (!rows.length && a.supporters.length) body.append(h('tr', {}, h('td', { colspan: '3', class: 'off' }, 'No supporter with that email.')));
  };
  fill('');
  const list = a.supporters.length
    ? [h('div', { class: 'listhead' }, h('h2', {}, 'Supporters'),
        h('input', { class: 'search', type: 'search', placeholder: 'Search by email', 'aria-label': 'Search by email', oninput: e => fill(e.target.value) })),
       h('table', {}, h('thead', {}, h('tr', {}, h('th', {}, 'Supporter'), h('th', {}, 'Last'), h('th', {}, 'Until'))), body),
       a.total > a.supporters.length && h('p', { class: 'more' }, `Showing ${a.supporters.length} of ${a.total}.`)]
    : [h('p', { class: 'empty' }, `No supporters yet. When someone supports ${a.name}, they show up here.`)];
  shell([h('div', { class: 'stats' },
    h('div', { class: 'stat' }, h('img', { src: '/dashboard/icon-people.svg', alt: '', width: '96', height: '96' }),
      h('b', {}, String(a.activeSupporters)), h('small', {}, 'Active supporters')),
    h('div', { class: 'stat' }, h('img', { src: '/dashboard/icon-coin.svg', alt: '', width: '96', height: '96' }),
      h('b', {}, money(a.usdcLast30Days), h('span', { class: 'unit' }, 'USDC')), h('small', {}, 'Sent to your wallet, last 30 days'))), paidChart(a), ...list]);
}

// ---------- the graph: USDC sent to the wallet over the last 30 days, added up day by day ----------
// Our own small SVG chart (no library). It ends on the same number as the card above it.
// Hover or drag to read a day; arrow keys work too. A hidden table gives screen readers every day.
const SVG = 'http://www.w3.org/2000/svg';
function s(tag, attrs = {}) { const el = document.createElementNS(SVG, tag); for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v); return el; }
const dayStart = t => { const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime(); };
const cents = n => Math.round(n * 1e6) / 1e6;
// 31 local days, today last. The server sends [time, USDC] summed per 15 minutes; the start of the oldest day
// that falls inside the 30-day window counts on that day, so the line ends on the card's total.
function dailyTotals(paid, t = Date.now()) {
  const today = dayStart(t), days = [];
  for (let i = 30; i >= 0; i--) { const d = new Date(today); d.setDate(d.getDate() - i); days.push({ at: d.getTime(), amount: 0, total: 0 }); }
  const index = new Map(days.map((d, i) => [d.at, i]));
  for (const [at, usdc] of paid ?? []) {
    const i = index.get(dayStart(at)) ?? (at < days[0].at ? 0 : null);
    if (i != null) days[i].amount = cents(days[i].amount + Number(usdc));
  }
  let run = 0; for (const d of days) d.total = run = cents(run + d.amount);
  return days;
}
// Clean gridlines from zero: the smallest step of 1, 2, 2.5 or 5 (times 10^n) that fits in 4 rows or fewer.
function niceMax(high) {
  const mag = 10 ** Math.floor(Math.log10(Math.max(high, 1) / 4));
  for (const f of [1, 2, 2.5, 5, 10]) { const step = f * mag, top = Math.ceil(high / step) * step; if (top / step <= 4) return { top, step }; }
  return { top: high, step: high };
}
// Smooth line that never swings past the data (monotone cubic, Fritsch and Carlson), as Bezier curves.
function smooth(pts) {
  const n = pts.length; if (n < 2) return '';
  const m = []; for (let i = 0; i < n - 1; i++) m.push((pts[i + 1][1] - pts[i][1]) / (pts[i + 1][0] - pts[i][0]));
  const tan = [m[0]];
  for (let i = 1; i < n - 1; i++) {
    const a = pts[i][0] - pts[i - 1][0], b = pts[i + 1][0] - pts[i][0];
    tan.push(m[i - 1] * m[i] <= 0 ? 0 : 3 * (a + b) / ((2 * b + a) / m[i - 1] + (b + 2 * a) / m[i]));
  }
  tan.push(m[n - 2]);
  let d = `M${pts[0][0].toFixed(1)},${pts[0][1].toFixed(1)}`;
  for (let i = 0; i < n - 1; i++) {
    const [x0, y0] = pts[i], [x1, y1] = pts[i + 1], k = (x1 - x0) / 3;
    d += `C${(x0 + k).toFixed(1)},${(y0 + tan[i] * k).toFixed(1)} ${(x1 - k).toFixed(1)},${(y1 - tan[i + 1] * k).toFixed(1)} ${x1.toFixed(1)},${y1.toFixed(1)}`;
  }
  return d;
}
function paidChart(a) {
  const days = dailyTotals(a.paidLast30Days), last = days.length - 1, empty = days[last].total === 0;
  const md = at => new Date(at).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  const long = (at, i) => i === last ? 'Today' : new Date(at).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
  const usd = n => `$${Number.isInteger(n) ? n : n.toFixed(2)}`;
  const TOP = 14, GUTTER = 52;
  const grid = s('svg', { class: 'grid', 'aria-hidden': 'true' });
  const ink = s('svg', { 'aria-hidden': 'true' });
  const end = s('circle', { class: 'end', r: '4.5' });
  // crosshair and pin are plain boxes moved with CSS transforms, so they glide between days instead of jumping
  const cross = h('div', { class: 'cross', 'aria-hidden': 'true' }), pin = h('div', { class: 'pin', 'aria-hidden': 'true' });
  const axis = h('div', { class: 'axis', 'aria-hidden': 'true' });
  const ticks = h('div', { class: 'ticks', 'aria-hidden': 'true' });
  // the reading sits above the graph (never under a finger): the total, and the day or "today"
  const big = h('b', {}), sub = h('small', {});
  const readout = h('div', { class: 'readout', 'aria-hidden': 'true' }, big, sub);
  const plot = h('div', { class: 'plot', tabindex: empty ? null : '0', role: empty ? null : 'slider', 'aria-label': 'USDC sent to your wallet, by day. Use the arrow keys to read a day.',
    'aria-valuemin': '1', 'aria-valuemax': String(days.length), 'aria-orientation': 'horizontal' },
    grid, h('div', { class: 'ink' }, ink), cross, pin,
    empty && h('p', { class: 'nothing' }, 'No payments in the last 30 days yet.'));
  const fig = h('figure', { class: 'chart' }, plot, ticks, axis,
    h('table', { class: 'sr' }, h('caption', {}, 'USDC sent to your wallet, last 30 days'),
      h('thead', {}, h('tr', {}, h('th', { scope: 'col' }, 'Day'), h('th', { scope: 'col' }, 'That day'), h('th', { scope: 'col' }, 'Total so far'))),
      h('tbody', {}, days.map((d, i) => h('tr', {}, h('th', { scope: 'row' }, long(d.at, i)), h('td', {}, usd(d.amount)), h('td', {}, usd(d.total)))))));
  let W = 0, H = 0, active = null, X = () => 0, Y = () => 0;
  const say = i => `${long(days[i].at, i)}: ${usd(days[i].total)} USDC in total${days[i].amount ? `, ${usd(days[i].amount)} that day` : ', nothing that day'}`;
  function draw() {
    const w = plot.clientWidth; if (!w) return;
    W = w - GUTTER; H = plot.clientHeight;
    const { top, step } = niceMax(days[last].total || 1);
    X = i => (i / last) * W; Y = v => TOP + (1 - v / top) * (H - TOP - 1);
    for (const svg of [grid, ink]) { svg.setAttribute('viewBox', `0 0 ${w} ${H}`); svg.setAttribute('width', w); svg.setAttribute('height', H); }
    grid.replaceChildren(); ticks.replaceChildren();
    for (let v = 0; v <= (empty ? 0 : top + step / 2); v += step) { // nothing yet: the baseline alone
      const y = Math.round(Y(v)) + .5;
      grid.append(s('line', { class: v === 0 ? 'base' : '', x1: 0, x2: W, y1: y, y2: y }));
      if (!empty) { const t = h('span', {}, usd(cents(v))); t.style.top = `${y}px`; ticks.append(t); } // CSSOM: the page's CSP allows no style attributes
    }
    if (!empty) {
      const pts = days.map((d, i) => [X(i), Y(d.total)]), line = smooth(pts);
      // colour runs left to right along the line (the brand's glow colours, or the app's own accent shades)
      const defs = s('defs'), stroke = s('linearGradient', { id: 'paid-line', gradientUnits: 'userSpaceOnUse', x1: 0, y1: 0, x2: W, y2: 0 });
      const fill = s('linearGradient', { id: 'paid-fill', x1: 0, y1: 0, x2: 0, y2: 1 });
      ['c1', 'c2', 'c3', 'c4', 'c5'].forEach((c, i) => stroke.append(s('stop', { offset: String(i / 4), class: c })));
      fill.append(s('stop', { offset: '0', class: 'f0' }), s('stop', { offset: '1', class: 'f1' }));
      const wash = s('linearGradient', { id: 'paid-wash', gradientUnits: 'userSpaceOnUse', x1: 0, y1: 0, x2: W, y2: 0 });
      ['c1', 'c2', 'c3', 'c4', 'c5'].forEach((c, i) => wash.append(s('stop', { offset: String(i / 4), class: c })));
      const mask = s('mask', { id: 'paid-mask' }); mask.append(s('rect', { x: 0, y: 0, width: W, height: H, fill: 'url(#paid-fill)' }));
      const blur = s('filter', { id: 'paid-blur', x: '-5%', y: '-50%', width: '110%', height: '200%' }); blur.append(s('feGaussianBlur', { stdDeviation: '4' }));
      defs.append(stroke, fill, wash, mask, blur);
      ink.replaceChildren(defs, s('path', { class: 'area', d: `${line}L${W},${H}L0,${H}Z`, fill: 'url(#paid-wash)', mask: 'url(#paid-mask)' }),
        s('path', { class: 'glow', d: line, stroke: 'url(#paid-line)', filter: 'url(#paid-blur)' }), s('path', { class: 'line', d: line, stroke: 'url(#paid-line)' }), end);
      end.setAttribute('cx', X(last)); end.setAttribute('cy', Y(days[last].total));
    }
    // dates under the plot: about one per 130px (at least 3), counted back from today so today always shows
    const room = Math.max(3, Math.floor(W / 130)), stride = Math.ceil(days.length / room);
    axis.replaceChildren(...days.map((d, i) => [d, i]).filter(([, i]) => (last - i) % stride === 0).map(([d, i]) => {
      const share = i / last;
      const label = h('span', {}, i === last ? 'Today' : md(d.at));
      label.style.left = `${share * W}px`; label.style.transform = `translateX(${-share * 100}%)`;
      return label;
    }));
    show(active, true);
  }
  function show(i, jump) {
    const was = active; active = i;
    plot.toggleAttribute('data-active', i != null);
    plot.setAttribute('aria-valuenow', String((i ?? last) + 1));
    plot.setAttribute('aria-valuetext', say(i ?? last));
    const k = i ?? last;
    big.textContent = usd(days[k].total); big.append(h('span', {}, ' USDC'));
    sub.textContent = i == null ? 'Total, last 30 days' : `${long(days[k].at, k)} · ${days[k].amount ? `+${usd(days[k].amount)} that day` : 'nothing that day'}`;
    if (i == null || empty || !W) return;
    // first touch lands straight on the day; after that the marks glide from day to day
    plot.toggleAttribute('data-jump', !!jump || was == null);
    cross.style.transform = `translateX(${Math.round(X(i))}px)`;
    pin.style.transform = `translate(${X(i)}px, ${Y(days[i].total)}px)`;
    if (was == null || jump) requestAnimationFrame(() => plot.removeAttribute('data-jump'));
  }
  const at = clientX => { const r = plot.getBoundingClientRect(); return Math.min(last, Math.max(0, Math.round(((clientX - r.left) / W) * last))); };
  if (!empty) {
    // a finger on the graph reads it and never scrolls the page (touch-action: none in the CSS); the pointer is
    // captured, so sliding past the edge keeps reading the first or last day instead of dropping out.
    let held = false;
    plot.addEventListener('pointerdown', e => {
      if (e.pointerType !== 'mouse') { held = true; try { plot.setPointerCapture(e.pointerId); } catch {} e.preventDefault(); }
      show(at(e.clientX));
    });
    plot.addEventListener('pointermove', e => { if (e.pointerType === 'mouse' || held) show(at(e.clientX)); });
    const lift = e => { if (e.pointerType !== 'mouse') { held = false; show(null); } };
    plot.addEventListener('pointerup', lift);
    plot.addEventListener('pointercancel', lift);
    plot.addEventListener('pointerleave', e => { if (e.pointerType === 'mouse') show(null); });
    plot.addEventListener('contextmenu', e => e.preventDefault()); // long press: no copy menu
    plot.addEventListener('blur', () => show(null));
    plot.addEventListener('keydown', e => {
      const from = active ?? last + 1;
      const next = { ArrowLeft: from - 1, ArrowDown: from - 1, ArrowRight: active == null ? last : from + 1, ArrowUp: active == null ? last : from + 1, Home: 0, End: last }[e.key];
      if (e.key === 'Escape' && active != null) { e.preventDefault(); return show(null); }
      if (next === undefined) return;
      e.preventDefault(); show(Math.min(last, Math.max(0, next)));
    });
  }
  show(null);
  // the plot draws in its own pixels: redraw when its width changes (and stop once the screen is gone)
  if (typeof ResizeObserver !== 'undefined') {
    let seen = 0;
    const ro = new ResizeObserver(() => { if (!fig.isConnected) return ro.disconnect(); if (plot.clientWidth !== seen) { seen = plot.clientWidth; draw(); } });
    ro.observe(plot);
  } else requestAnimationFrame(draw);
  return h('section', { class: 'trend' },
    h('div', { class: 'listhead' }, h('div', {}, h('h2', {}, 'Last 30 days'), h('p', {}, 'USDC sent to your wallet, added up day by day.')), !empty && readout), fig);
}

// ---------- screen 3: settings ----------
function row(title, line, side) {
  return h('div', { class: 'row' }, h('div', {}, h('h3', {}, title), h('p', {}, line)), h('div', { class: 'side' }, side));
}
function settingsScreen() {
  const a = state.app;
  const minSide = h('div', { class: 'side' });
  const showMin = () => minSide.replaceChildren(h('span', { class: 'val' }, `$${a.minAmount} USDC`),
    h('button', { class: 'btn', type: 'button', onclick: editMin }, 'Change'));
  function editMin() {
    const input = h('input', { class: 'field', type: 'text', inputmode: 'decimal', value: String(a.minAmount), 'aria-label': 'Minimum amount in USDC' });
    const err = h('p', { class: 'note err', hidden: true });
    const save = async () => {
      if (sampleOnly()) return showMin();
      try { const r = await api('minimum', { appId: a.appId, minAmount: input.value.trim() }); a.minAmount = r.minAmount; showMin(); toast('Minimum saved'); }
      catch (e) { if (e.status === 401) return signInScreen(); err.hidden = false; err.textContent = e.message; }
    };
    input.addEventListener('keydown', e => { if (e.key === 'Enter') save(); if (e.key === 'Escape') showMin(); });
    minSide.replaceChildren(h('div', { class: 'edit' }, input, h('button', { class: 'btn solid', type: 'button', onclick: save }, 'Save'),
      h('button', { class: 'link', type: 'button', onclick: showMin }, 'Cancel')), err);
    input.focus(); input.select();
  }
  showMin();
  const promptBtn = h('button', { class: 'btn solid', type: 'button', onclick: () => copy(a.setupPrompt, promptBtn, 'Copy prompt') }, 'Copy prompt');
  const idBtn = h('button', { class: 'btn', type: 'button', onclick: () => copy(a.appId, idBtn, 'Copy') }, 'Copy');
  const pick = h('div', { class: 'swatches', role: 'radiogroup', 'aria-label': 'Accent colour' },
    ACCENTS.map(name => h('button', { type: 'button', role: 'radio', class: `sw sw-${name}`, title: name[0].toUpperCase() + name.slice(1),
      'aria-label': name, 'aria-checked': String((a.accent ?? 'rainbow') === name), onclick: () => saveAccent(name) })));
  async function saveAccent(name) {
    const was = a.accent ?? 'rainbow'; if (name === was) return;
    a.accent = name; setAccent(name);
    for (const b of pick.children) b.setAttribute('aria-checked', String(b.classList.contains(`sw-${name}`)));
    if (state.sample) return toast('Sample only. Try a colour, nothing is saved.');
    try { await api('accent', { appId: a.appId, accent: name }); toast('Accent saved'); }
    catch (e) { a.accent = was; setAccent(was); for (const b of pick.children) b.setAttribute('aria-checked', String(b.classList.contains(`sw-${was}`))); toast(e.message); }
  }
  shell([h('div', { class: 'card' },
    row('Accent colour', 'Colours your dashboard. Rainbow keeps it black and white.', pick),
    h('div', { class: 'row' }, h('div', {}, h('h3', {}, 'Minimum amount'), h('p', {}, 'The least a supporter can send for access.')), minSide),
    row('Payout wallet', 'Supporters pay straight into it.', [h('span', { class: 'val', title: a.wallet }, short(a.wallet)),
      h('button', { class: 'btn', type: 'button', onclick: walletDialog }, 'Change')]),
    row('Secret key', 'Your server uses it. The old one stops working at once.', h('button', { class: 'btn', type: 'button', onclick: keyDialog }, 'Swap key')),
    row('App id', 'Public. It goes in the Support button.', [h('span', { class: 'val' }, a.appId), idBtn]),
    row('Setup prompt', 'Paste it into your coding agent to add Backd to more code.', promptBtn),
    row('Signed-in devices', 'Lost a phone or used a shared computer? Sign out on all of them.',
      h('button', { class: 'btn', type: 'button', onclick: signOutEverywhere }, 'Sign out everywhere'))),
    h('div', { class: 'del' }, h('button', { class: 'link red', type: 'button', onclick: deleteDialog }, 'Delete this app'))]);
}

// A modal with a title, a line, some content and buttons. Returns helpers to change it.
function modal(title, line, content, actions) {
  const msg = h('p', { class: 'note', role: 'status', hidden: true });
  const acts = h('div', { class: 'acts' });
  const d = h('dialog', { 'aria-label': title }, h('h2', {}, title), h('p', {}, line), content, msg, acts);
  const close = () => { d.close(); d.remove(); };
  d.addEventListener('cancel', close);
  const set = (list) => acts.replaceChildren(...list.map(([label, fn, cls]) => h('button', { class: `btn ${cls ?? ''}`, type: 'button', onclick: fn ?? close }, label)));
  const say = (text, err) => { msg.hidden = !text; msg.className = `note${err ? ' err' : ''}`; msg.textContent = text ?? ''; };
  set(actions(close));
  document.body.append(d); d.showModal();
  return { d, close, set, say };
}
const nice = e => /reject|denied|cancel/i.test(e.message) ? 'Cancelled. Nothing was signed.' : e.message;
async function wallet() {
  const w = state.wallet ?? pickRemembered();
  if (!w) throw new Error(isPhone() ? 'On a phone, open the dashboard inside your wallet app (Phantom or Solflare) to do this' : 'Open this page in the browser that has your wallet');
  return (state.wallet = w);
}
async function proofFor(purpose, extra = {}) {
  const w = await wallet(), acct = await accountOf(w, state.me.wallet);
  const { fields } = await api('nonce', { purpose, appId: state.appId, ...extra });
  return signFields(w, acct, fields);
}

function keyDialog() {
  if (sampleOnly()) return;
  const a = state.app;
  const m = modal('Swap the secret key?', `${a.name}'s current key stops working at once. Your server needs the new one before supporters can be checked again.`, null,
    close => [['Cancel', close], ['Sign and swap', go, 'solid']]);
  async function go() {
    m.say('Check your wallet: sign to confirm.');
    try {
      const r = await api('rotate-key', { appId: a.appId, proof: await proofFor('rotate-key') });
      const btn = h('button', { class: 'btn solid', type: 'button', onclick: () => copy(r.apiKey, btn, 'Copy key') }, 'Copy key');
      m.d.querySelector('h2').textContent = 'Your new secret key';
      m.d.querySelector('h2 + p').textContent = 'Shown only this once. Put it in your server\'s .env as BACKD_API_KEY and restart. Never put it in browser code.';
      m.say(null); m.d.querySelector('.acts').before(h('div', { class: 'key' }, r.apiKey));
      m.set([['Done', null]]); m.d.querySelector('.acts').prepend(btn);
    } catch (e) { if (e.status === 401 && e.code === 'signed_out') { m.close(); return signInScreen(); } m.say(nice(e), true); }
  }
}

function walletDialog() {
  if (sampleOnly()) return;
  const a = state.app;
  const input = h('input', { class: 'field wide', type: 'text', placeholder: 'New wallet address', 'aria-label': 'New wallet address', autocomplete: 'off', spellcheck: 'false' });
  const m = modal('Change the payout wallet', 'New supporters will pay into the new wallet. You sign twice: once with this wallet, then with the new one to prove it\'s yours.', input,
    close => [['Cancel', close], ['Continue', step1, 'solid']]);
  input.focus();
  let ask = null, current = null;
  async function step1() {
    try {
      const w = await wallet(), acct = await accountOf(w, state.me.wallet);
      ask = await api('nonce', { purpose: 'wallet', appId: a.appId, newWallet: input.value.trim() });
      m.say('Check your wallet: sign with your current wallet.');
      current = await signFields(w, acct, ask.current);
      input.disabled = true;
      m.say(`Now switch ${w.name} to the new wallet (${short(input.value.trim())}), then press Sign.`);
      m.set([['Cancel', null], ['Sign with new wallet', step2, 'solid']]);
    } catch (e) { if (e.code === 'signed_out') { m.close(); return signInScreen(); } m.say(nice(e), true); }
  }
  async function step2() {
    try {
      const w = await wallet(), to = input.value.trim(), acct = await accountOf(w, to);
      const next = await signFields(w, acct, ask.next);
      const r = await api('wallet', { appId: a.appId, newWallet: to, current, next });
      m.close(); toast(r.note);
      await start();
    } catch (e) {
      if (e.code === 'signed_out') { m.close(); return signInScreen(); }
      if (e.code === 'bad_signature') { m.say('That did not work. Start again.', true); m.set([['Close', null]]); return; }
      m.say(nice(e), true);
    }
  }
}

function deleteDialog() {
  if (sampleOnly()) return;
  const a = state.app;
  const input = h('input', { class: 'field', type: 'text', placeholder: a.name, 'aria-label': 'Type the app name to confirm', autocomplete: 'off' });
  const m = modal(`Delete ${a.name}?`, 'Its Support button stops working, its secret key stops working, and its supporter list is deleted. This can\'t be undone. Type the app name to confirm.', input,
    close => [['Cancel', close], ['Sign and delete', go, 'danger']]);
  input.focus();
  async function go() {
    if (input.value.trim() !== a.name) return m.say('Type the app name exactly.', true);
    m.say('Check your wallet: sign to confirm.');
    try {
      await api('delete', { appId: a.appId, proof: await proofFor('delete') });
      m.close(); toast(`${a.name} was deleted`); state.appId = null; await start();
    } catch (e) { if (e.code === 'signed_out') { m.close(); return signInScreen(); } m.say(nice(e), true); }
  }
}

// ---------- screen 4: first visit ----------
function firstScreen() {
  const btn = h('button', { class: 'btn', type: 'button', onclick: () => copy(state.me.setupPrompt, btn, 'Copy') }, 'Copy');
  shell(h('div', { class: 'first' },
    h('h1', {}, 'Add ', inlineLogo(), ' to your app'),
    h('p', {}, 'Paste this into Claude Code, Cursor or any coding agent. It does the setup.'),
    h('div', { class: 'prompt' }, h('p', {}, state.me.setupPrompt), btn),
    h('div', { class: 'wait', role: 'status' }, swirl(), 'Waiting for your app to connect'),
    h('p', { class: 'peek' }, 'Want to look around first? ', h('button', { class: 'link', type: 'button', onclick: openSample }, 'See a sample dashboard')),
    h('p', { class: 'aside' }, 'Set up an app with a different wallet? Sign out and sign in with that one.')), { tabs: false });
  // Move on by itself once the agent registers the app with this wallet.
  stopPoll();
  state.poll = setInterval(async () => {
    if (document.hidden) return;
    try { const me = await api('me'); if (me.apps.length) { stopPoll(); state.me = me; await openApp(me.apps[0].appId); toast(`${me.apps[0].name} is connected`); } }
    catch (e) { if (e.status === 401) { stopPoll(); signInScreen(); } }
  }, 4000);
}
function stopPoll() { if (state.poll) clearInterval(state.poll); state.poll = null; }

// ---------- flow ----------
function render() {
  if (!state.me) return signInScreen();
  if (!state.appId) return firstScreen();
  return state.tab === 'settings' ? settingsScreen() : supportersScreen();
}
async function openApp(appId) {
  stopPoll();
  try { state.app = await api('app', { appId }); state.sample = false; setAccent(state.app.accent); state.appId = appId; store.set('backd-app', appId); render(); }
  catch (e) { if (e.status === 401) return signInScreen(); toast(e.message); }
}
async function start() {
  try { state.me = await api('me'); } catch { state.me = null; return signInScreen(); }
  store.set('backd-phone', '');
  const apps = state.me.apps;
  if (!apps.length) { state.appId = null; return render(); }
  const want = [state.appId, store.get('backd-app')].find(id => apps.some(a => a.appId === id)) ?? apps[0].appId;
  await openApp(want);
}
// Ends every session of this wallet on every device, this one included.
async function signOutEverywhere() {
  if (sampleOnly()) return;
  stopPoll();
  try { await api('signout-everywhere'); } catch (e) { if (e.status !== 401) return toast(e.message); }
  try { await state.wallet?.features['standard:disconnect']?.disconnect(); } catch {}
  state.me = null; state.app = null; state.appId = null; state.sample = false; setAccent('rainbow');
  signInScreen('Signed out on every device.', true);
}
async function signOut() {
  stopPoll();
  try { await api('signout'); } catch {}
  try { await state.wallet?.features['standard:disconnect']?.disconnect(); } catch {}
  state.me = null; state.app = null; state.appId = null; state.sample = false; setAccent('rainbow'); signInScreen();
}

PHONE_STEP ? phoneReturn() : start();
