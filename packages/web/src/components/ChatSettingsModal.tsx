import React, { useEffect, useMemo, useState } from 'react';
import { FileText, Loader2, X } from 'lucide-react';
import { api } from '../api';
import { PermissionRulesPanel } from './PermissionRulesPanel';
import { codexTransportOf } from '../utils/codex-transport';
import { CheckCommandPanel } from './DiagnosticsPanels';
import { CodeSearchPanel } from './CodeSearchPanel';
import { SkillsHooksPanel } from './SkillsHooksPanel';
import { WorktreeSetupPanel } from './WorktreeSetupPanel';
import { ProjectMemoryPanel } from './ProjectMemoryPanel';
import { SecuritySandboxPanel } from './SecuritySandboxPanel';
import type {
  AppSettings,
  ProjectInstructionFileInfo,
  ProjectInstructionsTruncation,
  Session,
  ThinkingMode,
  Workspace,
} from '../types';

const GLOBAL = '__global__';
const CUSTOM = '__custom__';

interface ChatSettingsModalProps {
  session: Session;
  settings: AppSettings;
  onSave: (
    patch: Partial<
      Pick<
        Session,
        'systemPromptPresetId' | 'systemPromptOverride' | 'includeProjectInstructions' | 'thinkingMode' | 'chatSyncFullHistory'
      >
    >
  ) => Promise<void>;
  onClose: () => void;
  /** A Security & Sandbox change was saved for the chat's folder. */
  onWorkspaceChanged?: (workspace: Workspace) => void;
}

/**
 * Per-chat settings: system prompt (global default / preset / custom), whether repo
 * instruction files are sent, and an editor for those files (AGENTS.md, CLAUDE.md, ...).
 */
