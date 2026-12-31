import type {
  Activity,
  ActivityDayCell,
  ActivityHistoryStats,
  CompletionsByDate,
  DailiesState,
  DayCellStatus,
  HistoryRangeKey,
  HistorySortKey,
  OverallHistorySummary,
  RepeatRule,
  Weekday,
} from './types';

export const WEEKDAYS: ReadonlyArray<{
  day: Weekday;
  short: string;
  letter: string;
  full: string;
}> = [
  { day: 0, short: 'Sun', letter: 'S', full: 'Sunday' },
  { day: 1, short: 'Mon', letter: 'M', full: 'Monday' },
  { day: 2, short: 'Tue', letter: 'T', full: 'Tuesday' },
  { day: 3, short: 'Wed', letter: 'W', full: 'Wednesday' },
  { day: 4, short: 'Thu', letter: 'T', full: 'Thursday' },
  { day: 5, short: 'Fri', letter: 'F', full: 'Friday' },
  { day: 6, short: 'Sat', letter: 'S', full: 'Saturday' },
];

export const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
export const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
export const DEFAULT_ACTIVITY_TIME = '09:00';

export function createEmptyState(): DailiesState {
  return {
    version: 1,
    activities: [],
    completions: {},
    updatedAt: Date.now(),
  };
}

export function generateId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `act_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 9)}`;
}

