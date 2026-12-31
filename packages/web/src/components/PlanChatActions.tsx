/** What a plan chat adds to the chat view: "Save as plan" under the reply that holds the plan. */
import React, { useCallback, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { FileText, X } from 'lucide-react';
import type { ProjectPlanChatView } from '../../../core/src/plans/views';
import { onPlanChanged, requestOpenPlan } from '../utils/plan-nav';
import { projectPlanApi } from '../utils/project-plan-api';
import { gitNotice } from '../utils/project-plans';
import { DiffViewer } from './DiffViewer';
import '../styles/plans.css';

/** The plan link of the open chat, asked again after a turn, a deleted message or a changed plan file. */
export function usePlanChat(sessionId: string | null | undefined, running: boolean, messageCount: number): ProjectPlanChatView | null {
  const [chat, setChat] = useState<ProjectPlanChatView | null>(null);
  const [changes, setChanges] = useState(0);

  useEffect(() => onPlanChanged(() => setChanges((n) => n + 1)), []);

  useEffect(() => {
    if (!sessionId || running) return;
    let cancelled = false;
    projectPlanApi
      .chat(sessionId)
      .then((res) => {
        if (!cancelled) setChat(res.chat);
      })
      .catch(() => {
        if (!cancelled) setChat(null);
      });
    return () => {
      cancelled = true;
    };
  }, [sessionId, running, messageCount, changes]);

  return chat?.sessionId === sessionId ? chat : null;
}

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

/**
 * "Save as plan" the first time. Once the file exists it shows the difference before updating it,
 * and opens the plan when there is none.
 */
export const SavePlanButton: React.FC<{
  chat: ProjectPlanChatView;
  disabled?: boolean;
  onNotice: (kind: 'success' | 'warn' | 'error', text: string) => void;
}> = ({ chat, disabled, onNotice }) => {
  /** The difference being confirmed. */
  const [review, setReview] = useState<ProjectPlanChatView | null>(null);
  const [saved, setSaved] = useState<ProjectPlanChatView | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // What a save just returned, until the chat is asked again
  const shown = saved ?? chat;
  useEffect(() => setSaved(null), [chat]);

  const fetchChat = useCallback(async () => (await projectPlanApi.chat(chat.sessionId)).chat, [chat.sessionId]);

  const save = async (view: ProjectPlanChatView) => {
    const res = await projectPlanApi.save(view.workspaceId, {
      sessionId: view.sessionId,
      content: view.draft!.content,
      revision: view.current?.revision,
    });
    setReview(null);
    setSaved(await fetchChat());
    onNotice(gitNotice(res.git).tone, `Saved ${res.plan.path}. ${res.git.message}`);
  };

  const run = async (task: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await task();
    } catch (err) {
      const text = errorText(err);
      // The file changed meanwhile: show the new difference
      const latest = review ? await fetchChat().catch(() => null) : null;
      if (latest?.draft) {
        setReview(latest);
        setError(text);
      } else {
        onNotice('error', text);
      }
    } finally {
      setBusy(false);
    }
  };

  const click = () =>
    run(async () => {
      // Always the latest: the file may have changed since this button was drawn
      const view = await fetchChat();
      if (!view?.draft) throw new Error('There is no plan to save in this chat any more.');
      if (view.draft.problem) throw new Error(view.draft.problem);
      if (!view.current) await save(view);
      else if (view.diff) setReview(view);
      else requestOpenPlan({ workspaceId: view.workspaceId, slug: view.current.slug });
    });

  const label = !shown.current ? 'Save as plan' : shown.diff || shown.draft?.problem ? 'Update plan' : 'Saved as plan';

  return (
    <>
      <button
        type="button"
        className="msg-action msg-action-chain"
        disabled={disabled || busy}
        onClick={() => void click()}
        title={
          !shown.current
            ? 'Write this plan to docs/plans/'
            : label === 'Saved as plan'
              ? `Open the plan (docs/plans/${shown.current.slug}.md)`
              : `Show the difference and update docs/plans/${shown.current.slug}.md`
        }
      >
        <FileText size={14} />
        <span>{label}</span>
      </button>
      {review?.current &&
        createPortal(
          <div className="modal-backdrop" onClick={() => setReview(null)}>
            <div
              className="modal-card wide"
              role="dialog"
              aria-modal="true"
              aria-label="Update plan"
              onClick={(e) => e.stopPropagation()}
              onKeyDown={(e) => e.key === 'Escape' && setReview(null)}
            >
              <div className="modal-header">
                <h3>
                  <FileText size={15} /> Update docs/plans/{review.current.slug}.md
                </h3>
                <button type="button" className="btn-icon" onClick={() => setReview(null)} title="Close" aria-label="Close">
                  <X size={15} />
                </button>
              </div>
              <div className="modal-content scroll">
                {error && (
                  <div className="toast-banner error" role="alert">
                    {error}
                  </div>
                )}
                <p className="plans-hint">Phase statuses stay as they are in the file.</p>
                {review.diff ? <DiffViewer diff={review.diff} /> : <p className="plans-hint">The file already matches.</p>}
                <div className="plan-actions">
                  <button
                    type="button"
                    className="btn btn-primary dash-btn"
                    autoFocus
                    disabled={busy || !review.diff}
                    onClick={() => void run(() => save(review))}
                  >
                    Update plan
                  </button>
                  <button type="button" className="btn-secondary dash-btn" onClick={() => setReview(null)}>
                    Cancel
                  </button>
                </div>
              </div>
            </div>
          </div>,
          document.body
        )}
    </>
  );
};
