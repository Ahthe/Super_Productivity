import { useId } from "react";
import { HEAD, HEAD_RX, HEAD_RY } from "./config";
import { INITIAL_EAR_L, INITIAL_EAR_R, INITIAL_EYE_L, INITIAL_EYE_R } from "./geometry";

/**
 * Lightweight zero-motion Batcat silhouette used for:
 * - Suspense fallback while the animated companion chunk lazy-loads (prevents footer reflow)
 * - `prefers-reduced-motion: reduce` and Focus Mode static rendering
 */
export function BatcatStaticSvg({ size = 28, mode = "static" }: { size?: number; mode?: string }) {
  const clipId = useId();
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 180 180"
      data-companion="batcat"
      data-mode={mode}
      aria-hidden="true"
      focusable="false"
      className="block shrink-0"
    >
      <defs>
        <clipPath id={clipId}>
          <circle cx="90" cy="90" r="90" />
        </clipPath>
      </defs>
      <g clipPath={`url(#${clipId})`}>
        <circle cx="90" cy="90" r="90" className="fill-[#1c2128] dark:fill-[#e6edf3]" />
        <path d={INITIAL_EAR_L} className="fill-[#f6f8fa] dark:fill-[#0d1117]" />
        <path d={INITIAL_EAR_R} className="fill-[#f6f8fa] dark:fill-[#0d1117]" />
        <ellipse rx={HEAD_RX} ry={HEAD_RY} cx={HEAD.x} cy={HEAD.y} className="fill-[#f6f8fa] dark:fill-[#0d1117]" />
        <path d={INITIAL_EYE_L} className="fill-[#1c2128] dark:fill-[#e6edf3]" />
        <path d={INITIAL_EYE_R} className="fill-[#1c2128] dark:fill-[#e6edf3]" />
      </g>
    </svg>
  );
}
