import React, { useEffect, useRef } from 'react';
import { Activity, CalendarClock, LayoutDashboard, Map as PlansIcon, X } from 'lucide-react';
import { ACTIVITY_TABS, moveIndex, type ActivityTab } from '../utils/sidebar-menu';
import { ActivityBoard, type ActivityBoardProps } from './ActivityBoard';
import { DashboardPanel } from './DashboardPanel';
import { PlansPanel } from './PlansPanel';
import { SchedulesPanel, type SchedulesPanelProps } from './SchedulesPanel';
import { useActivityData } from './useActivityData';
import type { Workspace, Session } from '../types';

const TABS: Record<ActivityTab, { label: string; icon: React.ReactNode }> = {
  activity: { label: 'Activity', icon: <Activity size={14} /> },
  dashboard: { label: 'Dashboard', icon: <LayoutDashboard size={14} /> },
  schedules: { label: 'Schedules', icon: <CalendarClock size={14} /> },
  plans: { label: 'Plans', icon: <PlansIcon size={14} /> },
};

interface ActivityModalProps extends ActivityBoardProps {
  /** Bumped by the app on every `session_status` event, so the data refetches. */
  refreshKey: number;
  workspaces: Workspace[];
  schedules: Omit<SchedulesPanelProps, 'defaultWorkspaceId'>;
  defaultWorkspaceId?: string;
  tab: ActivityTab;
  onTabChange: (tab: ActivityTab) => void;
  onOpenChain: (chainId: string) => void;
  onPlanChatStarted: (session: Session) => void;
  onReviewJobs: (jobList: { sessionId: string; messageId: string }) => Promise<void>;
}

/** One window with the Activity, Dashboard, Schedules and Plans tabs; switching tabs keeps it open. */
export const ActivityModal: React.FC<ActivityModalProps> = ({
  tab,
  onTabChange,
  refreshKey,
  workspaces,
  schedules,
  defaultWorkspaceId,
  onOpenChain,
  onPlanChatStarted,
  onReviewJobs,
  ...board
}) => {
  const { onClose } = board;
  // Shared by both tabs, so switching tabs doesn't refetch
  const data = useActivityData(refreshKey, board.jobChains);
  const tabsRef = useRef<HTMLDivElement | null>(null);
  const tabButtons = () => Array.from(tabsRef.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]') ?? []);

  useEffect(() => {
    tabButtons()[ACTIVITY_TABS.indexOf(tab)]?.focus();
    // Only when the window opens
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal-card wide activity-card"
        role="dialog"
        aria-modal="true"
        aria-label="Activity, Dashboard, Schedules and Plans"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <div
            className="modal-tabs"
            role="tablist"
            ref={tabsRef}
            onKeyDown={(e) => {
              const next = moveIndex(e.key, ACTIVITY_TABS.indexOf(tab), ACTIVITY_TABS.length, 'horizontal');
              if (next === null) return;
              e.preventDefault();
              onTabChange(ACTIVITY_TABS[next]!);
              tabButtons()[next]?.focus();
            }}
          >
            {ACTIVITY_TABS.map((id) => (
              <button
                key={id}
                type="button"
                role="tab"
                id={`tab-${id}`}
                className={`modal-tab${tab === id ? ' active' : ''}`}
                aria-selected={tab === id}
                aria-controls="activity-tabpanel"
                tabIndex={tab === id ? 0 : -1}
                onClick={() => onTabChange(id)}
              >
                {TABS[id].icon}
                {TABS[id].label}
              </button>
            ))}
          </div>
          <button type="button" className="btn-icon" onClick={onClose} title="Close" aria-label="Close">
            <X size={15} />
          </button>
        </div>

        <div className="modal-content scroll activity-tabpanel" id="activity-tabpanel" role="tabpanel" aria-labelledby={`tab-${tab}`}>
          {tab === 'activity' ? (
            <ActivityBoard {...board} data={data} onOpenPlan={() => onTabChange('plans')} />
          ) : tab === 'dashboard' ? (
            <DashboardPanel {...board} workspaces={workspaces} data={data} />
          ) : tab === 'schedules' ? (
            <SchedulesPanel {...schedules} defaultWorkspaceId={defaultWorkspaceId} />
          ) : (
            <PlansPanel
              workspaces={workspaces}
              jobChains={board.jobChains}
              sessionIds={board.sessionIds}
              refreshKey={refreshKey}
              source={schedules.source}
              localModels={schedules.localModels}
              onChatStarted={(session) => {
                onPlanChatStarted(session);
                onClose();
              }}
              onReviewJobs={async (jobList) => {
                await onReviewJobs(jobList);
                onClose();
              }}
              onOpenChat={(id) => {
                board.onOpenChat(id);
                onClose();
              }}
              onOpenChain={(id) => {
                onOpenChain(id);
                onClose();
              }}
            />
          )}
        </div>
      </div>
    </div>
  );
};
