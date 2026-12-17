import { watchMilestones } from "./coach/milestones";
import { useEffect, lazy, memo, Suspense, type ComponentType } from "react";
import { BatcatStaticSvg } from "./batcat-static";
import { haptic } from "../../utils/haptics";
import { useFocusMode } from "../../utils/hooks/use-focus-mode";
import { usePrefersReducedMotion } from "../../utils/hooks/use-cursor-motion";

// Lazy-load ONLY the animated SVG chunk (never the outer button!) so the footer button
// maintains permanent DOM identity, stable focus, zero layout shift, and offline resilience.
const BatcatLiveSvg = lazy<ComponentType<{ size?: number }>>(() =>
  import("./batcat-live-svg").catch(() => ({
    default: ({ size = 28 }: { size?: number }) => <BatcatStaticSvg size={size} mode="static" />,
  })),
);

export type BatcatButtonProps = {
  onClick: () => void;
};

function BatcatButtonImpl({ onClick }: BatcatButtonProps) {
  const { isFocusMode } = useFocusMode();
  const reducedMotion = usePrefersReducedMotion();
  useEffect(() => (reducedMotion ? undefined : watchMilestones()), [reducedMotion]);
  const isStatic = reducedMotion || isFocusMode;

  return (
    <button
      type="button"
      onClick={() => {
        haptic("light");
        onClick();
      }}
      aria-label="Open Mew"
      aria-haspopup="dialog"
      title="Mew"
      className="sp-companion-btn inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-full border border-transparent bg-transparent p-2 transition-[background-color,border-color,box-shadow,transform] duration-150 ease-[cubic-bezier(0.22,1.12,0.36,1)] hover:-translate-y-0.5 hover:border-[var(--sp-border)] hover:bg-[var(--sp-elevated)] hover:shadow-[var(--sp-shadow-subtle)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--sp-focus-ring)] active:translate-y-0 active:scale-[0.92]"
      style={{ WebkitTapHighlightColor: "transparent" }}
    >
      {isStatic ? (
        <BatcatStaticSvg size={28} mode={reducedMotion ? "reduced" : "focus"} />
      ) : (
        <Suspense fallback={<BatcatStaticSvg size={28} mode="static" />}>
          <BatcatLiveSvg size={28} />
        </Suspense>
      )}
    </button>
  );
}

export const BatcatButton = memo(BatcatButtonImpl);
export default BatcatButton;
