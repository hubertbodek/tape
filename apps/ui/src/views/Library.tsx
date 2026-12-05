import { useCallback, useEffect, useState } from "react";
import { api, useRecordingStream, type Recording } from "../api.ts";
import { clock, when } from "../format.ts";
import { Header, RecordButton, useHealth } from "../Header.tsx";
import { native } from "../native.ts";
import { Link, navigate } from "../router.tsx";
import { ConnectAgent } from "./ConnectAgent.tsx";
import { useToast } from "../toast.tsx";

export function Library({ connect = false }: { connect?: boolean }) {
  const [list, setList] = useState<Recording[] | null>(null);
  const health = useHealth();
  const load = useCallback(() => {
    api.recordings().then(setList, () => setList([]));
  }, []);
  useEffect(load, [load]);
  useRecordingStream(load);
  useEffect(() => {
    document.title = "Tape";
  }, []);

  const browsers = health?.extensions ?? [];
  return (
    <>
      <Header>
        <span className="spacer" />
        <span className="muted">{health && (browsers.length ? `Browser: ${browsers.map((e) => e.name).join(", ")}` : "No browser extension connected")}</span>
        <button onClick={() => navigate("/connect")}>Connect agent</button>
        <RecordButton health={health} />
      </Header>
      <main className="library">
        <h1>Recordings</h1>
        <div className="muted">Give an agent a link; it reads the video, your voiceover and the browser's network and console over MCP.</div>
        {list && !list.length && <div className="empty">No recordings yet. Start one from the Tape menu bar icon or with ⌃⌥⌘R.</div>}
        <div className="grid">
          {list?.map((r) => <Card key={r.id} r={r} />)}
        </div>
      </main>
      {connect && <ConnectAgent onClose={() => navigate("/")} />}
    </>
  );
}

function Card({ r }: { r: Recording }) {
  const toast = useToast();
  const ready = r.status === "ready";
  return (
    <Link className="card" href={`/r/${r.id}`}>
      <div className="thumb" style={ready ? { backgroundImage: `url('${api.posterUrl(r.id)}')` } : undefined}>
        {r.durationMs != null && <span className="dur">{clock(r.durationMs)}</span>}
      </div>
      <div className="body">
        <div className="title">{r.title || "Untitled recording"}</div>
        <div className="meta">
          <span>{when(r.createdAt)}</span>
          {r.transcript?.status === "done" && (
            <>
              <span>·</span>
              <span title="Transcript">{r.transcript.language || ""} transcript</span>
            </>
          )}
          <span className="spacer" />
          {!ready && <span className={`pill ${r.status}`}>{r.status}</span>}
          <button
            title="Copy link for an agent"
            onClick={async (e) => {
              e.preventDefault();
              await native.copy(r.link);
              toast("Link copied");
            }}
          >
            Copy link
          </button>
        </div>
      </div>
    </Link>
  );
}
