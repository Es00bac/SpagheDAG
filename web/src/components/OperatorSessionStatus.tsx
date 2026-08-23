import {
  operatorSessionStaleCopy,
  type OperatorSessionKind,
  type OperatorSessionStaleReason,
  type OperatorSessionState,
} from "../operatorSessions";

interface OperatorSessionStatusProps {
  kind: OperatorSessionKind;
  state: OperatorSessionState;
  ownerKey: string;
  sessionId?: string;
  staleReason?: OperatorSessionStaleReason;
  capturedAt?: number;
  onStartReplacement?: () => void;
  replacementBusy?: boolean;
}

function stateLabel(kind: OperatorSessionKind, state: OperatorSessionState): string {
  if (state === "stale") return `${kind === "terminal" ? "Terminal" : "Browser"} stale · previous session ended`;
  if (state === "exited") return "Terminal process exited";
  if (state === "starting") return `Starting new ${kind} session`;
  if (state === "live") return `${kind === "terminal" ? "Terminal" : "Browser"} session live`;
  return `No ${kind} session`;
}

export function OperatorSessionStatus({
  kind,
  state,
  ownerKey,
  sessionId,
  staleReason,
  capturedAt,
  onStartReplacement,
  replacementBusy = false,
}: OperatorSessionStatusProps) {
  const detail = state === "stale" && staleReason
    ? operatorSessionStaleCopy(kind, staleReason)
    : state === "exited"
      ? "This process ended normally. Start a new session to continue working."
      : state === "live"
        ? "Live in this browser window. Server-restart restoration is unsupported in this version."
        : undefined;
  return (
    <section className={`operator-session-status session-${state}`} role="status" aria-live="polite">
      <span className="operator-session-state-mark" aria-hidden="true" />
      <div>
        <strong>{stateLabel(kind, state)}</strong>
        {detail && <p>{detail}</p>}
        <small>
          Local scope <code title={ownerKey}>{ownerKey}</code>
          {sessionId ? <> · session <code title={sessionId}>{sessionId}</code></> : null}
          {capturedAt !== undefined ? <> · capture <time dateTime={new Date(capturedAt).toISOString()}>{new Date(capturedAt).toLocaleString()}</time></> : null}
        </small>
      </div>
      {(state === "stale" || state === "exited") && onStartReplacement ? (
        <button type="button" className="button button-secondary" disabled={replacementBusy} onClick={onStartReplacement}>
          {replacementBusy ? "Starting…" : "Start replacement"}
        </button>
      ) : null}
    </section>
  );
}

export function BrowserStaleCapture({ capturedAt }: { capturedAt: number }) {
  const captured = new Date(capturedAt);
  return (
    <div className="browser-stale-watermark" role="img" aria-label={`Stale browser capture from ${captured.toLocaleString()}`}>
      <strong>Stale capture · read-only</strong>
      <span>Captured {captured.toLocaleString()}. The original browser page ended; this is not a restored tab.</span>
    </div>
  );
}
