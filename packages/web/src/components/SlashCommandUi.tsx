import React, { useEffect, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, Copy, Loader2, Info, X } from 'lucide-react';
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

/**
 * Keeps the collapsed set for a session's `/btw` cards in sync as cards are added or closed:
 * - New cards open expanded and auto-collapse older cards so the stack stays compact.
 * - Manually collapsed/expanded cards keep their state until another card is added.
 * - Closing down to a single remaining card expands it so it isn't left hidden behind a header.
 */
export function syncBtwCollapsed(
  prevCollapsed: ReadonlySet<string>,
  prevIds: readonly string[],
  nextIds: readonly string[]
): Set<string> {
  if (nextIds.length === 0) return new Set();
  if (nextIds.length === 1) {
    if (prevIds.length > 1) return new Set();
    return prevCollapsed.has(nextIds[0]) ? new Set([nextIds[0]]) : new Set();
  }
  const prevSet = new Set(prevIds);
  const added = nextIds.filter((id) => !prevSet.has(id));
  if (prevIds.length === 0) {
    // Initial render with multiple cards: keep only the newest expanded.
    return new Set(nextIds.slice(0, -1));
  }
  if (added.length > 0) {
    // Keep only the newest added card expanded (covers both appending a card and switching back to a chat with several).
    const newest = added[added.length - 1];
    return new Set(nextIds.filter((id) => id !== newest));
  }
  const nextSet = new Set(nextIds);
  const kept = new Set<string>();
  for (const id of prevCollapsed) {
    if (nextSet.has(id)) kept.add(id);
  }
  return kept;
}

/** `/btw` answer: closable and never stored as a chat message. */
export const BtwCard: React.FC<{
  card: BtwCardState;
  collapsed?: boolean;
  onToggle?: () => void;
  onClose: () => void;
}> = ({ card, collapsed = false, onToggle, onClose }) => {
  const pending = !card.answer && !card.error;
  const icon = pending && collapsed ? <Loader2 size={13} className="spin" /> : <Info size={13} />;
  return (
    <div className={`btw-card${card.error ? ' error' : ''}${collapsed ? ' collapsed' : ''}`}>
      <div className="btw-card-head">
        {onToggle ? (
          <button
            type="button"
            className="btw-card-toggle"
            aria-expanded={!collapsed}
            title={collapsed ? `Expand: ${card.question}` : `Collapse: ${card.question}`}
            onClick={onToggle}
          >
            {collapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
            {icon}
            <span className="btw-card-question">btw: {card.question}</span>
          </button>
        ) : (
          <>
            {icon}
            <span className="btw-card-question" title={card.question}>
              btw: {card.question}
            </span>
          </>
        )}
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
        <button
          type="button"
          className="btn-icon btn-icon-sm"
          title="Close (not saved in the chat)"
          aria-label="Close side question"
          onClick={onClose}
        >
          <X size={13} />
        </button>
      </div>
      {!collapsed && (
        <>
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
        </>
      )}
    </div>
  );
};

/** Height-capped scrollable stack of `/btw` cards placed above the composer so the input box stays visible. */
export const BtwStack: React.FC<{
  cards: BtwCardState[];
  onClose: (id: string) => void;
  onCloseAll: () => void;
}> = ({ cards, onClose, onCloseAll }) => {
  const cardIds = cards.map((c) => c.id);
  const cardIdsKey = cardIds.join('\0');
  const prevScrollIdsRef = useRef<string[]>(cardIds);
  const listRef = useRef<HTMLDivElement>(null);
  const [collapseState, setCollapseState] = useState<{ ids: string[]; collapsed: Set<string> }>(() => ({
    ids: cardIds,
    collapsed: syncBtwCollapsed(new Set(), [], cardIds),
  }));

  let collapsedIds = collapseState.collapsed;
  if (collapseState.ids.join('\0') !== cardIdsKey) {
    collapsedIds = syncBtwCollapsed(collapseState.collapsed, collapseState.ids, cardIds);
    setCollapseState({ ids: cardIds, collapsed: collapsedIds });
  }

  const lastCard = cards[cards.length - 1];
  const lastSettledKey = lastCard ? `${lastCard.id}:${lastCard.answer ? 'a' : lastCard.error ? 'e' : 'p'}` : '';

  useEffect(() => {
    const prevSet = new Set(prevScrollIdsRef.current);
    const hasNewCard = cardIds.some((id) => !prevSet.has(id));
    prevScrollIdsRef.current = cardIds;
    if ((hasNewCard || (lastCard && !collapsedIds.has(lastCard.id))) && listRef.current) {
      listRef.current.scrollTop = listRef.current.scrollHeight;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cardIdsKey, lastSettledKey]);

  if (cards.length === 0) return null;

  const toggle = (id: string) => {
    setCollapseState((prev) => {
      const next = new Set(prev.collapsed);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return { ids: prev.ids, collapsed: next };
    });
  };

  return (
    <div className="btw-stack" aria-label="Side answers">
      {cards.length > 1 && (
        <div className="btw-stack-bar">
          <span>{cards.length} side answers</span>
          <button type="button" className="btw-stack-close-all" onClick={onCloseAll}>
            Close all
          </button>
        </div>
      )}
      <div ref={listRef} className="btw-stack-list">
        {cards.map((card) => (
          <BtwCard
            key={card.id}
            card={card}
            collapsed={collapsedIds.has(card.id)}
            onToggle={() => toggle(card.id)}
            onClose={() => onClose(card.id)}
          />
        ))}
      </div>
    </div>
  );
};
