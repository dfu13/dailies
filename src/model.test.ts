import { describe, expect, it } from 'vitest';
import {
  computeActivityHistory,
  computeOverallHistory,
  createEmptyState,
  DEFAULT_ACTIVITY_TIME,
  formatRepeatRule,
  formatTime12h,
  getActivitiesForDate,
  mergeStates,
  mergeThreeWay,
  normalizeRepeatRule,
  normalizeState,
  sortActivitiesForDay,
  toggleCompletion,
} from './model';
import type { Activity, DailiesState } from './types';

function makeActivity(overrides: Partial<Activity>): Activity {
  return {
    id: overrides.id ?? 'a1',
    name: overrides.name ?? 'Test Activity',
    repeat: overrides.repeat ?? { type: 'daily' },
    time: overrides.time ?? DEFAULT_ACTIVITY_TIME,
    notes: overrides.notes ?? '',
    startDate: overrides.startDate ?? '2026-12-01',
    order: overrides.order ?? 0,
    archived: overrides.archived ?? false,
    archivedAt: overrides.archivedAt ?? null,
    createdAt: overrides.createdAt ?? 1000,
    updatedAt: overrides.updatedAt ?? 1000,
  };
}

describe('schedule & sorting logic', () => {
  it('sorts activities chronologically by time and preserves manual tie-break order', () => {
    const items = [
      makeActivity({ id: 't3', name: 'Evening', time: '21:15', order: 0 }),
      makeActivity({ id: 't1', name: 'Morning', time: '07:00', order: 5 }),
      makeActivity({ id: 'def2', name: 'Default B', time: '09:00', order: 2 }),
      makeActivity({ id: 't2', name: 'Noon', time: '12:30', order: 3 }),
      makeActivity({ id: 'def1', name: 'Default A', time: '09:00', order: 1 }),
      makeActivity({ id: 't1b', name: 'Morning B', time: '07:00', order: 2 }),
    ];

    const sorted = sortActivitiesForDay(items);
    expect(sorted.map((a) => a.id)).toEqual(['t1b', 't1', 'def1', 'def2', 't2', 't3']);
  });

  it('defaults missing or null times to 09:00 when normalizing saved state', () => {
    const normalized = normalizeState({
      version: 1,
      activities: [
        { id: 'legacy', name: 'Legacy untimed', repeat: { type: 'daily' }, time: null },
        { id: 'explicit', name: 'Early run', repeat: { type: 'daily' }, time: '06:30' },
      ],
      completions: {},
    });

    expect(normalized.activities.find((a) => a.id === 'legacy')?.time).toBe('09:00');
    expect(normalized.activities.find((a) => a.id === 'explicit')?.time).toBe('06:30');
  });

  it('filters activities by daily vs specific weekdays', () => {
    // 2026-12-30 is Wednesday (weekday = 3)
    const state: DailiesState = {
      version: 1,
      activities: [
        makeActivity({ id: 'daily', name: 'Stretch', repeat: { type: 'daily' }, time: '08:00' }),
        makeActivity({
          id: 'mwf',
          name: 'Gym',
          repeat: { type: 'weekdays', days: [1, 3, 5] },
          time: '18:00',
        }),
        makeActivity({
          id: 'tuth',
          name: 'Spanish',
          repeat: { type: 'weekdays', days: [2, 4] },
          time: '09:00',
        }),
      ],
      completions: {},
      updatedAt: 1000,
    };

    const wed = getActivitiesForDate(state, '2026-12-30');
    expect(wed.scheduled.map((a) => a.id)).toEqual(['daily', 'mwf']);
    expect(wed.unscheduled.map((a) => a.id)).toEqual(['tuth']);

    // 2026-12-31 is Thursday (weekday = 4)
    const thu = getActivitiesForDate(state, '2026-12-31');
    expect(thu.scheduled.map((a) => a.id)).toEqual(['daily', 'tuth']);
    expect(thu.unscheduled.map((a) => a.id)).toEqual(['mwf']);
  });

  it('normalizes all-7-days weekday selection to daily and formats repeat labels', () => {
    expect(normalizeRepeatRule({ type: 'weekdays', days: [0, 1, 2, 3, 4, 5, 6] })).toEqual({
      type: 'daily',
    });
    expect(formatRepeatRule({ type: 'daily' })).toBe('Every day');
    expect(formatRepeatRule({ type: 'weekdays', days: [1, 2, 3, 4, 5] })).toBe(
      'Weekdays (Mon–Fri)',
    );
    expect(formatRepeatRule({ type: 'weekdays', days: [0, 6] })).toBe('Weekends (Sat–Sun)');
    expect(formatRepeatRule({ type: 'weekdays', days: [1, 3, 5] })).toBe('Mon · Wed · Fri');
    expect(formatTime12h('00:05')).toBe('12:05 AM');
    expect(formatTime12h('17:30')).toBe('5:30 PM');
  });
});

