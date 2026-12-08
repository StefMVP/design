import { describe, expect, test } from "bun:test";
import {
  compositeOver,
  contrastRatio,
  isLargeText,
  parseCssColor,
  type RgbaColor,
  relativeLuminance,
  requiredContrastRatio,
} from "../src/contrast.ts";

// Exact sRGB (0..255) -> OKLCH (L in 0..1, C >= 0, H in deg) reference converter
// using Björn Ottosson / CSS Color 4 forward matrices for ground-truth verification.
function srgbToLinear(c255: number): number {
  const s = c255 / 255;
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

function srgbToOklch(r: number, g: number, b: number): { L: number; C: number; H: number } {
  const lr = srgbToLinear(r);
  const lg = srgbToLinear(g);
  const lb = srgbToLinear(b);

  const l = 0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb;
  const m = 0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb;
  const s = 0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb;

  const l_ = Math.cbrt(l);
  const m_ = Math.cbrt(m);
  const s_ = Math.cbrt(s);

  const L = 0.2104542553 * l_ + 0.793617785 * m_ - 0.0040720468 * s_;
  const a = 1.9779984951 * l_ - 2.428592205 * m_ + 0.4505937099 * s_;
  const bAxis = 0.0259040371 * l_ + 0.7827717662 * m_ - 0.808675766 * s_;

  const C = Math.hypot(a, bAxis);
  let H = (Math.atan2(bAxis, a) * 180) / Math.PI;
  if (H < 0) H += 360;
  return { L, C, H };
}

function hexToRgb(hex: string): { r: number; g: number; b: number } {
  const clean = hex.replace(/^#/, "");
  return {
    r: Number.parseInt(clean.slice(0, 2), 16),
    g: Number.parseInt(clean.slice(2, 4), 16),
    b: Number.parseInt(clean.slice(4, 6), 16),
  };
}

function expectRgbClose(actual: RgbaColor | null, expected: RgbaColor, tol = 1.0): void {
  expect(actual).not.toBeNull();
  if (!actual) return;
  expect(Math.abs(actual.r - expected.r)).toBeLessThanOrEqual(tol);
  expect(Math.abs(actual.g - expected.g)).toBeLessThanOrEqual(tol);
  expect(Math.abs(actual.b - expected.b)).toBeLessThanOrEqual(tol);
  expect(Math.abs(actual.a - expected.a)).toBeLessThanOrEqual(1e-4);
}

describe("parseCssColor - rgb() and rgba()", () => {
  test("parses comma-separated rgb() and rgba()", () => {
    expectRgbClose(parseCssColor("rgb(11, 21, 36)"), { r: 11, g: 21, b: 36, a: 1 }, 0);
    expectRgbClose(parseCssColor("rgba(250, 204, 21, 0.5)"), { r: 250, g: 204, b: 21, a: 0.5 }, 0);
    expectRgbClose(parseCssColor("rgb(100%, 50%, 0%)"), { r: 255, g: 127.5, b: 0, a: 1 }, 0.01);
    expectRgbClose(parseCssColor("rgba(10, 20, 30, 50%)"), { r: 10, g: 20, b: 30, a: 0.5 }, 0);
  });

  test("parses CSS Color 4 space-separated rgb() and rgba()", () => {
    expectRgbClose(parseCssColor("rgb(11 21 36)"), { r: 11, g: 21, b: 36, a: 1 }, 0);
    expectRgbClose(parseCssColor("rgb(11 21 36 / 0.4)"), { r: 11, g: 21, b: 36, a: 0.4 }, 0);
    expectRgbClose(parseCssColor("rgb(11 21 36 / 40%)"), { r: 11, g: 21, b: 36, a: 0.4 }, 0);
    expectRgbClose(
      parseCssColor("rgba(100% 0% 50% / 0.25)"),
      { r: 255, g: 0, b: 127.5, a: 0.25 },
      0.01,
    );
    expectRgbClose(parseCssColor("rgb(none 128 255 / none)"), { r: 0, g: 128, b: 255, a: 0 }, 0);
  });
});

describe("parseCssColor - oklch() ground-truth vectors", () => {
  const brandVectors: ReadonlyArray<{ readonly name: string; readonly hex: string }> = [
    { name: "white", hex: "#ffffff" },
    { name: "black", hex: "#000000" },
    { name: "navy primary", hex: "#0b1524" },
    { name: "navy surface", hex: "#2c3548" },
    { name: "yellow accent", hex: "#facc15" },
    { name: "red-600", hex: "#dc2626" },
    { name: "red-700", hex: "#b91c1c" },
    { name: "green-700", hex: "#15803d" },
  ];

  for (const v of brandVectors) {
    test(`round-trips ${v.name} (${v.hex}) via oklch()`, () => {
      const rgb = hexToRgb(v.hex);
      const { L, C, H } = srgbToOklch(rgb.r, rgb.g, rgb.b);
      const parsed = parseCssColor(`oklch(${L.toFixed(6)} ${C.toFixed(6)} ${H.toFixed(4)})`);
      expectRgbClose(parsed, { ...rgb, a: 1 }, 0.5);
    });
  }

  test("parses L as percentage, C as percentage, and H in deg/rad/grad/turn/none", () => {
    const base = parseCssColor("oklch(0.6 0.16 180)");
    expect(base).not.toBeNull();
    if (!base) return;

    expectRgbClose(parseCssColor("oklch(60% 40% 180deg)"), base, 0.05);
    expectRgbClose(parseCssColor(`oklch(0.6 0.16 ${Math.PI}rad)`), base, 0.05);
    expectRgbClose(parseCssColor("oklch(0.6 0.16 200grad)"), base, 0.05);
    expectRgbClose(parseCssColor("oklch(0.6 0.16 0.5turn)"), base, 0.05);
    expectRgbClose(parseCssColor("oklch(1 none none)"), { r: 255, g: 255, b: 255, a: 1 }, 0.1);
    expectRgbClose(parseCssColor("oklch(0 none none / 0.5)"), { r: 0, g: 0, b: 0, a: 0.5 }, 0.1);
  });

  test("parses Tailwind v4 slate/red/blue oklch strings accurately", () => {
    // Tailwind v4 red-600: oklch(0.577 0.245 27.325)
    const red600 = parseCssColor("oklch(0.577 0.245 27.325)");
    expect(red600).not.toBeNull();
    if (red600) {
      expect(red600.r).toBeGreaterThan(220);
      expect(red600.g).toBeLessThan(20);
      expect(red600.b).toBeLessThan(20);
      const ratioOnWhite = contrastRatio(red600, { r: 255, g: 255, b: 255, a: 1 });
      expect(ratioOnWhite).toBeGreaterThan(4.5);
    }

    // Tailwind v4 slate-900: oklch(0.208 0.042 265.755) -> dark navy (~#0f172b)
    const slate900 = parseCssColor("oklch(0.208 0.042 265.755)");
    expectRgbClose(slate900, { r: 15, g: 23, b: 43, a: 1 }, 3);

    // Tailwind v4 slate-50: oklch(0.984 0.003 247.858) -> near white (~#f8fafc)
    const slate50 = parseCssColor("oklch(0.984 0.003 247.858)");
    expectRgbClose(slate50, { r: 248, g: 250, b: 252, a: 1 }, 3);

    // White text on slate-900 must pass WCAG AA (> 15:1), never false-positive as 1:1
    if (slate900 && slate50) {
      expect(contrastRatio(slate50, slate900)).toBeGreaterThan(15);
    }

    // Tailwind v4 blue-600: oklch(0.546 0.245 262.881)
    const blue600 = parseCssColor("oklch(0.546 0.245 262.881)");
    expect(blue600).not.toBeNull();
    if (blue600) {
      expect(blue600.b).toBeGreaterThan(230);
      expect(blue600.r).toBeLessThan(40);
    }
  });

  test("clamps out-of-gamut oklch colors cleanly to [0, 255]", () => {
    const ooga = parseCssColor("oklch(0.7 0.4 145)");
    expect(ooga).not.toBeNull();
    if (!ooga) return;
    expect(ooga.r).toBeGreaterThanOrEqual(0);
    expect(ooga.r).toBeLessThanOrEqual(255);
    expect(ooga.g).toBeGreaterThanOrEqual(0);
    expect(ooga.g).toBeLessThanOrEqual(255);
    expect(ooga.b).toBeGreaterThanOrEqual(0);
    expect(ooga.b).toBeLessThanOrEqual(255);
  });
});

describe("parseCssColor - oklab() and color(srgb ...)", () => {
  test("parses oklab() with decimal, percentage, none, and alpha", () => {
    expectRgbClose(parseCssColor("oklab(1 0 0)"), { r: 255, g: 255, b: 255, a: 1 }, 0.1);
    expectRgbClose(parseCssColor("oklab(0 0 0 / 0.5)"), { r: 0, g: 0, b: 0, a: 0.5 }, 0.1);
    const expected = parseCssColor("oklab(0.5 0 0 / 0.8)");
    expect(expected).not.toBeNull();
    if (expected) {
      expectRgbClose(parseCssColor("oklab(50% none none / 80%)"), expected, 0.05);
    }
  });

  test("parses color(srgb ...) with decimal, percentage, none, and alpha", () => {
    expectRgbClose(parseCssColor("color(srgb 1 0 0)"), { r: 255, g: 0, b: 0, a: 1 }, 0.01);
    expectRgbClose(
      parseCssColor("color(srgb 0.043137 0.082353 0.141176)"),
      { r: 11, g: 21, b: 36, a: 1 },
      0.1,
    );
    expectRgbClose(
      parseCssColor("color(srgb 100% 50% 0% / 50%)"),
      { r: 255, g: 127.5, b: 0, a: 0.5 },
      0.01,
    );
    expectRgbClose(
      parseCssColor("color(srgb none 1 none / 0.25)"),
      { r: 0, g: 255, b: 0, a: 0.25 },
      0.01,
    );
  });

  test("rejects unsupported or malformed color strings", () => {
    expect(parseCssColor("")).toBeNull();
    expect(parseCssColor("transparent")).toBeNull();
    expect(parseCssColor("#ffffff")).toBeNull();
    expect(parseCssColor("oklch(0.5 0.2)")).toBeNull();
    expect(parseCssColor("oklch(0.5 0.2 30 / 0.5 / 0.2)")).toBeNull();
    expect(parseCssColor("oklch(NaN 0.2 30)")).toBeNull();
    expect(parseCssColor("color(display-p3 1 0 0)")).toBeNull();
    expect(parseCssColor("rgb(10, 20, 30 / 0.5)")).toBeNull();
  });
});

describe("alpha compositing and contrast helpers", () => {
  test("composites translucent oklch over opaque background", () => {
    const fg = parseCssColor("oklch(0 0 0 / 0.5)");
    const bg = parseCssColor("rgb(255 255 255)");
    expect(fg).not.toBeNull();
    expect(bg).not.toBeNull();
    if (!fg || !bg) return;
    const comp = compositeOver(fg, bg);
    expectRgbClose(comp, { r: 127.5, g: 127.5, b: 127.5, a: 1 }, 0.1);
  });

  test("large text and required contrast thresholds", () => {
    expect(isLargeText(24, 400)).toBe(true);
    expect(isLargeText(18.66, 700)).toBe(true);
    expect(isLargeText(16, 400)).toBe(false);
    expect(requiredContrastRatio(24, 400)).toBe(3.0);
    expect(requiredContrastRatio(14, 400)).toBe(4.5);
  });
});

describe("deterministic property tests", () => {
  function lcg(seed: number): () => number {
    let state = seed >>> 0;
    return () => {
      state = (1664525 * state + 1013904223) >>> 0;
      return state / 0x100000000;
    };
  }

  test("sRGB -> OKLCH -> parseCssColor round-trip and contrast symmetry/bounds", () => {
    const rand = lcg(0x5eed1234);
    const colors: RgbaColor[] = [];

    for (let i = 0; i < 200; i += 1) {
      const r = Math.floor(rand() * 256);
      const g = Math.floor(rand() * 256);
      const b = Math.floor(rand() * 256);
      const { L, C, H } = srgbToOklch(r, g, b);
      const parsed = parseCssColor(`oklch(${L} ${C} ${H})`);
      expect(parsed).not.toBeNull();
      if (!parsed) continue;
      expectRgbClose(parsed, { r, g, b, a: 1 }, 0.5);
      const lum = relativeLuminance(parsed);
      expect(lum).toBeGreaterThanOrEqual(0);
      expect(lum).toBeLessThanOrEqual(1);
      colors.push(parsed);
    }

    for (let i = 0; i + 1 < colors.length; i += 2) {
      const a = colors[i];
      const b = colors[i + 1];
      if (!a || !b) continue;
      const ab = contrastRatio(a, b);
      const ba = contrastRatio(b, a);
      expect(ab).toBeGreaterThanOrEqual(1);
      expect(ab).toBeLessThanOrEqual(21);
      expect(Math.abs(ab - ba)).toBeLessThanOrEqual(1e-9);
    }
  });
});
