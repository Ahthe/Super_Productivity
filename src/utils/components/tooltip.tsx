import type { ReactNode } from "react";

type TooltipProps = {
  children: ReactNode;
  isVisible: boolean;
  position?: "top" | "bottom" | "left" | "right";
  className?: string;
};

export const Tooltip = ({ children, isVisible, position = "bottom", className = "" }: TooltipProps) => {
  const positionClasses = {
    top: "bottom-full mb-2",
    bottom: "top-full mt-2",
    left: "right-full mr-2",
    right: "left-full ml-2",
  };

  return (
    <div
      className={`pointer-events-none absolute left-1/2 -translate-x-1/2 rounded-[var(--sp-radius-xs)] border border-[var(--sp-border)] bg-[var(--sp-elevated)] px-2 py-1 text-xs whitespace-nowrap text-[var(--sp-text)] shadow-[var(--sp-shadow-sm)] transition-opacity duration-150 ${
        positionClasses[position]
      } ${isVisible ? "opacity-100" : "opacity-0"} ${className}`}
    >
      {children}
    </div>
  );
};
