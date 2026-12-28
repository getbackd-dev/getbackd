// "Did you mean gmail.com?": spots a likely slip in the part after the @ (gmial.com, gmail.con, hotmial.com).
// Someone who pays with a mistyped address keeps access only in that browser: the code for another device goes to
// nobody, or to a stranger. It only ever suggests; an unusual but real address still goes through.
// Runs in the browser and sends nothing. MIT, like the rest of src/widget.
const COMMON = ["gmail.com", "yahoo.com", "hotmail.com", "outlook.com", "icloud.com", "protonmail.com", "googlemail.com"];
// real mail services one letter away from a common one
const REAL = new Set([...COMMON, "mail.com", "email.com", "ymail.com", "gmx.com", "hotmail.co", "yahoo.co.uk", "hotmail.co.uk"]);
const NOT_COM = /\.(con|cmo|ocm|comm|coml|cim|vom|xom|cpm)$/; // endings that don't exist

// one letter added, missing or wrong, or two swapped
function oneSlip(a, b) {
  if (Math.abs(a.length - b.length) > 1 || a === b) return false;
  let i = 0; while (a[i] === b[i] && i < a.length) i++;
  const ra = a.slice(i), rb = b.slice(i);
  return ra.slice(1) === rb.slice(1) || ra === rb.slice(1) || ra.slice(1) === rb || (ra[0] === rb[1] && ra[1] === rb[0] && ra.slice(2) === rb.slice(2));
}
export function likelyDomain(email) {
  const at = String(email ?? "").lastIndexOf("@");
  if (at < 1) return "";
  const typed = email.slice(at + 1).trim().toLowerCase();
  if (!typed || REAL.has(typed)) return "";
  const fixed = typed.replace(NOT_COM, ".com");
  if (REAL.has(fixed)) return fixed;
  return COMMON.find((d) => oneSlip(fixed, d)) ?? (fixed !== typed ? fixed : "");
}
export const withDomain = (email, domain) => `${email.slice(0, email.lastIndexOf("@"))}@${domain}`;
