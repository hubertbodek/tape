// A recording's or screenshot's status while it is not ready. On a phone-width header the word would push Settings
// off the screen, so there it shrinks to a dot of the same colour and keeps the word for screen readers.
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import type { Recording } from "./api.ts";

const VARIANT = {
  recording: "record",
  processing: "warning",
  failed: "destructive",
  ready: "outline",
} as const;

export function StatusBadge({
  status,
  compact = false,
  className,
}: {
  status: Recording["status"];
  compact?: boolean;
  className?: string;
}) {
  return (
    <Badge variant={VARIANT[status]} title={compact ? status : undefined} className={className}>
      {compact && <span aria-hidden className="size-1.5 rounded-full bg-current sm:hidden" />}
      <span className={cn(compact && "max-sm:sr-only")}>{status}</span>
    </Badge>
  );
}