describe('historical completion rate & streaks', () => {
  it('computes accurate completion rate and scheduled-only streaks for weekday habits', () => {
    // Mon Dec 21, Wed Dec 23, Fri Dec 25, Mon Dec 28, Wed Dec 30 = 5 scheduled days
    const gym = makeActivity({
      id: 'gym',
      name: 'Gym',
      repeat: { type: 'weekdays', days: [1, 3, 5] },
      startDate: '2026-12-21',
    });

    const completions = {
      '2026-12-21': { gym: 100 }, // Mon - done
      '2026-12-23': { gym: 100 }, // Wed - done
      // Fri Dec 25 missed
      '2026-12-28': { gym: 100 }, // Mon - done
      '2026-12-30': { gym: 100 }, // Wed - done
    };

    const stats = computeActivityHistory(gym, completions, '2026-12-21', '2026-12-30', 10);
    expect(stats.scheduledDays).toBe(5);
    expect(stats.completedScheduledDays).toBe(4);
    expect(stats.completionRate).toBe(80);
    expect(stats.currentStreak).toBe(2);
    expect(stats.bestStreak).toBe(2);
  });

  it('respects activity startDate so new activities are not penalized for earlier days in range', () => {
    const read = makeActivity({
      id: 'read',
      name: 'Read',
      repeat: { type: 'daily' },
      startDate: '2026-12-28',
    });

    let st: DailiesState = {
      version: 1,
      activities: [read],
      completions: {},
      updatedAt: 1000,
    };
    st = toggleCompletion(st, '2026-12-28', 'read', 1000);
    st = toggleCompletion(st, '2026-12-29', 'read', 1000);
    st = toggleCompletion(st, '2026-12-30', 'read', 1000);

    const summary = computeOverallHistory(st, '30d', 'rate-desc', false, '2026-12-30');
    expect(summary.totalScheduled).toBe(3);
    expect(summary.totalCompleted).toBe(3);
    expect(summary.overallRate).toBe(100);
    expect(summary.perfectDays).toBe(3);
  });

  it('merges local and remote states cleanly without losing completions', () => {
    const a1 = makeActivity({ id: 'a1', name: 'Stretch', updatedAt: 200 });
    const a2 = makeActivity({ id: 'a2', name: 'Read', updatedAt: 150 });

    const local: DailiesState = {
      ...createEmptyState(),
      activities: [a1],
      completions: { '2026-12-30': { a1: 500 } },
    };
    const remote: DailiesState = {
      ...createEmptyState(),
      activities: [makeActivity({ id: 'a1', name: 'Old Stretch', updatedAt: 100 }), a2],
      completions: { '2026-12-30': { a2: 600 }, '2026-12-29': { a1: 400 } },
    };

    const merged = mergeStates(local, remote);
    expect(merged.activities.map((a) => a.name)).toEqual(['Stretch', 'Read']);
    expect(Object.keys(merged.completions['2026-12-30']).sort()).toEqual(['a1', 'a2']);
    expect(merged.completions['2026-12-29'].a1).toBe(400);
  });

  it('3-way merges concurrent checks, intentional unchecks, additions, and deletions', () => {
    const a1 = makeActivity({ id: 'a1', name: 'Stretch', order: 0, updatedAt: 100 });
    const a2 = makeActivity({ id: 'a2', name: 'Read', order: 1, updatedAt: 100 });
    const a3 = makeActivity({ id: 'a3', name: 'Walk', order: 2, updatedAt: 100 });
    const a4 = makeActivity({ id: 'a4', name: 'Piano', order: 3, updatedAt: 200 });

    const base: DailiesState = {
      version: 1,
      activities: [a1, a2, a3],
      completions: {
        '2026-12-31': { a1: 100 }, // a1 was checked in base
      },
      updatedAt: 100,
    };

    // Local: unchecked a1, deleted a3
    const local: DailiesState = {
      version: 1,
      activities: [a1, a2],
      completions: {},
      updatedAt: 200,
    };

    // Remote: kept a1 checked (unchanged), checked a2, added a4 and checked a4
    const remote: DailiesState = {
      version: 1,
      activities: [a1, a2, a3, a4],
      completions: {
        '2026-12-31': { a1: 100, a2: 180, a4: 210 },
      },
      updatedAt: 210,
    };

    const merged = mergeThreeWay(base, local, remote);
    // a3 deleted locally, a4 added remotely
    expect(merged.activities.map((a) => a.id)).toEqual(['a1', 'a2', 'a4']);
    // a1 uncheck respected, a2 & a4 checks preserved
    expect(Object.keys(merged.completions['2026-12-31']).sort()).toEqual(['a2', 'a4']);
  });
});
