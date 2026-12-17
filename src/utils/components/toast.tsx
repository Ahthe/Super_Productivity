import { CircleCheck, Info, Loader2, OctagonAlert, TriangleAlert } from "lucide-react";
import { type ExternalToast, Toaster as SonnerToaster, toast as sonnerToast } from "sonner";

type ToastType = "success" | "error" | "info" | "default";

export const ToastContainer = () => {
  return (
    <SonnerToaster
      position="top-right"
      closeButton
      icons={{
        success: <CircleCheck className="size-4 text-[var(--sp-accent)]" />,
        info: <Info className="size-4 text-[var(--sp-accent)]" />,
        warning: <TriangleAlert className="size-4 text-[var(--sp-warning)]" />,
        error: <OctagonAlert className="size-4 text-[var(--sp-danger)]" />,
        loading: <Loader2 className="size-4 animate-spin text-[var(--sp-accent)]" />,
      }}
      toastOptions={{
        classNames: {
          toast:
            "group toast !rounded-xl !border !border-[var(--sp-border)] !bg-[var(--sp-elevated)] !text-[var(--sp-text)] !shadow-[var(--sp-shadow-dialog)] !px-4 !py-3 !gap-3 !font-sans",
          title: "!text-[13.5px] !font-medium !tracking-[-0.01em] !text-[var(--sp-text)]",
          description: "!text-[12.5px] !text-[var(--sp-text-secondary)]",
          actionButton:
            "!rounded-lg !bg-[var(--sp-primary-button)] !text-[var(--sp-primary-button-text)] !text-[12.5px] !font-medium !px-3.5 !h-8 hover:!bg-[var(--sp-primary-button-hover)] !transition-colors !cursor-pointer",
          cancelButton:
            "!rounded-lg !border !border-[var(--sp-border)] !bg-transparent !text-[var(--sp-text-secondary)] !text-[12.5px] !font-medium !px-3 !h-8 hover:!bg-[var(--sp-hover)] !cursor-pointer",
          closeButton:
            "!border-[var(--sp-border)] !bg-[var(--sp-elevated)] !text-[var(--sp-text-secondary)] hover:!bg-[var(--sp-hover)] hover:!text-[var(--sp-text)]",
        },
        style: {
          background: "var(--sp-elevated)",
          color: "var(--sp-text)",
          border: "1px solid var(--sp-border)",
          boxShadow: "var(--sp-shadow-dialog)",
          borderRadius: "12px",
          fontFamily: '"Inter", -apple-system, BlinkMacSystemFont, system-ui, sans-serif',
        },
      }}
    />
  );
};

export const showToast = (message: string, type: ToastType = "default", options?: ExternalToast) => {
  switch (type) {
    case "success":
      sonnerToast.success(message, options);
      break;
    case "error":
      sonnerToast.error(message, options);
      break;
    case "info":
      sonnerToast.info(message, options);
      break;
    default:
      sonnerToast(message, options);
  }
};
