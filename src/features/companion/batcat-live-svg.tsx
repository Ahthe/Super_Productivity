import { useEffect, useId, useRef, useState } from "react";
import { HEAD, HEAD_RX, HEAD_RY, type CompanionMode } from "./config";
import { INITIAL_EAR_L, INITIAL_EAR_R, INITIAL_EYE_L, INITIAL_EYE_R } from "./geometry";
import { startCompanionMind } from "./mind";
import { useBatCatRig } from "./rig";

/**
 * Lazy-loaded animated Batcat SVG rendered inside the permanent footer button.
 * Imperative MotionValue subscriptions keep every animation frame completely off React's render tree.
 */
export default function BatcatLiveSvg({ size = 28 }: { size?: number }) {
  const clipId = useId();
  const svgRef = useRef<SVGSVGElement>(null);
  const earLRef = useRef<SVGPathElement>(null);
  const earRRef = useRef<SVGPathElement>(null);
  const headRef = useRef<SVGEllipseElement>(null);
  const eyeLRef = useRef<SVGPathElement>(null);
  const eyeRRef = useRef<SVGPathElement>(null);
  const [mode, setMode] = useState<CompanionMode>("idle");

  const rig = useBatCatRig();

  useEffect(() => {
    const applyEarL = (v: string) => earLRef.current?.setAttribute("d", v);
    const applyEarR = (v: string) => earRRef.current?.setAttribute("d", v);
    const applyHeadCx = (v: number) => headRef.current?.setAttribute("cx", String(v));
    const applyHeadCy = (v: number) => headRef.current?.setAttribute("cy", String(v));
    const applyEyeL = (v: string) => eyeLRef.current?.setAttribute("d", v);
    const applyEyeR = (v: string) => eyeRRef.current?.setAttribute("d", v);

    applyEarL(rig.earLD.get());
    applyEarR(rig.earRD.get());
    applyHeadCx(rig.headCx.get());
    applyHeadCy(rig.headCy.get());
    applyEyeL(rig.eyeLD.get());
    applyEyeR(rig.eyeRD.get());

    const unsubs = [
      rig.earLD.on("change", applyEarL),
      rig.earRD.on("change", applyEarR),
      rig.headCx.on("change", applyHeadCx),
      rig.headCy.on("change", applyHeadCy),
      rig.eyeLD.on("change", applyEyeL),
      rig.eyeRD.on("change", applyEyeR),
    ];

    return () => {
      for (const unsub of unsubs) unsub();
    };
  }, [rig]);

  useEffect(() => {
    const el = svgRef.current;
    if (!el) return;
    return startCompanionMind(el, rig, setMode);
  }, [rig]);

  return (
    <svg
      ref={svgRef}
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
        <path ref={earLRef} d={INITIAL_EAR_L} className="fill-[#f6f8fa] dark:fill-[#0d1117]" />
        <path ref={earRRef} d={INITIAL_EAR_R} className="fill-[#f6f8fa] dark:fill-[#0d1117]" />
        <ellipse
          ref={headRef}
          rx={HEAD_RX}
          ry={HEAD_RY}
          cx={HEAD.x}
          cy={HEAD.y}
          className="fill-[#f6f8fa] dark:fill-[#0d1117]"
        />
        <path ref={eyeLRef} d={INITIAL_EYE_L} className="fill-[#1c2128] dark:fill-[#e6edf3]" />
        <path ref={eyeRRef} d={INITIAL_EYE_R} className="fill-[#1c2128] dark:fill-[#e6edf3]" />
      </g>
    </svg>
  );
}
