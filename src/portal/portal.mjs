// The supporter page (/me): sign in with an email code, then every app you back as a glass card whose water is
// the Supporter access left. Server side: src/supporter.mjs. Notes: 02-access-check/supporter-portal.
import { Water, setLook, forgetCards } from '/me/water.mjs';

const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
const fmt = iso => new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
const fmtS = iso => new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
const usdc = n => `${Number.isInteger(n) ? n : Number(n).toFixed(2).replace(/0$/, '')} USDC`;
const SWIRL = '<span class="bk-swirl" aria-hidden="true">' + '<i></i>'.repeat(8) + '</span>';
const MARK = '<svg class="b" aria-hidden="true"><use href="#mark"/></svg>';
const LOOK_KEY = 'backd:me-look';
const store = { get: k => { try { return localStorage.getItem(k); } catch { return null; } }, set: (k, v) => { try { localStorage.setItem(k, v); } catch {} } };

class ApiError extends Error { constructor(code, msg) { super(msg); this.code = code; } }
async function api(name, body = {}) {
  let r;
  try { r = await fetch(`/v1/me/${name}`, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); }
  catch { throw new ApiError('offline', 'Could not reach Backd. Check your connection and try again'); }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new ApiError(j.error ?? 'error', j.message ?? 'Something went wrong. Try again');
  return j;
}
// A busy button keeps its size and shows the swirl for at least 1.2 s (Backd's rule for waits).
async function busy(btn, fn) {
  const label = btn.innerHTML, w = btn.offsetWidth, t0 = performance.now();
  btn.style.minWidth = `${w}px`; btn.innerHTML = SWIRL; btn.setAttribute('aria-busy', 'true');
  try { return await fn(); }
  finally {
    const wait = reduce ? 0 : Math.max(0, 1200 - (performance.now() - t0));
    await new Promise(r => setTimeout(r, wait));
    btn.innerHTML = label; btn.removeAttribute('aria-busy'); btn.style.minWidth = '';
  }
}

let state = { email: '', apps: [], testMoney: true, fresh: false }, order = [], look = store.get(LOOK_KEY) === 'clear' ? 'clear' : 'deep';
setLook(look);
const app = $('#app');

// ---------- sign in ----------
function codeBoxes() {
  return `<div class="codes">${Array.from({ length: 6 }, (_, i) => `<input inputmode="numeric" maxlength="1" aria-label="Digit ${i + 1}" autocomplete="${i ? 'off' : 'one-time-code'}">`).join('')}</div>`;
}
function wireBoxes(root, done) {
  const boxes = [...root.querySelectorAll('.codes input')];
  const full = () => boxes.every(x => x.value);
  boxes.forEach((b, i) => {
    b.addEventListener('input', () => {
      const d = b.value.replace(/\D/g, '');
      if (d.length > 1) { d.slice(0, 6 - i).split('').forEach((c, j) => { boxes[i + j].value = c; }); boxes[Math.min(5, i + d.length - 1)].focus(); }
      else { b.value = d; if (d && boxes[i + 1]) boxes[i + 1].focus(); }
      if (full()) done();
    });
    b.addEventListener('keydown', e => { if (e.key === 'Backspace' && !b.value && boxes[i - 1]) boxes[i - 1].focus(); });
    b.addEventListener('paste', e => {
      const d = (e.clipboardData?.getData('text') ?? '').replace(/\D/g, '').slice(0, 6);
      if (!d) return; e.preventDefault(); boxes.forEach((x, j) => { x.value = d[j] ?? ''; });
      (boxes.find(x => !x.value) ?? boxes[5]).focus(); if (full()) done();
    });
  });
  return { boxes, code: () => boxes.map(x => x.value).join(''), clear: () => { boxes.forEach(x => { x.value = ''; }); boxes[0].focus(); } };
}