export const ChatSettingsModal: React.FC<ChatSettingsModalProps> = ({ session, settings, onSave, onClose, onWorkspaceChanged }) => {
  const presets = settings.systemPromptPresets ?? [];
  const globalPreset =
    presets.find((p) => p.id === settings.activeSystemPromptPresetId) ?? presets[0] ?? null;

  const initialChoice = session.systemPromptOverride?.trim()
    ? CUSTOM
    : session.systemPromptPresetId && presets.some((p) => p.id === session.systemPromptPresetId)
      ? session.systemPromptPresetId
      : GLOBAL;

  const [choice, setChoice] = useState<string>(initialChoice);
  const [customPrompt, setCustomPrompt] = useState(session.systemPromptOverride ?? '');
  const [includeInstructions, setIncludeInstructions] = useState(session.includeProjectInstructions !== false);
  const [thinkingMode, setThinkingMode] = useState<ThinkingMode>(session.thinkingMode ?? 'default');
  const [fullHistory, setFullHistory] = useState(Boolean(session.chatSyncFullHistory));

  const [files, setFiles] = useState<ProjectInstructionFileInfo[] | null>(null);
  const [truncation, setTruncation] = useState<ProjectInstructionsTruncation | null>(null);
  const [activeFile, setActiveFile] = useState<string>('AGENTS.md');
  const [fileDrafts, setFileDrafts] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    let cancelled = false;
    api
      .getProjectInstructions(session.workspaceId)
      .then(({ files: loaded, truncation: info }) => {
        if (cancelled) return;
        setFiles(loaded);
        setTruncation(info ?? null);
        const firstExisting = loaded.find((f) => f.exists);
        setActiveFile(firstExisting?.name ?? 'AGENTS.md');
      })
      .catch((err) => !cancelled && setError(err instanceof Error ? err.message : String(err)));
    return () => {
      cancelled = true;
    };
  }, [session.workspaceId]);

  const previewPrompt = useMemo(() => {
    if (choice === CUSTOM) return null;
    if (choice === GLOBAL) return globalPreset?.prompt ?? '';
    return presets.find((p) => p.id === choice)?.prompt ?? '';
  }, [choice, globalPreset, presets]);

  const activeFileInfo = files?.find((f) => f.name === activeFile);
  const activeFileText = fileDrafts[activeFile] ?? activeFileInfo?.content ?? '';
  const dirtyFiles = Object.entries(fileDrafts).filter(
    ([name, text]) => text !== (files?.find((f) => f.name === name)?.content ?? '')
  );

  const handleChoice = (next: string) => {
    if (next === CUSTOM && !customPrompt.trim()) {
      // Start the custom prompt from whatever the chat uses now, so it can be tweaked
      setCustomPrompt(previewPrompt ?? '');
    }
    setChoice(next);
  };

  const handleSave = async () => {
    if (choice === CUSTOM && !customPrompt.trim()) {
      setError('The custom prompt is empty. Type a prompt or pick a preset.');
      return;
    }
    setSaving(true);
    setError('');
    try {
      for (const [name, text] of dirtyFiles) {
        await api.saveProjectInstruction(session.workspaceId, name, text);
      }
      await onSave({
        systemPromptPresetId: choice !== GLOBAL && choice !== CUSTOM ? choice : null,
        systemPromptOverride: choice === CUSTOM ? customPrompt : null,
        includeProjectInstructions: includeInstructions,
        thinkingMode,
      });
      // Saved on its own: the recap switch is per machine and doesn't change the chat (no updated_at bump)
      if (fullHistory !== Boolean(session.chatSyncFullHistory)) {
        await onSave({ chatSyncFullHistory: fullHistory });
      }
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const isLocal = session.backend === 'lmstudio';

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card wide" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h3 className="truncate">
            Chat Settings — {session.title}
          </h3>
          <button type="button" className="btn-icon" title="Close" aria-label="Close" onClick={onClose}>
            <X size={15} />
          </button>
        </div>

        <div className="modal-content scroll">
          {error && <div className="toast-banner error">{error}</div>}

          {!isLocal && (
            <div className="panel-block" style={{ padding: '8px 12px' }}>
              <span className="field-help">
                This chat currently runs on{' '}
                <strong>{{ 'claude-code': 'Claude Code', antigravity: 'Antigravity', codex: 'Codex', lmstudio: '' }[session.backend]}</strong>, which uses
                its own system prompt and reads <code>CLAUDE.md</code> / <code>AGENTS.md</code> itself. The
                system prompt below applies whenever this chat uses LM Studio. The project files you edit here
                are read by all backends.
              </span>
            </div>
          )}

          <div className="field-group">
            <label htmlFor="chat-prompt-choice">System prompt (LM Studio)</label>
            <select
              id="chat-prompt-choice"
              className="select-control"
              value={choice}
              onChange={(e) => handleChoice(e.target.value)}
            >
              <option value={GLOBAL}>Global default ({globalPreset?.name ?? 'AgenticDeck'})</option>
              {presets.map((p) => (
                <option key={p.id} value={p.id}>
                  Preset: {p.name}
                </option>
              ))}
              <option value={CUSTOM}>Custom prompt for this chat only</option>
            </select>
            {choice === CUSTOM ? (
              <textarea
                id="chat-custom-prompt"
                className="textarea-control prompt-textarea"
                rows={10}
                value={customPrompt}
                onChange={(e) => setCustomPrompt(e.target.value)}
                placeholder="You are a Blender Python expert..."
              />
            ) : (
              <textarea
                className="textarea-control prompt-textarea"
                rows={6}
                value={previewPrompt ?? ''}
                readOnly
                title="Read-only preview. Edit presets in Settings, or choose 'Custom prompt'."
                style={{ opacity: 0.75 }}
              />
            )}
          </div>

          <div className="field-group">
            <label htmlFor="chat-thinking-mode">Thinking (reasoning models)</label>
            <select
              id="chat-thinking-mode"
              className="select-control"
              value={thinkingMode}
              onChange={(e) => setThinkingMode(e.target.value as ThinkingMode)}
            >
              <option value="default">Model default</option>
              <option value="none">Off: answer directly, no thinking (fastest)</option>
              <option value="low">Low</option>
              <option value="medium">Medium</option>
              <option value="high">High</option>
              <option value="xhigh">Extra high (Claude only; others use High)</option>
              <option value="max">Max (Claude only; others use High)</option>
            </select>
            <p className="field-help">
              LM Studio: sent as <code>reasoning_effort</code>. &ldquo;Off&rdquo; skips thinking entirely on models
              that support it (Qwen3, Gemma, gpt-oss, DeepSeek-R1 distills…), which saves both time and context.
              Claude Code / Antigravity / Codex: sent as <code>--effort</code> (Claude can&apos;t switch thinking off fully,
              so Off uses its lowest effort).
            </p>
          </div>

          <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12.5 }}>
            <input
              type="checkbox"
              checked={includeInstructions}
              onChange={(e) => setIncludeInstructions(e.target.checked)}
            />
            Send this folder&apos;s project instructions to the local model
          </label>

          <div className="field-group">
            <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12.5 }}>
              <input
                id="chat-sync-full-history"
                type="checkbox"
                checked={fullHistory}
                onChange={(e) => setFullHistory(e.target.checked)}
              />
              Send full history to the agent after sync
            </label>
            <p className="field-help">
              When this chat comes from another computer (chat sync), its first turn here normally gets a short
              recap (goal, last exchanges, plan, git state), which saves context and quota. Turn this on to replay
              the whole transcript instead. This setting stays on this computer.
            </p>
          </div>

          <SecuritySandboxPanel workspaceId={session.workspaceId} onWorkspaceChanged={onWorkspaceChanged} />

          <PermissionRulesPanel workspaceId={session.workspaceId} codexTransport={codexTransportOf(settings)} />

          <CheckCommandPanel workspaceId={session.workspaceId} />

          <CodeSearchPanel workspaceId={session.workspaceId} />

          <SkillsHooksPanel workspaceId={session.workspaceId} sessionId={session.id} />

          <WorktreeSetupPanel workspaceId={session.workspaceId} />

          <ProjectMemoryPanel
            workspaceId={session.workspaceId}
            sessionId={session.id}
            initialAutoCapture={Boolean(settings.memoryAutoCapture)}
          />

          <div className="panel-block">
            <div className="panel-block-title">
              <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <FileText size={13} /> Project instructions (shared by every chat in this folder)
              </span>
            </div>
            {files === null ? (
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12.5 }}>
                <Loader2 size={14} className="streaming-pulse" /> Loading…
              </div>
            ) : (
              <>
                <div className="segmented" role="tablist" style={{ alignSelf: 'flex-start', flexWrap: 'wrap' }}>
                  {files.map((f) => {
                    const dirty = dirtyFiles.some(([n]) => n === f.name);
                    return (
                      <button
                        key={f.name}
                        type="button"
                        role="tab"
                        aria-selected={activeFile === f.name}
                        className={activeFile === f.name ? 'active' : ''}
                        onClick={() => setActiveFile(f.name)}
                        title={f.exists ? 'Exists in this folder' : 'Not created yet'}
                      >
                        {f.exists ? '● ' : '○ '}
                        {f.name}
                        {dirty ? ' *' : ''}
                      </button>
                    );
                  })}
                </div>
                <textarea
                  id="chat-instructions-editor"
                  className="textarea-control prompt-textarea"
                  rows={10}
                  value={activeFileText}
                  onChange={(e) => setFileDrafts((prev) => ({ ...prev, [activeFile]: e.target.value }))}
                  placeholder={
                    activeFileInfo?.exists
                      ? ''
                      : `${activeFile} doesn't exist yet. Type here and Save to create it in this folder.`
                  }
                />
                {truncation?.truncated && (
                  <div className="toast-banner warn" role="alert">
                    <span>
                      These instructions ({truncation.originalChars.toLocaleString('en-US')} chars) exceed the{' '}
                      {truncation.limitChars.toLocaleString('en-US')}-char default limit for local models.
                      {truncation.partialSection ? ` Partially cut: ${truncation.partialSection}.` : ''}
                      {truncation.omittedSections.length > 0
                        ? ` Omitted sections: ${truncation.omittedSections.join(', ')}.`
                        : ''}{' '}
                      Larger context windows allow more (up to 48,000 chars).
                    </span>
                  </div>
                )}
                <p className="field-help">
                  Every non-empty file is sent (identical copies only once). <code>CLAUDE.md</code> is also read by
                  Claude Code, and <code>AGENTS.md</code> by most other agents. Changes are written to the folder
                  when you click Save.
                </p>
              </>
            )}
          </div>
        </div>

        <div className="modal-footer">
          <button type="button" className="btn btn-secondary" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            id="btn-save-chat-settings"
            className="btn btn-primary"
            disabled={saving}
            onClick={() => void handleSave()}
          >
            {saving ? 'Saving...' : dirtyFiles.length > 0 ? `Save (+${dirtyFiles.length} file${dirtyFiles.length > 1 ? 's' : ''})` : 'Save'}
          </button>
        </div>
      </div>
    </div>
  );
};
