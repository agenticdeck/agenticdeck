import React, { createContext, useContext, useMemo, useRef, useState } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import { ChatImage } from './ChatImage';
import { ChatLink } from './ChatLink';
import { chatMarkdownUrlTransform } from '../utils/chat-link';
import remarkGfm from 'remark-gfm';
import {
  Brain,
  Check,
  ChevronDown,
  Copy,
  Pencil,
  RefreshCw,
  Trash2,
  ChevronRight,
  FileCode2,
  FileText,
  MessageSquarePlus,
  Plug,
  FileDiff, FileSearch,
  ListOrdered,
  RotateCcw,
  Terminal,
  Wrench,
  X,
} from 'lucide-react';
import type { CheckpointInfo, MessageImage, StoredMessage, ToolCall, TurnUsage } from '../types';
import { formatTurnUsage } from '../utils/turn-usage';
import { formatFileSize } from '../utils/attachments';
import { formatToolActivity } from '../utils/tool-format';
import { confirmDialog } from '../utils/app-dialog';
import { DiffViewer } from './DiffViewer';
import { SubagentCard } from './SubagentCard';
import { parseJobBlocks, type ParsedJob } from '../utils/job-blocks';

interface ChatMessageProps {
  message: StoredMessage;
  toolCall?: ToolCall;
  checkpoint?: CheckpointInfo;
  onRestoreCheckpoint?: (checkpoint: CheckpointInfo) => void;
  onReviewCheckpoint?: (checkpoint: CheckpointInfo) => void;
  /** Starts a code review of the turn's changes. */
  onCodeReview?: (checkpoint: CheckpointInfo) => void;
  /** Show copy/edit|retry/delete under this message */
  showActions?: boolean;
  actionsDisabled?: boolean;
  /** Text copied by the copy button (defaults to message.content) */
  copyText?: string;
  onDelete?: (message: StoredMessage) => void;
  /** Edit (user, with new prompt) or retry (assistant) */
  onRerun?: (message: StoredMessage, editedPrompt?: string) => void;
  /** Tokens / cost of this reply's turn (only on the turn's last reply). */
  turnUsage?: TurnUsage;
  /** "Run as chain" under a reply with two or more numbered job blocks (parsed from `copyText`). */
  onRunAsChain?: (jobs: ParsedJob[]) => void;
  /** A plan's job-list chat: one job is enough, and the button says "Review jobs". */
  planJobList?: boolean;
  /** Extra buttons after the reply's actions (Save as plan). */
  extraActions?: React.ReactNode;
}

async function writeClipboard(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    // Clipboard API is missing or denied (e.g. the phone remote over plain http)
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
  }
}

/**
 * Lets code blocks start a new chat with their text in the composer.
 * Provided by the chat view; without it the button is hidden.
 */
export const CodeBlockActionsContext = createContext<{
  onNewChatWithText?: (text: string) => void;
}>({});

/** Code block in a reply, with buttons that copy it or open a new chat with it */
const CodeBlock: React.FC<{ children?: React.ReactNode }> = ({ children }) => {
  const preRef = useRef<HTMLPreElement>(null);
  const [copied, setCopied] = useState(false);
  const { onNewChatWithText } = useContext(CodeBlockActionsContext);
  // Markdown always adds one line break at the end of the block
  const blockText = () => (preRef.current?.textContent ?? '').replace(/\n$/, '');
  const copy = async () => {
    await writeClipboard(blockText());
    setCopied(true);
    setTimeout(() => setCopied(false), 1400);
  };
  return (
    <div className={`code-block${onNewChatWithText ? ' has-new-chat' : ''}`}>
      <pre ref={preRef}>{children}</pre>
      <div className="code-actions">
        {onNewChatWithText && (
          <button
            type="button"
            className="code-copy"
            onClick={() => onNewChatWithText(blockText())}
            title="New chat with this block (same agent and model)"
            aria-label="New chat with this block"
          >
            <MessageSquarePlus size={14} />
          </button>
        )}
        <button
          type="button"
          className="code-copy"
          onClick={() => void copy()}
          title={copied ? 'Copied' : 'Copy block'}
          aria-label={copied ? 'Copied' : 'Copy block'}
        >
          {copied ? <Check size={14} /> : <Copy size={14} />}
        </button>
      </div>
    </div>
  );
};

