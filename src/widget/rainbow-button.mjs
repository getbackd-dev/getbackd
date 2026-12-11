// Rainbow Support button: plain CSS, no React or Tailwind.
// Drop `rainbowButtonCSS` into the widget's shadow DOM <style> and put
// class="backd-rainbow" on a <button> (add "backd-rainbow--block" for full width).
//
// Colours: rainbow by default, or the developer's own via setGlowColors()
// (see glow-colors.mjs). --backd-rainbow-speed sets one loop (default 2s).
// Dark mode: the fill flips to white when the host has data-theme="dark",
// or the page prefers dark and no theme is forced.

import { glowColorsCSS } from "./glow-colors.mjs";

export const rainbowButtonCSS = `${glowColorsCSS}
:host { --backd-rainbow-speed: 2s; }
.backd-rainbow {
  --_fill: #121213;
  --_fill-60: rgba(18, 18, 19, 0.6);
  --_fill-0: rgba(18, 18, 19, 0);
  --_text: #fff;
  --_grad: linear-gradient(90deg, var(--backd-glow-1), var(--backd-glow-5),
    var(--backd-glow-3), var(--backd-glow-4), var(--backd-glow-2));
  position: relative;
  isolation: isolate;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  height: 44px;
  padding: 0 32px;
  border: 1.28px solid transparent;
  border-radius: 999px;
  font: inherit;
  font-weight: 500;
  color: var(--_text);
  cursor: pointer;
  background:
    linear-gradient(var(--_fill), var(--_fill)) padding-box,
    linear-gradient(var(--_fill) 50%, var(--_fill-60) 80%, var(--_fill-0)) border-box,
    var(--_grad) border-box;
  background-size: 200%;
  animation: backd-rainbow var(--backd-rainbow-speed) infinite linear;
  -webkit-tap-highlight-color: transparent;
}
.backd-rainbow::before {
  content: "";
  position: absolute;
  z-index: -1;
  bottom: -20%;
  left: 50%;
  width: 60%;
  height: 20%;
  transform: translateX(-50%);
  background: var(--_grad);
  background-size: 200%;
  filter: blur(12.8px);
  animation: backd-rainbow var(--backd-rainbow-speed) infinite linear;
  pointer-events: none;
}
.backd-rainbow:focus-visible { outline: 2px solid var(--backd-glow-3); outline-offset: 3px; }
.backd-rainbow:disabled { opacity: .5; pointer-events: none; }
.backd-rainbow--block { display: flex; width: 100%; }

:host([data-theme="dark"]) .backd-rainbow {
  --_fill: #fff; --_fill-60: rgba(255,255,255,.6); --_fill-0: rgba(0,0,0,0); --_text: #121213;
}
@media (prefers-color-scheme: dark) {
  :host(:not([data-theme="light"])) .backd-rainbow {
    --_fill: #fff; --_fill-60: rgba(255,255,255,.6); --_fill-0: rgba(0,0,0,0); --_text: #121213;
  }
}
@media (prefers-reduced-motion: reduce) {
  .backd-rainbow, .backd-rainbow::before { animation: none; background-position: 50%; }
}
@keyframes backd-rainbow {
  0% { background-position: 0%; }
  100% { background-position: 200%; }
}
`;
