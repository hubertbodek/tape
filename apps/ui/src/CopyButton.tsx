// Copy, confirmed where the click happened: the icon turns into a check (and the label into "Copied") for a moment,
// in the same box, instead of a toast in the far corner. Both states share one grid cell, so the button never resizes.
import { useEffect, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { CheckIcon, CopyIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { toast } from "@/components/ui/toast";
import { cn } from "@/lib/utils";
import { native } from "./native.ts";

const SHOWN_MS = 1600;

/** Icon and label swap: a quick blur-crossfade masks the two states overlapping (opacity, scale and filter only). */
const swap =
  "col-start-1 row-start-1 transition-[opacity,scale,filter] duration-200 ease-ui motion-reduce:scale-100! motion-reduce:blur-none!";
const shown = "opacity-100 scale-100 blur-none";
const hidden = "opacity-0 scale-90 blur-[2px]";

export function CopyButton({
  text,
  children,
  copiedLabel = "Copied",
  iconClassName,
  ...props
}: Omit<ComponentProps<typeof Button>, "onClick" | "children"> & {
  text: string;
  children: ReactNode;
  /** Shown in place of the label while confirmed; null keeps the label (long labels like a prompt). */
  copiedLabel?: string | null;
  iconClassName?: string;
}) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  async function copy() {
    try {
      await native.copy(text);
    } catch {
      toast.error("Could not copy to the clipboard");
      return;
    }
    setCopied(true);
    clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setCopied(false), SHOWN_MS);
  }

  return (
    <Button {...props} onClick={copy}>
      <span data-icon="inline-start" className="grid shrink-0 place-items-center">
        <CopyIcon aria-hidden="true" className={cn(swap, copied ? hidden : shown, iconClassName)} />
        <CheckIcon aria-hidden="true" className={cn(swap, copied ? shown : hidden, "text-success")} />
      </span>
      {copiedLabel === null ? (
        children
      ) : (
        <span className="grid">
          <span className={cn(swap, copied ? hidden : shown)}>{children}</span>
          <span aria-hidden="true" className={cn(swap, "text-start", copied ? shown : hidden)}>
            {copiedLabel}
          </span>
        </span>
      )}
      <span className="sr-only" aria-live="polite">
        {copied ? "Copied" : ""}
      </span>
    </Button>
  );
}