// Kept outside the component so blocks aren't remounted while a reply streams in
const markdownComponents: Components = {
  pre: ({ children }) => <CodeBlock>{children}</CodeBlock>,
  img: ({ src, alt }) => <ChatImage src={src} alt={alt} />,
  a: ({ href, title, children }) => (
    <ChatLink href={href} title={title}>
      {children}
    </ChatLink>
  ),
};

const MessageActions: React.FC<{
  message: StoredMessage;
  copyText: string;
  disabled?: boolean;
  onEdit?: () => void;
  onRetry?: () => void;
  onDelete?: () => void;
  onRunAsChain?: () => void;
  jobCount?: number;
  planJobList?: boolean;
  extraActions?: React.ReactNode;
}> = ({ message, copyText, disabled, onEdit, onRetry, onDelete, onRunAsChain, jobCount, planJobList, extraActions }) => {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    await writeClipboard(copyText);
    setCopied(true);
    setTimeout(() => setCopied(false), 1400);
  };
  return (
    <div className={`msg-actions ${message.role === 'user' ? 'user' : 'assistant'}`}>
      <button type="button" className="msg-action" onClick={() => void copy()} title="Copy" aria-label="Copy message">
        {copied ? <Check size={14} /> : <Copy size={14} />}
      </button>
      {onEdit && (
        <button
          type="button"
          className="msg-action"
          onClick={onEdit}
          disabled={disabled}
          title="Edit"
          aria-label="Edit message"
        >
          <Pencil size={14} />
        </button>
      )}
      {onRetry && (
        <button
          type="button"
          className="msg-action"
          onClick={onRetry}
          disabled={disabled}
          title="Retry"
          aria-label="Retry message"
        >
          <RefreshCw size={14} />
        </button>
      )}
      {onDelete && (
        <button
          type="button"
          className="msg-action"
          onClick={onDelete}
          disabled={disabled}
          title="Delete"
          aria-label="Delete message"
        >
          <Trash2 size={14} />
        </button>
      )}
      {onRunAsChain && (
        <button
          type="button"
          className="msg-action msg-action-chain"
          onClick={onRunAsChain}
          title={
            planJobList
              ? 'Review the jobs in Run as chain; the chain is linked to the plan phase'
              : `Run these ${jobCount ?? ''} jobs one after another, each in a new chat`
          }
        >
          <ListOrdered size={14} />
          <span>{planJobList ? 'Review jobs' : 'Run as chain'}</span>
        </button>
      )}
      {extraActions}
    </div>
  );
};

