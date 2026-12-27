import React, { useEffect, useRef, useState } from 'react';
import { Layers } from 'lucide-react';
import type { ContextUsage, TurnUsage } from '../types';
import {
  contextLevel,
  formatCompactTokensPill,
  formatCost,
  formatTokens,
  formatTurnUsage,
} from '../utils/turn-usage';

interface ChatContextMeterProps {
  contextUsage: ContextUsage | null;
  chatTotal: (TurnUsage & { turns: number }) | null;
  lastTurnUsage: TurnUsage | null;
}

/**
 * Compact pill in the composer footer showing this chat's context bar (green/yellow/red)
 * and/or token total. Clicking it opens a popover with the full context and token breakdown.
 */
export const ChatContextMeter: React.FC<ChatContextMeterProps> = ({
  contextUsage,
  chatTotal,
  lastTurnUsage,
}) => {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  if (!contextUsage && !chatTotal) return null;

  const ctxPct = contextUsage ? Math.max(0, Math.min(100, Math.round(contextUsage.ratio * 100))) : null;
  const pillLevel = ctxPct !== null ? contextLevel(ctxPct) : 'ok';
  const pillText = formatCompactTokensPill(contextUsage, chatTotal);
  const cachedPct =
    chatTotal && chatTotal.inputTokens > 0 && chatTotal.cachedInputTokens
      ? Math.round((chatTotal.cachedInputTokens / chatTotal.inputTokens) * 100)
      : null;

  const titleParts: string[] = [];
  if (contextUsage && ctxPct !== null) {
    titleParts.push(
      `Context: ${formatTokens(contextUsage.estimatedTokens)} / ${formatTokens(contextUsage.maxTokens)} (${ctxPct}%)`
    );
  }
  if (chatTotal) {
    titleParts.push(
      `Chat: ${formatTurnUsage(chatTotal)} (${chatTotal.turns} turn${chatTotal.turns === 1 ? '' : 's'})`
    );
  }

  return (
    <div className="usage-meter context-tokens-meter" ref={wrapRef}>
      <button
        type="button"
        id="btn-context-meter"
        className={`usage-pill context-pill ${pillLevel}`}
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        title={titleParts.join(' · ')}
      >
        {ctxPct !== null ? (
          <span className="pill-mini-bar" aria-hidden="true">
            <span
              className={`pill-mini-bar-fill ${pillLevel}`}
              style={{ width: `${Math.max(6, ctxPct)}%` }}
            />
          </span>
        ) : (
          <Layers size={12} />
        )}
        <span className="usage-pill-label">{pillText}</span>
      </button>

      {open && (
        <div className="usage-popover context-popover" role="dialog" aria-label="Context and tokens">
          <div className="usage-popover-head">
            <span>Context &amp; tokens</span>
          </div>

          {contextUsage && ctxPct !== null && (
            <div className="usage-section">
              <div className="usage-section-title">Context window</div>
              <div className="usage-row">
                <div className="usage-row-head">
                  <span>
                    {formatTokens(contextUsage.estimatedTokens)} / {formatTokens(contextUsage.maxTokens)} tokens
                  </span>
                  <span className={`usage-pct ${pillLevel}`}>{ctxPct}% used</span>
                </div>
                <div className="usage-bar">
                  <div
                    className={`usage-bar-fill ${pillLevel}`}
                    style={{ width: `${Math.min(100, Math.max(2, ctxPct))}%` }}
                  />
                </div>
                {contextUsage.compactedCount > 0 && (
                  <div className="usage-hint">Compacted {contextUsage.compactedCount}×</div>
                )}
                {ctxPct >= 85 && (
                  <div className="usage-hint">Near context limit — consider /compact or a new chat.</div>
                )}
              </div>
            </div>
          )}

          {chatTotal && (
            <div className="usage-section">
              <div className="usage-section-title">
                This chat ({chatTotal.turns} turn{chatTotal.turns === 1 ? '' : 's'})
              </div>
              <div className="context-detail-list">
                {chatTotal.inputTokens > 0 && (
                  <div className="context-detail-row">
                    <span>Input</span>
                    <span className="context-detail-val">
                      {chatTotal.estimated ? '≈ ' : ''}
                      {formatTokens(chatTotal.inputTokens)}
                    </span>
                  </div>
                )}
                {chatTotal.cachedInputTokens !== undefined && chatTotal.cachedInputTokens > 0 && (
                  <div className="context-detail-row">
                    <span>Cached input</span>
                    <span className="context-detail-val">
                      {formatTokens(chatTotal.cachedInputTokens)}
                      {cachedPct !== null ? ` (${cachedPct}%)` : ''}
                    </span>
                  </div>
                )}
                <div className="context-detail-row">
                  <span>Output</span>
                  <span className="context-detail-val">
                    {chatTotal.estimated ? '≈ ' : ''}
                    {formatTokens(chatTotal.outputTokens)}
                  </span>
                </div>
                {chatTotal.inputTokens > 0 && (
                  <div className="context-detail-row context-detail-total">
                    <span>Total</span>
                    <span className="context-detail-val">
                      {chatTotal.estimated ? '≈ ' : ''}
                      {formatTokens(chatTotal.inputTokens + chatTotal.outputTokens)}
                    </span>
                  </div>
                )}
                {chatTotal.costUsd !== undefined && (
                  <div className="context-detail-row">
                    <span>Cost</span>
                    <span className="context-detail-val">{formatCost(chatTotal.costUsd)}</span>
                  </div>
                )}
              </div>
              <div className="usage-hint">
                Totals include deleted or retried turns.
                {chatTotal.estimated ? ' Includes estimated counts.' : ''}
              </div>
            </div>
          )}

          {lastTurnUsage && chatTotal && chatTotal.turns > 1 && (
            <div className="usage-section">
              <div className="usage-section-title">Last turn</div>
              <div className="context-detail-mono">{formatTurnUsage(lastTurnUsage)}</div>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
