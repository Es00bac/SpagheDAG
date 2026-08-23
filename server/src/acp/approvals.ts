import crypto from "node:crypto";
import type {
  RequestPermissionRequest,
  RequestPermissionResponse,
} from "@agentclientprotocol/sdk";
import type { PermissionPolicy, WsEvent } from "../types.js";

export interface PendingApproval {
  requestId: string;
  runId: string;
  nodeId: string;
  sessionId: string;
  toolCall: unknown;
  options: Array<{ optionId: string; name: string; kind: string }>;
  createdAt: number;
}

interface InternalPending extends PendingApproval {
  emit: (event: WsEvent) => void;
  resolve: (response: RequestPermissionResponse) => void;
  cleanup: () => void;
}

function chooseAutomaticOption(
  params: RequestPermissionRequest,
  policy: "allow" | "deny",
): string | undefined {
  const desired =
    policy === "allow"
      ? ["allow_once", "allow_always"]
      : ["reject_once", "reject_always"];
  return params.options.find((option) => desired.includes(option.kind))?.optionId;
}

export class ApprovalBroker {
  private readonly pending = new Map<string, InternalPending>();

  request(opts: {
    runId: string;
    nodeId: string;
    policy: PermissionPolicy;
    params: RequestPermissionRequest;
    signal: AbortSignal;
    emit: (event: WsEvent) => void;
  }): Promise<RequestPermissionResponse> {
    if (opts.policy !== "ask" && opts.policy !== "auto") {
      // `auto` reaches the operator exactly like `ask`: the native session
      // mode already approved the safe actions, so every brokered escalation
      // is by definition the risky kind the operator must see.
      const optionId = chooseAutomaticOption(opts.params, opts.policy);
      if (!optionId) return Promise.resolve({ outcome: { outcome: "cancelled" } });
      return Promise.resolve({ outcome: { outcome: "selected", optionId } });
    }

    if (opts.signal.aborted) {
      return Promise.resolve({ outcome: { outcome: "cancelled" } });
    }

    const requestId = crypto.randomUUID();
    const publicRecord: PendingApproval = {
      requestId,
      runId: opts.runId,
      nodeId: opts.nodeId,
      sessionId: opts.params.sessionId,
      toolCall: opts.params.toolCall,
      options: opts.params.options.map((option) => ({
        optionId: option.optionId,
        name: option.name,
        kind: option.kind,
      })),
      createdAt: Date.now(),
    };

    return new Promise<RequestPermissionResponse>((resolve) => {
      const onAbort = (): void => {
        this.cancel(requestId);
      };
      const cleanup = (): void => opts.signal.removeEventListener("abort", onAbort);
      this.pending.set(requestId, {
        ...publicRecord,
        emit: opts.emit,
        resolve,
        cleanup,
      });
      opts.signal.addEventListener("abort", onAbort, { once: true });
      opts.emit({
        type: "approval-request",
        nodeId: opts.nodeId,
        sessionId: opts.params.sessionId,
        requestId,
        toolCall: opts.params.toolCall,
        options: publicRecord.options,
        ts: publicRecord.createdAt,
      });
    });
  }

  list(runId?: string): PendingApproval[] {
    return [...this.pending.values()]
      .filter((item) => runId === undefined || item.runId === runId)
      .map(({ emit: _emit, resolve: _resolve, cleanup: _cleanup, ...item }) => item);
  }

  resolve(requestId: string, optionId: string): boolean {
    const item = this.pending.get(requestId);
    if (!item || !item.options.some((option) => option.optionId === optionId)) return false;
    this.pending.delete(requestId);
    item.cleanup();
    item.emit({
      type: "approval-resolved",
      nodeId: item.nodeId,
      sessionId: item.sessionId,
      requestId,
      optionId,
      outcome: "selected",
      ts: Date.now(),
    });
    item.resolve({ outcome: { outcome: "selected", optionId } });
    return true;
  }

  cancel(requestId: string): boolean {
    const item = this.pending.get(requestId);
    if (!item) return false;
    this.pending.delete(requestId);
    item.cleanup();
    item.emit({
      type: "approval-resolved",
      nodeId: item.nodeId,
      sessionId: item.sessionId,
      requestId,
      outcome: "cancelled",
      ts: Date.now(),
    });
    item.resolve({ outcome: { outcome: "cancelled" } });
    return true;
  }

  cancelRun(runId: string): void {
    for (const item of this.list(runId)) this.cancel(item.requestId);
  }
}

export const approvalBroker = new ApprovalBroker();
