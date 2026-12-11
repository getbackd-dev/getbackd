// Shared glow colours for the rainbow Support button and the card glow.
//
// Rainbow is the default. A developer can pick their own glow:
//   setGlowColors(widgetEl, "#f472b6")                    one colour
//   setGlowColors(widgetEl, ["#0894FF", "#C959DD", ...])  2 to 5 colours
//   setGlowColors(widgetEl, null)                          back to rainbow
// or set the CSS variables --backd-glow-1 .. --backd-glow-5 themselves.

export const DEFAULT_GLOW_COLORS = [
  "hsl(0 100% 63%)",
  "hsl(270 100% 63%)",
  "hsl(210 100% 63%)",
  "hsl(195 100% 63%)",
  "hsl(90 100% 63%)",
];

export const glowColorsCSS = `
:host {
${DEFAULT_GLOW_COLORS.map((c, i) => `  --backd-glow-${i + 1}: ${c};`).join("\n")}
}
`;

// Turn the developer's choice into exactly 5 colours, repeating if fewer.
export function glowColorList(colors) {
  if (colors == null || colors === "") return [...DEFAULT_GLOW_COLORS];
  const list = (Array.isArray(colors) ? colors : String(colors).split(/,(?![^(]*\))/))
    .map((c) => String(c).trim())
    .filter(Boolean)
    .slice(0, 5);
  if (list.length === 0) return [...DEFAULT_GLOW_COLORS];
  return Array.from({ length: 5 }, (_, i) => list[i % list.length]);
}

export function setGlowColors(el, colors) {
  const list = glowColorList(colors);
  const reset = colors == null || colors === "";
  list.forEach((c, i) => {
    if (reset) el.style.removeProperty(`--backd-glow-${i + 1}`);
    else el.style.setProperty(`--backd-glow-${i + 1}`, c);
  });
}

// The card glow animates two custom properties. Browsers only animate them
// smoothly once registered, and registration must happen on the page
// (it is ignored inside shadow DOM). Safe to call many times.
export function registerGlowProperties(win = globalThis) {
  const css = win.CSS;
  if (!css || typeof css.registerProperty !== "function") return false;
  const props = [
    { name: "--backd-glow-angle", syntax: "<angle>", initialValue: "0deg" },
    { name: "--backd-glow-a", syntax: "<color>", initialValue: "transparent" },
    { name: "--backd-glow-b", syntax: "<color>", initialValue: "transparent" },
  ];
  for (const p of props) {
    try { css.registerProperty({ ...p, inherits: false }); } catch { /* already registered */ }
  }
  return true;
}