function showSignin(email = '') {
  $('#mail').hidden = true; $('#out').hidden = true;
  app.innerHTML = `<section class="signin"><div class="si">
    <h1>Apps you back</h1>
    <p>Use the email you gave when you paid. We'll send you a 6-digit code.</p>
    <form id="f1" novalidate><input class="field" id="em" type="email" autocomplete="email" inputmode="email" placeholder="you@example.com" aria-label="Email" value="${esc(email)}">
    <div class="err" id="e1" role="alert"></div><button class="btn main wide" id="b1">Send code</button></form>
    <div class="small">No password. No account to set up.</div></div></section>`;
  const em = $('#em'); em.focus();
  $('#f1').addEventListener('submit', async e => {
    e.preventDefault();
    const v = em.value.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) { $('#e1').textContent = 'That does not look like an email'; return; }
    $('#e1').textContent = '';
    try { await busy($('#b1'), () => api('start', { email: v })); showCode(v); }
    catch (err) { $('#e1').textContent = err.message; }
  });
}
function showCode(email) {
  app.innerHTML = `<section class="signin"><div class="si">
    <h1>Check your email</h1>
    <p>We sent a 6-digit code to <b>${esc(email)}</b>. It works for 10 minutes.</p>
    <form id="f2" novalidate>${codeBoxes()}<div class="err" id="e2" role="alert"></div><button class="btn main wide" id="b2">Continue</button></form>
    <div class="small"><button class="link" type="button" id="again">Send a new code</button> · <button class="link" type="button" id="other">Use a different email</button></div></div></section>`;
  const form = $('#f2');
  const bx = wireBoxes(form, () => form.requestSubmit());
  bx.boxes[0].focus();
  let sending = false;
  form.addEventListener('submit', async e => {
    e.preventDefault();
    if (sending) return;
    if (bx.code().length !== 6) { $('#e2').textContent = 'Type all 6 digits'; (bx.boxes.find(x => !x.value) ?? bx.boxes[0]).focus(); return; }
    sending = true; $('#e2').textContent = '';
    try { await busy($('#b2'), () => api('verify', { email, code: bx.code() })); await load(); }
    catch (err) { $('#e2').textContent = err.message; bx.clear(); }
    finally { sending = false; }
  });
  $('#again').addEventListener('click', async () => {
    try { await api('start', { email }); toast('A new code is on its way'); } catch (err) { $('#e2').textContent = err.message; }
  });
  $('#other').addEventListener('click', () => showSignin(email));
}

