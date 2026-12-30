import type { ApprovalDecision, ApprovalRequest } from '@local-code/core';

interface PendingApproval {
  request: ApprovalRequest;
  resolve: (decision: ApprovalDecision) => void;
}

/** Approval cards waiting for the user, whatever agent asked. */
export class PendingApprovals {
  private readonly pending = new Map<string, PendingApproval>();

  /** The `requestApproval` of a turn: waits for the user's answer, or declines when the turn is stopped. */
  asker(signal: AbortSignal): (request: ApprovalRequest) => Promise<ApprovalDecision> {
    return (request) =>
      new Promise<ApprovalDecision>((resolve) => {
        const finish = (decision: ApprovalDecision) => {
          signal.removeEventListener('abort', onAbort);
          this.pending.delete(request.approvalId);
          resolve(decision);
        };
        const onAbort = () => finish({ approved: false, feedback: 'Turn aborted by user.' });
        if (signal.aborted) return onAbort();
        signal.addEventListener('abort', onAbort, { once: true });
        this.pending.set(request.approvalId, { request, resolve: finish });
      });
  }

  get(approvalId: string): PendingApproval | undefined {
    return this.pending.get(approvalId);
  }

  forSession(sessionId: string): ApprovalRequest[] {
    return [...this.pending.values()].map((p) => p.request).filter((r) => r.sessionId === sessionId);
  }

  /** Forgets what an ended turn left open. */
  clear(sessionId: string): void {
    for (const request of this.forSession(sessionId)) this.pending.delete(request.approvalId);
  }
}
