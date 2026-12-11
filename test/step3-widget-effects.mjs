// Step 3 (part): rainbow Support button + card glow.
// Pure checks run anywhere. Browser checks run when Playwright is available
// (it is pre-installed in the cloud sandbox) and are skipped otherwise.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { DEFAULT_GLOW_COLORS, glowColorList } from "../src/widget/glow-colors.mjs";
import { rainbowButtonCSS } from "../src/widget/rainbow-button.mjs";
import { glowEffectCSS, GLOW_MODES, GLOW_BLURS } from "../src/widget/glow-effect.mjs";

let pass = 0, fail = 0;
async function t(name, fn) {
  try { await fn(); pass++; console.log("PASS", name); }
  catch (e) { fail++; console.log("FAIL", name, "\n  ", e.message); }
}

await t("default glow is the 5-colour rainbow", () => {
  assert.deepEqual(glowColorList(null), DEFAULT_GLOW_COLORS);
  assert.deepEqual(glowColorList(""), DEFAULT_GLOW_COLORS);
  assert.deepEqual(glowColorList([]), DEFAULT_GLOW_COLORS);
});
await t("one colour fills all 5 slots", () => {
  assert.deepEqual(glowColorList("#f472b6"), Array(5).fill("#f472b6"));
});
await t("a list repeats to 5 and caps at 5", () => {
  assert.deepEqual(glowColorList(["a", "b"]), ["a", "b", "a", "b", "a"]);
  assert.deepEqual(glowColorList("a, b ,c"), ["a", "b", "c", "a", "b"]);
  assert.deepEqual(glowColorList("rgb(1, 2, 3), #fff"), ["rgb(1, 2, 3)", "#fff", "rgb(1, 2, 3)", "#fff", "rgb(1, 2, 3)"]);
  assert.equal(glowColorList(["1", "2", "3", "4", "5", "6"]).length, 5);
});
await t("button CSS uses shared glow colours, no Tailwind leftovers", () => {
  assert.match(rainbowButtonCSS, /--backd-glow-1:/);
  assert.match(rainbowButtonCSS, /prefers-reduced-motion/);
  assert.doesNotMatch(rainbowButtonCSS, /hsl\(var\(--color-/);
});
await t("glow CSS covers every mode and blur preset", () => {
  for (const m of GLOW_MODES.filter((m) => m !== "rotate")) assert.ok(glowEffectCSS.includes(`[data-mode="${m}"]`), m);
  for (const b of Object.keys(GLOW_BLURS)) assert.ok(glowEffectCSS.includes(`[data-blur="${b}"]`), b);
  assert.match(glowEffectCSS, /prefers-reduced-motion/);
});

let chromium = null;
try { chromium = createRequire(import.meta.url)("playwright").chromium; }
catch {
  try {
    const { execSync } = await import("node:child_process");
    const root = execSync("npm root -g").toString().trim();
    chromium = createRequire(root + "/")("playwright").chromium;
  } catch {}
}

if (!chromium) {
  console.log("SKIP browser checks (Playwright not installed)");
} else {
  const browser = await chromium.launch();
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.setContent("<!doctype html><body><div id=host></div></body>");
  const src = {
    colors: await (await import("node:fs/promises")).readFile(new URL("../src/widget/glow-colors.mjs", import.meta.url), "utf8"),
  };
  await page.evaluate(({ btnCSS, glowCSS, colorsSrc }) => {
    const url = URL.createObjectURL(new Blob([colorsSrc], { type: "text/javascript" }));
    return import(url).then((m) => {
      window.__glow = m;
      m.registerGlowProperties();
      const host = document.getElementById("host");
      const r = host.attachShadow({ mode: "open" });
      r.innerHTML = `<style>${glowCSS}${btnCSS}.card{width:300px;height:200px;background:#fff}</style>
        <div class="backd-glow-wrap"><div class="backd-glow" data-mode="rotate"></div><div class="card">
        <button class="backd-rainbow">Support</button></div></div>`;
    });
  }, { btnCSS: rainbowButtonCSS, glowCSS: glowEffectCSS, colorsSrc: src.colors });

  const glowStyle = (prop) => page.evaluate((p) => getComputedStyle(document.getElementById("host").shadowRoot.querySelector(".backd-glow")).getPropertyValue(p), prop);
  const btnStyle = (prop) => page.evaluate((p) => getComputedStyle(document.getElementById("host").shadowRoot.querySelector(".backd-rainbow")).getPropertyValue(p), prop);
  const setMode = (m) => page.evaluate((m) => { document.getElementById("host").shadowRoot.querySelector(".backd-glow").dataset.mode = m; }, m);

  await t("browser: button renders a rainbow border and is animated", async () => {
    assert.match(await btnStyle("background-image"), /linear-gradient/);
    assert.match(await btnStyle("animation-name"), /backd-rainbow/);
    assert.equal(await btnStyle("border-top-left-radius"), "999px");
  });
  await t("browser: rotate mode actually turns", async () => {
    const a = await glowStyle("background-image");
    await page.waitForTimeout(400);
    const b = await glowStyle("background-image");
    assert.match(a, /conic-gradient/);
    assert.notEqual(a, b);
  });
  for (const m of ["pulse", "breathe", "colorShift", "flowHorizontal"]) {
    await t(`browser: ${m} mode shows colour and changes over time`, async () => {
      await setMode(m);
      await page.waitForTimeout(100);
      const a = await glowStyle("background-image");
      await page.waitForTimeout(600);
      const b = await glowStyle("background-image");
      assert.doesNotMatch(a, /^none$/);
      assert.notEqual(a, b);
    });
  }
  await t("browser: static mode is a still rainbow", async () => {
    await setMode("static");
    assert.equal(await glowStyle("animation-name"), "none");
    assert.match(await glowStyle("background-image"), /linear-gradient/);
  });
  await t("browser: developer glow colour reaches button and glow", async () => {
    await page.evaluate(() => window.__glow.setGlowColors(document.getElementById("host"), "rgb(1, 2, 3)"));
    assert.match(await glowStyle("background-image"), /rgb\(1, 2, 3\)/);
    assert.match(await btnStyle("background-image"), /rgb\(1, 2, 3\)/);
    await page.evaluate(() => window.__glow.setGlowColors(document.getElementById("host"), null));
    assert.doesNotMatch(await glowStyle("background-image"), /rgb\(1, 2, 3\)/);
  });
  await t("browser: reduced motion stops all animation", async () => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await setMode("pulse");
    assert.equal(await glowStyle("animation-name"), "none");
    assert.equal(await btnStyle("animation-name"), "none");
    assert.match(await glowStyle("background-image"), /linear-gradient/);
  });
  await t("browser: no page errors", () => assert.deepEqual(errors, []));
  await browser.close();
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