export const ChatMessage: React.FC<ChatMessageProps> = ({
  message,
  toolCall,
  checkpoint,
  onRestoreCheckpoint,
  onReviewCheckpoint,
  onCodeReview,
  showActions,
  actionsDisabled,
  copyText,
  onDelete,
  onRerun,
  turnUsage,
  onRunAsChain,
  planJobList,
  extraActions,
}) => {
  const hasImages = Boolean(message.images && message.images.length > 0);
  const [thinkingOpen, setThinkingOpen] = useState(false);
  const [toolOpen, setToolOpen] = useState(Boolean(message.diff || message.isError || hasImages));
  const [zoomedImage, setZoomedImage] = useState<MessageImage | null>(null);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const chainText = message.role === 'assistant' && showActions && onRunAsChain ? (copyText ?? message.content) : '';
  const chainJobs = useMemo(() => (chainText ? parseJobBlocks(chainText) : []), [chainText]);

  if (message.role === 'user') {
    const fileAttachments = (message.attachments ?? []).filter((a) => a.kind === 'file');

    return (
      <div className={`msg-user-wrap${editing ? ' editing' : ''}`}>
        <div className="msg-user">
          {hasImages && (
            <div className="user-image-grid">
              {message.images!.map((img, idx) => (
                <button
                  key={idx}
                  type="button"
                  className="user-image-thumb"
                  onClick={() => setZoomedImage(img)}
                  title="Click to inspect full size"
                >
                  <img
                    src={`data:${img.mimeType};base64,${img.data}`}
                    alt={`Attached image ${idx + 1}`}
                  />
                </button>
              ))}
            </div>
          )}

          {fileAttachments.length > 0 && (
            <div className="user-file-chips">
              {fileAttachments.map((att) => (
                <span key={att.id} className="user-file-chip" title={att.savedPath || att.name}>
                  <FileText size={12} />
                  <span>{att.name}</span>
                  <span className="user-file-size">{formatFileSize(att.size)}</span>
                </span>
              ))}
            </div>
          )}

          {editing ? (
            <div className="user-msg-edit">
              <textarea
                value={draft}
                autoFocus
                rows={Math.min(14, Math.max(3, draft.split('\n').length + 1))}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') setEditing(false);
                  if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault();
                    if (draft.trim() || message.attachments?.length) {
                      setEditing(false);
                      onRerun?.(message, draft);
                    }
                  }
                }}
              />
              <div className="user-msg-edit-buttons">
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => setEditing(false)}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={actionsDisabled || (!draft.trim() && !message.attachments?.length)}
                  onClick={() => {
                    setEditing(false);
                    onRerun?.(message, draft);
                  }}
                >
                  Save &amp; send
                </button>
              </div>
            </div>
          ) : (
            message.content && <div className="user-msg-text">{message.content}</div>
          )}

          {zoomedImage && (
            <div className="modal-backdrop" onClick={() => setZoomedImage(null)}>
              <div className="image-lightbox" onClick={(e) => e.stopPropagation()}>
                <button
                  type="button"
                  className="btn-icon image-lightbox-close"
                  onClick={() => setZoomedImage(null)}
                  title="Close preview"
                  aria-label="Close preview"
                >
                  <X size={16} />
                </button>
                <img
                  src={`data:${zoomedImage.mimeType};base64,${zoomedImage.data}`}
                  alt="Expanded attachment"
                />
              </div>
            </div>
          )}
        </div>
        {showActions && !editing && (
          <MessageActions
            message={message}
            copyText={copyText ?? message.content}
            disabled={actionsDisabled}
            onEdit={
              onRerun
                ? () => {
                    setDraft(message.content);
                    setEditing(true);
                  }
                : undefined
            }
            onRetry={
              onRerun
                ? async () => {
                    // Confirmed first: a stray click would replace everything from here on.
                    const ok = await confirmDialog(
                      'Are you sure? This message is sent again and everything after it is replaced.',
                      { confirmLabel: 'Send again' }
                    );
                    if (ok) onRerun(message);
                  }
                : undefined
            }
            onDelete={onDelete ? () => onDelete(message) : undefined}
          />
        )}
      </div>
    );
  }

  if (message.role === 'tool' && message.subagent) {
    return <SubagentCard run={message.subagent} summary={message.content} />;
  }

  if (message.role === 'tool') {
    const effectiveToolCall = toolCall ?? message.toolCalls?.[0];
    const fmt = formatToolActivity(
      effectiveToolCall?.name ?? message.toolName,
      effectiveToolCall?.arguments,
      message.filePath,
    );
    const isFile =
      Boolean(message.filePath) || (!fmt.isShell && !fmt.isMcp && Boolean(fmt.subline));

    return (
      <div className={`tool-card${message.isError ? ' error' : ''}`}>
        <button type="button" className="tool-header" onClick={() => setToolOpen((v) => !v)}>
          <span className="tool-header-left">
            {toolOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
            {fmt.isMcp ? (
              <Plug size={14} />
            ) : fmt.isShell ? (
              <Terminal size={14} />
            ) : isFile ? (
              <FileCode2 size={14} />
            ) : (
              <Wrench size={14} />
            )}
            <span className="tool-headline">{fmt.headline}</span>
            {fmt.headline !== fmt.badgeLabel && <span className="badge">{fmt.badgeLabel}</span>}
          </span>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
            {hasImages && (
              <span className="badge sky">
                {message.images!.length} {message.images!.length === 1 ? 'image' : 'images'}
              </span>
            )}
            <span className={`badge ${message.isError ? 'coral' : 'emerald'}`}>
              {message.isError ? 'error' : 'ok'}
            </span>
          </span>
        </button>

        {fmt.subline && (
          <div className="tool-subline-strip" onClick={() => setToolOpen((v) => !v)}>
            <span className="tree-branch" aria-hidden="true">
              └
            </span>
            <code className={fmt.isShell ? 'subline-cmd' : 'subline-path'}>{fmt.subline}</code>
          </div>
        )}

        {toolOpen && (
          <div className="tool-body">
            {hasImages && (
              <div className="tool-image-grid">
                {message.images!.map((img, idx) => (
                  <button
                    key={idx}
                    type="button"
                    className="tool-image-thumb"
                    onClick={() => setZoomedImage(img)}
                    title="Click to inspect full size"
                  >
                    <img
                      src={`data:${img.mimeType};base64,${img.data}`}
                      alt={`${message.toolName ?? 'tool'} output ${idx + 1}`}
                    />
                  </button>
                ))}
              </div>
            )}
            {message.diff ? (
              <DiffViewer diff={message.diff} />
            ) : message.content ? (
              <pre className="tool-output">{message.content}</pre>
            ) : null}
          </div>
        )}

        {zoomedImage && (
          <div className="modal-backdrop" onClick={() => setZoomedImage(null)}>
            <div className="image-lightbox" onClick={(e) => e.stopPropagation()}>
              <button
                type="button"
                className="btn-icon image-lightbox-close"
                onClick={() => setZoomedImage(null)}
                title="Close preview"
                aria-label="Close preview"
              >
                <X size={16} />
              </button>
              <img
                src={`data:${zoomedImage.mimeType};base64,${zoomedImage.data}`}
                alt="Expanded tool output"
              />
            </div>
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="msg-assistant">
      {message.thinking && (
        <div className="thinking-box">
          <button
            type="button"
            className="thinking-toggle"
            onClick={() => setThinkingOpen((v) => !v)}
          >
            {thinkingOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
            <Brain size={14} />
            <span>Reasoning trace ({message.thinking.length} chars)</span>
          </button>
          {thinkingOpen && <div className="thinking-body">{message.thinking}</div>}
        </div>
      )}

      {message.content && (
        <div className="markdown-body">
          <ReactMarkdown
            remarkPlugins={[remarkGfm]}
            urlTransform={chatMarkdownUrlTransform}
            components={markdownComponents}
          >
            {message.content}
          </ReactMarkdown>
        </div>
      )}

      {checkpoint && onRestoreCheckpoint && (
        <div className="checkpoint-strip">
          <span>Git checkpoint saved: {checkpoint.summary}</span>
          <div className="checkpoint-strip-actions">
            {onReviewCheckpoint && (
              <button
                type="button"
                className="btn btn-secondary"
                style={{ padding: '4px 9px', fontSize: 11.5 }}
                title="List this turn's changes with Accept / Reject for each part"
                onClick={() => onReviewCheckpoint(checkpoint)}
              >
                <FileDiff size={12} />
                Review changes
              </button>
            )}
            {onCodeReview && (
              <button
                type="button"
                className="btn btn-secondary"
                style={{ padding: '4px 9px', fontSize: 11.5 }}
                title="Have an agent review this turn's changes (read-only)"
                onClick={() => onCodeReview(checkpoint)}
              >
                <FileSearch size={12} />
                Code review
              </button>
            )}
            <button
              type="button"
              className="btn btn-secondary"
              style={{ padding: '4px 9px', fontSize: 11.5 }}
              onClick={() => onRestoreCheckpoint(checkpoint)}
            >
              <RotateCcw size={12} />
              Undo turn
            </button>
          </div>
        </div>
      )}

      {turnUsage && (
        <div
          className="turn-usage"
          title={
            turnUsage.estimated
              ? "Tokens this turn used (≈: estimated, the server didn't report them)"
              : turnUsage.costUsd !== undefined
                ? 'Tokens and cost this turn used, as reported by the agent'
                : 'Tokens this turn used'
          }
        >
          {formatTurnUsage(turnUsage)}
        </div>
      )}

      {showActions && (
        <MessageActions
          message={message}
          copyText={copyText ?? message.content}
          disabled={actionsDisabled}
          onRetry={onRerun ? () => onRerun(message) : undefined}
          onDelete={onDelete ? () => onDelete(message) : undefined}
          onRunAsChain={
            onRunAsChain && chainJobs.length >= (planJobList ? 1 : 2) ? () => onRunAsChain(chainJobs) : undefined
          }
          jobCount={chainJobs.length}
          planJobList={planJobList}
          extraActions={extraActions}
        />
      )}
    </div>
  );
};
