import React from 'react';
import { CalendarClock, FolderPlus, ListChecks, LogIn, MessageSquare } from 'lucide-react';
import type { JobChain } from '../types';
import { folderChains, type AgentState } from '../utils/start-screen';
import { ChainPill } from './JobChainUi';
import { PlanBadge } from './PlanBadge';
import '../styles/start-screen.css';

export interface StarterCard {
  title: string;
  desc: string;
  onClick: () => void;
}

export interface StartScreenFolder {
  id: string;
  name: string;
  agent: AgentState;
  chains: JobChain[];
  starters: StarterCard[];
  onSignIn: (provider: NonNullable<AgentState['signIn']>['provider']) => void;
  onChat: () => void;
  onPlanAndRun: () => void;
  onSchedule: () => void;
  onOpenChain: (chainId: string) => void;
}

interface StartScreenProps {
  /** The first-run card replaces everything while it is shown. */
  onboardingCard: React.ReactNode;
  /** Null when no folder is open. */
  folder: StartScreenFolder | null;
  onOpenFolder: () => void;
}

const ACTIONS = [
  { key: 'chat', title: 'Chat', desc: 'Ask a question or describe a change.', Icon: MessageSquare },
  { key: 'plan', title: 'Plan and run', desc: 'Get a plan as jobs, then run them as a chain.', Icon: ListChecks },
  { key: 'schedule', title: 'Schedule', desc: 'Start a prompt or a chain later, by itself.', Icon: CalendarClock },
] as const;

export const StartScreen: React.FC<StartScreenProps> = ({ onboardingCard, folder, onOpenFolder }) => {
  if (onboardingCard) return <div className="empty-state">{onboardingCard}</div>;
  if (!folder) {
    return (
      <div className="empty-state start-screen">
        <h2>What do you want done?</h2>
        <p>Open a folder on your machine to chat about it, plan and run jobs, or schedule them.</p>
        <button type="button" className="btn btn-primary" onClick={onOpenFolder}>
          <FolderPlus size={15} />
          Open a Local Repository
        </button>
      </div>
    );
  }

  const { agent } = folder;
  const run = { chat: folder.onChat, plan: folder.onPlanAndRun, schedule: folder.onSchedule };
  const groups = folderChains(folder.chains, folder.id);
  const lists = [
    ['Running', groups.running],
    ['Paused', groups.paused],
    ['Recently finished', groups.finished],
  ] as const;

  return (
    <div className="empty-state start-screen">
      <h2>What do you want done?</h2>
      <div className="start-screen-folder">in {folder.name}</div>
      {agent.notice && (
        <div className="start-screen-notice" role="status">
          <span>{agent.notice}</span>
          {agent.signIn && (
            <button type="button" className="btn btn-primary" onClick={() => folder.onSignIn(agent.signIn!.provider)}>
              <LogIn size={15} />
              {agent.signIn.label}
            </button>
          )}
        </div>
      )}
      <div className="start-screen-actions">
        {ACTIONS.map(({ key, title, desc, Icon }) => (
          <button key={key} type="button" id={`btn-start-${key}`} className="starter-card" onClick={run[key]}>
            <span className="starter-card-title">
              <Icon size={15} aria-hidden="true" />
              {title}
            </span>
            <span className="starter-card-desc">{desc}</span>
          </button>
        ))}
      </div>
      {agent.line && (
        <div className="start-screen-agent" title={agent.hint ?? undefined}>
          {agent.line}
        </div>
      )}
      {lists.map(
        ([label, chains]) =>
          chains.length > 0 && (
            <section key={label} className="start-screen-chains" aria-label={`${label} job chains`}>
              <h3>{label}</h3>
              <ul>
                {chains.map((chain) => (
                  <li key={chain.id}>
                    <button type="button" className="start-screen-chain-title" onClick={() => folder.onOpenChain(chain.id)}>
                      {chain.title}
                    </button>
                    <PlanBadge link={chain.planLink} workspaceId={chain.workspaceId} />
                    <ChainPill chain={chain} onClick={() => folder.onOpenChain(chain.id)} />
                  </li>
                ))}
              </ul>
            </section>
          )
      )}
      <div className="starter-grid">
        {folder.starters.map((item) => (
          <button key={item.title} type="button" className="starter-card" onClick={item.onClick}>
            <span className="starter-card-title">{item.title}</span>
            <span className="starter-card-desc">{item.desc}</span>
          </button>
        ))}
      </div>
    </div>
  );
};
