import type { ReactNode } from "react";
import { BatcatStaticSvg } from "../../features/companion/batcat-static";

export function BootScreen({
  title,
  description,
  actions,
}: {
  title: string;
  description?: string;
  actions?: ReactNode;
}) {
  return (
    <main className="grid min-h-[100dvh] place-items-center bg-[var(--sp-paper)] px-5 py-8 text-[var(--sp-text)]">
      <div className="flex w-full max-w-[356px] flex-col items-center rounded-2xl border border-[var(--sp-border)] bg-[var(--sp-elevated)] px-6 py-7 text-center shadow-[var(--sp-shadow-dialog)]">
        <div className="mb-4 grid h-[68px] w-[68px] place-items-center rounded-full border border-[var(--sp-border)] bg-[var(--sp-surface)]">
          <BatcatStaticSvg size={44} mode="static" />
        </div>
        <h1 className="m-0 text-[16px] font-semibold tracking-[-0.02em] text-[var(--sp-text)]">{title}</h1>
        {description && (
          <p className="mt-2 max-w-[32ch] text-[13px] leading-relaxed text-[var(--sp-text-secondary)]">{description}</p>
        )}
        {actions && <nav className="mt-5 flex w-full flex-wrap items-center justify-center gap-2">{actions}</nav>}
      </div>
    </main>
  );
}