/** Format a local Date object as "YYYY-MM-DD" without UTC timezone drift. */
export function formatLocalDate(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function getTodayDateKey(now: Date = new Date()): string {
  return formatLocalDate(now);
}

/** Parse "YYYY-MM-DD" into a local midnight Date (safe across DST transitions). */
export function parseLocalDate(dateKey: string): Date {
  const [y, m, d] = dateKey.split('-').map(Number);
  return new Date(y, (m || 1) - 1, d || 1, 12, 0, 0, 0);
}

export function addDays(dateKey: string, deltaDays: number): string {
  const dt = parseLocalDate(dateKey);
  dt.setDate(dt.getDate() + deltaDays);
  return formatLocalDate(dt);
}

export function getWeekday(dateKey: string): Weekday {
  return parseLocalDate(dateKey).getDay() as Weekday;
}

export function diffDays(startDateKey: string, endDateKey: string): number {
  const start = parseLocalDate(startDateKey);
  const end = parseLocalDate(endDateKey);
  const msPerDay = 24 * 60 * 60 * 1000;
  return Math.round((end.getTime() - start.getTime()) / msPerDay);
}

export function enumerateDates(startDateKey: string, endDateKey: string): string[] {
  if (startDateKey > endDateKey) return [];
  const dates: string[] = [];
  let cursor = startDateKey;
  let guard = 0;
  while (cursor <= endDateKey && guard < 4000) {
    dates.push(cursor);
    cursor = addDays(cursor, 1);
    guard += 1;
  }
  return dates;
}

export function formatReadableDate(dateKey: string, todayKey: string = getTodayDateKey()): {
  heading: string;
  sublabel: string;
  relative: string | null;
} {
  const dt = parseLocalDate(dateKey);
  const weekday = dt.toLocaleDateString('en-US', { weekday: 'long' });
  const monthDay = dt.toLocaleDateString('en-US', { month: 'long', day: 'numeric' });
  const year = dt.getFullYear();
  const delta = diffDays(todayKey, dateKey);

  let relative: string | null = null;
  if (delta === 0) relative = 'Today';
  else if (delta === -1) relative = 'Yesterday';
  else if (delta === 1) relative = 'Tomorrow';

  return {
    heading: `${weekday}, ${monthDay}`,
    sublabel: `${year}`,
    relative,
  };
}

export function formatShortDate(dateKey: string): string {
  const dt = parseLocalDate(dateKey);
  return dt.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
}

/** Format "HH:MM" (24h) into user-friendly 12-hour format like "7:30 AM" or "6:00 PM". */
export function formatTime12h(time: string | null): string {
  if (!time || !TIME_RE.test(time)) return '';
  const [hStr, mStr] = time.split(':');
  const h = Number(hStr);
  const period = h >= 12 ? 'PM' : 'AM';
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12}:${mStr} ${period}`;
}

export function parseTimeToMinutes(time: string | null): number | null {
  if (!time || !TIME_RE.test(time)) return null;
  const [hStr, mStr] = time.split(':');
  return Number(hStr) * 60 + Number(mStr);
}

export function normalizeRepeatRule(rule: RepeatRule): RepeatRule {
  if (rule.type === 'daily') return { type: 'daily' };
  const unique = Array.from(
    new Set(
      rule.days.filter((d): d is Weekday => Number.isInteger(d) && d >= 0 && d <= 6),
    ),
  ).sort((a, b) => a - b);

  if (unique.length === 0 || unique.length === 7) {
    return { type: 'daily' };
  }
  return { type: 'weekdays', days: unique };
}

export function formatRepeatRule(rule: RepeatRule): string {
  if (rule.type === 'daily') return 'Every day';
  const days = normalizeRepeatRule(rule);
  if (days.type === 'daily') return 'Every day';

  const key = days.days.join(',');
  if (key === '1,2,3,4,5') return 'Weekdays (Mon–Fri)';
  if (key === '0,6') return 'Weekends (Sat–Sun)';

  return days.days.map((d) => WEEKDAYS[d].short).join(' · ');
}

export function isActivityScheduledOnWeekday(activity: Activity, weekday: Weekday): boolean {
  if (activity.repeat.type === 'daily') return true;
  return activity.repeat.days.includes(weekday);
}

export function isActivityActiveOnDate(activity: Activity, dateKey: string): boolean {
  if (activity.archived && activity.archivedAt && dateKey > activity.archivedAt) {
    return false;
  }
  if (activity.archived && !activity.archivedAt) {
    return false;
  }
  return true;
}

export function isActivityScheduledOnDate(activity: Activity, dateKey: string): boolean {
  if (!isActivityActiveOnDate(activity, dateKey)) return false;
  const weekday = getWeekday(dateKey);
  return isActivityScheduledOnWeekday(activity, weekday);
}

/**
 * Order activities for View 2 (Today):
 * 1. Timed activities sorted chronologically (00:00 -> 23:59)
 * 2. Untimed ("Anytime") activities after timed ones
 * 3. Tie-breaker: manual `order` ascending, then `createdAt` ascending, then `name`
 */
export function sortActivitiesForDay(activities: Activity[]): Activity[] {
  return [...activities].sort((a, b) => {
    const aMin = parseTimeToMinutes(a.time);
    const bMin = parseTimeToMinutes(b.time);

    if (aMin !== null && bMin !== null && aMin !== bMin) {
      return aMin - bMin;
    }
    if (aMin !== null && bMin === null) return -1;
    if (aMin === null && bMin !== null) return 1;

    if (a.order !== b.order) return a.order - b.order;
    if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
    return a.name.localeCompare(b.name);
  });
}

export function getActivitiesForDate(state: DailiesState, dateKey: string): {
  scheduled: Activity[];
  unscheduled: Activity[];
} {
  const active = state.activities.filter((a) => isActivityActiveOnDate(a, dateKey));
  const weekday = getWeekday(dateKey);

  const scheduled: Activity[] = [];
  const unscheduled: Activity[] = [];

  for (const act of active) {
    if (isActivityScheduledOnWeekday(act, weekday)) {
      scheduled.push(act);
    } else {
      unscheduled.push(act);
    }
  }

  return {
    scheduled: sortActivitiesForDay(scheduled),
    unscheduled: sortActivitiesForDay(unscheduled),
  };
}

export function isCompletedOnDate(
  completions: CompletionsByDate,
  dateKey: string,
  activityId: string,
): boolean {
  return Boolean(completions[dateKey] && typeof completions[dateKey][activityId] === 'number');
}

export function getCompletionTimestamp(
  completions: CompletionsByDate,
  dateKey: string,
  activityId: string,
): number | null {
  const ts = completions[dateKey]?.[activityId];
  return typeof ts === 'number' ? ts : null;
}

export function toggleCompletion(
  state: DailiesState,
  dateKey: string,
  activityId: string,
  nowMs: number = Date.now(),
): DailiesState {
  const nextCompletions: CompletionsByDate = { ...state.completions };
  const dayMap = { ...(nextCompletions[dateKey] || {}) };

  if (typeof dayMap[activityId] === 'number') {
    delete dayMap[activityId];
    if (Object.keys(dayMap).length === 0) {
      delete nextCompletions[dateKey];
    } else {
      nextCompletions[dateKey] = dayMap;
    }
  } else {
    dayMap[activityId] = nowMs;
    nextCompletions[dateKey] = dayMap;
  }

  return {
    ...state,
    completions: nextCompletions,
    updatedAt: nowMs,
  };
}

export function getEarliestActivityOrCompletionDate(
  state: DailiesState,
  todayKey: string,
): string {
  let earliest = todayKey;
  for (const act of state.activities) {
    if (DATE_RE.test(act.startDate) && act.startDate < earliest) {
      earliest = act.startDate;
    }
  }
  for (const dateKey of Object.keys(state.completions)) {
    if (DATE_RE.test(dateKey) && dateKey < earliest) {
      earliest = dateKey;
    }
  }
  return earliest;
}

export function getActivityEarliestCompletionDate(
  completions: CompletionsByDate,
  activityId: string,
): string | null {
  let earliest: string | null = null;
  for (const [dateKey, dayMap] of Object.entries(completions)) {
    if (DATE_RE.test(dateKey) && typeof dayMap[activityId] === 'number') {
      if (!earliest || dateKey < earliest) earliest = dateKey;
    }
  }
  return earliest;
}

export function getRangeStartDate(
  range: HistoryRangeKey,
  state: DailiesState,
  todayKey: string,
): string {
  if (range === '7d') return addDays(todayKey, -6);
  if (range === '30d') return addDays(todayKey, -29);
  if (range === '90d') return addDays(todayKey, -89);
  return getEarliestActivityOrCompletionDate(state, todayKey);
}

/**
 * Compute per-activity historical completion rate, scheduled streaks, and recent day-by-day cells.
 */
export function computeActivityHistory(
  activity: Activity,
  completions: CompletionsByDate,
  rangeStart: string,
  rangeEnd: string,
  stripDays: number = 21,
): ActivityHistoryStats {
  const earliestComp = getActivityEarliestCompletionDate(completions, activity.id);
  const trackingStart =
    earliestComp && earliestComp < activity.startDate ? earliestComp : activity.startDate;

  const effectiveStart = trackingStart > rangeStart ? trackingStart : rangeStart;
  const archiveCutoff =
    activity.archived && activity.archivedAt && activity.archivedAt < rangeEnd
      ? activity.archivedAt
      : rangeEnd;
  const effectiveEnd = archiveCutoff;

  let scheduledDays = 0;
  let completedScheduledDays = 0;
  let totalCompletionsInRange = 0;

  // Iterate across effective range for completion rate
  if (effectiveStart <= effectiveEnd) {
    const dates = enumerateDates(effectiveStart, effectiveEnd);
    for (const d of dates) {
      const weekday = getWeekday(d);
      const scheduled = isActivityScheduledOnWeekday(activity, weekday);
      const completed = isCompletedOnDate(completions, d, activity.id);
      if (completed) totalCompletionsInRange += 1;
      if (scheduled) {
        scheduledDays += 1;
        if (completed) completedScheduledDays += 1;
      }
    }
  }

  // Compute streaks across full lifetime up to effectiveEnd (only counting scheduled weekdays)
  let currentStreak = 0;
  let bestStreak = 0;
  if (trackingStart <= effectiveEnd) {
    const allDates = enumerateDates(trackingStart, effectiveEnd);
    let running = 0;
    const scheduledStatuses: boolean[] = [];

    for (const d of allDates) {
      if (!isActivityScheduledOnWeekday(activity, getWeekday(d))) continue;
      const done = isCompletedOnDate(completions, d, activity.id);
      scheduledStatuses.push(done);
      if (done) {
        running += 1;
        if (running > bestStreak) bestStreak = running;
      } else {
        running = 0;
      }
    }

    // Current streak: if today is scheduled and not yet completed, don't prematurely zero out
    // yesterday's active streak — check from the latest completed scheduled day if today is still in progress.
    if (scheduledStatuses.length > 0) {
      let idx = scheduledStatuses.length - 1;
      const lastDateIsToday =
        allDates[allDates.length - 1] === effectiveEnd &&
        isActivityScheduledOnWeekday(activity, getWeekday(effectiveEnd));
      if (lastDateIsToday && !scheduledStatuses[idx]) {
        idx -= 1;
      }
      while (idx >= 0 && scheduledStatuses[idx]) {
        currentStreak += 1;
        idx -= 1;
      }
    }
  }

  // Build recent visual strip ending at rangeEnd
  const stripStart = addDays(rangeEnd, -(stripDays - 1));
  const stripDates = enumerateDates(stripStart, rangeEnd);
  const recentCells: ActivityDayCell[] = stripDates.map((d) => {
    const weekday = getWeekday(d);
    const completedAt = getCompletionTimestamp(completions, d, activity.id);
    let status: DayCellStatus;

    if (d < trackingStart) {
      status = 'before-start';
    } else if (activity.archived && activity.archivedAt && d > activity.archivedAt) {
      status = 'after-archive';
    } else if (completedAt !== null) {
      status = 'completed';
    } else if (isActivityScheduledOnWeekday(activity, weekday)) {
      status = 'missed';
    } else {
      status = 'unscheduled';
    }

    return { date: d, weekday, status, completedAt };
  });

  const completionRate =
    scheduledDays > 0 ? Math.round((completedScheduledDays / scheduledDays) * 1000) / 10 : null;

  return {
    activity,
    rangeStart,
    rangeEnd,
    effectiveStart,
    effectiveEnd,
    scheduledDays,
    completedScheduledDays,
    totalCompletionsInRange,
    completionRate,
    currentStreak,
    bestStreak,
    recentCells,
  };
}

export function computeOverallHistory(
  state: DailiesState,
  range: HistoryRangeKey,
  sortBy: HistorySortKey,
  includeArchived: boolean,
  todayKey: string = getTodayDateKey(),
): OverallHistorySummary {
  const rangeStart = getRangeStartDate(range, state, todayKey);
  const rangeEnd = todayKey;

  const targetActivities = state.activities.filter((a) => includeArchived || !a.archived);
  const stripDays = range === '7d' ? 7 : range === '30d' ? 30 : 28;

  const perActivity = targetActivities.map((act) =>
    computeActivityHistory(act, state.completions, rangeStart, rangeEnd, stripDays),
  );

  // Sort per-activity rows
  perActivity.sort((a, b) => {
    if (sortBy === 'rate-asc') {
      const ra = a.completionRate ?? 101;
      const rb = b.completionRate ?? 101;
      if (ra !== rb) return ra - rb;
      return a.activity.name.localeCompare(b.activity.name);
    }
    if (sortBy === 'rate-desc') {
      const ra = a.completionRate ?? -1;
      const rb = b.completionRate ?? -1;
      if (ra !== rb) return rb - ra;
      return a.activity.name.localeCompare(b.activity.name);
    }
    if (sortBy === 'name') {
      return a.activity.name.localeCompare(b.activity.name);
    }
    // 'schedule' (chronological)
    const aMin = parseTimeToMinutes(a.activity.time);
    const bMin = parseTimeToMinutes(b.activity.time);
    if (aMin !== null && bMin !== null && aMin !== bMin) return aMin - bMin;
    if (aMin !== null && bMin === null) return -1;
    if (aMin === null && bMin !== null) return 1;
    return a.activity.order - b.activity.order;
  });

  let totalScheduled = 0;
  let totalCompleted = 0;
  for (const item of perActivity) {
    totalScheduled += item.scheduledDays;
    totalCompleted += item.completedScheduledDays;
  }

  // Count perfect days across the selected range
  let perfectDays = 0;
  let activeDaysInRange = 0;
  const allRangeDates = enumerateDates(rangeStart, rangeEnd);

  for (const d of allRangeDates) {
    let dayScheduled = 0;
    let dayCompleted = 0;
    const wd = getWeekday(d);

    for (const act of targetActivities) {
      const earliestComp = getActivityEarliestCompletionDate(state.completions, act.id);
      const trackingStart =
        earliestComp && earliestComp < act.startDate ? earliestComp : act.startDate;
      if (d < trackingStart) continue;
      if (act.archived && act.archivedAt && d > act.archivedAt) continue;
      if (!isActivityScheduledOnWeekday(act, wd)) continue;

      dayScheduled += 1;
      if (isCompletedOnDate(state.completions, d, act.id)) {
        dayCompleted += 1;
      }
    }

    if (dayScheduled > 0) {
      activeDaysInRange += 1;
      if (dayCompleted === dayScheduled) {
        perfectDays += 1;
      }
    }
  }

  const overallRate =
    totalScheduled > 0 ? Math.round((totalCompleted / totalScheduled) * 1000) / 10 : null;

  return {
    rangeStart,
    rangeEnd,
    totalScheduled,
    totalCompleted,
    overallRate,
    perfectDays,
    activeDaysInRange,
    perActivity,
  };
}

/** Validate and sanitize parsed JSON state (from localStorage, Drive, or file import). */
export function normalizeState(raw: unknown): DailiesState {
  if (!raw || typeof raw !== 'object') return createEmptyState();
  const obj = raw as Partial<DailiesState>;
  const today = getTodayDateKey();

  const activities: Activity[] = [];
  const seenIds = new Set<string>();

  if (Array.isArray(obj.activities)) {
    obj.activities.forEach((item, idx) => {
      if (!item || typeof item !== 'object') return;
      const a = item as Partial<Activity>;
      const name = typeof a.name === 'string' ? a.name.trim() : '';
      if (!name) return;

      const id =
        typeof a.id === 'string' && a.id.trim() && !seenIds.has(a.id.trim())
          ? a.id.trim()
          : generateId();
      seenIds.add(id);

      let repeat: RepeatRule = { type: 'daily' };
      if (a.repeat && typeof a.repeat === 'object') {
        if (a.repeat.type === 'weekdays' && Array.isArray(a.repeat.days)) {
          repeat = normalizeRepeatRule({ type: 'weekdays', days: a.repeat.days });
        }
      }

      const time =
        typeof a.time === 'string' && TIME_RE.test(a.time.trim())
          ? a.time.trim()
          : DEFAULT_ACTIVITY_TIME;
      const notes = typeof a.notes === 'string' ? a.notes.trim() : '';
      const startDate =
        typeof a.startDate === 'string' && DATE_RE.test(a.startDate) ? a.startDate : today;
      const order = typeof a.order === 'number' && Number.isFinite(a.order) ? a.order : idx;
      const archived = Boolean(a.archived);
      const archivedAt =
        archived && typeof a.archivedAt === 'string' && DATE_RE.test(a.archivedAt)
          ? a.archivedAt
          : archived
            ? today
            : null;
      const createdAt =
        typeof a.createdAt === 'number' && Number.isFinite(a.createdAt) ? a.createdAt : Date.now();
      const updatedAt =
        typeof a.updatedAt === 'number' && Number.isFinite(a.updatedAt) ? a.updatedAt : createdAt;

      activities.push({
        id,
        name,
        repeat,
        time,
        notes,
        startDate,
        order,
        archived,
        archivedAt,
        createdAt,
        updatedAt,
      });
    });
  }

  const completions: CompletionsByDate = {};
  if (obj.completions && typeof obj.completions === 'object') {
    for (const [dateKey, dayMap] of Object.entries(obj.completions)) {
      if (!DATE_RE.test(dateKey) || !dayMap || typeof dayMap !== 'object') continue;
      const cleanDay: Record<string, number> = {};
      for (const [actId, ts] of Object.entries(dayMap as Record<string, unknown>)) {
        if (typeof ts === 'number' && Number.isFinite(ts)) {
          cleanDay[actId] = ts;
        } else if (ts === true) {
          cleanDay[actId] = Date.now();
        }
      }
      if (Object.keys(cleanDay).length > 0) {
        completions[dateKey] = cleanDay;
      }
    }
  }

  return {
    version: 1,
    activities,
    completions,
    updatedAt:
      typeof obj.updatedAt === 'number' && Number.isFinite(obj.updatedAt)
        ? obj.updatedAt
        : Date.now(),
  };
}

/** Merge two states (used when connecting Google Drive while local data also exists). */
export function mergeStates(local: DailiesState, remote: DailiesState): DailiesState {
  const actById = new Map<string, Activity>();
  for (const a of remote.activities) {
    actById.set(a.id, a);
  }
  for (const a of local.activities) {
    const existing = actById.get(a.id);
    if (!existing || a.updatedAt > existing.updatedAt) {
      actById.set(a.id, a);
    }
  }

  const completions: CompletionsByDate = {};
  const allDates = new Set([
    ...Object.keys(remote.completions),
    ...Object.keys(local.completions),
  ]);
  for (const d of allDates) {
    completions[d] = {
      ...(remote.completions[d] || {}),
      ...(local.completions[d] || {}),
    };
  }

  return {
    version: 1,
    activities: Array.from(actById.values()).sort((a, b) => a.order - b.order),
    completions,
    updatedAt: Date.now(),
  };
}

function activityEquals(a: Activity, b: Activity): boolean {
  return (
    a.name === b.name &&
    a.time === b.time &&
    a.notes === b.notes &&
    a.startDate === b.startDate &&
    a.order === b.order &&
    a.archived === b.archived &&
    a.archivedAt === b.archivedAt &&
    JSON.stringify(a.repeat) === JSON.stringify(b.repeat)
  );
}

/**
 * Deterministic 3-way merge using the last synced `base` snapshot.
 * Cleanly preserves concurrent checks, intentional unchecks, additions, edits, and deletions
 * across tabs/devices without interrupting the user with conflict prompts.
 */
export function mergeThreeWay(
  base: DailiesState,
  local: DailiesState,
  remote: DailiesState,
): DailiesState {
  const baseActs = new Map(base.activities.map((a) => [a.id, a]));
  const localActs = new Map(local.activities.map((a) => [a.id, a]));
  const remoteActs = new Map(remote.activities.map((a) => [a.id, a]));

  const allActIds = new Set([...baseActs.keys(), ...localActs.keys(), ...remoteActs.keys()]);
  const mergedActivities: Activity[] = [];

  for (const id of allActIds) {
    const b = baseActs.get(id);
    const l = localActs.get(id);
    const r = remoteActs.get(id);

    if (l && r) {
      if (activityEquals(l, r)) {
        mergedActivities.push(l.updatedAt >= r.updatedAt ? l : r);
      } else if (b && activityEquals(l, b)) {
        mergedActivities.push(r);
      } else if (b && activityEquals(r, b)) {
        mergedActivities.push(l);
      } else {
        mergedActivities.push(l.updatedAt >= r.updatedAt ? l : r);
      }
    } else if (l && !r) {
      // Deleted on remote (if present in base) vs newly created locally
      if (!b || !activityEquals(l, b)) {
        mergedActivities.push(l);
      }
    } else if (!l && r) {
      // Deleted locally (if present in base) vs newly created on remote
      if (!b || !activityEquals(r, b)) {
        mergedActivities.push(r);
      }
    }
  }

  const allDates = new Set([
    ...Object.keys(base.completions),
    ...Object.keys(local.completions),
    ...Object.keys(remote.completions),
  ]);
  const survivingActIds = new Set(mergedActivities.map((a) => a.id));
  const mergedCompletions: CompletionsByDate = {};

  for (const d of allDates) {
    const bDay = base.completions[d] || {};
    const lDay = local.completions[d] || {};
    const rDay = remote.completions[d] || {};
    const dayIds = new Set([
      ...Object.keys(bDay),
      ...Object.keys(lDay),
      ...Object.keys(rDay),
    ]);

    const nextDay: Record<string, number> = {};
    for (const actId of dayIds) {
      if (!survivingActIds.has(actId)) continue;
      const inB = typeof bDay[actId] === 'number';
      const inL = typeof lDay[actId] === 'number';
      const inR = typeof rDay[actId] === 'number';

      if (inL && inR) {
        nextDay[actId] = Math.max(lDay[actId], rDay[actId]);
      } else if (!inL && !inR) {
        // Both unchecked
      } else if (inL !== inR) {
        // Exactly one side changed relative to base
        if (inL === inB) {
          // Local unchanged -> take remote
          if (inR) nextDay[actId] = rDay[actId];
        } else {
          // Remote unchanged -> take local
          if (inL) nextDay[actId] = lDay[actId];
        }
      }
    }

    if (Object.keys(nextDay).length > 0) {
      mergedCompletions[d] = nextDay;
    }
  }

  return {
    version: 1,
    activities: mergedActivities.sort((a, b) => a.order - b.order),
    completions: mergedCompletions,
    updatedAt: Date.now(),
  };
}

/** Deterministic content fingerprint (ignoring top-level updatedAt) for sync conflict checks. */
export function computeStateFingerprint(state: DailiesState): string {
  const sortedActivities = [...state.activities]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((a) => ({
      id: a.id,
      name: a.name,
      repeat: a.repeat,
      time: a.time,
      notes: a.notes,
      startDate: a.startDate,
      order: a.order,
      archived: a.archived,
      archivedAt: a.archivedAt,
    }));

  const sortedCompletions = Object.keys(state.completions)
    .sort()
    .map((d) => [d, Object.keys(state.completions[d] || {}).sort()]);

  return JSON.stringify({ activities: sortedActivities, completions: sortedCompletions });
}

export function hasAnyData(state: DailiesState): boolean {
  return state.activities.length > 0 || Object.keys(state.completions).length > 0;
}
