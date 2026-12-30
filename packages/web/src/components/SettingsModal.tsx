import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Bot,
  ChevronRight,
  Copy,
  Cpu,
  FileText,
  Info,
  LogIn,
  Mic,
  Plus,
  RefreshCw,
  RotateCcw,
  Smartphone,
  Star,
  Trash2,
  X,
} from 'lucide-react';
import { api } from '../api';
import { NativeModelsPanel, type NativeForm } from './NativeModelsPanel';
import { LanguageServersPanel } from './DiagnosticsPanels';
import { EmbeddingModelPanel } from './CodeSearchPanel';
import { RemotePanel } from './RemotePanel';
import { AboutPanel } from './AboutPanel';
import { AppUpdatePanel, type AppUpdateController } from './AppUpdate';
import { CredentialProtectionPanel } from './CredentialProtectionPanel';
import { CliUpdatesPanel } from './CliUpdates';
import { RtkSetupPanel } from './RtkSetupPanel';
import { VoicePanel, type VoiceForm } from './VoicePanel';
import { ChatSyncPanel } from './ChatSyncPanel';
import { RulesetPresetsPanel } from './RulesetPresetsPanel';
import { LearnMore } from './LearnMore';
import { buildAgentMenuRows, type AgentMenuStatusInput } from '../utils/agent-menu';
import {
  OPENAI_COMPATIBLE_PRESETS,
  dirtySections,
  draftFromSettings,
  draftToSettingsPatch,
  resolveInitialSection,
  visibleSettingsSections,
  type SettingsDraft,
  type SettingsSection,
} from '../utils/settings-draft';
import type { AppSettings, CliAuthProvider, SystemPromptPreset } from '../types';

export type { SettingsSection };

export interface SettingsModalProps {
  initialTab?: SettingsSection;
  settings: AppSettings;
  onSave: (patch: Partial<AppSettings>) => Promise<void>;
  /** The open chat's folder, so its own `node_modules/.bin` servers are listed too. */
  workspaceId?: string;
  /** Cloud CLI statuses for the Agents → Accounts & sign-in section. */
  agentStatuses: Pick<AgentMenuStatusInput, 'claude' | 'antigravity' | 'codex'>;
  /** Desktop app self-updater state & actions (optional; falls back to IPC hook). */
  appUpdate?: AppUpdateController;
  onOpenAuth: (provider: CliAuthProvider) => void;
  onClose: () => void;
}

const SECTION_ICONS: Record<SettingsSection, React.ReactNode> = {
  agents: <Bot size={15} />,
  local: <Cpu size={15} />,
  prompts: <FileText size={15} />,
  voice: <Mic size={15} />,
  sync: <RefreshCw size={15} />,
  remote: <Smartphone size={15} />,
  about: <Info size={15} />,
};

