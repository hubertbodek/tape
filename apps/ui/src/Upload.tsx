// An item's way to the owner's Tape Server, in words: on the recording and screenshot pages (with Send, Retry and
// Cancel), and as a small mark on the library's cards. The state arrives on the daemon's stream (queries.ts, `upload`).
import { recordingRef } from "@tape/daemon/refs";
import { CloudAlertIcon, CloudCheckIcon, CloudOffIcon, CloudUploadIcon } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { toast } from "@/components/ui/toast";
import type { Recording, UploadState } from "./api.ts";
import { native } from "./native.ts";
import { useCancelSend, useSend, useServer } from "./queries.ts";

/**
 * What an item's refs are built from. Once it is sent to the server, or waits to go, it is named by id
 * (tape://r/<id>): the server and this Mac both resolve that, and a Mac's number only resolves here.
 */
export function refMeta<T extends Pick<Recording, "id" | "number" | "title" | "upload">>(r: T): T {
  return r.upload ? { ...r, number: undefined } : r;
}

/** The ref to paste. */
export function pasteRef(r: Pick<Recording, "id" | "number" | "title" | "ref" | "upload">): string {
  return r.upload ? recordingRef(refMeta(r), { slug: true }) : r.ref;
}

const percent = (v: { sent: number; total: number }) => (v.total ? Math.floor((v.sent / v.total) * 100) : 0);

/** One line of state: what an agent on another machine can read of it now. */
export function uploadWords(u: UploadState | undefined): string {
  if (!u) return "Saved on this Mac";
  if (u.state === "done") return "On your server";
  if (u.state === "failed") return "Upload failed";
  if (u.waiting) return "Sends to your server when ready";
  if (u.offline) return "Offline · will resume";
  if (u.readable) return u.video ? `Agent can read events · Video ${percent(u.video)}%` : "Agent can read events · Sending the rest";
  return u.state === "queued" ? "Waiting to send" : "Sending events";
}

/** The card's mark: on the server, on its way, or stuck. Nothing for an item only on this Mac. */
export function UploadMark({ upload, className }: { upload?: UploadState; className?: string }) {
  if (!upload) return null;
  const Icon =
    upload.state === "done" ? CloudCheckIcon : upload.state === "failed" ? CloudAlertIcon : upload.offline ? CloudOffIcon : CloudUploadIcon;
  const label =
    upload.state === "done"
      ? "On server"
      : upload.state === "failed"
        ? "Upload failed"
        : upload.offline
          ? "Offline"
          : upload.waiting
            ? "Will send"
            : upload.video
              ? `Uploading ${percent(upload.video)}%`
              : "Uploading";
  return (
    <Badge
      variant={upload.state === "failed" ? "destructive" : "overlay"}
      data-testid="upload-mark"
      data-state={upload.state}
      title={uploadWords(upload)}
      className={className}
    >
      <Icon data-icon="inline-start" aria-hidden="true" />
      {label}
    </Badge>
  );
}

/**
 * The page's server line: the state in words, Send & copy ref while the item is only here, Retry and Cancel when it
 * failed or waits for the network. Shows only while a server is connected.
 */
export function ServerStatus({ rec }: { rec: Recording }) {
  const { data: server } = useServer();
  const send = useSend(rec.id);
  const cancel = useCancelSend(rec.id);
  if (!server?.connected) return null;
  const u = rec.upload;
  const ready = rec.status === "ready";

  async function sendAndCopy() {
    // The ref is known before anything is sent, and the clipboard wants the click's gesture: copy first.
    // It is the ref Copy ref gives once the item is on its way: by id, with the title's slug.
    const ref = recordingRef({ ...rec, number: undefined }, { slug: true });
    try {
      await native.copy(ref);
    } catch {
      toast.error("Could not copy to the clipboard");
    }
    send.mutate(undefined, {
      onSuccess: () => toast.success(`Sending to your server. ${ref} is on the clipboard.`),
      onError: (err) => toast.error(`Could not send: ${err.message}`),
    });
  }

  const stuck = u?.state === "failed" || u?.offline;
  return (
    <div data-testid="server-status" className="flex min-w-0 flex-wrap items-center gap-2">
      <span role="status" data-testid="upload-state" className="min-w-0 truncate type-body-sm text-muted-foreground" title={u?.error}>
        {uploadWords(u)}
        {u?.state === "failed" && u.error && <span className="text-destructive">: {u.error}</span>}
      </span>
      {!u && ready && (
        <Button size="sm" variant="outline" disabled={send.isPending} onClick={sendAndCopy}>
          <CloudUploadIcon data-icon="inline-start" />
          Send &amp; copy ref
        </Button>
      )}
      {u?.state === "failed" && (
        <Button
          size="sm"
          variant="outline"
          disabled={send.isPending}
          onClick={() => send.mutate(undefined, { onError: (err) => toast.error(`Could not retry: ${err.message}`) })}
        >
          Retry
        </Button>
      )}
      {(stuck || u?.waiting) && (
        <Button
          size="sm"
          variant="ghost"
          disabled={cancel.isPending}
          onClick={() =>
            cancel.mutate(undefined, {
              onSuccess: () => toast.success("Stopped. It stays on this Mac."),
              onError: (err) => toast.error(`Could not cancel: ${err.message}`),
            })
          }
        >
          {u?.waiting ? "Keep on this Mac" : "Cancel"}
        </Button>
      )}
    </div>
  );
}
