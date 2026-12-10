// Next to Copy ref: what that ref costs an agent's context, so a long recording is no surprise.
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import type { Recording } from "./api.ts";
import { count } from "./format.ts";
import { useRefTokens } from "./queries.ts";

const compact = new Intl.NumberFormat("en", {
  notation: "compact",
  maximumFractionDigits: 1,
});

/** "~860", "~10.6k", "~1.2M": the label reads as an estimate and stays short. */
export const tokensLabel = (n: number): string => `~${compact.format(n).toLowerCase()} tokens`;

export function RefTokens({ meta }: { meta: Recording }) {
  const { data: tokens } = useRefTokens(meta.id, meta.status);
  if (tokens === undefined) return null;
  return (
    <Tooltip>
      <TooltipTrigger render={<span className="shrink-0 max-sm:hidden" />}>
        <span data-testid="ref-tokens" className="type-tag whitespace-nowrap text-muted-foreground">
          {tokensLabel(tokens)}
        </span>
      </TooltipTrigger>
      <TooltipContent side="bottom" className="max-w-72">
        About {count(tokens)} tokens: what an agent reads first for this ref (get_recording). Estimated for Claude, on this Mac.
      </TooltipContent>
    </Tooltip>
  );
}