export const SettingsModal: React.FC<SettingsModalProps> = ({
  settings,
  onSave,
  onClose,
  initialTab,
  workspaceId,
  agentStatuses,
  appUpdate,
  onOpenAuth,
}) => {
  const isLocalHost = ['localhost', '127.0.0.1'].includes(window.location.hostname);
  const sections = useMemo(() => visibleSettingsSections(isLocalHost), [isLocalHost]);
  const [section, setSection] = useState<SettingsSection>(() => resolveInitialSection(initialTab, isLocalHost));

  const [baseline, setBaseline] = useState<SettingsDraft>(() => draftFromSettings(settings));
  const [draft, setDraft] = useState<SettingsDraft>(() => draftFromSettings(settings));
  const [editingPresetId, setEditingPresetId] = useState(
    settings.activeSystemPromptPresetId || 'local_code',
  );
  const [openaiKeySaved, setOpenaiKeySaved] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [savedNotice, setSavedNotice] = useState(false);
  const [error, setError] = useState('');
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const contentRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (contentRef.current) contentRef.current.scrollTop = 0;
  }, [section]);

  useEffect(() => {
    api
      .getOpenAICompatibleKeyStatus()
      .then((r) => setOpenaiKeySaved(r.hasKey))
      .catch(() => {});
  }, []);

  const dirtyList = useMemo(() => dirtySections(baseline, draft), [baseline, draft]);
  const dirtySet = useMemo(() => new Set(dirtyList), [dirtyList]);
  const isDirty = dirtyList.length > 0;

  useEffect(() => {
    if (isDirty) setSavedNotice(false);
  }, [isDirty]);

  const requestClose = () => {
    if (isDirty) {
      setConfirmDiscard(true);
      return;
    }
    onClose();
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        if (isDirty) setConfirmDiscard(true);
        else onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isDirty, onClose]);

  const updateDraft = (patch: Partial<SettingsDraft>) => {
    setDraft((prev) => ({ ...prev, ...patch }));
  };

  const nativeForm: NativeForm = {
    nativeEngineVariant: draft.nativeEngineVariant,
    nativeModelDirs: draft.nativeModelDirs,
    nativeContextLength: draft.nativeContextLength,
    nativeModelContext: draft.nativeModelContext,
    nativeModelSpeculation: draft.nativeModelSpeculation,
    nativeGpuLayers: draft.nativeGpuLayers,
    nativeFlashAttention: draft.nativeFlashAttention,
    kvCacheQuant: draft.kvCacheQuant,
    nativeMoeOffload: draft.nativeMoeOffload,
    nativeHelperEnabled: draft.nativeHelperEnabled,
    nativeHelperModelId: draft.nativeHelperModelId,
    nativeUseMmproj: draft.nativeUseMmproj,
    nativeExtraArgs: draft.nativeExtraArgs,
  };
  const setNativeForm = (patch: Partial<NativeForm>) => updateDraft(patch);
  // Folders are saved on their own, so other unsaved changes stay unsaved
  const saveModelDirs = async (nativeModelDirs: string[]) => {
    await onSave({ nativeModelDirs });
    setBaseline((prev) => ({ ...prev, nativeModelDirs }));
    updateDraft({ nativeModelDirs });
  };

  const voiceForm: VoiceForm = {
    voiceEngineVariant: draft.voiceEngineVariant,
    voiceModel: draft.voiceModel,
    voiceLanguage: draft.voiceLanguage,
    voiceTranslate: draft.voiceTranslate,
    voiceDevice: draft.voiceDevice,
  };
  const setVoiceForm = (patch: Partial<VoiceForm>) => updateDraft(patch);

  const editingPreset =
    draft.systemPromptPresets.find((p) => p.id === editingPresetId) ?? draft.systemPromptPresets[0];
  const isBuiltinPreset = editingPreset?.id === 'local_code';

  const updateEditingPreset = (patch: Partial<SystemPromptPreset>) => {
    if (!editingPreset) return;
    updateDraft({
      systemPromptPresets: draft.systemPromptPresets.map((p) =>
        p.id === editingPreset.id ? { ...p, ...patch } : p,
      ),
    });
  };

  const addPreset = (copyFrom?: SystemPromptPreset) => {
    const id = `preset_${Math.random().toString(36).slice(2, 10)}`;
    const preset: SystemPromptPreset = {
      id,
      name: copyFrom ? `${copyFrom.name.replace(/ \(default\)$/, '')} copy` : 'New preset',
      prompt: copyFrom?.prompt ?? '',
    };
    updateDraft({ systemPromptPresets: [...draft.systemPromptPresets, preset] });
    setEditingPresetId(id);
  };

  const deletePreset = () => {
    if (!editingPreset || isBuiltinPreset) return;
    updateDraft({
      systemPromptPresets: draft.systemPromptPresets.filter((p) => p.id !== editingPreset.id),
      activeSystemPromptPresetId:
        draft.activeSystemPromptPresetId === editingPreset.id
          ? 'local_code'
          : draft.activeSystemPromptPresetId,
    });
    setEditingPresetId('local_code');
  };

  const resetBuiltinPreset = async () => {
    try {
      const builtin = await api.getDefaultSystemPrompt();
      updateDraft({
        systemPromptPresets: draft.systemPromptPresets.map((p) => (p.id === builtin.id ? builtin : p)),
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleSave = async () => {
    setSaving(true);
    setError('');
    try {
      const newKey = draft.openaiKeyInput.trim();
      if (newKey) {
        await api.setOpenAICompatibleKey(newKey);
        setOpenaiKeySaved(true);
      } else if (draft.openaiKeyRemove) {
        await api.clearOpenAICompatibleKey();
        setOpenaiKeySaved(false);
      }
      const patch = draftToSettingsPatch(draft);
      await onSave(patch);
      const nextBaseline: SettingsDraft = {
        ...draft,
        lmStudioUrl: patch.lmStudioUrl ?? draft.lmStudioUrl,
        openaiBaseUrl: patch.openaiBaseUrl ?? draft.openaiBaseUrl,
        apiKey: patch.apiKey ?? draft.apiKey,
        defaultContextLength: String(patch.defaultContextLength ?? draft.defaultContextLength),
        repoMapTokens: String(patch.repoMapTokens ?? draft.repoMapTokens),
        systemPromptPresets: patch.systemPromptPresets ?? draft.systemPromptPresets,
        chatSyncMachineName: patch.chatSyncMachineName ?? draft.chatSyncMachineName,
        nativeContextLength: patch.nativeContextLength ?? draft.nativeContextLength,
        nativeGpuLayers: patch.nativeGpuLayers ?? draft.nativeGpuLayers,
        openaiKeyInput: '',
        openaiKeyRemove: false,
      };
      setBaseline(nextBaseline);
      setDraft(nextBaseline);
      setConfirmDiscard(false);
      setSavedNotice(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleDiscard = () => {
    setDraft(baseline);
    setError('');
    setConfirmDiscard(false);
  };

  const cliAgentRows = useMemo(
    () =>
      buildAgentMenuRows({
        local: { provider: draft.localProvider, connected: true },
        ...agentStatuses,
      }).filter((row) => row.backend !== 'lmstudio'),
    [agentStatuses, draft.localProvider],
  );

  const activeMeta = sections.find((s) => s.id === section) ?? sections[0];

  return (
    <div className="modal-backdrop" onClick={requestClose}>
      <div
        className="modal-card wide settings-modal"
        role="dialog"
        aria-modal="true"
        aria-label="Settings"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <h3>Settings</h3>
          <button type="button" className="btn-icon" onClick={requestClose} title="Close" aria-label="Close">
            <X size={15} />
          </button>
        </div>

        {/* Phone compact section selector */}
        <div className="settings-mobile-nav">
          <select
            id="settings-section-select"
            className="select-control"
            aria-label="Settings section"
            value={section}
            onChange={(e) => setSection(e.target.value as SettingsSection)}
          >
            {sections.map((s) => (
              <option key={s.id} value={s.id}>
                {s.label}
                {dirtySet.has(s.id) ? ' •' : ''}
              </option>
            ))}
          </select>
        </div>

        <div className="settings-body">
          {/* Desktop left-hand section list */}
          <nav className="settings-nav" aria-label="Settings sections">
            {sections.map((s) => {
              const active = section === s.id;
              return (
                <button
                  key={s.id}
                  type="button"
                  id={`settings-nav-${s.id}`}
                  aria-current={active ? 'page' : undefined}
                  className={`settings-nav-item${active ? ' active' : ''}`}
                  onClick={() => setSection(s.id)}
                >
                  <span className="settings-nav-icon" aria-hidden="true">
                    {SECTION_ICONS[s.id]}
                  </span>
                  <span className="settings-nav-label">{s.label}</span>
                  {dirtySet.has(s.id) && (
                    <span className="settings-dirty-dot" title="Unsaved changes" aria-label="Unsaved changes" />
                  )}
                </button>
              );
            })}
          </nav>

          <div className="settings-content" ref={contentRef}>
            <div className="settings-section-heading">{activeMeta.label}</div>

            {confirmDiscard && isDirty && (
              <div className="toast-banner warn settings-discard-banner" role="alert">
                <span>You have unsaved changes. Discard them and close?</span>
                <div className="settings-discard-actions">
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={() => setConfirmDiscard(false)}
                  >
                    Keep editing
                  </button>
                  <button type="button" className="btn btn-danger" onClick={onClose}>
                    Discard &amp; close
                  </button>
                </div>
              </div>
            )}

            {error && <div className="toast-banner error">{error}</div>}
            {savedNotice && !isDirty && !error && (
              <div className="toast-banner success">Settings saved.</div>
            )}

            {section === 'agents' && (
              <>
                <CliUpdatesPanel
                  automatic={draft.cliUpdateChecks}
                  onAutomaticChange={(cliUpdateChecks) => updateDraft({ cliUpdateChecks })}
                />

                <div className="panel-block" id="settings-agent-accounts">
                  <div className="panel-block-title">
                    <span>Accounts &amp; sign-in</span>
                  </div>
                  <p className="field-help">
                    Sign in to cloud agent CLIs or view install instructions.{' '}
                    <LearnMore>
                      Each CLI keeps its own account credentials on this machine. Changes here apply immediately.
                    </LearnMore>
                  </p>
                  <div className="settings-account-list">
                    {cliAgentRows.map((row) => (
                      <div key={row.backend} className="settings-account-row">
                        <div className="settings-account-info">
                          <span className={`status-dot ${row.tone}`} aria-hidden="true" />
                          <div className="settings-account-text">
                            <span className="settings-account-name">
                              {row.name}
                              {row.shortVersion && (
                                <span className="field-hint"> · {row.shortVersion}</span>
                              )}
                            </span>
                            <span className="settings-account-state">{row.accountState}</span>
                          </div>
                        </div>
                        {row.authAction && (
                          <button
                            type="button"
                            className={`btn ${row.authAction.subtle ? 'btn-secondary' : 'btn-primary'}`}
                            onClick={() => onOpenAuth(row.authAction!.provider)}
                          >
                            <LogIn size={13} />
                            {row.authAction.label}
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                </div>

                <RtkSetupPanel />
              </>
            )}

            {section === 'local' && (
              <>
                <div className="provider-switch" role="radiogroup" aria-label="Local model runner">
                  <span className="provider-switch-label">Local models run with</span>
                  <div className="segmented">
                    <button
                      type="button"
                      className={draft.localProvider === 'native' ? 'active' : ''}
                      onClick={() => updateDraft({ localProvider: 'native' })}
                    >
                      Built-in engine
                    </button>
                    <button
                      type="button"
                      className={draft.localProvider === 'lmstudio' ? 'active' : ''}
                      onClick={() => updateDraft({ localProvider: 'lmstudio' })}
                    >
                      LM Studio
                    </button>
                    <button
                      type="button"
                      className={draft.localProvider === 'openai' ? 'active' : ''}
                      onClick={() => updateDraft({ localProvider: 'openai' })}
                    >
                      OpenAI-compatible
                    </button>
                  </div>
                </div>

                {draft.localProvider === 'openai' ? (
                  <>
                    <div className="field-group">
                      <label htmlFor="settings-openai-url">Endpoint URL</label>
                      <input
                        id="settings-openai-url"
                        className="input-control"
                        value={draft.openaiBaseUrl}
                        onChange={(e) => updateDraft({ openaiBaseUrl: e.target.value })}
                        placeholder={OPENAI_COMPATIBLE_PRESETS[0].url}
                      />
                      <div className="openai-presets">
                        {OPENAI_COMPATIBLE_PRESETS.map((p) => (
                          <button
                            key={p.id}
                            type="button"
                            className="btn btn-secondary"
                            onClick={() => updateDraft({ openaiBaseUrl: p.url })}
                          >
                            {p.label}
                          </button>
                        ))}
                      </div>
                      <p className="field-help">
                        OpenAI-compatible server URL (Ollama, OpenRouter, vLLM, llama.cpp).{' '}
                        <LearnMore>
                          Uses <code>/v1/models</code> to list models and <code>/v1/chat/completions</code> for turns.
                        </LearnMore>
                      </p>
                    </div>

                    <div className="field-group">
                      <label htmlFor="settings-openai-key">API Key (Optional)</label>
                      <div className="openai-key-row">
                        <input
                          id="settings-openai-key"
                          type="password"
                          autoComplete="off"
                          className="input-control"
                          value={draft.openaiKeyInput}
                          onChange={(e) =>
                            updateDraft({ openaiKeyInput: e.target.value, openaiKeyRemove: false })
                          }
                          placeholder={
                            openaiKeySaved && !draft.openaiKeyRemove
                              ? 'Saved (encrypted). Type a new key to replace it'
                              : 'Leave blank for local servers like Ollama'
                          }
                        />
                        {openaiKeySaved && !draft.openaiKeyRemove && (
                          <button
                            type="button"
                            className="btn btn-secondary"
                            onClick={() => updateDraft({ openaiKeyInput: '', openaiKeyRemove: true })}
                          >
                            Remove
                          </button>
                        )}
                      </div>
                      <p className="field-help">
                        {draft.openaiKeyRemove
                          ? 'The saved key will be removed when you save.'
                          : 'Stored encrypted on this computer and never shown again.'}
                      </p>
                    </div>

                    <div className="field-group">
                      <label htmlFor="settings-openai-ctx">Fallback Context Window (tokens)</label>
                      <input
                        id="settings-openai-ctx"
                        type="number"
                        className="input-control"
                        value={draft.defaultContextLength}
                        onChange={(e) => updateDraft({ defaultContextLength: e.target.value })}
                      />
                      <p className="field-help">
                        Used when the server doesn&apos;t report a model&apos;s context length.
                      </p>
                    </div>
                  </>
                ) : draft.localProvider === 'lmstudio' ? (
                  <>
                    <div className="field-group">
                      <label htmlFor="settings-lm-url">LM Studio Endpoint</label>
                      <input
                        id="settings-lm-url"
                        className="input-control"
                        value={draft.lmStudioUrl}
                        onChange={(e) => updateDraft({ lmStudioUrl: e.target.value })}
                        placeholder="http://localhost:1234"
                      />
                      <p className="field-help">
                        Address of the local LM Studio server.{' '}
                        <LearnMore>
                          Queries LM Studio&apos;s <code>/api/v0/models</code> for exact context length and falls back
                          to <code>/v1/models</code>.
                        </LearnMore>
                      </p>
                    </div>

                    <div className="field-group">
                      <label htmlFor="settings-api-key">API Key (Optional)</label>
                      <input
                        id="settings-api-key"
                        type="password"
                        className="input-control"
                        value={draft.apiKey}
                        onChange={(e) => updateDraft({ apiKey: e.target.value })}
                        placeholder="Leave blank for local LM Studio"
                      />
                      <p className="field-help">Only needed if your LM Studio server requires a bearer token.</p>
                    </div>

                    <div className="field-group">
                      <label htmlFor="settings-ctx">Fallback Context Window (tokens)</label>
                      <input
                        id="settings-ctx"
                        type="number"
                        className="input-control"
                        value={draft.defaultContextLength}
                        onChange={(e) => updateDraft({ defaultContextLength: e.target.value })}
                      />
                      <p className="field-help">
                        Used when LM Studio doesn&apos;t report a model&apos;s context length.
                      </p>
                    </div>
                  </>
                ) : (
                  <NativeModelsPanel form={nativeForm} setForm={setNativeForm} saveModelDirs={saveModelDirs} active />
                )}

                <div className="settings-advanced">
                  <button
                    type="button"
                    className="settings-advanced-toggle"
                    aria-expanded={advancedOpen}
                    onClick={() => setAdvancedOpen((v) => !v)}
                  >
                    <ChevronRight
                      size={14}
                      className={`settings-advanced-chevron${advancedOpen ? ' open' : ''}`}
                      aria-hidden="true"
                    />
                    <span>Advanced</span>
                    <span className="field-hint">Repo map, language servers, search by meaning</span>
                  </button>
                  {advancedOpen && (
                    <div className="settings-advanced-body">
                      <div className="field-group">
                        <label htmlFor="settings-repo-map">Repo map budget (tokens)</label>
                        <input
                          id="settings-repo-map"
                          type="number"
                          min={0}
                          max={20000}
                          className="input-control"
                          value={draft.repoMapTokens}
                          onChange={(e) => updateDraft({ repoMapTokens: e.target.value })}
                        />
                        <p className="field-help">
                          Token budget for the folder outline sent to local models (0 turns it off).{' '}
                          <LearnMore>
                            Includes file paths and exported symbols so local models search less. Capped at 10% of the
                            context window and refreshed when files change.
                          </LearnMore>
                        </p>
                      </div>

                      <LanguageServersPanel workspaceId={workspaceId} />
                      {workspaceId ? (
                        <EmbeddingModelPanel workspaceId={workspaceId} />
                      ) : (
                        <div className="field-group">
                          <label>Search by meaning (embedding model)</label>
                          <p className="field-help">
                            Open a folder to check or download the embedding model for search by meaning.
                          </p>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </>
            )}

            {section === 'prompts' && (
              <>
                <div className="panel-block">
                  <div className="panel-block-title">
                    <span>System prompt presets (local models)</span>
                  </div>
                  <p className="field-help">
                    Default instructions for every local-model chat.{' '}
                    <LearnMore>
                      Any chat can override this with a different preset or custom prompt from its ⚙ chat settings.
                      Project files like <code>AGENTS.md</code> / <code>CLAUDE.md</code> are added on top automatically.
                    </LearnMore>
                  </p>
                  <div className="prompt-preset-row">
                    <select
                      id="settings-preset-select"
                      className="select-control"
                      value={editingPreset?.id ?? ''}
                      onChange={(e) => setEditingPresetId(e.target.value)}
                    >
                      {draft.systemPromptPresets.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name}
                          {p.id === draft.activeSystemPromptPresetId ? '  ★ default' : ''}
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      onClick={() => addPreset()}
                      title="New empty preset"
                    >
                      <Plus size={13} /> New
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      onClick={() => editingPreset && addPreset(editingPreset)}
                      title="Duplicate this preset"
                    >
                      <Copy size={13} /> Duplicate
                    </button>
                  </div>
                  {editingPreset && (
                    <>
                      <input
                        className="input-control"
                        value={editingPreset.name}
                        disabled={isBuiltinPreset}
                        onChange={(e) => updateEditingPreset({ name: e.target.value })}
                        placeholder="Preset name"
                        aria-label="Preset name"
                      />
                      <textarea
                        id="settings-preset-prompt"
                        className="textarea-control prompt-textarea"
                        value={editingPreset.prompt}
                        onChange={(e) => updateEditingPreset({ prompt: e.target.value })}
                        placeholder="You are a helpful coding assistant..."
                        rows={10}
                      />
                      <div className="prompt-preset-row">
                        <button
                          type="button"
                          className="btn btn-secondary"
                          disabled={editingPreset.id === draft.activeSystemPromptPresetId}
                          onClick={() => updateDraft({ activeSystemPromptPresetId: editingPreset.id })}
                        >
                          <Star size={13} />
                          {editingPreset.id === draft.activeSystemPromptPresetId
                            ? 'Default for all chats'
                            : 'Make default'}
                        </button>
                        {isBuiltinPreset ? (
                          <button
                            type="button"
                            className="btn btn-secondary"
                            onClick={() => void resetBuiltinPreset()}
                          >
                            <RotateCcw size={13} /> Reset to original
                          </button>
                        ) : (
                          <button type="button" className="btn btn-danger" onClick={deletePreset}>
                            <Trash2 size={13} /> Delete preset
                          </button>
                        )}
                      </div>
                    </>
                  )}
                </div>

                <RulesetPresetsPanel
                  presets={draft.rulesetPresets}
                  onChange={(rulesetPresets) => updateDraft({ rulesetPresets })}
                  defaultId={draft.defaultRulesetPresetId}
                  onDefaultChange={(defaultRulesetPresetId) => updateDraft({ defaultRulesetPresetId })}
                />
              </>
            )}

            {section === 'voice' && <VoicePanel form={voiceForm} setForm={setVoiceForm} />}

            {section === 'sync' && (
              <ChatSyncPanel
                machineName={draft.chatSyncMachineName}
                onMachineNameChange={(chatSyncMachineName) => updateDraft({ chatSyncMachineName })}
              />
            )}

            {section === 'remote' && <RemotePanel />}

            {section === 'about' && <AboutPanel />}
            {section === 'about' && (
              <AppUpdatePanel
                automatic={draft.appUpdateChecks}
                onAutomaticChange={(appUpdateChecks) => updateDraft({ appUpdateChecks })}
                controller={appUpdate}
              />
            )}
            {section === 'about' && <CredentialProtectionPanel />}
          </div>
        </div>

        {isDirty && (
          <div className="modal-footer settings-save-bar">
            <span className="settings-save-hint">
              Unsaved changes in{' '}
              {dirtyList
                .map((id) => sections.find((s) => s.id === id)?.label ?? id)
                .join(', ')}
            </span>
            <div className="settings-save-actions">
              <button
                type="button"
                className="btn btn-secondary"
                disabled={saving}
                onClick={handleDiscard}
              >
                Discard
              </button>
              <button
                type="button"
                className="btn btn-primary"
                disabled={saving}
                onClick={() => void handleSave()}
              >
                {saving ? 'Saving…' : 'Save changes'}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
