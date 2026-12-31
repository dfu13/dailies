export type Weekday = 0 | 1 | 2 | 3 | 4 | 5 | 6; // 0 = Sunday .. 6 = Saturday

export type RepeatRule =
  | { type: 'daily' }
  | { type: 'weekdays'; days: Weekday[] };

export type ViewKey = 'today' | 'activities' | 'history';

export type HistoryRangeKey = '7d' | '30d' | '90d' | 'all';

export type HistorySortKey = 'rate-asc' | 'rate-desc' | 'schedule' | 'name';

export interface Activity {
  id: string;
  name: string;
  repeat: RepeatRule;
  /** Optional 24-hour time string "HH:MM" (e.g. "07:30"), or null if anytime */
  time: string | null;
  /** Optional short cue or description */
  notes: string;
  /** YYYY-MM-DD local date when tracking started */
  startDate: string;
  /** Tie-breaker sort order for untimed or same-time activities */
  order: number;
  archived: boolean;
  archivedAt: string | null;
  createdAt: number;
  updatedAt: number;
}

/**
 * Completions keyed by local date "YYYY-MM-DD" -> { [activityId]: completedAtEpochMs }
 */
export type CompletionsByDate = Record<string, Record<string, number>>;

export interface DailiesState {
  version: 1;
  activities: Activity[];
  completions: CompletionsByDate;
  updatedAt: number;
}

export interface GoogleConfig {
  clientId: string;
  authWorkerUrl: string;
  fromEnv: boolean;
}

export interface StoredAuthSession {
  accessToken: string;
  expiresAt: number;
  session: string; // encrypted refresh token from optional Cloudflare Worker
}

export interface GoogleUserProfile {
  name: string;
  email: string;
  photoUrl?: string;
}

export interface ConnectedDriveFile {
  id: string;
  name: string;
  modifiedTime: string;
}

export type SyncStatus =
  | 'local'
  | 'connecting'
  | 'synced'
  | 'saving'
  | 'conflict'
  | 'error'
  | 'expired';

export type DayCellStatus = 'completed' | 'missed' | 'unscheduled' | 'before-start' | 'after-archive';

export interface ActivityDayCell {
  date: string;
  weekday: Weekday;
  status: DayCellStatus;
  completedAt: number | null;
}

export interface ActivityHistoryStats {
  activity: Activity;
  rangeStart: string;
  rangeEnd: string;
  effectiveStart: string;
  effectiveEnd: string;
  scheduledDays: number;
  completedScheduledDays: number;
  totalCompletionsInRange: number;
  /** 0..100 or null if 0 scheduled days in range */
  completionRate: number | null;
  currentStreak: number;
  bestStreak: number;
  recentCells: ActivityDayCell[];
}

export interface OverallHistorySummary {
  rangeStart: string;
  rangeEnd: string;
  totalScheduled: number;
  totalCompleted: number;
  overallRate: number | null;
  perfectDays: number;
  activeDaysInRange: number;
  perActivity: ActivityHistoryStats[];
}
