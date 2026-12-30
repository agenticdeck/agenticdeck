import React from 'react';
import { Cpu, Download, FolderOpen, Loader2, LogIn, Sparkles, Terminal, X } from 'lucide-react';
import type { CliAuthProvider } from '../types';
import type { OnboardingCliSummary, OnboardingReadySummary } from '../utils/onboarding';

export interface OnboardingStarterRecommendation {
  label: string;
  approxBytes: number;
  fit: string;
  reason: string;
}

export interface OnboardingCardProps {
  summary: OnboardingReadySummary;
  recommendation: OnboardingStarterRecommendation | null;
  progressText?: string | null;
  busy?: boolean;
  onDismiss: () => void;
  onOpenFolder: () => void;
  onStartDefault: () => void;
  onSelectCloudCli: (provider: CliAuthProvider) => void;
  onOpenCliAuth: (provider: CliAuthProvider) => void;
  onSetupLocalStarter: () => void;
}

function formatSize(bytes: number): string {
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(bytes >= 1e10 ? 0 : 1)} GB`;
  if (bytes >= 1e6) return `${Math.round(bytes / 1e6)} MB`;
  return `${Math.round(bytes / 1e3)} KB`;
}

function cliPillLabel(cli: OnboardingCliSummary): string {
  if (cli.state === 'ready') return 'Ready';
  if (cli.state === 'sign-in') return 'Sign in';
  return 'Not installed';
}

function cliPillClass(cli: OnboardingCliSummary): string {
  if (cli.state === 'ready') return 'badge emerald';
  if (cli.state === 'sign-in') return 'badge amber';
  return 'badge';
}

/**
 * Lightweight, dismissible first-run welcome card.
 * Guides new users through picking a folder and either using a detected cloud CLI
 * or installing the built-in local engine with a hardware-sized starter GGUF.
 */
export const OnboardingCard: React.FC<OnboardingCardProps> = ({
  summary,
  recommendation,
  progressText,
  busy = false,
  onDismiss,
  onOpenFolder,
  onStartDefault,
  onSelectCloudCli,
  onOpenCliAuth,
  onSetupLocalStarter,
}) => {
  const localActionLabel = summary.localEngineInstalled
    ? 'Download starter model'
    : 'Install engine & download starter model';

  return (
    <section className="onboarding-card" aria-label="Welcome to AgenticDeck">
      <div className="onboarding-card-head">
        <div>
          <h2 className="onboarding-card-title">Welcome to AgenticDeck</h2>
          <p className="onboarding-card-subtitle">Pick a folder and choose an agent to start coding.</p>
        </div>
        <button
          type="button"
          className="btn-icon btn-icon-sm"
          title="Dismiss"
          aria-label="Dismiss welcome card"
          onClick={onDismiss}
        >
          <X size={15} />
        </button>
      </div>

      <div className="onboarding-step">
        <div className="onboarding-step-label">Step 1 — Pick a project folder</div>
        <div className="onboarding-actions">
          <button type="button" className="btn btn-primary" onClick={onOpenFolder} disabled={busy}>
            <FolderOpen size={14} />
            Open a folder
          </button>
          <button type="button" className="btn btn-secondary" onClick={onStartDefault} disabled={busy}>
            <Sparkles size={14} />
            Start in default workspace
          </button>
        </div>
      </div>

      <div className="onboarding-step">
        <div className="onboarding-step-label">Step 2 — Choose how you code</div>

        <div className="onboarding-cli-list" aria-label="Detected cloud CLIs">
          {summary.clis.map((cli) => (
            <div key={cli.provider} className="onboarding-cli-row">
              <div className="onboarding-cli-info">
                <Terminal size={14} />
                <span className="onboarding-cli-name">{cli.name}</span>
                <span className={cliPillClass(cli)}>{cliPillLabel(cli)}</span>
              </div>
              {cli.state === 'ready' ? (
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => onSelectCloudCli(cli.provider)}
                  disabled={busy}
                >
                  Use
                </button>
              ) : cli.state === 'sign-in' ? (
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => onOpenCliAuth(cli.provider)}
                  disabled={busy}
                >
                  <LogIn size={13} />
                  Sign in
                </button>
              ) : null}
            </div>
          ))}
        </div>

        <div className="onboarding-local-box">
          <div className="onboarding-local-head">
            <Cpu size={14} />
            <strong>Run locally (no account needed)</strong>
            <span className={`badge ${summary.localEngineInstalled ? 'emerald' : ''}`}>
              {summary.localModelReady
                ? 'Ready'
                : summary.localEngineInstalled
                  ? 'Engine installed'
                  : 'Engine not installed'}
            </span>
          </div>

          {recommendation && (
            <div className="onboarding-local-rec">
              <span className="onboarding-local-model">
                {recommendation.label} ({formatSize(recommendation.approxBytes)})
              </span>
              <span className="onboarding-local-reason">{recommendation.reason}</span>
            </div>
          )}

          <div className="onboarding-actions">
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={onSetupLocalStarter}
              disabled={busy}
            >
              {busy ? <Loader2 size={13} className="spin" /> : <Download size={13} />}
              {localActionLabel}
            </button>
          </div>

          {progressText && (
            <p className="onboarding-progress" role="status">
              {progressText}
            </p>
          )}
        </div>
      </div>
    </section>
  );
};
