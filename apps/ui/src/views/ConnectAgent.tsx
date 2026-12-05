import { useCallback, useEffect, useState, type ReactNode } from "react";
import { api, type AgentList, type AgentStatus } from "../api.ts";
import { native } from "../native.ts";
import { useToast } from "../toast.tsx";

const PROMPTS = [
  "List my recent Tape recordings",
  "Open my latest Tape recording and tell me what went wrong",
  "Find failed requests and console errors in my latest Tape recording",
];

const MONOGRAM: Record<string, string> = {
  "claude-code": "CC",
  "claude-desktop": "C",
  codex: "Cx",
  cursor: "Cu",
  vscode: "VS",
  other: "…",
};

/** "Connect your agent": registers Tape's MCP server with an agent, or shows how to do it by hand. */
export function ConnectAgent({ onClose }: { onClose: () => void }) {
  const [data, setData] = useState<AgentList | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string>("claude-code");

  const load = useCallback(() => {
    api.agents().then(setData, (err: Error) => setError(err.message));
  }, []);
  useEffect(load, [load]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const agent = data?.agents.find((a) => a.id === selected);
  const replace = (next: AgentStatus) => setData((d) => d && { ...d, agents: d.agents.map((a) => (a.id === next.id ? next : a)) });

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal connect" role="dialog" aria-modal="true" aria-labelledby="connect-title">
        <h2 id="connect-title">Connect your agent</h2>
        <div className="connect-body">
          <nav className="agents">
            {data?.agents.map((a) => (
              <button key={a.id} className={a.id === selected ? "on" : ""} onClick={() => setSelected(a.id)}>
                <span className="mono-tile">{MONOGRAM[a.id]}</span>
                <span className="agent-name">{a.name}</span>
                {a.connection === "connected" && <span className="dot ok" title="Connected" />}
                {a.connection === "stale" && <span className="dot warn" title="Needs update" />}
              </button>
            ))}
          </nav>
          <div className="steps">
            {error && <div className="err-text">{error}</div>}
            {!data && !error && <div className="muted">Checking your agents…</div>}
            {data && agent && <AgentSteps key={agent.id} agent={agent} server={data.server} onInstalled={replace} />}
          </div>
        </div>
        <footer>
          <span className="muted">Agents read recordings through Tape's MCP server, on this Mac.</span>
          <button className="primary" onClick={onClose}>
            Done
          </button>
        </footer>
      </div>
    </div>
  );
}

function AgentSteps({ agent, server, onInstalled }: { agent: AgentStatus; server: AgentList["server"]; onInstalled: (a: AgentStatus) => void }) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const [manualOpen, setManualOpen] = useState(!agent.canInstall);
  const connected = agent.connection === "connected";

  async function install() {
    setBusy(true);
    setError(null);
    try {
      const next = await api.installAgent(agent.id);
      onInstalled(next);
      setDone(true);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const copy = async (text: string, label = "Copied") => {
    await native.copy(text);
    toast(label);
  };

  return (
    <>
      <Step done title="Tape is running">
        <p className="muted">Agents start Tape's MCP server with:</p>
        <code className="cmd">{[server.command, ...server.args].join(" ")}</code>
      </Step>

      <Step done={connected} title={agent.id === "other" ? "Add Tape to your agent" : `Connect to ${agent.name}`}>
        {agent.id !== "other" && (
          <div className="install-row">
            <div>
              <div>{installLine(agent)}</div>
              {agent.connection === "stale" && agent.current && (
                <div className="muted small">
                  Now runs <code>{[agent.current.command, ...agent.current.args].join(" ")}</code>
                </div>
              )}
              {done && connected && agent.afterInstall && <div className="ok-text small">Done. {agent.afterInstall}</div>}
              {error && <div className="err-text small">{error}</div>}
            </div>
            {agent.canInstall && (
              <button className={connected ? "" : "primary"} disabled={busy} onClick={install}>
                {busy ? "Adding…" : connected ? "Reinstall" : agent.connection === "stale" ? "Update" : `Add to ${agent.name}`}
              </button>
            )}
          </div>
        )}
        <div className={`manual${manualOpen ? " open" : ""}`}>
          <button className="manual-head" onClick={() => setManualOpen((o) => !o)} aria-expanded={manualOpen}>
            <span>{agent.id === "other" ? "Add this to the agent's MCP config" : "Or, install manually"}</span>
            <span className="plus">{manualOpen ? "−" : "+"}</span>
          </button>
          {manualOpen && (
            <div className="manual-body">
              <p className="muted small">
                {agent.manual.kind === "command" ? "Run in a terminal:" : agent.manual.file ? <>Add to <code>{tilde(agent.manual.file)}</code>:</> : "Most agents take this shape:"}
              </p>
              <div className="snippet">
                <pre>{agent.manual.text}</pre>
                <button onClick={() => copy(agent.manual.text)}>Copy</button>
              </div>
            </div>
          )}
        </div>
      </Step>

      <Step done={connected} title="Run your first prompt">
        <p className="muted">Ask the agent one of these to check the connection:</p>
        <div className="prompts">
          {PROMPTS.map((p) => (
            <button key={p} onClick={() => copy(p, "Prompt copied")}>
              <CopyIcon />
              {p}
            </button>
          ))}
        </div>
      </Step>
    </>
  );
}

function installLine(agent: AgentStatus): string {
  if (!agent.installed) return `${agent.name} is not installed on this Mac.`;
  if (!agent.canInstall) return `Tape cannot find the ${agent.id === "vscode" ? "code" : agent.name} command; use the manual steps.`;
  if (agent.connection === "connected") return `Tape is connected to ${agent.name}.`;
  if (agent.connection === "stale") return `${agent.name} has Tape from another location.`;
  return `Add Tape to ${agent.name}.`;
}

function tilde(path: string): string {
  const m = path.match(/^\/Users\/[^/]+(\/.*)$/);
  return m ? `~${m[1]}` : path;
}

function Step({ done, title, children }: { done?: boolean; title: string; children: ReactNode }) {
  return (
    <section className="step">
      <h3>
        <span className={done ? "check done" : "check"}>
          {done && (
            <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
              <path d="M3.5 8.5l3 3 6-7" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          )}
        </span>
        {title}
      </h3>
      <div className="step-body">{children}</div>
    </section>
  );
}

function CopyIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
      <rect x="5" y="5" width="8.5" height="8.5" rx="1.5" fill="none" stroke="currentColor" strokeWidth="1.3" />
      <path d="M10.5 3.5V3A1.5 1.5 0 0 0 9 1.5H3A1.5 1.5 0 0 0 1.5 3v6A1.5 1.5 0 0 0 3 10.5h.5" fill="none" stroke="currentColor" strokeWidth="1.3" />
    </svg>
  );
}
