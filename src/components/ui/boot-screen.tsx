import type { ReactNode } from "react";
import { BatcatStaticSvg } from "../../features/companion/batcat-static";
import { Badge } from "./badge";
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "./card";
import { Progress } from "./progress";

export function BootScreen({
  title,
  description,
  badge,
  loading = false,
  actions,
}: {
  title: string;
  description?: string;
  badge?: string;
  loading?: boolean;
  actions?: ReactNode;
}) {
  return (
    <main
      className="grid min-h-[100dvh] place-items-center bg-[var(--sp-paper)] px-5 py-8 text-[var(--sp-text)]"
      style={{
        backgroundImage:
          "radial-gradient(680px 380px at 50% 40%, color-mix(in srgb, var(--sp-accent) 7%, transparent), transparent 72%)",
      }}
    >
      <Card className="w-full max-w-[380px] overflow-hidden text-center">
        <CardHeader className="items-center pt-7 pb-3">
          <div className="mb-3 grid size-[72px] place-items-center rounded-full border border-[var(--sp-border)] bg-[var(--sp-surface)] shadow-xs ring-4 ring-[var(--sp-accent-soft)]">
            <BatcatStaticSvg size={48} mode="static" />
          </div>
          {badge && (
            <Badge variant="secondary" className="mb-1">
              {badge}
            </Badge>
          )}
          <CardTitle>{title}</CardTitle>
          {description && <CardDescription className="max-w-[34ch]">{description}</CardDescription>}
        </CardHeader>
        {loading && (
          <CardContent className="pt-1 pb-6">
            <Progress indeterminate className="mx-auto max-w-[220px]" />
          </CardContent>
        )}
        {actions && <CardFooter className="flex-wrap gap-2.5 pt-2">{actions}</CardFooter>}
      </Card>
    </main>
  );
}
