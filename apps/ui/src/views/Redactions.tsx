// What Tape hides from agents: the areas it fills black in every frame get_frames sends (daemon redact.ts). Found on
// this Mac in the text on screen, or drawn here. The list turns each one on or off; the video plays as recorded, with
// the hidden areas shaded so the user sees what agents will not.
import { useEffect, useRef, useState, type PointerEvent } from "react";
import { REDACTION_LABELS } from "@tape/daemon/secrets";
import { EyeOffIcon, SquareDashedIcon, Trash2Icon } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { toast } from "@/components/ui/toast";
import type { RedactionRegion } from "../api.ts";
import { clock } from "../format.ts";
import { useUpdateRedactions } from "../queries.ts";

type Box = RedactionRegion["box"];

/** Smaller than this (a fraction of the picture each way) is a click, not a box. */
const MIN_SIDE = 0.01;

/** The player reports its time a few times a second, so a region found in one frame shows for half a second. */
const MIN_SHOWN_MS = 500;
const covers = (r: RedactionRegion, ms: number) => r.enabled && ms >= r.fromMs && ms <= Math.max(r.toMs, r.fromMs + MIN_SHOWN_MS);

/** "Redacted 2 regions": opens the list of what agents do not see. */
export function Redactions({
  id,
  regions,
  durationMs,
  onDraw,
  onSeek,
}: {
  id: string;
  regions: RedactionRegion[];
  durationMs: number;
  onDraw: () => void;
  onSeek: (ms: number) => void;
}) {
  const update = useUpdateRedactions(id);
  const on = regions.filter((r) => r.enabled).length;
  const label = regions.length ? `Redacted ${on} region${on === 1 ? "" : "s"}` : "Redact";
  const sorted = [...regions].sort((a, b) => a.fromMs - b.fromMs || a.box.y - b.box.y);
  const save = (patch: Parameters<typeof update.mutate>[0]) =>
    update.mutate(patch, { onError: (err) => toast.error(`Redactions not saved: ${err.message}`) });
  return (
    <Dialog>
      <DialogTrigger render={<Button variant="outline" aria-label={label} />}>
        <EyeOffIcon />
        <span className="max-sm:hidden">{label}</span>
        {regions.length > 0 && <span className="sm:hidden">{on}</span>}
      </DialogTrigger>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Hidden from agents</DialogTitle>
          <DialogDescription>
            Tape fills these areas black in every frame it sends to an agent. It finds secrets in the text on screen, on this Mac; the video
            stays as recorded.
          </DialogDescription>
        </DialogHeader>
        {sorted.length ? (
          <ul className="-mx-1 flex max-h-72 flex-col overflow-auto" aria-label="Redacted regions">
            {sorted.map((r) => {
              const name = REDACTION_LABELS[r.kind];
              const whole = r.source === "manual" && r.fromMs === 0 && r.toMs >= durationMs;
              return (
                <li key={r.id} className="flex min-h-8 items-center gap-2 px-1" data-slot="redaction" data-enabled={r.enabled || undefined}>
                  <input
                    type="checkbox"
                    className="size-4 shrink-0 accent-foreground"
                    aria-label={`Hide ${name} at ${clock(r.fromMs)}`}
                    checked={r.enabled}
                    onChange={(e) => save({ enabled: { [r.id]: e.target.checked } })}
                  />
                  <DialogClose
                    render={<button type="button" className="type-code text-muted-foreground hover:text-foreground" />}
                    onClick={() => onSeek(r.fromMs)}
                  >
                    {whole ? "whole" : clock(r.fromMs)}
                  </DialogClose>
                  <span className="min-w-0 flex-1 truncate">{name}</span>
                  {r.source === "manual" && (
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      aria-label={`Remove drawn box ${clock(r.fromMs)}`}
                      onClick={() => save({ remove: [r.id] })}
                    >
                      <Trash2Icon />
                    </Button>
                  )}
                </li>
              );
            })}
          </ul>
        ) : (
          <p className="text-muted-foreground">Nothing found on screen. Draw a box over anything else agents should not see.</p>
        )}
        <DialogFooter>
          <DialogClose render={<Button variant="outline" />} onClick={onDraw}>
            <SquareDashedIcon />
            Draw a box
          </DialogClose>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Over the picture: the areas hidden from agents at this moment, shaded, and while drawing, the box being dragged.
 * Without drawing, it lets every click through to the video.
 */
export function RedactionLayer({
  regions,
  nowMs,
  drawing,
  onDrawn,
  onCancel,
}: {
  regions: RedactionRegion[];
  nowMs: number;
  drawing: boolean;
  onDrawn: (box: Box) => void;
  onCancel: () => void;
}) {
  const layer = useRef<HTMLDivElement>(null);
  const [drag, setDrag] = useState<{ x0: number; y0: number; x1: number; y1: number } | null>(null);

  // Esc ends drawing before the viewer's own Esc (leave full screen) sees it.
  useEffect(() => {
    if (!drawing) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      setDrag(null);
      onCancel();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [drawing, onCancel]);

  const at = (e: PointerEvent) => {
    const r = layer.current!.getBoundingClientRect();
    return { x: Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)), y: Math.min(1, Math.max(0, (e.clientY - r.top) / r.height)) };
  };
  const box = drag && {
    x: Math.min(drag.x0, drag.x1),
    y: Math.min(drag.y0, drag.y1),
    w: Math.abs(drag.x1 - drag.x0),
    h: Math.abs(drag.y1 - drag.y0),
  };
  const style = (b: Box) => ({ left: `${b.x * 100}%`, top: `${b.y * 100}%`, width: `${b.w * 100}%`, height: `${b.h * 100}%` });

  return (
    <div
      ref={layer}
      className="v-redact"
      data-drawing={drawing || undefined}
      onPointerDown={(e) => {
        if (!drawing || (e.target as Element).closest("[data-slot=redaction-hint]")) return;
        e.currentTarget.setPointerCapture(e.pointerId);
        const p = at(e);
        setDrag({ x0: p.x, y0: p.y, x1: p.x, y1: p.y });
      }}
      onPointerMove={(e) => {
        if (!drag) return;
        const p = at(e);
        setDrag({ ...drag, x1: p.x, y1: p.y });
      }}
      onPointerUp={() => {
        if (box && box.w >= MIN_SIDE && box.h >= MIN_SIDE) onDrawn(box);
        setDrag(null);
      }}
      // The stage toggles play on click; a box drawn over it must not.
      onClick={(e) => drawing && e.stopPropagation()}
    >
      {regions
        .filter((r) => covers(r, nowMs))
        .map((r) => (
          <div key={r.id} data-slot="redaction-box" style={style(r.box)} />
        ))}
      {box && <div data-slot="redaction-draft" style={style(box)} />}
      {drawing && (
        <div className="v-redact-hint dark type-body-sm" data-slot="redaction-hint">
          Drag over what agents should not see
          <Button variant="ghost" size="xs" onClick={onCancel}>
            Cancel
          </Button>
        </div>
      )}
    </div>
  );
}
