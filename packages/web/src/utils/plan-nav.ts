/**
 * Which plan the Plans tab shows, and the two signals the rest of the app sends it:
 * "open this plan" (a plan badge) and "a plan changed" (the daemon's WebSocket event).
 */
import type { ProjectPlanChangedEvent } from '../../../core/src/plans/views';

export interface PlanTarget {
  workspaceId: string;
  slug: string;
  /** The phase to move to. */
  phaseId?: string;
}

type Listeners<T extends unknown[]> = Set<(...args: T) => void>;

let selected: PlanTarget | null = null;
const selectionListeners: Listeners<[]> = new Set();
const openListeners: Listeners<[]> = new Set();
const changeListeners: Listeners<[ProjectPlanChangedEvent]> = new Set();

function subscribe<T extends unknown[]>(listeners: Listeners<T>, listener: (...args: T) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export const getSelectedPlan = (): PlanTarget | null => selected;

/** Null shows the plan list. */
export function selectPlan(target: PlanTarget | null): void {
  selected = target;
  selectionListeners.forEach((listener) => listener());
}

export const onPlanSelected = (listener: () => void) => subscribe(selectionListeners, listener);

/** Selects the plan and asks the app to show the Plans tab. */
export function requestOpenPlan(target: PlanTarget): void {
  selectPlan(target);
  openListeners.forEach((listener) => listener());
}

export const onOpenPlanRequest = (listener: () => void) => subscribe(openListeners, listener);

export function notifyPlanChanged(event: ProjectPlanChangedEvent): void {
  changeListeners.forEach((listener) => listener(event));
}

export const onPlanChanged = (listener: (event: ProjectPlanChangedEvent) => void) => subscribe(changeListeners, listener);
