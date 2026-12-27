import React, { useEffect, useState } from 'react';
import { AlertTriangle, KeyRound, Loader2 } from 'lucide-react';
import { api } from '../api';
import { confirmDialog } from '../utils/app-dialog';
import { LearnMore } from './LearnMore';

interface ChatSyncPanelProps {
  machineName: string;
  onMachineNameChange: (name: string) => void;
}

/** Settings → Chat sync: passphrase, machine name and where chats are stored (dev-docs/CHAT_SYNC.md). */
export const ChatSyncPanel: React.FC<ChatSyncPanelProps> = ({ machineName, onMachineNameChange }) => {
  const [passphraseSet, setPassphraseSet] = useState<boolean | null>(null);
  const [editing, setEditing] = useState(false);
  const [pass1, setPass1] = useState('');
  const [pass2, setPass2] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ error: boolean; text: string } | null>(null);

  useEffect(() => {
    api
      .chatSyncPassphraseState()
      .then((r) => setPassphraseSet(r.set))
      .catch(() => setPassphraseSet(false));
  }, []);

  const savePassphrase = async () => {
    if (pass1.length < 8) {
      setMessage({ error: true, text: 'Use a passphrase of at least 8 characters.' });
      return;
    }
    if (pass1 !== pass2) {
      setMessage({ error: true, text: "The two passphrases don't match." });
      return;
    }
    setBusy(true);
    try {
      const r = await api.setChatSyncPassphrase(pass1);
      setPassphraseSet(r.set);
      setEditing(false);
      setPass1('');
      setPass2('');
      setMessage({ error: false, text: 'Passphrase saved on this computer.' });
    } catch (err) {
      setMessage({ error: true, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const removePassphrase = async () => {
    const ok = await confirmDialog(
      'Remove the chat sync passphrase from this computer? Chats stop syncing until you set it again.',
      { confirmLabel: 'Remove', danger: true }
    );
    if (!ok) return;
    setBusy(true);
    try {
      const r = await api.setChatSyncPassphrase(null);
      setPassphraseSet(r.set);
      setMessage({ error: false, text: 'Passphrase removed from this computer.' });
    } catch (err) {
      setMessage({ error: true, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <div className="panel-block">
        <div className="panel-block-title">
          <span className="row-inline">
            <KeyRound size={13} /> Sync passphrase
          </span>
          <span className="field-help m-0">
            {passphraseSet === null ? 'Checking…' : passphraseSet ? 'Set on this computer' : 'Not set'}
          </span>
        </div>
        <p className="field-help">
          Encrypts chats before they leave this computer. Use the same passphrase on every computer.{' '}
          <LearnMore>
            A lost passphrase cannot be recovered, so keep it in a password manager. Passphrase changes save
            immediately.
          </LearnMore>
        </p>
        <div className="toast-banner warn chat-sync-warning">
          <AlertTriangle size={13} /> A lost passphrase cannot be recovered: synced chats can only be read with it.
          Keep it in a password manager.
        </div>
        {message && <div className={`toast-banner ${message.error ? 'error' : 'success'}`}>{message.text}</div>}
        {editing || passphraseSet === false ? (
          <div className="field-group">
            <input
              id="chat-sync-passphrase"
              type="password"
              className="input-control"
              autoComplete="new-password"
              placeholder="Passphrase (at least 8 characters)"
              value={pass1}
              onChange={(e) => setPass1(e.target.value)}
            />
            <input
              id="chat-sync-passphrase-confirm"
              type="password"
              className="input-control"
              autoComplete="new-password"
              placeholder="Type it again"
              value={pass2}
              onChange={(e) => setPass2(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  void savePassphrase();
                }
              }}
            />
            <div className="row-gap-8">
              <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void savePassphrase()}>
                {busy && <Loader2 size={13} className="spin" />} Save passphrase
              </button>
              {passphraseSet && (
                <button type="button" className="btn" disabled={busy} onClick={() => setEditing(false)}>
                  Cancel
                </button>
              )}
            </div>
          </div>
        ) : (
          <div className="row-gap-8">
            <button type="button" className="btn" disabled={busy} onClick={() => setEditing(true)}>
              Change passphrase
            </button>
            <button type="button" className="btn btn-danger" disabled={busy} onClick={() => void removePassphrase()}>
              Remove
            </button>
          </div>
        )}
        {passphraseSet && editing && (
          <p className="field-help">
            Changing it here doesn&apos;t re-encrypt chats already synced: set the same new passphrase on every
            computer, or the next sync reports a wrong passphrase.
          </p>
        )}
      </div>

      <div className="field-group">
        <label htmlFor="settings-chat-sync-machine">Machine name</label>
        <input
          id="settings-chat-sync-machine"
          className="input-control"
          value={machineName}
          maxLength={60}
          onChange={(e) => onMachineNameChange(e.target.value)}
          placeholder="Empty = this computer's name"
        />
        <p className="field-help">
          Shown on chats imported on other computers (&ldquo;from {machineName.trim() || 'this computer'}&rdquo;) and in
          the titles of conflict copies.
        </p>
      </div>

      <div className="panel-block">
        <div className="panel-block-title">
          <span>Where chats are stored</span>
        </div>
        <p className="field-help">
          Stored encrypted on each GitHub repo&apos;s <code>localcode-chats</code> branch.{' '}
          <LearnMore>
            Managed by AgenticDeck: it never touches <code>work</code>, <code>main</code> or your working folder. Groups
            without a GitHub remote can&apos;t sync. Sync with the button next to a group name, or with &ldquo;Sync
            all&rdquo; next to the Chats heading.
          </LearnMore>
        </p>
      </div>
    </>
  );
};
