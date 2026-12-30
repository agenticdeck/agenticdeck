import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AlertTriangle, CheckCircle2, ChevronDown, ChevronRight, RefreshCw, Sparkles, X, XCircle } from 'lucide-react';
import { api } from '../api';
import { ARCHITECTURE_PLANNING_PROMPT } from '../starter-prompts';
import type {
  RulesetApplyResponse,
  RulesetBlockChoice,
  RulesetBlockChoices,
  RulesetPlanResponse,
  Workspace,
} from '../types';
import { buildLegacyRulesCleanupPrompt, BUILTIN_RULESET_ID } from '../utils/rulesets';
import {
  configFromFormValues,
  formValuesFromConfig,
  type RulesetSetupFormValues,
} from '../utils/ruleset-setup';
import { DiffViewer } from './DiffViewer';

interface RulesetSetupModalProps {
  workspace: Workspace;
  onApplied: (plan?: RulesetPlanResponse | null) => void;
  onInsertPrompt: (text: string, cursorMarker?: string) => void;
  onClose: () => void;
}

const FILE_ACTION_LABEL: Record<string, string> = {
  create: 'Create',
  update: 'Update',
  unchanged: 'Unchanged',
  conflict: 'Conflict',
};

/**
 * Modal for the deterministic managed built-in ruleset engine:
 * edit per-repo values, preview per-file diffs, pick keep/replace for any locally
 * edited blocks, and apply non-destructively (blocked while a turn runs in that folder).
 */
