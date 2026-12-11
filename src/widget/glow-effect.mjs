// Card glow: a soft coloured glow behind the support card. Plain CSS,
// no React or motion library.
//
// Markup inside the widget's shadow DOM:
//   <div class="backd-glow-wrap">
//     <div class="backd-glow" data-mode="rotate" data-blur="medium"></div>
//     <div class="card">...</div>
//   </div>
//
// data-mode: rotate (default) | pulse | breathe | colorShift | flowHorizontal | static
// data-blur: softest | soft | medium (default) | strong | stronger | strongest | none
// CSS variables: --backd-glow-duration (default 5s), --backd-glow-scale (default 1),
//   --backd-glow-blur (any length, overrides data-blur).
// Colours: rainbow by default, or setGlowColors() (see glow-colors.mjs).
// Call registerGlowProperties() once on the page so rotate and the colour
// modes animate smoothly. Without it the glow still shows, just still.

import { glowColorsCSS } from "./glow-colors.mjs";

export const GLOW_MODES = ["rotate", "pulse", "breathe", "colorShift", "flowHorizontal", "static"];
export const GLOW_BLURS = { softest: "4px", soft: "8px", medium: "12px", strong: "16px", stronger: "24px", strongest: "40px", none: "0px" };

export const glowEffectCSS = `${glowColorsCSS}
:host { --backd-glow-duration: 5s; --backd-glow-scale: 1; }
.backd-glow-wrap { position: relative; isolation: isolate; }
.backd-glow-wrap > :not(.backd-glow) { position: relative; z-index: 1; }
.backd-glow {
  --_blur: var(--backd-glow-blur, 12px);
  --_all: var(--backd-glow-1), var(--backd-glow-2), var(--backd-glow-3), var(--backd-glow-4), var(--backd-glow-5);
  position: absolute;
  inset: 0;
  z-index: 0;
  pointer-events: none;
  border-radius: inherit;
  transform: scale(var(--backd-glow-scale));
  filter: blur(var(--_blur));
  will-change: transform;
  backface-visibility: hidden;
  /* rotate is the default mode */
  background: conic-gradient(from var(--backd-glow-angle, 0deg) at 50% 50%, var(--_all), var(--backd-glow-1));
  animation: backd-glow-spin var(--backd-glow-duration) linear infinite;
}
${Object.entries(GLOW_BLURS).map(([k, v]) => `.backd-glow[data-blur="${k}"] { --_blur: var(--backd-glow-blur, ${v}); }`).join("\n")}

.backd-glow[data-mode="pulse"],
.backd-glow[data-mode="breathe"] {
  background: radial-gradient(circle at 50% 50%, var(--backd-glow-a, var(--backd-glow-1)) 0%, transparent 100%);
  animation:
    backd-glow-a var(--backd-glow-duration) linear infinite alternate,
    backd-glow-pulse var(--backd-glow-duration) ease-in-out infinite alternate;
}
.backd-glow[data-mode="breathe"] {
  animation:
    backd-glow-a var(--backd-glow-duration) linear infinite alternate,
    backd-glow-breathe var(--backd-glow-duration) ease-in-out infinite alternate;
}
.backd-glow[data-mode="colorShift"] {
  background: conic-gradient(from 0deg at 50% 50%, var(--backd-glow-a, var(--backd-glow-1)) 0%, var(--backd-glow-b, var(--backd-glow-2)) 50%, var(--backd-glow-a, var(--backd-glow-1)) 100%);
  animation:
    backd-glow-a var(--backd-glow-duration) linear infinite alternate,
    backd-glow-b var(--backd-glow-duration) linear infinite alternate;
}
.backd-glow[data-mode="flowHorizontal"] {
  background: linear-gradient(to right, var(--backd-glow-a, var(--backd-glow-1)), var(--backd-glow-b, var(--backd-glow-2)));
  animation:
    backd-glow-a var(--backd-glow-duration) linear infinite alternate,
    backd-glow-b var(--backd-glow-duration) linear infinite alternate;
}
.backd-glow[data-mode="static"] {
  background: linear-gradient(to right, var(--_all));
  animation: none;
}

@keyframes backd-glow-spin { from { --backd-glow-angle: 0deg; } to { --backd-glow-angle: 360deg; } }
@keyframes backd-glow-a {
  0% { --backd-glow-a: var(--backd-glow-1); }
  25% { --backd-glow-a: var(--backd-glow-2); }
  50% { --backd-glow-a: var(--backd-glow-3); }
  75% { --backd-glow-a: var(--backd-glow-4); }
  100% { --backd-glow-a: var(--backd-glow-5); }
}
@keyframes backd-glow-b {
  0% { --backd-glow-b: var(--backd-glow-2); }
  25% { --backd-glow-b: var(--backd-glow-3); }
  50% { --backd-glow-b: var(--backd-glow-4); }
  75% { --backd-glow-b: var(--backd-glow-5); }
  100% { --backd-glow-b: var(--backd-glow-1); }
}
@keyframes backd-glow-pulse {
  0% { transform: scale(var(--backd-glow-scale)); opacity: .5; }
  50% { transform: scale(calc(1.1 * var(--backd-glow-scale))); opacity: .8; }
  100% { transform: scale(var(--backd-glow-scale)); opacity: .5; }
}
@keyframes backd-glow-breathe {
  0% { transform: scale(var(--backd-glow-scale)); }
  50% { transform: scale(calc(1.05 * var(--backd-glow-scale))); }
  100% { transform: scale(var(--backd-glow-scale)); }
}
@media (prefers-reduced-motion: reduce) {
  .backd-glow, .backd-glow[data-mode] { animation: none; }
  .backd-glow[data-mode="pulse"], .backd-glow[data-mode="breathe"],
  .backd-glow[data-mode="colorShift"], .backd-glow[data-mode="flowHorizontal"] {
    background: linear-gradient(to right, var(--_all));
  }
}
`;
