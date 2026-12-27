import React, { useEffect, useRef } from 'react';
import { Copy, Loader2, Info, X } from 'lucide-react';
import type { SlashCommandDef } from '../utils/slash-commands';
import { MENTION_KIND_LABEL, type MentionEntry } from '../utils/mentions';

export interface ComposerMenuItem {
  key: string;
  label: string;
  args?: string;
  help?: string;
  /** Small label at the end, e.g. the agent a command belongs to. */
  tag?: string;
}

/** Autocomplete list above the composer, shared by the `/` command menu and the `@` mention picker. */
export const ComposerMenu: React.FC<{
  items: ComposerMenuItem[];
  activeIndex: number;
  onPick: (index: number) => void;
  onHover: (index: number) => void;
  label: string;
  foot?: string;
}> = ({ items, activeIndex, onPick, onHover, label, foot }) => {
  const menuRef = useRef<HTMLDivElement>(null);
  // Long lists scroll: keep the entry picked with the arrow keys in view
  useEffect(() => {
    menuRef.current?.querySelector('.slash-menu-item.active')?.scrollIntoView({ block: 'nearest' });
  }, [activeIndex]);
  return (
  <div ref={menuRef} className="slash-menu" role="listbox" aria-label={label}>
    {items.map((item, i) => (
      <button
        key={item.key}
        type="button"
        role="option"
        aria-selected={i === activeIndex}
        className={`slash-menu-item${i === activeIndex ? ' active' : ''}`}
        // mousedown keeps the composer focused
        onMouseDown={(e) => {
          e.preventDefault();
          onPick(i);
        }}
        onMouseEnter={() => onHover(i)}
      >
        <span className="slash-menu-name">{item.label}</span>
        {item.args && <span className="slash-menu-args">{item.args}</span>}
        {item.help && <span className="slash-menu-help">{item.help}</span>}
        {item.tag && <span className="slash-menu-tag">{item.tag}</span>}
      </button>
    ))}
    {foot && <div className="slash-menu-foot">{foot}</div>}
  </div>
  );
};

/** `/command` menu while a command name is being typed. */
export const SlashMenu: React.FC<{
  items: SlashCommandDef[];
  activeIndex: number;
  onPick: (cmd: SlashCommandDef) => void;
  onHover: (index: number) => void;
}> = ({ items, activeIndex, onPick, onHover }) => (
  <ComposerMenu
    label="Commands"
    items={items.map((cmd) => ({ key: cmd.name, label: `/${cmd.name}`, args: cmd.args, help: cmd.help, tag: cmd.agent }))}
    activeIndex={activeIndex}
    onPick={(i) => onPick(items[i])}
    onHover={onHover}
    foot="Saved prompts live in .localcode/prompts (save with /save) · other /commands go to the agent as text"
  />
);

/** `@` picker: workspace files / folders, `@diff` and `@process` logs. */
export const MentionMenu: React.FC<{
  items: MentionEntry[];
  activeIndex: number;
  onPick: (entry: MentionEntry) => void;
  onHover: (index: number) => void;
  localModel: boolean;
}> = ({ items, activeIndex, onPick, onHover, localModel }) => (
  <ComposerMenu
    label="Mentions"
    items={items.map((e) => ({
      key: `${e.kind}:${e.value}`,
      label: `@${e.value}`,
      args: MENTION_KIND_LABEL[e.kind],
      help: e.detail,
    }))}
    activeIndex={activeIndex}
    onPick={(i) => onPick(items[i])}
    onHover={onHover}
    foot={
      localModel
        ? 'The content is added to your message for the local model'
        : 'Files are passed as paths (the agent reads them); @diff and @process are added inline'
    }
  />
);

export interface BtwCardState {
  id: string;
  sessionId: string;
  question: string;
  answer?: string;
  error?: string;
  via?: 'fork' | 'transcript';
}

/** `/btw` answer: closable and never stored as a chat message. */
export const BtwCard: React.FC<{ card: BtwCardState; onClose: () => void }> = ({ card, onClose }) => (
  <div className={`btw-card${card.error ? ' error' : ''}`}>
    <div className="btw-card-head">
      <Info size={13} />
      <span className="btw-card-question" title={card.question}>
        btw: {card.question}
      </span>
      {card.answer && (
        <button
          type="button"
          className="btn-icon btn-icon-sm"
          title="Copy answer"
          aria-label="Copy answer"
          onClick={() => void navigator.clipboard?.writeText(card.answer ?? '')}
        >
          <Copy size={12} />
        </button>
      )}
      <button type="button" className="btn-icon btn-icon-sm" title="Close (not saved in the chat)" aria-label="Close side question" onClick={onClose}>
        <X size={13} />
      </button>
    </div>
    <div className="btw-card-body">
      {card.error ? (
        card.error
      ) : card.answer ? (
        card.answer
      ) : (
        <span className="btw-card-pending">
          <Loader2 size={12} className="spin" /> Thinking about it…
        </span>
      )}
    </div>
    <div className="btw-card-foot">Side answer: not part of the chat</div>
  </div>
);
