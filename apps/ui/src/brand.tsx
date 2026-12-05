// Tape's mark: a roll of tape whose tail runs out to the right. Ring = roll, tail = tape, hub = the recording lamp.
// Geometry comes from the 32-unit master in the "Tape Brand" Paper file; the viewBox crops it to the drawing.
import { cn } from "@/lib/utils";

export function TapeMark({ className, hub = true }: { className?: string; hub?: boolean }) {
  return (
    <svg viewBox="3 6 27 20" aria-hidden="true" className={cn("h-[1em] w-auto shrink-0", className)}>
      <circle cx="13" cy="16" r="7.5" fill="none" stroke="currentColor" strokeWidth="5" />
      <rect x="13" y="21" width="17" height="5" fill="currentColor" />
      {hub && <circle cx="13" cy="16" r="2.25" fill="var(--record)" />}
    </svg>
  );
}

/** Mark + lowercase wordmark. The tail of the mark sits on the text baseline. */
export function TapeLogo({ className }: { className?: string }) {
  return (
    <span className={cn("inline-flex items-baseline gap-[0.3em] type-wordmark", className)}>
      <TapeMark className="h-[0.74em] self-baseline" />
      tape
    </span>
  );
}

/**
 * The lamp: one dot that says what the recorder is doing.
 * idle = hollow ring, rec = lit red with a halo, busy = amber (transcribing, processing).
 */
export function Lamp({ state, className }: { state: "idle" | "rec" | "busy"; className?: string }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "inline-block size-2 shrink-0 rounded-full",
        state === "idle" && "border-[1.5px] border-muted-foreground",
        state === "rec" && "bg-record ring-3 ring-record/25 motion-safe:animate-pulse",
        state === "busy" && "bg-warning",
        className,
      )}
    />
  );
}
