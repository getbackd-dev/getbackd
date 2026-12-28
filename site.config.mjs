// This copy's own address, in ONE place. Set BACKD_PUBLIC_URL (for example https://backd.example.com)
// wherever you run it; everything below follows it. Without it, Backd assumes http://localhost:8787.
const own = process.env.BACKD_PUBLIC_URL ? new URL(process.env.BACKD_PUBLIC_URL) : new URL('http://localhost:8787');
export const SITE_HOST = own.host;
export const SITE_URL = own.origin;
// Addresses this copy answers on. The dashboard sign-in and the MCP plug-in accept pages from these.
// If you move to a new address, keep the old one here for a while so signed-in developers aren't cut off.
export const KNOWN_HOSTS = [SITE_HOST];
// The /demo page's made-up app ("Acme") pays this PUBLIC wallet when BACKD_DEMO_WALLET isn't set.
// None by default: set BACKD_DEMO_WALLET to switch the demo on.
export const DEMO_WALLET = null;
// Pay by Card (optional, off by default): your own Coinbase Developer Platform project id, and the addresses where
// Apple Pay may run inside the popup itself (only ones you registered with Coinbase). Or set BACKD_CDP_PROJECT_ID
// and BACKD_CARD_INPOPUP_HOSTS. See SELF-HOSTING.md, "Pay by Card".
export const CDP_PROJECT_ID = null;
export const CARD_INPOPUP_HOSTS = [];
// The one-line setup prompt for coding agents: "Add Backd to this app: <your address>/setup".
export const setupPrompt = (host = SITE_HOST) => `Add Backd to this app: ${host}/setup`;
// Your own address for questions, named at the foot of the renewal reminder. Set BACKD_SUPPORT_EMAIL.
export const SUPPORT_EMAIL = process.env.BACKD_SUPPORT_EMAIL || null;
// The hosted service's newsletter isn't part of this copy.
export const NEWSLETTER = false;
// Owner keys (your own numbers feed, POST /v1/owner/summary): SHA-256 of each key only, never the key itself,
// as { '<sha256 hex>': 'read' | 'write' }. Make one with node tools/owner-key.mjs. Or set BACKD_OWNER_KEYS.
export const OWNER_KEYS = {};
