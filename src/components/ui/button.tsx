import { Slot } from "@radix-ui/react-slot";
import { cva, type VariantProps } from "class-variance-authority";
import * as React from "react";
import { cn } from "../../lib/utils";

const buttonVariants = cva(
  "inline-flex shrink-0 cursor-pointer items-center justify-center gap-2 rounded-lg text-[13.5px] font-medium whitespace-nowrap transition-all outline-none focus-visible:ring-2 focus-visible:ring-[var(--sp-focus-ring)] focus-visible:ring-offset-2 focus-visible:ring-offset-[var(--sp-paper)] disabled:pointer-events-none disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0",
  {
    variants: {
      variant: {
        default:
          "bg-[var(--sp-primary-button)] text-[var(--sp-primary-button-text)] shadow-xs hover:bg-[var(--sp-primary-button-hover)] active:scale-[0.98]",
        secondary:
          "bg-[var(--sp-secondary-button)] text-[var(--sp-secondary-button-text)] hover:bg-[var(--sp-secondary-button-hover)] active:scale-[0.98]",
        outline:
          "border border-[var(--sp-border)] bg-transparent text-[var(--sp-text)] shadow-2xs hover:bg-[var(--sp-hover)] active:scale-[0.98]",
        ghost: "text-[var(--sp-text)] hover:bg-[var(--sp-hover)]",
        destructive: "bg-[var(--sp-danger)] text-white shadow-xs hover:opacity-90 active:scale-[0.98]",
        link: "text-[var(--sp-accent)] underline-offset-4 hover:underline",
      },
      size: {
        default: "h-9 px-4 py-2",
        sm: "h-8 rounded-md px-3 text-[12.5px]",
        lg: "h-10 rounded-lg px-5 text-[14px]",
        icon: "size-9",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  },
);

export interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof buttonVariants> {
  asChild?: boolean;
}

const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant, size, asChild = false, ...props }, ref) => {
    const Comp = asChild ? Slot : "button";
    return <Comp className={cn(buttonVariants({ variant, size, className }))} ref={ref} {...props} />;
  },
);
Button.displayName = "Button";

export { Button, buttonVariants };
