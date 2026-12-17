import * as React from "react";
import { cn } from "../../lib/utils";

export interface ProgressProps extends React.HTMLAttributes<HTMLDivElement> {
  value?: number;
  indeterminate?: boolean;
}

const Progress = React.forwardRef<HTMLDivElement, ProgressProps>(
  ({ className, value, indeterminate = false, ...props }, ref) => (
    <div
      ref={ref}
      role="progressbar"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={indeterminate ? undefined : value}
      className={cn("relative h-1.5 w-full overflow-hidden rounded-full bg-[var(--sp-secondary-button)]", className)}
      {...props}
    >
      {indeterminate ? (
        <div
          className="h-full w-2/5 rounded-full bg-[var(--sp-accent)]"
          style={{
            animation: "sp-progress-slide 1.2s cubic-bezier(0.4, 0, 0.2, 1) infinite",
          }}
        />
      ) : (
        <div
          className="h-full rounded-full bg-[var(--sp-accent)] transition-all duration-300 ease-out"
          style={{ width: `${Math.min(100, Math.max(0, value ?? 0))}%` }}
        />
      )}
    </div>
  ),
);
Progress.displayName = "Progress";

export { Progress };
