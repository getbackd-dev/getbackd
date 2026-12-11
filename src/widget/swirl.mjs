// Swirl: a small "working on it" mark. Eight cells round the edge of a 3x3 grid; a bright cell glides
// clockwise and leaves a fading trail. Plain CSS (no script, no inline styles, so it works under strict CSP
// and inside the widget's shadow DOM). Paints with currentColor, so it takes the text colour around it.
//
// Use:   <span class="bk-swirl" aria-hidden="true"><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i></span>
//        Put it next to words that say what is happening (in a role="status" element); the mark itself is hidden
//        from screen readers. Optional knobs, on the element or any parent:
//          --bk-swirl-size      default 1.25em (scales with the text; 20px at 16px text)
//          --bk-swirl-duration  default 1000ms (one loop)
//          --bk-swirl-play      running | paused
// Reduced motion: the cells hold one still pose and the whole mark gently breathes, so it still reads as working.
//
// The look and timings come from "Swirl" in loadsv by Pedro Lunet (https://loadsv.pedrolu.net), MIT licence:
//   Copyright (c) 2026 Pedro Lunet. Permission is hereby granted, free of charge, to any person obtaining a copy of
//   this software and associated documentation files (the "Software"), to deal in the Software without restriction,
//   including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
//   copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the
//   following conditions: The above copyright notice and this permission notice shall be included in all copies or
//   substantial portions of the Software. THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
//   IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND
//   NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
//   LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE
//   SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
// Rewritten here as plain CSS for Backd (cell order set with :nth-child instead of per-cell style attributes).

export const SWIRL_HTML = `<span class="bk-swirl" aria-hidden="true">${'<i></i>'.repeat(8)}</span>`;

export const SWIRL_CSS = `/* Swirl loader. Look and timings from loadsv by Pedro Lunet (MIT). Source: src/widget/swirl.mjs */
.bk-swirl { --_d: var(--bk-swirl-duration, 1000ms); display: inline-block; position: relative; flex: none;
  width: var(--bk-swirl-size, 1.25em); height: var(--bk-swirl-size, 1.25em); vertical-align: middle; color: inherit; }
.bk-swirl > i { position: absolute; width: 20.8%; height: 20.8%; border-radius: 20%; background: currentColor;
  top: calc(8.3% + var(--r) * 31.25%); left: calc(8.3% + var(--c) * 31.25%);
  animation: bk-swirl-fade var(--_d) infinite; animation-delay: calc(var(--_d) * (var(--k) / 8 - 1));
  animation-play-state: var(--bk-swirl-play, running); }
.bk-swirl > i:nth-child(1) { --r: 0; --c: 0; --k: 0; }
.bk-swirl > i:nth-child(2) { --r: 0; --c: 1; --k: 1; }
.bk-swirl > i:nth-child(3) { --r: 0; --c: 2; --k: 2; }
.bk-swirl > i:nth-child(4) { --r: 1; --c: 2; --k: 3; }
.bk-swirl > i:nth-child(5) { --r: 2; --c: 2; --k: 4; }
.bk-swirl > i:nth-child(6) { --r: 2; --c: 1; --k: 5; }
.bk-swirl > i:nth-child(7) { --r: 2; --c: 0; --k: 6; }
.bk-swirl > i:nth-child(8) { --r: 1; --c: 0; --k: 7; }
@keyframes bk-swirl-fade {
  0% { opacity: 1; animation-timing-function: cubic-bezier(.33, 1, .68, 1); }
  62.5%, 100% { opacity: .15; }
}
@keyframes bk-swirl-breathe { to { opacity: .35; } }
/* Reduced motion: still pose, gentle breathe (slow enough never to flash). !important so a page-wide
   "animation: none" rule can't turn it into a plain solid square. */
@media (prefers-reduced-motion: reduce) {
  .bk-swirl { animation: bk-swirl-breathe max(var(--_d), 800ms) ease-in-out infinite alternate !important;
    animation-play-state: var(--bk-swirl-play, running) !important; }
  .bk-swirl > i { animation: bk-swirl-fade var(--_d) infinite paused !important;
    animation-delay: calc(var(--_d) * (var(--k) / 8 - 1)) !important; }
}
`;
