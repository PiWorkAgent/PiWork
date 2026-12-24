import { create } from 'zustand';
import type { ObservabilityEventType, ObservabilityTraceQuery } from '@pi/types';

type TraceStatusFilter = '' | NonNullable<ObservabilityTraceQuery['status']>;
type TraceSort = NonNullable<ObservabilityTraceQuery['sort']>;

export interface HistoryFilterState {
  scope: 'all' | 'session';
  search: string;
  status: TraceStatusFilter;
  sort: TraceSort;
  fromDate: string;
  toDate: string;
  offset: number;
}

export interface ModelFilterState {
  scope: 'all' | 'session';
  search: string;
}

export interface ToolFilterState {
  search: string;
}

export interface EventFilterState {
  eventType: ObservabilityEventType | '';
  traceId: string;
  search: string;
}

interface DevtoolsFilterStore {
  history: HistoryFilterState;
  model: ModelFilterState;
  tools: ToolFilterState;
  events: EventFilterState;
  patchHistory(patch: Partial<HistoryFilterState>): void;
  patchModel(patch: Partial<ModelFilterState>): void;
  patchTools(patch: Partial<ToolFilterState>): void;
  patchEvents(patch: Partial<EventFilterState>): void;
}

/**
 * Developer Tools filter state, kept for the lifetime of the panel so jumping
 * to Trajectory and coming back preserves the user's scope/search/filters
 * instead of resetting the index tabs. (In-memory only: a fresh app launch
 * starts clean.)
 */
export const useDevtoolsFilterStore = create<DevtoolsFilterStore>((set) => ({
  history: {
    scope: 'all',
    search: '',
    status: '',
    sort: 'newest',
    fromDate: '',
    toDate: '',
    offset: 0,
  },
  model: { scope: 'all', search: '' },
  tools: { search: '' },
  events: { eventType: '', traceId: '', search: '' },
  patchHistory: (patch) => set((state) => ({ history: { ...state.history, ...patch } })),
  patchModel: (patch) => set((state) => ({ model: { ...state.model, ...patch } })),
  patchTools: (patch) => set((state) => ({ tools: { ...state.tools, ...patch } })),
  patchEvents: (patch) => set((state) => ({ events: { ...state.events, ...patch } })),
}));
