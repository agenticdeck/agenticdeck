import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { answerAppDialog, currentAppDialog, subscribeAppDialogs, type AppDialogRequest } from '../utils/app-dialog';

/** Shows the confirm / prompt dialogs asked for with `utils/app-dialog.ts`. Mounted once, in main.tsx. */
export const AppDialogHost: React.FC = () => {
  const request = useSyncExternalStore(subscribeAppDialogs, currentAppDialog);
  return request ? <AppDialog key={request.id} request={request} /> : null;
};

const AppDialog: React.FC<{ request: AppDialogRequest }> = ({ request }) => {
  const [text, setText] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const isPrompt = request.kind === 'prompt';
  const cancel = () => answerAppDialog(request.id, isPrompt ? null : false);
  const accept = () => answerAppDialog(request.id, isPrompt ? text : true);

  useEffect(() => {
    const before = document.activeElement;
    (inputRef.current ?? confirmRef.current)?.focus();
    // Capture phase: Escape closes only this dialog, not the window underneath
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopImmediatePropagation();
      answerAppDialog(request.id, request.kind === 'prompt' ? null : false);
    };
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      // Typing works right away again: back to where the user was, else the message box
      const back =
        before instanceof HTMLElement && before !== document.body && before.isConnected
          ? before
          : document.getElementById('chat-composer');
      back?.focus();
    };
  }, [request]);

  return (
    <div className="modal-backdrop app-dialog-backdrop" onClick={cancel}>
      <form
        className="modal-card app-dialog"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="app-dialog-message"
        onClick={(e) => e.stopPropagation()}
        onSubmit={(e) => {
          e.preventDefault();
          accept();
        }}
      >
        <div className="modal-body">
          <p id="app-dialog-message" className="app-dialog-message">
            {request.message}
          </p>
          {isPrompt && (
            <input
              ref={inputRef}
              className="input-control"
              aria-labelledby="app-dialog-message"
              value={text}
              onChange={(e) => setText(e.target.value)}
            />
          )}
        </div>
        <div className="modal-footer">
          <button type="button" className="btn btn-secondary" onClick={cancel}>
            Cancel
          </button>
          <button ref={confirmRef} type="submit" className={`btn ${request.danger ? 'btn-danger' : 'btn-primary'}`}>
            {request.confirmLabel}
          </button>
        </div>
      </form>
    </div>
  );
};
