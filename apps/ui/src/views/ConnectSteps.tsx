// The parts both halves of "Connect your agent" are made of: a step with its check, and a config text with its Copy button.
import type { ReactNode } from "react";
import { CheckIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import { CopyButton } from "../CopyButton.tsx";

export function Step({ done, title, children }: { done?: boolean; title: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-2.5">
      <h3 className="flex items-center gap-2.5 type-heading">
        <span
          className={cn(
            "inline-flex size-5 shrink-0 items-center justify-center rounded-full border-mark",
            done && "border-success bg-success text-background",
          )}
        >
          {done && <CheckIcon className="size-3" strokeWidth={3} aria-hidden="true" />}
        </span>
        {title}
      </h3>
      <div className="flex flex-col gap-2.5 pl-7.5 type-body-sm">{children}</div>
    </section>
  );
}

/** How to add Tape to an agent by hand: a command to run, or text for its config file. */
export function ManualSetup({ manual }: { manual: { kind: "command" | "json" | "toml"; text: string; file?: string } }) {
  return (
    <div className="flex flex-col gap-2">
      <p className="text-muted-foreground">
        {manual.kind === "command" ? (
          "Run in a terminal:"
        ) : manual.file ? (
          <>
            Add to <code className="wrap-anywhere">{tilde(manual.file)}</code>:
          </>
        ) : (
          "Most agents take this shape:"
        )}
      </p>
      <div className="relative">
        <pre className="rounded-md border bg-muted/50 py-2.5 pr-20 pl-3 type-code whitespace-pre-wrap wrap-anywhere">{manual.text}</pre>
        <CopyButton text={manual.text} variant="outline" size="xs" className="absolute top-1.5 right-1.5">
          Copy
        </CopyButton>
      </div>
    </div>
  );
}

function tilde(path: string): string {
  const m = path.match(/^\/Users\/[^/]+(\/.*)$/);
  return m ? `~${m[1]}` : path;
}