// ---------- the portal ----------
const byId = id => state.apps.find(a => a.appId === id);
const cur = () => byId(order[0]);
const levelOf = a => a.active ? Math.max(.06, Math.min(1, (Date.parse(a.activeUntil) - Date.now()) / (30 * 864e5))) : 0;
function cardHTML(a) {
  return `<div class="scene${a.active ? '' : ' ended'}" data-gl="on"><div class="shadow"></div><div class="card3d"><div class="face">
    <canvas aria-hidden="true"></canvas><div class="fb"><span></span></div>
    <div class="ui"><div class="row"><span class="tile">${esc(a.name.trim()[0]?.toUpperCase() ?? '?')}</span><span class="nm">${esc(a.name)}</span>${MARK}</div>
    <div class="tag">Supporter access</div>
    <div class="bot"><div><div class="lbl">${a.active ? 'Active until' : 'Ended'}</div><div class="val">${esc(fmt(a.activeUntil))}</div></div>
    <div class="big">${a.active ? `<b>${a.daysLeft}</b><small>${a.daysLeft === 1 ? 'day' : 'days'} left</small>` : '<b>Support again</b>'}</div></div></div>
  </div></div></div>`;
}
function showPortal() {
  $('#mail').textContent = state.email; $('#mail').hidden = false; $('#out').hidden = false;
  const test = state.testMoney ? ' On test money for now.' : '';
  if (!state.apps.length) {
    app.innerHTML = `<section class="wrap"><div class="empty"><h2>No apps yet</h2>
      <p>When you support an app with Backd using ${esc(state.email)}, it shows up here. Paid with another email? Sign out and use that one.</p></div></section>`;
    return;
  }
  if (!order.length || order.some(id => !byId(id)) || order.length !== state.apps.length) order = state.apps.map(a => a.appId);
  app.innerHTML = `<section class="wrap" data-look="${look}">
    <div class="head"><div><h1>Apps you back</h1><p>The water is your Supporter access. It drains over 30 days.</p></div>
      <span class="seg" id="look" role="group" aria-label="Card look"><button type="button" data-look="deep" aria-pressed="${look === 'deep'}">Navy</button><button type="button" data-look="clear" aria-pressed="${look === 'clear'}">Clear</button></span></div>
    <div class="grid"><div><div class="stage" id="stage" role="radiogroup" aria-label="Apps you back"></div></div><div class="panel" id="panel"></div></div>
    <p class="note">Every payment went straight from you to the app's developer. Backd never holds your money.${test}</p></section>`;
  $('#look').addEventListener('click', e => {
    const b = e.target.closest('button'); if (!b) return;
    look = b.dataset.look; store.set(LOOK_KEY, look); setLook(look);
    $('#look').querySelectorAll('button').forEach(x => x.setAttribute('aria-pressed', x === b));
    app.querySelector('.wrap').dataset.look = look;
  });
  buildStage(); renderPanel();
}
function buildStage() {
  forgetCards();
  const st = $('#stage');
  st.innerHTML = state.apps.map(a => `<button class="slot" type="button" data-id="${esc(a.appId)}" role="radio" aria-label="${esc(a.name)}">${cardHTML(a)}</button>`).join('');
  st.querySelectorAll('.slot').forEach(el => {
    const a = byId(el.dataset.id);
    el._w = new Water(el.querySelector('.scene'), levelOf(a), !a.active);
    el.addEventListener('click', () => { if (order[0] !== el.dataset.id) select(el.dataset.id); else openSheet('home'); });
    el.addEventListener('pointermove', e => {
      if (e.pointerType === 'touch' || order[0] !== el.dataset.id) return;
      const r = el.getBoundingClientRect();
      el._w.point(Math.max(-1, Math.min(1, ((e.clientX - r.left) / r.width - .5) * 2)), Math.max(-1, Math.min(1, ((e.clientY - r.top) / r.height - .5) * 2)));
    });
    el.addEventListener('pointerleave', () => el._w.leave());
  });
  st.addEventListener('keydown', e => {
    const k = e.key; if (!['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight'].includes(k)) return;
    e.preventDefault();
    const ids = state.apps.map(a => a.appId), i = ids.indexOf(order[0]);
    const n = ids[(i + (k === 'ArrowDown' || k === 'ArrowRight' ? 1 : ids.length - 1)) % ids.length];
    select(n); st.querySelector(`[data-id="${CSS.escape(n)}"]`)?.focus();
  });
  layout();
}
function layout() {
  const st = $('#stage'); if (!st) return;
  const ch = st.clientWidth / 1.586, peek = Math.round(ch * .26), n = order.length;
  st.style.height = `${ch + peek * (n - 1) + 8}px`;
  st.querySelectorAll('.slot').forEach(el => {
    const i = order.indexOf(el.dataset.id), front = i === 0;
    el.style.zIndex = front ? n : i; el.style.transform = `translateY(${front ? peek * (n - 1) : (i - 1) * peek}px)`;
    el.setAttribute('aria-current', front); el.setAttribute('aria-checked', front); el.tabIndex = front ? 0 : -1;
    el._w?.setLive(front);
  });
}
new ResizeObserver(() => layout()).observe(document.body);
function select(id) {
  order = [id, ...order.filter(x => x !== id)]; layout(); renderPanel();
  const el = document.querySelector(`.slot[data-id="${CSS.escape(id)}"]`);
  setTimeout(() => el?._w?.splash(.9), 220);
}
function renderPanel() {
  const a = cur(), last = a.payments[0];
  $('#panel').innerHTML = `<div class="ph"><span class="tile">${esc(a.name.trim()[0]?.toUpperCase() ?? '?')}</span><h2>${esc(a.name)}</h2><span class="st${a.active ? '' : ' off'}"><i></i>${a.active ? 'Active' : 'Ended'}</span></div>
  <div class="rows">
    <div class="r"><span>${a.active ? 'Supporter access until' : 'Supporter access ended'}</span><b>${esc(fmt(a.activeUntil))}</b></div>
    ${a.active ? `<div class="r"><span>Days left</span><b>${a.daysLeft} of 30</b></div>` : ''}
    <div class="r"><span>You've backed</span><b>${esc(usdc(a.totalUsdc))}</b></div>
    ${last ? `<div class="r"><span>Last payment</span><b>${esc(usdc(last.usdc))} · ${esc(fmtS(last.at))}</b></div>` : ''}
    ${a.active ? `<div class="r"><span id="rl">Email me when it's time to renew</span><button class="sw" type="button" role="switch" aria-labelledby="rl" aria-checked="${!!a.remind}"></button></div>` : ''}
  </div>
  <div class="acts"><button class="btn main" type="button" data-v="again">Support again</button><button class="btn plain" type="button" data-v="home">Manage</button></div>
  ${state.apps.length > 1 ? `<div class="all"><h3>All apps you back</h3>${state.apps.map(x => `<button class="app" type="button" data-id="${esc(x.appId)}" aria-current="${x.appId === a.appId}"><span class="tile">${esc(x.name.trim()[0]?.toUpperCase() ?? '?')}</span><span class="n">${esc(x.name)}</span><span class="d">${x.active ? `${x.daysLeft} ${x.daysLeft === 1 ? 'day' : 'days'}` : 'Ended'}</span><span class="mini"><i style="width:${Math.round(levelOf(x) * 100)}%"></i></span></button>`).join('')}</div>` : ''}`;
  $('#panel').querySelectorAll('[data-v]').forEach(b => b.addEventListener('click', () => b.dataset.v === 'again' ? supportAgain() : openSheet(b.dataset.v)));
  $('#panel .sw')?.addEventListener('click', e => remindMe(a, e.currentTarget));
  $('#panel').querySelectorAll('.app').forEach(b => b.addEventListener('click', () => { if (b.dataset.id !== order[0]) select(b.dataset.id); }));
}

// One email the day before access ends (src/renewal.mjs). The switch moves at once; if saving fails it goes back.
async function remindMe(a, sw) {
  if (sw.getAttribute('aria-busy')) return;
  const on = !a.remind;
  a.remind = on; sw.setAttribute('aria-checked', on); sw.setAttribute('aria-busy', 'true');
  try { await api('remind', { appId: a.appId, on }); toast(on ? "We'll email you the day before it ends" : 'No reminder'); }
  catch (err) { a.remind = !on; sw.setAttribute('aria-checked', !on); if (!signedOutHandled(err)) toast(err.message); }
  finally { sw.removeAttribute('aria-busy'); }
}

// ---------- Support again: the usual Support popup for that app ----------
let widget = null;
async function supportAgain() {
  const a = cur();
  closeSheet();
  await import('/widget/backd-widget.mjs');
  if (widget?.getAttribute('app-id') !== a.appId) {
    widget?.remove();
    widget = document.createElement('backd-support');
    widget.setAttribute('app-id', a.appId); widget.setAttribute('theme', 'dark'); widget.setAttribute('email', state.email);
    document.body.append(widget);
  }
  await customElements.whenDefined('backd-support');
  requestAnimationFrame(() => widget.open());
}
document.addEventListener('backd:unlocked', () => setTimeout(() => refresh().catch(() => {}), 1200));

// ---------- the sheet ----------
const IC = {
  receipt: '<svg class="ic" width="40" height="40" viewBox="0 0 40 40" aria-hidden="true"><defs><linearGradient id="gr1" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#3A3A42"/><stop offset="1" stop-color="#1C1C21"/></linearGradient></defs><rect width="40" height="40" rx="12" fill="url(#gr1)"/><rect x=".5" y=".5" width="39" height="39" rx="11.5" fill="none" stroke="rgba(255,255,255,.12)"/><path d="M13 10h14v20l-2.3-1.6-2.4 1.6-2.3-1.6-2.3 1.6-2.4-1.6L13 30z" fill="#F5F5F6"/><path d="M16.5 15h7M16.5 19h7M16.5 23h4" stroke="#1C1C21" stroke-width="1.8" stroke-linecap="round"/></svg>',
  heart: '<svg class="ic" width="40" height="40" viewBox="0 0 40 40" aria-hidden="true"><defs><linearGradient id="gr2" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="hsl(0 100% 63%)"/><stop offset=".35" stop-color="hsl(270 100% 63%)"/><stop offset=".7" stop-color="hsl(210 100% 63%)"/><stop offset="1" stop-color="hsl(195 100% 63%)"/></linearGradient></defs><rect width="40" height="40" rx="12" fill="url(#gr2)"/><rect x=".5" y=".5" width="39" height="39" rx="11.5" fill="none" stroke="rgba(255,255,255,.3)"/><path d="M20 29s-8.5-5-8.5-11a4.6 4.6 0 0 1 8.5-2.5 4.6 4.6 0 0 1 8.5 2.5c0 6-8.5 11-8.5 11z" fill="#fff"/></svg>',
  remove: '<svg class="ic" width="40" height="40" viewBox="0 0 40 40" aria-hidden="true"><rect width="40" height="40" rx="12" fill="rgba(220,38,38,.18)"/><circle cx="20" cy="20" r="9" fill="#F87171"/><path d="M15.5 20h9" stroke="#2A0E0E" stroke-width="2.4" stroke-linecap="round"/></svg>',
  data: '<svg class="ic" width="40" height="40" viewBox="0 0 40 40" aria-hidden="true"><defs><linearGradient id="gr3" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#3A3A42"/><stop offset="1" stop-color="#1C1C21"/></linearGradient></defs><rect width="40" height="40" rx="12" fill="url(#gr3)"/><rect x=".5" y=".5" width="39" height="39" rx="11.5" fill="none" stroke="rgba(255,255,255,.12)"/><path d="M20 11v12m-5-5 5 5 5-5" stroke="#F5F5F6" stroke-width="2.4" fill="none" stroke-linecap="round" stroke-linejoin="round"/><path d="M12 25v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3" stroke="#F5F5F6" stroke-width="2.4" fill="none" stroke-linecap="round"/></svg>',
  danger: '<svg class="ic" width="52" height="52" viewBox="0 0 40 40" aria-hidden="true"><rect width="40" height="40" rx="12" fill="rgba(220,38,38,.18)"/><path d="M20 10.5 30.5 29h-21z" fill="#F87171" stroke="#F87171" stroke-width="2" stroke-linejoin="round"/><path d="M20 17v5" stroke="#2A0E0E" stroke-width="2.4" stroke-linecap="round"/><circle cx="20" cy="25.6" r="1.4" fill="#2A0E0E"/></svg>',
};
const X = '<button class="x" type="button" data-close aria-label="Close"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg></button>';
const GO = '<svg class="go" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 6 6 6-6 6"/></svg>';
const VIEWS = {
  home: a => `<div class="vh"><h2>${esc(a.name)}</h2>${X}</div>
    <div class="opts">
      <button class="opt" type="button" data-again>${IC.heart}Support again${GO}</button>
      <button class="opt" type="button" data-v="receipts">${IC.receipt}Receipts${GO}</button>
      <button class="opt" type="button" data-v="data">${IC.data}Get a copy of my data${GO}</button>
      <button class="opt red" type="button" data-v="remove">${IC.remove}Remove me from ${esc(a.name)}</button>
    </div>`,
  receipts: a => `<div class="vh">${IC.receipt}${X}</div><div class="vt">Receipts</div>
    <p class="vp">Each payment went straight to ${esc(a.name)}. You can check any of them on Solana.</p>
    <div class="rc">${a.payments.map(p => `<div><span class="when">${esc(fmt(p.at))}${p.byAgent ? '<small>Paid by an AI agent</small>' : ''}</span><span class="amt">${esc(usdc(p.usdc))}</span>${p.link ? `<a href="${esc(p.link)}" target="_blank" rel="noopener noreferrer">View on Solana ↗</a>` : ''}</div>`).join('') || '<div><span class="when">No payments kept for this app</span></div>'}</div>
    <button class="btn plain wide" type="button" data-v="home">Back</button>`,
  data: () => `<div class="vh">${IC.data}${X}</div><div class="vt">Get a copy of my data</div>
    <p class="vp">Everything Backd holds about your email, across every app you back, in one file.</p>
    <div class="err" id="ve" role="alert"></div>
    <div class="two"><button class="btn plain" type="button" data-v="home">Back</button><button class="btn main" type="button" data-export>Download</button></div>`,
  remove: a => `<div class="vh">${IC.danger}${X}</div><div class="vt">Remove me from ${esc(a.name)}?</div>
    <p class="vp">Your Supporter access there ends now and Backd deletes your email from its records for this app. Your payments stay on Solana, which is public and can't be erased.</p>
    <div class="err" id="ve" role="alert"></div>
    <div class="two"><button class="btn plain" type="button" data-v="home">Cancel</button><button class="btn bad" type="button" data-remove>Remove</button></div>`,
  confirm: a => `<div class="vh">${IC.danger}${X}</div><div class="vt">Confirm it's you</div>
    <p class="vp">For your safety, type the new code we just sent to ${esc(state.email)}. Then ${esc(a.name)} is removed.</p>
    <form id="fc" novalidate>${codeBoxes()}<div class="err" id="ve" role="alert"></div>
    <div class="two"><button class="btn plain" type="button" data-v="home">Cancel</button><button class="btn bad" id="bc">Confirm and remove</button></div></form>`,
};
const sheet = $('#sheet'), sh = $('#sh'), sin = $('#sin'), back = $('#back');
let view = null, lastFocus = null;
new ResizeObserver(() => { if (view) sh.style.height = `${sin.offsetHeight}px`; }).observe(sin);
function paint(v) {
  const a = cur();
  sin.innerHTML = `<div class="view">${VIEWS[v](a)}</div>`; view = v;
  sin.querySelectorAll('[data-v]').forEach(b => b.addEventListener('click', () => go(b.dataset.v)));
  sin.querySelectorAll('[data-close]').forEach(b => b.addEventListener('click', closeSheet));
  sin.querySelector('[data-again]')?.addEventListener('click', supportAgain);
  sin.querySelector('[data-export]')?.addEventListener('click', e => busy(e.currentTarget, async () => {
    try {
      const data = await api('export');
      const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
      const link = Object.assign(document.createElement('a'), { href: url, download: 'backd-my-data.json' });
      document.body.append(link); link.click(); link.remove(); setTimeout(() => URL.revokeObjectURL(url), 5000);
      toast('Your file is downloading');
    } catch (err) { if (!signedOutHandled(err)) $('#ve').textContent = err.message; }
  }));
  sin.querySelector('[data-remove]')?.addEventListener('click', e => busy(e.currentTarget, () => remove(a)));
  const fc = sin.querySelector('#fc');
  if (fc) {
    const bx = wireBoxes(fc, () => fc.requestSubmit());
    bx.boxes[0].focus({ preventScroll: true });
    fc.addEventListener('submit', ev => {
      ev.preventDefault();
      if (bx.code().length !== 6) { $('#ve').textContent = 'Type all 6 digits'; return; }
      busy($('#bc'), async () => {
        try { await api('verify', { email: state.email, code: bx.code() }); await remove(a); }
        catch (err) { if (!signedOutHandled(err)) { $('#ve').textContent = err.message; bx.clear(); } }
      });
    });
  }
  sh.style.height = `${sin.offsetHeight}px`;
  if (!fc) (sin.querySelector('button:not([data-close])') ?? sin.querySelector('button'))?.focus({ preventScroll: true });
}
async function remove(a) {
  try {
    await api('remove', { appId: a.appId });
    closeSheet(); toast(`Removed from ${a.name}`);
    order = order.filter(id => id !== a.appId);
    await refresh();
  } catch (err) {
    if (err.code === 'not_fresh') {
      try { await api('start', { email: state.email }); go('confirm'); }
      catch (e2) { const el = $('#ve'); if (el) el.textContent = e2.message; }
      return;
    }
    if (!signedOutHandled(err)) { const el = $('#ve'); if (el) el.textContent = err.message; }
  }
}
function go(v) {
  if (v === view) return;
  const old = sin.querySelector('.view');
  if (!old || reduce) { paint(v); return; }
  old.classList.add('out'); setTimeout(() => paint(v), 130);
}
function openSheet(v) {
  lastFocus = document.activeElement; paint(v);
  sheet.setAttribute('aria-hidden', 'false'); back.classList.add('on');
  requestAnimationFrame(() => sheet.classList.add('on'));
}
function closeSheet() {
  if (!view) return;
  sheet.classList.remove('on'); back.classList.remove('on'); sheet.setAttribute('aria-hidden', 'true');
  setTimeout(() => { if (!sheet.classList.contains('on')) { view = null; sin.innerHTML = ''; } }, 500);
  lastFocus?.focus?.({ preventScroll: true });
}
back.addEventListener('click', closeSheet);
addEventListener('keydown', e => { if (e.key === 'Escape' && view) closeSheet(); });

let tt = 0;
function toast(m) { const t = $('#toast'); t.textContent = m; t.classList.add('on'); clearTimeout(tt); tt = setTimeout(() => t.classList.remove('on'), 2800); }
function signedOutHandled(err) {
  if (err.code !== 'signed_out') return false;
  closeSheet(); widget?.remove(); widget = null; showSignin(state.email); return true;
}

// ---------- load ----------
async function refresh() {
  const r = await api('list');
  state = { email: r.email, apps: r.apps, testMoney: r.testMoney, fresh: r.fresh };
  showPortal();
}
async function load() {
  try { await refresh(); }
  catch (err) {
    if (err.code === 'signed_out') return showSignin();
    app.innerHTML = `<p class="loading" role="alert">${esc(err.message)}</p>`;
  }
}
$('#out').addEventListener('click', async () => {
  closeSheet(); widget?.remove(); widget = null;
  try { await api('signout'); } catch {}
  const email = state.email; state = { email: '', apps: [], testMoney: true, fresh: false }; order = [];
  showSignin(email);
});
load();
