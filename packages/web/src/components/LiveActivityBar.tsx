import React, { useEffect, useState } from 'react';
import type { SessionBackend, SubagentRun, ToolCall } from '../types';
import { silentMinutes } from '../utils/live-state';
import { formatToolActivity } from '../utils/tool-format';
import { SubagentCard } from './SubagentCard';

const SPINNER_GLYPHS = ['·', '✢', '✳', '✶', '✻', '✽'];

const CRAFTING_VERBS = [
  'Crunching',
  'Drizzling',
  'Pondering',
  'Tinkering',
  'Synthesizing',
  'Brewing',
  'Working',
  'Weaving',
];

function formatElapsed(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  if (s < 60) return `${s}s`;
  const mins = Math.floor(s / 60);
  const rem = s % 60;
  return `${mins}m ${rem}s`;
}

function formatTokenCount(tokens: number): string {
  if (tokens >= 1000) return `${(tokens / 1000).toFixed(1)}k`;
  return String(tokens);
}

interface ActiveToolEntry {
  toolCall: ToolCall;
  startedAt: number;
  subagent?: SubagentRun;
}

interface LiveActivityBarProps {
  startedAt: number;
  /** Last sign of life from the agent, for the "No output for N min" notice. */
  lastOutputAt: number;
  onStop: () => void;
  activeTools: ActiveToolEntry[];
  outputTokens: number;
  phase: 'thinking' | 'responding' | 'tool';
  backend: SessionBackend;
  modelLabel?: string;
  /** Set while the built-in engine loads a model before the turn can start */
  loadingModel?: { name: string; reason: 'not_loaded' | 'switching' };
}

export const LiveActivityBar: React.FC<LiveActivityBarProps> = ({
  startedAt,
  lastOutputAt,
  onStop,
  activeTools,
  outputTokens,
  phase,
  backend,
  modelLabel,
  loadingModel,
}) => {
  const [glyphIdx, setGlyphIdx] = useState(0);
  const [verbIdx, setVerbIdx] = useState(() => Math.floor(Math.random() * CRAFTING_VERBS.length));
  const [now, setNow] = useState(() => Date.now());
  const [keepWaitingAt, setKeepWaitingAt] = useState(0);

  // Smooth Claude-style rotating star glyph
  useEffect(() => {
    const id = window.setInterval(() => {
      setGlyphIdx((i) => (i + 1) % SPINNER_GLYPHS.length);
    }, 140);
    return () => window.clearInterval(id);
  }, []);

  // Rotate crafting verb every 4.5s for that lively Claude Code feel
  useEffect(() => {
    const id = window.setInterval(() => {
      setVerbIdx((i) => (i + 1) % CRAFTING_VERBS.length);
    }, 4500);
    return () => window.clearInterval(id);
  }, []);

  // Live 1-second elapsed timer tick
  useEffect(() => {
    const id = window.setInterval(() => {
      setNow(Date.now());
    }, 1000);
    return () => window.clearInterval(id);
  }, []);

  const elapsedSec = Math.max(0, Math.floor((now - startedAt) / 1000));
  const silentFor = silentMinutes({
    now,
    lastOutputAt,
    keepWaitingAt,
    toolRunning: activeTools.length > 0,
    loadingModel: Boolean(loadingModel),
  });
  const verb = CRAFTING_VERBS[verbIdx];
  const glyph = SPINNER_GLYPHS[glyphIdx];

  const sourceHint =
    backend === 'claude-code'
      ? 'Claude Code CLI · Auto git checkpoint ready'
        : backend === 'codex'
        ? 'Codex CLI · Auto git checkpoint ready'
        : backend === 'antigravity'
        ? 'Antigravity CLI · Auto git checkpoint ready'
        : `Local model (${modelLabel || 'auto'}) · Auto git checkpoint ready`;

  return (
    <div className="live-activity-stack">
      {/* Live running tool blocks with indented command/path sub-lines */}
      {activeTools.map(({ toolCall, startedAt: toolStart, subagent }) => {
        const fmt = formatToolActivity(toolCall.name, toolCall.arguments);
        const toolElapsed = Math.max(0, Math.floor((now - toolStart) / 1000));
        return (
          <div key={toolCall.id} className="live-tool-block">
            <div className="live-tool-head">
              <span className="live-tool-dot" aria-hidden="true" />
              <span className="live-tool-headline">{fmt.headline}</span>
              <span className="badge">{fmt.badgeLabel}</span>
              <span className="live-tool-timer">· {formatElapsed(toolElapsed)}</span>
            </div>
            {fmt.subline && (
              <div className="live-tool-subline">
                <span className="tree-branch" aria-hidden="true">
                  └
                </span>
                <code className={fmt.isShell ? 'subline-cmd' : 'subline-path'}>{fmt.subline}</code>
              </div>
            )}
            {subagent && <SubagentCard run={subagent} />}
          </div>
        );
      })}

      {/* Animated Claude-style status line: ✳ Crunching... (21s · ↓ 2.0k tokens · still thinking) */}
      <div className="live-activity-bar" role="status" aria-live="polite">
        <div className="live-activity-main">
          <span className="activity-glyph" aria-hidden="true">
            {glyph}
          </span>
          <span className="activity-verb">{loadingModel ? 'Loading model' : verb}...</span>
          <span className="activity-meta">
            ({formatElapsed(elapsedSec)}
            {outputTokens > 0 && (
              <>
                {' · '}
                <span className="activity-tokens">↓ {formatTokenCount(outputTokens)} tokens</span>
              </>
            )}
            {!loadingModel && phase === 'thinking' && (
              <>
                {' · '}
                <span className="activity-phase-thinking">still thinking</span>
              </>
            )}
            {phase === 'tool' && activeTools.length > 0 && (
              <>
                {' · '}
                <span className="activity-phase-tool">
                  running {activeTools[activeTools.length - 1].toolCall.name}
                </span>
              </>
            )}
            )
          </span>
        </div>
        <div className="live-activity-sub">
          <span className="tree-branch" aria-hidden="true">
            └
          </span>
          <span>
            {loadingModel
              ? loadingModel.reason === 'switching'
                ? `Switching local model: loading ${loadingModel.name} now…`
                : `Local model not loaded: loading ${loadingModel.name} now…`
              : sourceHint}
          </span>
        </div>
      </div>

      {/* Only a notice: long commands are normal, so nothing is ever stopped automatically */}
      {silentFor !== null && (
        <div className="silence-notice" role="status">
          <span>
            No output for {silentFor} min
            {activeTools.length > 0 ? ` (${activeTools[activeTools.length - 1].toolCall.name} is still running)` : ''}.
          </span>
          <button type="button" className="btn btn-secondary" onClick={onStop}>
            Stop
          </button>
          <button type="button" className="btn btn-secondary" onClick={() => setKeepWaitingAt(Date.now())}>
            Keep waiting
          </button>
        </div>
      )}
    </div>
  );
};
