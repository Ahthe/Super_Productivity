import { lazy, memo, Suspense, type ComponentType } from "react";
import { BatcatStaticSvg } from "./batcat-static";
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
  const isStatic = reducedMotion || isFocusMode;

  return (
    <button
      type="button"
      onClick={onClick}
      aria-label="Open Mew"
      aria-haspopup="dialog"
      title="Mew · Quick capture"
      className="sp-companion-btn inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-full bg-transparent p-2 transition-colors duration-150 hover:bg-[var(--sp-hover)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--sp-focus-ring)]"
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