export const RulesetSetupModal: React.FC<RulesetSetupModalProps> = ({
  workspace,
  onApplied,
  onInsertPrompt,
  onClose,
}) => {
  const [plan, setPlan] = useState<RulesetPlanResponse | null>(null);
  const [form, setForm] = useState<RulesetSetupFormValues | null>(null);
  const [blockChoices, setBlockChoices] = useState<RulesetBlockChoices>({});
  const [expandedFiles, setExpandedFiles] = useState<Set<string>>(new Set());
  const [expandedBlocks, setExpandedBlocks] = useState<Set<string>>(new Set());
  const [loading, setLoading] = useState(true);
  const [applying, setApplying] = useState(false);
  const [formDirty, setFormDirty] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [appliedResult, setAppliedResult] = useState<RulesetApplyResponse | null>(null);
  const baseConfigRef = useRef<RulesetPlanResponse['config'] | null>(null);
  const planSeqRef = useRef(0);

  const runPlan = useCallback(
    async (
      nextValues: RulesetSetupFormValues | null,
      nextChoices: RulesetBlockChoices,
      opts?: { syncForm?: boolean }
    ) => {
      const seq = ++planSeqRef.current;
      setLoading(true);
      setError(null);
      try {
        const res = await api.planRulesetSync(workspace.id, {
          rulesetId: BUILTIN_RULESET_ID,
          isBuiltinEdited: false,
          ...(nextValues ? { config: configFromFormValues(nextValues, baseConfigRef.current) } : {}),
          blockChoices: nextChoices,
        });
        if (seq !== planSeqRef.current) return;
        setPlan(res);
        baseConfigRef.current = res.config;
        if (opts?.syncForm || !nextValues) {
          setForm(formValuesFromConfig(res.config));
        }
        setExpandedFiles((prev) => {
          if (prev.size > 0) return prev;
          return new Set(res.files.filter((f) => f.action === 'create' || f.action === 'update').map((f) => f.path));
        });
        setFormDirty(false);
      } catch (err) {
        if (seq !== planSeqRef.current) return;
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (seq === planSeqRef.current) setLoading(false);
      }
    },
    [workspace.id]
  );

  useEffect(() => {
    void runPlan(null, {}, { syncForm: true });
  }, [runPlan]);

  // Debounced auto-preview whenever the user edits form values so diffs stay current.
  useEffect(() => {
    if (!formDirty || !form) return;
    const timer = window.setTimeout(() => {
      void runPlan(form, blockChoices);
    }, 350);
    return () => window.clearTimeout(timer);
  }, [formDirty, form, blockChoices, runPlan]);

  const updateField = <K extends keyof RulesetSetupFormValues>(key: K, value: RulesetSetupFormValues[K]) => {
    setAppliedResult(null);
    setForm((prev) => (prev ? { ...prev, [key]: value } : prev));
    setFormDirty(true);
  };

  const setBlockChoice = (id: keyof RulesetBlockChoices, choice: RulesetBlockChoice) => {
    setAppliedResult(null);
    const nextChoices = { ...blockChoices, [id]: choice };
    setBlockChoices(nextChoices);
    if (form) void runPlan(form, nextChoices);
  };

  const toggleFile = (filePath: string) =>
    setExpandedFiles((prev) => {
      const next = new Set(prev);
      if (!next.delete(filePath)) next.add(filePath);
      return next;
    });

  const toggleBlock = (id: string) =>
    setExpandedBlocks((prev) => {
      const next = new Set(prev);
      if (!next.delete(id)) next.add(id);
      return next;
    });

  const handleApply = async () => {
    if (!plan || !form || loading || formDirty || plan.turnRunning || plan.hasConflicts) return;
    setApplying(true);
    setError(null);
    try {
      const res = await api.applyRulesetSync(workspace.id, {
        rulesetId: BUILTIN_RULESET_ID,
        isBuiltinEdited: false,
        config: configFromFormValues(form, baseConfigRef.current),
        blockChoices,
        snapshots: plan.snapshots,
      });
      if (!res.ok) {
        setError(res.error ?? 'Could not apply ruleset changes.');
        if (res.postReason === 'files-changed' || res.postReason === 'turn-running') {
          await runPlan(form, blockChoices);
        }
        return;
      }
      setAppliedResult(res);
      setBlockChoices({});
      const refreshed = await api.planRulesetSync(workspace.id, {
        rulesetId: BUILTIN_RULESET_ID,
        isBuiltinEdited: false,
      });
      setPlan(refreshed);
      baseConfigRef.current = refreshed.config;
      onApplied(refreshed);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setApplying(false);
    }
  };

  const editedBlocks = plan?.blocks.filter((b) => b.state === 'edited-locally') ?? [];
  const showCleanupOffer = Boolean(
    (appliedResult?.legacyDuplicateRules ?? plan?.legacyDuplicateRules)?.hasDuplicates ||
      ((appliedResult?.legacyDuplicateRules ?? plan?.legacyDuplicateRules)?.hasLegacyMarker &&
        plan?.hasConfigFile)
  );
  const cleanupInfo = appliedResult?.legacyDuplicateRules ?? plan?.legacyDuplicateRules;
  const showArchitectureOffer = Boolean(appliedResult?.isEmptyRepo);
  const canApply = Boolean(
    plan &&
      form &&
      !loading &&
      !applying &&
      !formDirty &&
      !plan.turnRunning &&
      !plan.hasConflicts &&
      plan.hasChanges
  );

  const insertCleanup = () => {
    onInsertPrompt(
      buildLegacyRulesCleanupPrompt(cleanupInfo?.headings ?? [], Boolean(cleanupInfo?.hasLegacyMarker))
    );
    onClose();
  };

  const insertArchitecture = () => {
    onInsertPrompt(ARCHITECTURE_PLANNING_PROMPT, '- Name: ');
    onClose();
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card wide ruleset-setup-modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <div>
            <h3>Set up / update rules</h3>
            <div className="field-help ruleset-setup-subtitle">
              {workspace.displayName || workspace.repoFullName || workspace.name}
              {plan && !plan.hasConfigFile ? ' · Not configured yet' : ''}
              {plan?.isEmptyRepo ? ' · New / empty repo' : ''}
            </div>
          </div>
          <button type="button" className="btn-icon" title="Close" aria-label="Close" onClick={onClose}>
            <X size={15} />
          </button>
        </div>

        <div className="modal-content ruleset-setup-content">
          {plan?.turnRunning && (
            <div className="ruleset-setup-banner warn" role="alert">
              <AlertTriangle size={15} aria-hidden="true" />
              <span>A turn is running in this folder. Wait for it to finish before applying rules.</span>
            </div>
          )}

          {error && (
            <div className="ruleset-setup-banner error" role="alert">
              <AlertTriangle size={15} aria-hidden="true" />
              <span>{error}</span>
            </div>
          )}

          {appliedResult && (
            <div className="ruleset-setup-banner ok" role="status">
              <CheckCircle2 size={15} aria-hidden="true" />
              <span>
                {appliedResult.writtenFiles.length > 0
                  ? `Updated ${appliedResult.writtenFiles.join(', ')}.`
                  : 'Already up to date — no files changed.'}
                {appliedResult.skippedBlocks.length > 0
                  ? ` Kept local edits in: ${appliedResult.skippedBlocks.join(', ')}.`
                  : ''}
              </span>
            </div>
          )}

          {showArchitectureOffer && (
            <div className="ruleset-setup-offer">
              <div>
                <strong>Plan this new project&apos;s architecture</strong>
                <div className="field-help">
                  Standard rule files are already written. Insert the architecture-planning prompt without asking the
                  agent to rewrite them.
                </div>
              </div>
              <button type="button" className="btn btn-primary" onClick={insertArchitecture}>
                <Sparkles size={13} aria-hidden="true" /> Plan architecture in composer
              </button>
            </div>
          )}

          {showCleanupOffer && (
            <div className="ruleset-setup-offer">
              <div>
                <strong>Duplicated hand-written rules detected</strong>
                <div className="field-help">
                  {cleanupInfo?.headings.length
                    ? `Found outside managed blocks in AGENTS.md: ${cleanupInfo.headings.join(', ')}.`
                    : 'Found an older localcode-ruleset header marker in AGENTS.md.'}{' '}
                  Run a one-time agent review to remove duplicates while keeping repo-specific notes.
                </div>
              </div>
              <button type="button" className="btn btn-secondary" onClick={insertCleanup}>
                <Sparkles size={13} aria-hidden="true" /> Clean up duplicated rules
              </button>
            </div>
          )}

          {!form && loading && <p className="field-help">Reading repository rules…</p>}

          {plan?.health && (
            <section className="ruleset-setup-section">
              <div className="ruleset-setup-section-head">
                <h4>Repo health check</h4>
                <span className="field-help">
                  {plan.health.counts.pass} pass
                  {plan.health.counts.warn > 0 ? ` · ${plan.health.counts.warn} warn` : ''}
                  {plan.health.counts.fail > 0 ? ` · ${plan.health.counts.fail} fail` : ''}
                </span>
              </div>
              <div className="ruleset-health-list" role="list" aria-label="Repo health checks">
                {plan.health.checks.map((check) => (
                  <div key={check.id} className={`ruleset-health-row ${check.status}`} role="listitem">
                    <span className={`ruleset-health-icon ${check.status}`} aria-label={check.status}>
                      {check.status === 'pass' ? (
                        <CheckCircle2 size={14} aria-hidden="true" />
                      ) : check.status === 'warn' ? (
                        <AlertTriangle size={14} aria-hidden="true" />
                      ) : (
                        <XCircle size={14} aria-hidden="true" />
                      )}
                    </span>
                    <div className="ruleset-health-body">
                      <span className="ruleset-health-label">{check.label}</span>
                      <span className="ruleset-health-detail">{check.detail}</span>
                    </div>
                    <span className={`ruleset-health-badge ${check.status}`}>{check.status}</span>
                    {check.status !== 'pass' && check.fixable && (
                      <button
                        type="button"
                        className="btn btn-secondary ruleset-health-fix"
                        disabled={!canApply}
                        title={
                          canApply
                            ? 'Apply managed ruleset fixes'
                            : 'Wait for preview to finish with no conflicts or running turn'
                        }
                        onClick={() => void handleApply()}
                      >
                        Fix
                      </button>
                    )}
                  </div>
                ))}
              </div>
            </section>
          )}

          {form && (
            <section className="ruleset-setup-section">
              <div className="ruleset-setup-section-head">
                <h4>Repo values</h4>
                <span className="field-help">Saved to .localcode/ruleset.json (secret-free)</span>
              </div>
              <div className="ruleset-setup-grid">
                <label className="ruleset-setup-field">
                  <span>Work branch</span>
                  <input
                    className="input-control"
                    value={form.workBranch}
                    onChange={(e) => updateField('workBranch', e.target.value)}
                    placeholder="work"
                  />
                </label>
                <label className="ruleset-setup-field">
                  <span>Main branch</span>
                  <input
                    className="input-control"
                    value={form.mainBranch}
                    onChange={(e) => updateField('mainBranch', e.target.value)}
                    placeholder="main"
                  />
                </label>
                <label className="ruleset-setup-field">
                  <span>Chat reply language</span>
                  <input
                    className="input-control"
                    value={form.chatLanguage}
                    onChange={(e) => updateField('chatLanguage', e.target.value)}
                    placeholder="the language the user writes in"
                  />
                </label>
                <label className="ruleset-setup-field">
                  <span>Code &amp; commit language</span>
                  <input
                    className="input-control"
                    value={form.codeLanguage}
                    onChange={(e) => updateField('codeLanguage', e.target.value)}
                    placeholder="English"
                  />
                </label>
                <label className="ruleset-setup-field">
                  <span>Product UI language (optional)</span>
                  <input
                    className="input-control"
                    value={form.productLanguage}
                    onChange={(e) => updateField('productLanguage', e.target.value)}
                    placeholder="e.g. English"
                  />
                </label>
                <label className="ruleset-setup-field">
                  <span>Full check command (optional)</span>
                  <input
                    className="input-control"
                    value={form.checkCommand}
                    onChange={(e) => updateField('checkCommand', e.target.value)}
                    placeholder="e.g. pnpm check"
                  />
                </label>
                <label className="ruleset-setup-field">
                  <span>Single-feature test command (optional)</span>
                  <input
                    className="input-control"
                    value={form.singleTestCommand}
                    onChange={(e) => updateField('singleTestCommand', e.target.value)}
                    placeholder="e.g. pnpm vitest run <file>"
                  />
                </label>
                <label className="ruleset-setup-field">
                  <span>Local build command (optional)</span>
                  <input
                    className="input-control"
                    value={form.buildCommand}
                    onChange={(e) => updateField('buildCommand', e.target.value)}
                    placeholder="e.g. pnpm build"
                  />
                </label>
              </div>

              <div className="ruleset-setup-checks">
                <label className="ruleset-setup-check">
                  <input
                    type="checkbox"
                    checked={form.enableLocalBuilds}
                    onChange={(e) => updateField('enableLocalBuilds', e.target.checked)}
                  />
                  <span>Include &ldquo;Local builds&rdquo; section</span>
                </label>
                <label className="ruleset-setup-check">
                  <input
                    type="checkbox"
                    checked={form.enableReleases}
                    onChange={(e) => updateField('enableReleases', e.target.checked)}
                  />
                  <span>Include &ldquo;Releases&rdquo; section</span>
                </label>
                <label className="ruleset-setup-check">
                  <input
                    type="checkbox"
                    checked={form.enableVisualStyle}
                    onChange={(e) => updateField('enableVisualStyle', e.target.checked)}
                  />
                  <span>Include &ldquo;Visual style&rdquo; section</span>
                </label>
              </div>

              <label className="ruleset-setup-field">
                <span>Extra .claude/settings.json deny paths (optional, one per line)</span>
                <textarea
                  className="textarea-control"
                  rows={2}
                  value={form.claudeDenyPathsText}
                  onChange={(e) => updateField('claudeDenyPathsText', e.target.value)}
                  placeholder="e.g. ./dist/**&#10;./node_modules/**"
                />
              </label>
            </section>
          )}

          {editedBlocks.length > 0 && (
            <section className="ruleset-setup-section">
              <div className="ruleset-setup-section-head">
                <h4>Locally edited blocks ({editedBlocks.length})</h4>
                <span className="field-help">Choose whether to keep your edits or replace them</span>
              </div>
              <div className="ruleset-setup-list">
                {editedBlocks.map((block) => {
                  const choice: RulesetBlockChoice = blockChoices[block.id] ?? 'keep';
                  const open = expandedBlocks.has(block.id);
                  return (
                    <div key={block.id} className="ruleset-setup-card">
                      <div className="ruleset-setup-card-head">
                        <button
                          type="button"
                          className="ruleset-setup-expand"
                          onClick={() => toggleBlock(block.id)}
                          aria-expanded={open}
                        >
                          {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                          <strong>{block.title}</strong>
                          <span className="field-help">({block.id})</span>
                        </button>
                        <div className="ruleset-setup-choice-group" role="radiogroup" aria-label={block.title}>
                          <label className="ruleset-setup-radio">
                            <input
                              type="radio"
                              name={`block-choice-${block.id}`}
                              checked={choice === 'keep'}
                              onChange={() => setBlockChoice(block.id, 'keep')}
                            />
                            Keep local edit
                          </label>
                          <label className="ruleset-setup-radio">
                            <input
                              type="radio"
                              name={`block-choice-${block.id}`}
                              checked={choice === 'replace'}
                              onChange={() => setBlockChoice(block.id, 'replace')}
                            />
                            Replace with managed
                          </label>
                        </div>
                      </div>
                      {open && block.diff && (
                        <div className="ruleset-setup-diff">
                          <DiffViewer diff={block.diff} />
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </section>
          )}

          {plan && (
            <section className="ruleset-setup-section">
              <div className="ruleset-setup-section-head">
                <h4>Per-file preview</h4>
                <span className="field-help">
                  {loading || formDirty
                    ? 'Updating preview…'
                    : `${plan.summary.files.create} create · ${plan.summary.files.update} update · ${plan.summary.files.unchanged} unchanged${plan.summary.files.conflict ? ` · ${plan.summary.files.conflict} conflict` : ''}`}
                </span>
              </div>
              <div className="ruleset-setup-list">
                {plan.files.map((file) => {
                  const open = expandedFiles.has(file.path);
                  const hasDiff = Boolean(file.diff);
                  return (
                    <div key={file.path} className="ruleset-setup-card">
                      <div className="ruleset-setup-card-head">
                        <button
                          type="button"
                          className="ruleset-setup-expand"
                          disabled={!hasDiff}
                          onClick={() => hasDiff && toggleFile(file.path)}
                          aria-expanded={hasDiff ? open : undefined}
                        >
                          {hasDiff ? (
                            open ? <ChevronDown size={14} /> : <ChevronRight size={14} />
                          ) : (
                            <span className="ruleset-setup-spacer" aria-hidden="true" />
                          )}
                          <code>{file.path}</code>
                        </button>
                        <span className={`ruleset-file-badge ${file.action}`}>
                          {FILE_ACTION_LABEL[file.action] ?? file.action}
                        </span>
                      </div>
                      {file.conflictReason && (
                        <div className="ruleset-setup-conflict">{file.conflictReason}</div>
                      )}
                      {open && file.diff && (
                        <div className="ruleset-setup-diff">
                          <DiffViewer diff={file.diff} />
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </section>
          )}
        </div>

        <div className="modal-footer">
          <button type="button" className="btn btn-secondary" onClick={onClose}>
            Close
          </button>
          <button
            type="button"
            className="btn btn-secondary"
            disabled={loading || applying || !form}
            onClick={() => form && void runPlan(form, blockChoices)}
          >
            <RefreshCw size={13} className={loading ? 'spin' : undefined} aria-hidden="true" /> Preview changes
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={!canApply}
            onClick={() => void handleApply()}
          >
            {applying ? 'Applying…' : 'Apply changes'}
          </button>
        </div>
      </div>
    </div>
  );
};
