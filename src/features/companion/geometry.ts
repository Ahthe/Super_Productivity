import {
  EAR_L_X,
  EAR_R_X,
  EAR_Y,
  EYE_L_X,
  EYE_R_X,
  EYE_Y,
  POLICY,
  R_TRACK_SAT,
  type Side,
} from "./config";

const K = 0.55228475;

export const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, n));
export const clamp01 = (n: number) => Math.max(0, Math.min(1, n));
export const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
export const rand = (min: number, max: number) => min + Math.random() * (max - min);
export const fmt = (n: number) => {
  const r = Math.round(n * 100) / 100;
  return Object.is(r, -0) ? 0 : r;
};

export const earPath = (apexX: number, apexY: number, side: Side): string =>
  side === "right" ? `M${fmt(apexX)} ${fmt(apexY)}L58 220H174Z` : `M${fmt(apexX)} ${fmt(apexY)}L122 220H6Z`;

export interface EyePathParams {
  cx: number;
  cy: number;
  rx: number;
  ry: number;
  flatTop: number;
  slant: number;
  side: Side;
}

export function eyePath({ cx, cy, rx, ry, flatTop, slant, side }: EyePathParams): string {
  const ft = clamp01(flatTop);
  const sl = clamp(slant, -1, 1);
  const safeRx = Math.max(0, rx);
  const safeRy = Math.max(0, ry);

  if (safeRx <= 0.3 || safeRy <= 0.35) {
    return "";
  }

  const topY = cy - safeRy;
  const botY = cy + safeRy;
  const sideY = lerp(cy, topY + safeRy * 0.12, ft);
  const innerDrop = sl * safeRy * 0.45;

  const topLY = topY + (side === "right" ? innerDrop : 0);
  const topRY = topY + (side === "left" ? innerDrop : 0);
  const sideLY = sideY + (side === "right" ? innerDrop * 0.8 : 0);
  const sideRY = sideY + (side === "left" ? innerDrop * 0.8 : 0);
  const topMidY = (topLY + topRY) * 0.5;

  const L0x = cx - safeRx;
  const L0y = sideLY;
  const TM0x = cx;
  const TM0y = topMidY;
  const R0x = cx + safeRx;
  const R0y = sideRY;
  const B0x = cx;
  const B0y = botY;

  const s1c1x0 = cx - safeRx;
  const s1c1y0 = lerp(cy - safeRy * K, topLY, ft);
  const s1c2x0 = cx - safeRx * K;
  const s1c2y0 = lerp(topMidY, (topLY + topMidY) * 0.5, ft);

  const s2c1x0 = cx + safeRx * K;
  const s2c1y0 = lerp(topMidY, (topRY + topMidY) * 0.5, ft);
  const s2c2x0 = cx + safeRx;
  const s2c2y0 = lerp(cy - safeRy * K, topRY, ft);

  const botSpanR = Math.max(0.1, botY - sideRY);
  const s3c1x0 = cx + safeRx;
  const s3c1y0 = sideRY + botSpanR * K;
  const s3c2x0 = cx + safeRx * K;
  const s3c2y0 = botY;

  const botSpanL = Math.max(0.1, botY - sideLY);
  const s4c1x0 = cx - safeRx * K;
  const s4c1y0 = botY;
  const s4c2x0 = cx - safeRx;
  const s4c2y0 = sideLY + botSpanL * K;

  return `M${fmt(L0x)} ${fmt(L0y)}C${fmt(s1c1x0)} ${fmt(s1c1y0)} ${fmt(s1c2x0)} ${fmt(s1c2y0)} ${fmt(TM0x)} ${fmt(TM0y)}C${fmt(s2c1x0)} ${fmt(s2c1y0)} ${fmt(s2c2x0)} ${fmt(s2c2y0)} ${fmt(R0x)} ${fmt(R0y)}C${fmt(s3c1x0)} ${fmt(s3c1y0)} ${fmt(s3c2x0)} ${fmt(s3c2y0)} ${fmt(B0x)} ${fmt(B0y)}C${fmt(s4c1x0)} ${fmt(s4c1y0)} ${fmt(s4c2x0)} ${fmt(s4c2y0)} ${fmt(L0x)} ${fmt(L0y)}Z`;
}

export function gazeFromClientPoint(
  clientX: number,
  clientY: number,
  rect: Pick<DOMRect, "left" | "top" | "width" | "height">,
  gain: number,
  satRadius: number = R_TRACK_SAT,
): { gx: number; gy: number; dist: number; dx: number; dy: number } {
  const cx = rect.left + rect.width / 2;
  const cy = rect.top + rect.height / 2;
  const dx = clientX - cx;
  const dy = clientY - cy;
  const dist = Math.hypot(dx, dy);
  const d = dist || 1;
  const ratio = Math.min(1, dist / satRadius);
  return {
    gx: (dx / d) * ratio * gain,
    gy: (dy / d) * ratio * gain,
    dist,
    dx,
    dy,
  };
}

export const INITIAL_EAR_L = earPath(EAR_L_X, EAR_Y, "left");
export const INITIAL_EAR_R = earPath(EAR_R_X, EAR_Y, "right");
export const INITIAL_EYE_L = eyePath({
  cx: EYE_L_X,
  cy: EYE_Y,
  rx: POLICY.idle.eyeRx,
  ry: POLICY.idle.lidRy,
  flatTop: 0,
  slant: 0,
  side: "left",
});
export const INITIAL_EYE_R = eyePath({
  cx: EYE_R_X,
  cy: EYE_Y,
  rx: POLICY.idle.eyeRx,
  ry: POLICY.idle.lidRy,
  flatTop: 0,
  slant: 0,
  side: "right",
});
