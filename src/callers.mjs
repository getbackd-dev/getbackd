// Who is calling, for rate limits. Claude's hosted apps (claude.ai, Desktop, mobile, Cowork) and the
// Claude API's MCP connector all reach outside servers from Anthropic's published outbound addresses
// (https://platform.claude.com/docs/en/api/ip-addresses, checked 2026-12-04). Every Claude user of
// Backd therefore shares a handful of addresses, so a plain per-address limit would lock all of them
// out at once. Those addresses get a larger, shared budget; everything else keeps the normal one.
export const ANTHROPIC_OUTBOUND = ['160.79.104.0/21', '153.61.208.0/20'];

const v4 = ip => {
  const m = String(ip ?? '').trim().replace(/^::ffff:/i, '').match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return null;
  const p = m.slice(1).map(Number);
  return p.some(n => n > 255) ? null : ((p[0] << 24) >>> 0) + (p[1] << 16) + (p[2] << 8) + p[3];
};
const inRange = (ip, cidr) => {
  const [base, bits] = cidr.split('/'), a = v4(ip), b = v4(base);
  if (a === null || b === null) return false;
  const mask = Number(bits) === 0 ? 0 : (~0 << (32 - Number(bits))) >>> 0;
  return ((a & mask) >>> 0) === ((b & mask) >>> 0);
};

// True when the caller is one of Anthropic's shared outbound addresses (Claude connectors, Claude API).
export const isSharedAgentHost = ip => ANTHROPIC_OUTBOUND.some(c => inRange(ip, c));

// The per-hour budget for one address: `normal` for anyone, `shared` for Anthropic's addresses.
export const budgetFor = (ip, normal, shared) => isSharedAgentHost(ip) ? shared : normal;
