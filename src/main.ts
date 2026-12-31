import './styles.css';
import {
  clearGoogleConfigOverride,
  clearLastSyncedState,
  clearSavedAuthSession,
  clearSavedDriveFile,
  getGoogleConfig,
  getSavedAuthSession,
  getSavedDriveFile,
  getSavedTheme,
  loadLastSyncedState,
  loadLocalState,
  saveAuthSession,
  saveDriveFileMeta,
  saveGoogleConfigOverride,
  saveLastSyncedState,
  saveLocalState,
  saveTheme,
} from './config';
import {
  consumeWorkerAuthHash,
  createDailiesDriveFile,
  DriveConflictError,
  fetchDriveUserProfile,
  findDailiesDriveFile,
  GoogleApiError,
  logoutWorkerSession,
  readDailiesDriveFile,
  refreshWorkerSession,
  revokeGoogleToken,
  saveDailiesDriveFile,
  signInWithGoogle,
  startWorkerSignIn,
} from './googleDrive';
import {
  addDays,
  computeOverallHistory,
  computeStateFingerprint,
  DEFAULT_ACTIVITY_TIME,
  formatReadableDate,
  formatRepeatRule,
  formatShortDate,
  formatTime12h,
  generateId,
  getActivitiesForDate,
  getCompletionTimestamp,
  getTodayDateKey,
  hasAnyData,
  isCompletedOnDate,
  mergeStates,
  mergeThreeWay,
  normalizeRepeatRule,
  normalizeState,
  parseTimeToMinutes,
  sortActivitiesForDay,
  TIME_RE,
  toggleCompletion,
  WEEKDAYS,
} from './model';
import type {
  Activity,
  ConnectedDriveFile,
  DailiesState,
  GoogleUserProfile,
  HistoryRangeKey,
  HistorySortKey,
  RepeatRule,
  StoredAuthSession,
  SyncStatus,
  ViewKey,
  Weekday,
} from './types';

interface ActivityFormDraft {
  editingId: string | null;
  name: string;
  repeatType: 'daily' | 'weekdays';
  days: Weekday[];
  time: string;
  notes: string;
  startDate: string;
  error: string;
}

interface PendingMergePrompt {
  mode: 'initial' | 'conflict';
  remoteFile: ConnectedDriveFile;
  remoteState: DailiesState;
  remoteFingerprint: string;
}

interface AppUIState {
  view: ViewKey;
  selectedDate: string;
  showUnscheduledToday: boolean;
  showArchivedManage: boolean;
  historyRange: HistoryRangeKey;
  historySort: HistorySortKey;
  historyIncludeArchived: boolean;
  showAddForm: boolean;
  draft: ActivityFormDraft;
  deleteConfirmId: string | null;
  showDriveModal: boolean;
  pendingMerge: PendingMergePrompt | null;
  driveError: string | null;
  toastMessage: string | null;
}

let state: DailiesState = loadLocalState();
let authSession: StoredAuthSession | null = getSavedAuthSession();
let userProfile: GoogleUserProfile | null = null;
let driveFile: ConnectedDriveFile | null = getSavedDriveFile();
let lastSyncedState: DailiesState | null = loadLastSyncedState();
let lastSyncedFingerprint: string | null = lastSyncedState
  ? computeStateFingerprint(lastSyncedState)
  : null;
let syncStatus: SyncStatus = 'local';
let localRevision = 0;
let syncedRevision = 0;
let saveTimer: number | null = null;
let retryTimer: number | null = null;
let retryCount = 0;
let mergeRetryCount = 0;
let toastTimer: number | null = null;
let isSyncInFlight = false;
let pendingForceSave = false;

function createBlankDraft(): ActivityFormDraft {
  return {
    editingId: null,
    name: '',
    repeatType: 'daily',
    days: [],
    time: DEFAULT_ACTIVITY_TIME,
    notes: '',
    startDate: getTodayDateKey(),
    error: '',
  };
}

const ui: AppUIState = {
  view: 'today',
  selectedDate: getTodayDateKey(),
  showUnscheduledToday: false,
  showArchivedManage: false,
  historyRange: '30d',
  historySort: 'schedule',
  historyIncludeArchived: false,
  showAddForm: false,
  draft: createBlankDraft(),
  deleteConfirmId: null,
  showDriveModal: false,
  pendingMerge: null,
  driveError: null,
  toastMessage: null,
};

const appEl = document.getElementById('app')!;

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function showToast(msg: string, durationMs = 2800): void {
  ui.toastMessage = msg;
  render();
  if (toastTimer !== null) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    ui.toastMessage = null;
    toastTimer = null;
    render();
  }, durationMs);
}

function initTheme(): void {
  const saved = getSavedTheme();
  const prefersDark =
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-color-scheme: dark)').matches;
  const theme = saved || (prefersDark ? 'dark' : 'light');
  document.documentElement.setAttribute('data-theme', theme);
}

function getCurrentTheme(): 'light' | 'dark' {
  return document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
}

function toggleTheme(): void {
  const next = getCurrentTheme() === 'dark' ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', next);
  saveTheme(next);
  render();
}

function formatEpochTime(ms: number): string {
  return new Date(ms).toLocaleTimeString('en-US', {
    hour: 'numeric',
    minute: '2-digit',
  });
}

function formatRateClass(rate: number | null): string {
  if (rate === null) return 'none';
  if (rate >= 80) return 'high';
  if (rate >= 50) return 'mid';
  return 'low';
}

/* ===== State Persistence & Google Drive Sync ===== */

function recordSyncedSnapshot(
  file: ConnectedDriveFile,
  syncedSnapshot: DailiesState,
  fingerprint: string,
  rev: number,
): void {
  driveFile = file;
  saveDriveFileMeta(file);
  lastSyncedState = syncedSnapshot;
  lastSyncedFingerprint = fingerprint;
  saveLastSyncedState(syncedSnapshot);
  syncedRevision = Math.max(syncedRevision, rev);
  retryCount = 0;
  mergeRetryCount = 0;
}

function clearSyncTimers(): void {
  if (saveTimer !== null) {
    window.clearTimeout(saveTimer);
    saveTimer = null;
  }
  if (retryTimer !== null) {
    window.clearTimeout(retryTimer);
    retryTimer = null;
  }
}

function commitState(nextState: DailiesState, skipDriveSave = false): void {
  state = nextState;
  saveLocalState(state);
  if (!skipDriveSave) {
    localRevision += 1;
  }
  render();
  if (!skipDriveSave && driveFile && authSession) {
    scheduleDriveSave();
  }
}

async function ensureFreshAccessToken(): Promise<string> {
  const cfg = getGoogleConfig();

  if (authSession && Date.now() < authSession.expiresAt) {
    return authSession.accessToken;
  }

  // Try silent Cloudflare Worker refresh if available
  if (authSession?.session && cfg.authWorkerUrl) {
    const refreshed = await refreshWorkerSession(cfg.authWorkerUrl, authSession.session);
    authSession = refreshed;
    saveAuthSession(refreshed);
    return refreshed.accessToken;
  }

  syncStatus = 'expired';
  render();
  throw new GoogleApiError('Your Google session expired. Sign in again to resume syncing.', 401);
}

function scheduleDriveSave(delayMs = 800): void {
  clearSyncTimers();
  retryCount = 0;
  if (syncStatus !== 'expired') {
    syncStatus = 'saving';
  }
  render();

  saveTimer = window.setTimeout(() => {
    saveTimer = null;
    void pushStateToDrive(false);
  }, delayMs);
}

function isTransientDriveError(err: unknown): boolean {
  if (err instanceof GoogleApiError) {
    return err.status === 429 || err.status >= 500;
  }
  // Network offline / fetch TypeError
  return err instanceof TypeError;
}

async function pushStateToDrive(force: boolean): Promise<void> {
  if (!driveFile || !authSession) return;
  if (force) pendingForceSave = true;

  // Serialize writes: if an upload is already running, it will automatically
  // pick up the newer localRevision / pendingForceSave when it completes.
  if (isSyncInFlight) return;

  isSyncInFlight = true;
  syncStatus = 'saving';
  ui.driveError = null;
  render();

  // Capture an immutable snapshot of what we are uploading right now
  const snapshot = state;
  const snapshotRev = localRevision;
  const useForce = pendingForceSave;
  pendingForceSave = false;

  let shouldChainNext = false;

  try {
    // If rapid toggling brought the state back to what's already synced in Drive, skip the upload
    if (
      !useForce &&
      lastSyncedFingerprint &&
      computeStateFingerprint(snapshot) === lastSyncedFingerprint
    ) {
      syncedRevision = Math.max(syncedRevision, snapshotRev);
      retryCount = 0;
      mergeRetryCount = 0;
      if (localRevision === syncedRevision && saveTimer === null) {
        syncStatus = 'synced';
      }
      return;
    }

    const token = await ensureFreshAccessToken();
    const saved = await saveDailiesDriveFile(token, driveFile.id, snapshot, {
      expectedHeadRevisionId: driveFile.headRevisionId,
      expectedModifiedTime: driveFile.modifiedTime,
      expectedFingerprint: lastSyncedFingerprint,
      force: useForce,
    });

    recordSyncedSnapshot(saved.file, snapshot, saved.fingerprint, snapshotRev);
    if (localRevision === syncedRevision && saveTimer === null) {
      syncStatus = 'synced';
    } else {
      shouldChainNext = true;
    }
  } catch (err) {
    if (err instanceof DriveConflictError) {
      // Automatically 3-way merge when we have a common synced ancestor
      if (lastSyncedState && mergeRetryCount < 2) {
        mergeRetryCount += 1;
        const merged = mergeThreeWay(lastSyncedState, state, err.remoteState);
        driveFile = err.remoteFile;
        saveDriveFileMeta(driveFile);
        lastSyncedState = err.remoteState;
        lastSyncedFingerprint = err.remoteFingerprint;
        saveLastSyncedState(err.remoteState);

        state = merged;
        saveLocalState(merged);
        localRevision += 1;

        if (computeStateFingerprint(merged) === err.remoteFingerprint) {
          syncedRevision = localRevision;
          syncStatus = 'synced';
        } else {
          shouldChainNext = true;
        }
        showToast('Merged updates from Google Drive');
      } else {
        syncStatus = 'conflict';
        ui.pendingMerge = {
          mode: 'conflict',
          remoteFile: err.remoteFile,
          remoteState: err.remoteState,
          remoteFingerprint: err.remoteFingerprint,
        };
      }
    } else if (err instanceof GoogleApiError && err.status === 401) {
      syncStatus = 'expired';
      ui.driveError = err.message;
    } else if (err instanceof GoogleApiError && err.status === 404) {
      // File was deleted in Drive — recreate it cleanly
      try {
        const token = await ensureFreshAccessToken();
        const created = await createDailiesDriveFile(token, snapshot);
        recordSyncedSnapshot(created.file, snapshot, created.fingerprint, snapshotRev);
        if (localRevision === syncedRevision && saveTimer === null) {
          syncStatus = 'synced';
        } else {
          shouldChainNext = true;
        }
      } catch (recreateErr) {
        syncStatus = 'error';
        ui.driveError =
          recreateErr instanceof Error ? recreateErr.message : 'Failed to save to Google Drive.';
      }
    } else if (isTransientDriveError(err) && retryCount < 2) {
      retryCount += 1;
      const backoffMs = retryCount === 1 ? 1500 : 4000;
      syncStatus = 'saving';
      retryTimer = window.setTimeout(() => {
        retryTimer = null;
        void pushStateToDrive(false);
      }, backoffMs);
    } else {
      syncStatus = 'error';
      ui.driveError = err instanceof Error ? err.message : 'Failed to save to Google Drive.';
    }
  } finally {
    isSyncInFlight = false;
    const hasUnsyncedEdits = localRevision > syncedRevision || pendingForceSave;
    const canContinue =
      syncStatus !== 'expired' &&
      syncStatus !== 'conflict' &&
      syncStatus !== 'error' &&
      retryTimer === null;

    if ((shouldChainNext || hasUnsyncedEdits) && canContinue && saveTimer === null) {
      // Brief coalesce before chaining the follow-up upload for any edits made mid-flight
      saveTimer = window.setTimeout(() => {
        saveTimer = null;
        void pushStateToDrive(false);
      }, 250);
    }
    render();
  }
}

async function connectAndSyncDrive(options?: { silent?: boolean }): Promise<void> {
  if (!authSession) return;
  if (isSyncInFlight) return;

  // If we already have local edits queued for Drive, flush them cleanly instead of pulling over them
  if (driveFile && (saveTimer !== null || localRevision > syncedRevision)) {
    clearSyncTimers();
    await pushStateToDrive(false);
    return;
  }

  isSyncInFlight = true;
  syncStatus = 'connecting';
  ui.driveError = null;
  render();

  let shouldPushAfterConnect = false;
  let shouldForcePush = false;

  try {
    const token = await ensureFreshAccessToken();
    const [profile, found] = await Promise.all([
      fetchDriveUserProfile(token),
      driveFile ? Promise.resolve(driveFile) : findDailiesDriveFile(token),
    ]);
    if (profile) userProfile = profile;

    if (found) {
      let remoteResult: { file: ConnectedDriveFile; state: DailiesState; fingerprint: string };
      try {
        remoteResult = await readDailiesDriveFile(token, found.id);
      } catch (err) {
        if (err instanceof GoogleApiError && err.status === 404) {
          clearSavedDriveFile();
          driveFile = null;
          const fallbackFound = await findDailiesDriveFile(token);
          if (fallbackFound) {
            remoteResult = await readDailiesDriveFile(token, fallbackFound.id);
          } else {
            const snapshot = state;
            const snapshotRev = localRevision;
            const created = await createDailiesDriveFile(token, snapshot);
            recordSyncedSnapshot(created.file, snapshot, created.fingerprint, snapshotRev);
            syncStatus = 'synced';
            if (!options?.silent) showToast('Connected to Google Drive');
            return;
          }
        } else {
          throw err;
        }
      }

      const localFp = computeStateFingerprint(state);
      const localHasData = hasAnyData(state);
      const remoteHasData = hasAnyData(remoteResult.state);

      driveFile = remoteResult.file;
      saveDriveFileMeta(driveFile);

      if (localFp === remoteResult.fingerprint) {
        recordSyncedSnapshot(remoteResult.file, state, remoteResult.fingerprint, localRevision);
        syncStatus = 'synced';
        if (!options?.silent) showToast('Synced with Google Drive');
      } else if (!localHasData && remoteHasData) {
        recordSyncedSnapshot(
          remoteResult.file,
          remoteResult.state,
          remoteResult.fingerprint,
          localRevision,
        );
        syncStatus = 'synced';
        commitState(remoteResult.state, true);
        if (!options?.silent) showToast('Loaded your Dailies from Google Drive');
      } else if (localHasData && !remoteHasData) {
        lastSyncedState = remoteResult.state;
        lastSyncedFingerprint = remoteResult.fingerprint;
        saveLastSyncedState(remoteResult.state);
        shouldPushAfterConnect = true;
        shouldForcePush = true;
        if (!options?.silent) showToast('Uploaded your Dailies to Google Drive');
      } else if (lastSyncedFingerprint && lastSyncedFingerprint === localFp) {
        // Local hasn't changed since last sync; remote has newer edits
        recordSyncedSnapshot(
          remoteResult.file,
          remoteResult.state,
          remoteResult.fingerprint,
          localRevision,
        );
        syncStatus = 'synced';
        commitState(remoteResult.state, true);
        if (!options?.silent) showToast('Updated from Google Drive');
      } else if (lastSyncedFingerprint && lastSyncedFingerprint === remoteResult.fingerprint) {
        // Remote hasn't changed since last sync; push our offline local edits
        shouldPushAfterConnect = true;
      } else if (lastSyncedState) {
        // Both local and Drive changed since our last synced base -> seamless 3-way merge
        const merged = mergeThreeWay(lastSyncedState, state, remoteResult.state);
        lastSyncedState = remoteResult.state;
        lastSyncedFingerprint = remoteResult.fingerprint;
        saveLastSyncedState(remoteResult.state);
        commitState(merged, true);
        localRevision += 1;
        if (computeStateFingerprint(merged) === remoteResult.fingerprint) {
          recordSyncedSnapshot(remoteResult.file, merged, remoteResult.fingerprint, localRevision);
          syncStatus = 'synced';
        } else {
          shouldPushAfterConnect = true;
        }
        if (!options?.silent) showToast('Synced & merged with Google Drive');
      } else {
        // True first-time connect with no common ancestor and distinct data on both sides
        syncStatus = 'conflict';
        ui.pendingMerge = {
          mode: 'initial',
          remoteFile: remoteResult.file,
          remoteState: remoteResult.state,
          remoteFingerprint: remoteResult.fingerprint,
        };
      }
    } else {
      const snapshot = state;
      const snapshotRev = localRevision;
      const created = await createDailiesDriveFile(token, snapshot);
      recordSyncedSnapshot(created.file, snapshot, created.fingerprint, snapshotRev);
      syncStatus = 'synced';
      if (!options?.silent) showToast('Created dailies-data.json in Google Drive');
    }
  } catch (err) {
    if (err instanceof GoogleApiError && err.status === 401) {
      syncStatus = 'expired';
      ui.driveError = err.message;
    } else {
      syncStatus = 'error';
      ui.driveError = err instanceof Error ? err.message : 'Could not connect to Google Drive.';
    }
  } finally {
    isSyncInFlight = false;
    render();
  }

  if (shouldPushAfterConnect) {
    await pushStateToDrive(shouldForcePush);
  }
}

async function handleSignInClick(): Promise<void> {
  const cfg = getGoogleConfig();
  if (!cfg.clientId && !cfg.authWorkerUrl) {
    ui.showDriveModal = true;
    render();
    return;
  }

  ui.driveError = null;

  if (cfg.authWorkerUrl) {
    startWorkerSignIn(cfg.authWorkerUrl);
    return;
  }

  try {
    syncStatus = 'connecting';
    render();
    const res = await signInWithGoogle(cfg.clientId, authSession ? '' : 'select_account');
    authSession = { accessToken: res.accessToken, expiresAt: res.expiresAt, session: '' };
    saveAuthSession(authSession);
    ui.showDriveModal = false;
    await connectAndSyncDrive();
  } catch (err) {
    syncStatus = authSession ? 'expired' : 'local';
    ui.driveError = err instanceof Error ? err.message : 'Google sign-in failed.';
    ui.showDriveModal = true;
    render();
  }
}

async function handleSignOut(): Promise<void> {
  clearSyncTimers();
  const cfg = getGoogleConfig();
  if (authSession?.session && cfg.authWorkerUrl) {
    await logoutWorkerSession(cfg.authWorkerUrl, authSession.session);
  }
  if (authSession?.accessToken) {
    revokeGoogleToken(authSession.accessToken);
  }
  authSession = null;
  userProfile = null;
  driveFile = null;
  lastSyncedState = null;
  lastSyncedFingerprint = null;
  localRevision = 0;
  syncedRevision = 0;
  retryCount = 0;
  mergeRetryCount = 0;
  pendingForceSave = false;
  syncStatus = 'local';
  ui.driveError = null;
  ui.pendingMerge = null;
  clearSavedAuthSession();
  clearSavedDriveFile();
  clearLastSyncedState();
  showToast('Signed out — data remains saved locally');
  render();
}

async function resolveMergeChoice(choice: 'merge' | 'remote' | 'local'): Promise<void> {
  const pending = ui.pendingMerge;
  if (!pending) return;

  driveFile = pending.remoteFile;
  saveDriveFileMeta(driveFile);
  ui.pendingMerge = null;

  if (choice === 'remote') {
    recordSyncedSnapshot(
      pending.remoteFile,
      pending.remoteState,
      pending.remoteFingerprint,
      localRevision,
    );
    syncStatus = 'synced';
    commitState(pending.remoteState, true);
    showToast('Loaded Google Drive data');
  } else if (choice === 'merge') {
    const merged = lastSyncedState
      ? mergeThreeWay(lastSyncedState, state, pending.remoteState)
      : mergeStates(state, pending.remoteState);
    lastSyncedState = pending.remoteState;
    lastSyncedFingerprint = pending.remoteFingerprint;
    saveLastSyncedState(pending.remoteState);
    commitState(merged, true);
    localRevision += 1;
    await pushStateToDrive(true);
    showToast('Merged local & Google Drive data');
  } else {
    lastSyncedState = pending.remoteState;
    lastSyncedFingerprint = pending.remoteFingerprint;
    saveLastSyncedState(pending.remoteState);
    localRevision += 1;
    await pushStateToDrive(true);
    showToast('Saved local data to Google Drive');
  }
  render();
}

/* ===== Sample Starter Routine ===== */

function loadSampleRoutine(): void {
  const today = getTodayDateKey();
  const start = addDays(today, -13);
  const now = Date.now();

  const samples: Activity[] = [
    {
      id: generateId(),
      name: 'Morning stretch & hydrate',
      repeat: { type: 'daily' },
      time: '07:30',
      notes: '10 min mobility + full glass of water',
      startDate: start,
      order: 0,
      archived: false,
      archivedAt: null,
      createdAt: now - 5000,
      updatedAt: now - 5000,
    },
    {
      id: generateId(),
      name: 'Deep focus block',
      repeat: { type: 'weekdays', days: [1, 2, 3, 4, 5] },
      time: '09:30',
      notes: '90 minutes phone-free on top priority',
      startDate: start,
      order: 1,
      archived: false,
      archivedAt: null,
      createdAt: now - 4000,
      updatedAt: now - 4000,
    },
    {
      id: generateId(),
      name: 'Workout / run',
      repeat: { type: 'weekdays', days: [1, 3, 5, 6] },
      time: '17:30',
      notes: 'Gym session or 5k outdoor run',
      startDate: start,
      order: 2,
      archived: false,
      archivedAt: null,
      createdAt: now - 3000,
      updatedAt: now - 3000,
    },
    {
      id: generateId(),
      name: 'Read 20 pages',
      repeat: { type: 'daily' },
      time: '21:30',
      notes: 'Before screens off',
      startDate: start,
      order: 3,
      archived: false,
      archivedAt: null,
      createdAt: now - 2000,
      updatedAt: now - 2000,
    },
    {
      id: generateId(),
      name: 'Take vitamins',
      repeat: { type: 'daily' },
      time: DEFAULT_ACTIVITY_TIME,
      notes: 'With morning meal',
      startDate: start,
      order: 4,
      archived: false,
      archivedAt: null,
      createdAt: now - 1000,
      updatedAt: now - 1000,
    },
  ];

  // Seed realistic completion history over the past 13 days so History view immediately shines
  const completions: DailiesState['completions'] = {};
  const patterns = [
    [1, 1, 1, 0, 1, 1, 1, 1, 1, 0, 1, 1, 1],
    [1, 1, 0, 1, 1, 1, 1, 1, 1, 1, 0, 1, 1],
    [1, 0, 1, 1, 0, 1, 1, 1, 0, 1, 1, 1, 1],
    [1, 1, 0, 0, 1, 1, 0, 1, 1, 1, 0, 1, 1],
    [1, 1, 1, 1, 1, 0, 1, 1, 1, 1, 1, 1, 1],
  ];

  for (let offset = 13; offset >= 1; offset -= 1) {
    const d = addDays(today, -offset);
    const wd = new Date(`${d}T12:00:00`).getDay() as Weekday;
    const dayIdx = 13 - offset;
    const dayMap: Record<string, number> = {};
    samples.forEach((act, sIdx) => {
      const scheduled = act.repeat.type === 'daily' || act.repeat.days.includes(wd);
      if (scheduled && patterns[sIdx][dayIdx] === 1) {
        dayMap[act.id] = new Date(`${d}T18:00:00`).getTime();
      }
    });
    if (Object.keys(dayMap).length > 0) {
      completions[d] = dayMap;
    }
  }

  commitState({
    version: 1,
    activities: samples,
    completions,
    updatedAt: Date.now(),
  });
  showToast('Loaded sample routine with 2 weeks of history');
}

/* ===== Activity CRUD ===== */

function openNewActivityForm(): void {
  ui.view = 'activities';
  ui.showAddForm = true;
  ui.draft = createBlankDraft();
  render();
  const input = document.getElementById('activity-name-input') as HTMLInputElement | null;
  input?.focus();
}

function openEditActivityForm(activityId: string): void {
  const act = state.activities.find((a) => a.id === activityId);
  if (!act) return;
  ui.view = 'activities';
  ui.showAddForm = true;
  ui.draft = {
    editingId: act.id,
    name: act.name,
    repeatType: act.repeat.type,
    days: act.repeat.type === 'weekdays' ? [...act.repeat.days] : [1, 2, 3, 4, 5],
    time: act.time || DEFAULT_ACTIVITY_TIME,
    notes: act.notes || '',
    startDate: act.startDate,
    error: '',
  };
  render();
  const input = document.getElementById('activity-name-input') as HTMLInputElement | null;
  input?.focus();
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

function saveDraftActivity(): void {
  const name = ui.draft.name.trim();
  if (!name) {
    ui.draft.error = 'Please enter an activity name.';
    render();
    return;
  }

  let repeat: RepeatRule;
  if (ui.draft.repeatType === 'daily') {
    repeat = { type: 'daily' };
  } else {
    if (ui.draft.days.length === 0) {
      ui.draft.error = 'Select at least one weekday, or choose Every day.';
      render();
      return;
    }
    repeat = normalizeRepeatRule({ type: 'weekdays', days: ui.draft.days });
  }

  const time = ui.draft.time.trim();
  if (!TIME_RE.test(time)) {
    ui.draft.error = 'Please choose a valid time for this activity.';
    render();
    return;
  }
  const notes = ui.draft.notes.trim();
  const startDate = ui.draft.startDate || getTodayDateKey();
  const now = Date.now();

  if (ui.draft.editingId) {
    const nextActivities = state.activities.map((a) =>
      a.id === ui.draft.editingId
        ? { ...a, name, repeat, time, notes, startDate, updatedAt: now }
        : a,
    );
    ui.showAddForm = false;
    ui.draft = createBlankDraft();
    commitState({ ...state, activities: nextActivities, updatedAt: now });
    showToast(`Updated "${name}"`);
  } else {
    const maxOrder = state.activities.reduce((m, a) => Math.max(m, a.order), -1);
    const created: Activity = {
      id: generateId(),
      name,
      repeat,
      time,
      notes,
      startDate,
      order: maxOrder + 1,
      archived: false,
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    };
    ui.draft = createBlankDraft();
    ui.showAddForm = false;
    commitState({
      ...state,
      activities: [...state.activities, created],
      updatedAt: now,
    });
    showToast(`Added "${name}"`);
  }
}

function moveActivityOrder(activityId: string, direction: -1 | 1): void {
  const activeSorted = sortActivitiesForDay(state.activities.filter((a) => !a.archived));
  const idx = activeSorted.findIndex((a) => a.id === activityId);
  const targetIdx = idx + direction;
  if (idx < 0 || targetIdx < 0 || targetIdx >= activeSorted.length) return;

  // Only swap tie-breaking order between items with the same time bucket (both untimed or same time)
  const curr = activeSorted[idx];
  const neighbor = activeSorted[targetIdx];
  if ((curr.time || '') !== (neighbor.time || '')) return;

  const reordered = [...activeSorted];
  reordered[idx] = neighbor;
  reordered[targetIdx] = curr;

  const orderMap = new Map<string, number>();
  reordered.forEach((a, i) => orderMap.set(a.id, i));

  const now = Date.now();
  const nextActivities = state.activities.map((a) =>
    orderMap.has(a.id) ? { ...a, order: orderMap.get(a.id)!, updatedAt: now } : a,
  );
  commitState({ ...state, activities: nextActivities, updatedAt: now });
}

function toggleArchiveActivity(activityId: string): void {
  const target = state.activities.find((a) => a.id === activityId);
  if (!target) return;
  const now = Date.now();
  const nextArchived = !target.archived;
  const nextActivities = state.activities.map((a) =>
    a.id === activityId
      ? {
          ...a,
          archived: nextArchived,
          archivedAt: nextArchived ? getTodayDateKey() : null,
          updatedAt: now,
        }
      : a,
  );
  commitState({ ...state, activities: nextActivities, updatedAt: now });
  showToast(nextArchived ? `Archived "${target.name}"` : `Restored "${target.name}"`);
}

function deleteActivityPermanently(activityId: string): void {
  const target = state.activities.find((a) => a.id === activityId);
  if (!target) return;

  const nextActivities = state.activities.filter((a) => a.id !== activityId);
  const nextCompletions: DailiesState['completions'] = {};
  for (const [dateKey, dayMap] of Object.entries(state.completions)) {
    const rest = { ...dayMap };
    delete rest[activityId];
    if (Object.keys(rest).length > 0) {
      nextCompletions[dateKey] = rest;
    }
  }

  ui.deleteConfirmId = null;
  if (ui.draft.editingId === activityId) {
    ui.draft = createBlankDraft();
    ui.showAddForm = false;
  }

  commitState({
    ...state,
    activities: nextActivities,
    completions: nextCompletions,
    updatedAt: Date.now(),
  });
  showToast(`Deleted "${target.name}"`);
}

/* ===== JSON Export & Import ===== */

function exportStateJson(): void {
  const blob = new Blob([JSON.stringify(state, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `dailies-backup-${getTodayDateKey()}.json`;
  a.click();
  URL.revokeObjectURL(url);
  showToast('Exported dailies JSON backup');
}

function importStateFile(file: File): void {
  const reader = new FileReader();
  reader.onload = () => {
    try {
      const parsed = JSON.parse(String(reader.result || '{}'));
      const imported = normalizeState(parsed);
      commitState(imported);
      ui.showDriveModal = false;
      showToast(`Imported ${imported.activities.length} activities`);
    } catch {
      ui.driveError = 'Could not parse JSON file. Make sure it is a valid Dailies export.';
      render();
    }
  };
  reader.readAsText(file);
}

/* ===== SVG Icons ===== */

const ICONS = {
  check: `<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M3 8.5L6.5 12L13 4.5"/></svg>`,
  plus: `<svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M8 3v10M3 8h10"/></svg>`,
  clock: `<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="8" cy="8" r="6.2"/><path d="M8 4.6V8l2.4 1.5"/></svg>`,
  edit: `<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M11.3 2.7a1.7 1.7 0 0 1 2.4 2.4L5.6 13.2 2.5 14l.8-3.1 8-8.2z"/></svg>`,
  trash: `<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 4.2h11M6 4.2V2.8h4v1.4M4.2 4.2l.7 9h6.2l.7-9"/></svg>`,
  archive: `<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="2.8" width="12" height="3" rx="1"/><path d="M3.2 5.8v7a1 1 0 0 0 1 1h7.6a1 1 0 0 0 1-1v-7M6.5 8.8h3"/></svg>`,
  chevLeft: `<svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10 3.5L5.5 8 10 12.5"/></svg>`,
  chevRight: `<svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 3.5L10.5 8 6 12.5"/></svg>`,
  arrowUp: `<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 12.5V3.5M4.5 7L8 3.5 11.5 7"/></svg>`,
  arrowDown: `<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 3.5v9M4.5 9L8 12.5 11.5 9"/></svg>`,
  sun: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M4.93 4.93l1.41 1.41m11.32 11.32l1.41 1.41M2 12h2m16 0h2M4.93 19.07l1.41-1.41m11.32-11.32l1.41-1.41"/></svg>`,
  moon: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>`,
  close: `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4 4l8 8M12 4l-8 8"/></svg>`,
  googleG: `<svg width="14" height="14" viewBox="0 0 24 24"><path fill="#4285F4" d="M23.745 12.27c0-.79-.07-1.54-.19-2.27h-11.3v4.51h6.47c-.29 1.48-1.14 2.73-2.4 3.58v3h3.86c2.26-2.09 3.56-5.17 3.56-8.82z"/><path fill="#34A853" d="M12.255 24c3.24 0 5.95-1.08 7.93-2.91l-3.86-3c-1.08.72-2.45 1.16-4.07 1.16-3.13 0-5.78-2.11-6.73-4.96h-3.98v3.09C3.515 21.3 7.565 24 12.255 24z"/><path fill="#FBBC05" d="M5.525 14.29c-.25-.72-.38-1.49-.38-2.29s.14-1.57.38-2.29V6.62h-3.98a11.86 11.86 0 0 0 0 10.76l3.98-3.09z"/><path fill="#EA4335" d="M12.255 4.75c1.77 0 3.35.61 4.6 1.8l3.42-3.42C18.205 1.19 15.495 0 12.255 0c-4.69 0-8.74 2.7-10.71 6.62l3.98 3.09c.95-2.85 3.6-4.96 6.73-4.96z"/></svg>`,
  sparkles: `<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M9 11l3 3L22 4"/><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/></svg>`,
  brandMark: `<svg class="brand-mark" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" fill="none" aria-hidden="true"><rect width="64" height="64" rx="16" fill="#0f766e"/><circle cx="32" cy="32" r="20" stroke="rgba(255,255,255,0.28)" stroke-width="4.5"/><path d="M32 12 A20 20 0 1 1 14.7 42" stroke="#ffffff" stroke-width="4.5" stroke-linecap="round"/><path d="M23.5 32.5 L29.5 38.5 L41.5 25.5" stroke="#ffffff" stroke-width="4.5" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
};

/* ===== Render Helpers ===== */

function renderHeader(): string {
  const todayKey = getTodayDateKey();
  const todayList = getActivitiesForDate(state, todayKey).scheduled;
  const todayDone = todayList.filter((a) => isCompletedOnDate(state.completions, todayKey, a.id)).length;
  const activeCount = state.activities.filter((a) => !a.archived).length;
  const theme = getCurrentTheme();

  let syncLabel = 'Google Drive';
  let showGoogleIcon = true;
  if (syncStatus === 'synced') {
    syncLabel = 'Synced';
    showGoogleIcon = false;
  } else if (syncStatus === 'saving') {
    syncLabel = 'Saving…';
    showGoogleIcon = false;
  } else if (syncStatus === 'connecting') {
    syncLabel = 'Connecting…';
    showGoogleIcon = false;
  } else if (syncStatus === 'expired') {
    syncLabel = 'Reconnect';
    showGoogleIcon = false;
  } else if (syncStatus === 'conflict') {
    syncLabel = 'Sync conflict';
    showGoogleIcon = false;
  } else if (syncStatus === 'error') {
    syncLabel = 'Sync error';
    showGoogleIcon = false;
  }

  return `
    <header class="topbar">
      <div class="topbar-inner">
        <button class="brand" data-action="nav" data-view="today" aria-label="Dailies home">
          ${ICONS.brandMark}
          <span class="brand-name">Dailies</span>
        </button>

        <nav class="nav-tabs" aria-label="Primary views">
          <button
            id="nav-today"
            class="nav-tab ${ui.view === 'today' ? 'active' : ''}"
            data-action="nav"
            data-view="today"
          >
            <span>Today</span>
            ${todayList.length > 0 ? `<span class="nav-badge">${todayDone}/${todayList.length}</span>` : ''}
          </button>
          <button
            id="nav-activities"
            class="nav-tab ${ui.view === 'activities' ? 'active' : ''}"
            data-action="nav"
            data-view="activities"
          >
            <span>Activities</span>
            ${activeCount > 0 ? `<span class="nav-badge">${activeCount}</span>` : ''}
          </button>
          <button
            id="nav-history"
            class="nav-tab ${ui.view === 'history' ? 'active' : ''}"
            data-action="nav"
            data-view="history"
          >
            <span>History</span>
          </button>
        </nav>

        <div class="topbar-actions">
          <button id="drive-sync-btn" class="sync-pill" data-action="open-drive-modal" title="Google Drive sync & account">
            ${showGoogleIcon ? ICONS.googleG : `<span class="sync-dot ${syncStatus}"></span>`}
            <span>${escapeHtml(syncLabel)}</span>
          </button>
          <button
            id="theme-toggle-btn"
            class="icon-btn"
            data-action="toggle-theme"
            aria-label="Toggle color theme"
            title="${theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}"
          >
            ${theme === 'dark' ? ICONS.sun : ICONS.moon}
          </button>
        </div>
      </div>
    </header>
  `;
}

function renderTodayView(): string {
  const todayKey = getTodayDateKey();
  const dateKey = ui.selectedDate;
  const isToday = dateKey === todayKey;
  const isPast = dateKey < todayKey;
  const dateInfo = formatReadableDate(dateKey, todayKey);

  const { scheduled, unscheduled } = getActivitiesForDate(state, dateKey);
  const completedCount = scheduled.filter((a) =>
    isCompletedOnDate(state.completions, dateKey, a.id),
  ).length;
  const totalCount = scheduled.length;
  const pct = totalCount > 0 ? Math.round((completedCount / totalCount) * 100) : 0;
  const allDone = totalCount > 0 && completedCount === totalCount;

  const now = new Date();
  const nowMinutes = now.getHours() * 60 + now.getMinutes();

  const renderChecklistItem = (act: Activity): string => {
    const done = isCompletedOnDate(state.completions, dateKey, act.id);
    const doneTs = getCompletionTimestamp(state.completions, dateKey, act.id);
    const mins = parseTimeToMinutes(act.time);
    const isOverdue = isToday && !done && mins !== null && mins < nowMinutes;

    return `
      <div class="check-row ${done ? 'completed' : ''}" data-activity-id="${escapeHtml(act.id)}">
        <button
          class="check-toggle-area"
          data-action="toggle-complete"
          data-id="${escapeHtml(act.id)}"
          aria-pressed="${done ? 'true' : 'false'}"
        >
          <span class="check-box" aria-hidden="true">${done ? ICONS.check : ''}</span>
          <span class="check-body">
            <span class="check-title">${escapeHtml(act.name)}</span>
            ${
              act.notes || (done && doneTs)
                ? `<span class="check-sub">
                    ${act.notes ? `<span>${escapeHtml(act.notes)}</span>` : ''}
                    ${act.notes && done && doneTs ? `<span>·</span>` : ''}
                    ${done && doneTs ? `<span>Done ${escapeHtml(formatEpochTime(doneTs))}</span>` : ''}
                  </span>`
                : ''
            }
          </span>
        </button>

        <span class="check-right">
          <span class="time-chip ${isOverdue ? 'overdue' : ''}">${ICONS.clock} ${escapeHtml(formatTime12h(act.time))}</span>
          <button
            class="icon-btn sm row-edit-btn"
            data-action="edit-activity"
            data-id="${escapeHtml(act.id)}"
            title="Edit activity"
            aria-label="Edit ${escapeHtml(act.name)}"
          >
            ${ICONS.edit}
          </button>
        </span>
      </div>
    `;
  };

  let listContent = '';
  if (state.activities.filter((a) => !a.archived).length === 0) {
    listContent = `
      <div class="card empty-state">
        <div class="empty-icon">${ICONS.sparkles}</div>
        <h2 class="empty-title">Build your daily routine</h2>
        <p class="empty-text">
          Add the activities you want to stay consistent with — repeat every day or on specific weekdays, ordered chronologically by time.
        </p>
        <div class="empty-actions">
          <button id="empty-add-btn" class="btn btn-primary" data-action="open-new-activity">
            ${ICONS.plus} Add your first activity
          </button>
          <button id="load-sample-btn" class="btn" data-action="load-sample">
            Try a sample routine
          </button>
        </div>
      </div>
    `;
  } else if (scheduled.length === 0) {
    listContent = `
      <div class="card empty-state">
        <div class="empty-icon">${ICONS.sparkles}</div>
        <h2 class="empty-title">Nothing scheduled for ${escapeHtml(dateInfo.heading.split(',')[0])}</h2>
        <p class="empty-text">
          None of your active activities repeat on this weekday. Enjoy the open day, or adjust schedules in Activities.
        </p>
        <div class="empty-actions">
          <button class="btn" data-action="nav" data-view="activities">Manage activities</button>
        </div>
      </div>
    `;
  } else {
    listContent = `
      <div class="checklist">
        ${scheduled.map(renderChecklistItem).join('')}
      </div>
    `;
  }

  return `
    <section class="card today-hero">
      <div class="today-hero-top">
        <div>
          <div class="today-date-row">
            <h1 class="page-title">${escapeHtml(dateInfo.heading)}</h1>
            ${
              dateInfo.relative
                ? `<span class="relative-pill ${isPast ? 'past' : ''}">${escapeHtml(dateInfo.relative)}</span>`
                : `<span class="relative-pill past">Backfill</span>`
            }
          </div>
          <p class="page-subtitle">
            ${
              isToday
                ? 'Check off your activities as you move through the day.'
                : 'Viewing past date — you can still update check-ins for this day.'
            }
          </p>
        </div>

        <div class="date-stepper">
          <button
            id="prev-day-btn"
            class="icon-btn"
            data-action="step-date"
            data-delta="-1"
            title="Previous day"
            aria-label="Previous day"
          >
            ${ICONS.chevLeft}
          </button>
          ${
            !isToday
              ? `<button id="jump-today-btn" class="btn btn-sm" data-action="jump-today">Today</button>`
              : ''
          }
          <button
            id="next-day-btn"
            class="icon-btn"
            data-action="step-date"
            data-delta="1"
            title="Next day"
            aria-label="Next day"
            ${isToday ? 'disabled' : ''}
          >
            ${ICONS.chevRight}
          </button>
        </div>
      </div>

      ${
        totalCount > 0
          ? `
            <div class="progress-block">
              <div class="progress-meta">
                <span class="progress-count tabular">
                  ${completedCount} of ${totalCount} ${totalCount === 1 ? 'activity' : 'activities'} completed
                </span>
                <span class="progress-pct tabular ${allDone ? 'complete' : ''}">${pct}%</span>
              </div>
              <div class="progress-track" role="progressbar" aria-valuenow="${pct}" aria-valuemin="0" aria-valuemax="100">
                <div class="progress-fill ${allDone ? 'complete' : ''}" style="width: ${pct}%"></div>
              </div>
              ${
                allDone
                  ? `<p class="all-done-note">${ICONS.check} All scheduled activities completed ${isToday ? 'for today' : 'on this day'}.</p>`
                  : ''
              }
            </div>
          `
          : ''
      }
    </section>

    ${listContent}

    ${
      unscheduled.length > 0
        ? `
          <div class="disclosure-box">
            <button class="disclosure-toggle" data-action="toggle-unscheduled">
              <span>${ui.showUnscheduledToday ? '▾' : '▸'} Not scheduled on ${escapeHtml(dateInfo.heading.split(',')[0])} (${unscheduled.length})</span>
            </button>
            ${
              ui.showUnscheduledToday
                ? `
                  <div class="unscheduled-list">
                    ${unscheduled
                      .map(
                        (a) => `
                          <div class="unscheduled-item">
                            <span>${escapeHtml(a.name)}</span>
                            <span>${escapeHtml(formatRepeatRule(a.repeat))} · ${escapeHtml(formatTime12h(a.time))}</span>
                          </div>
                        `,
                      )
                      .join('')}
                  </div>
                `
                : ''
            }
          </div>
        `
        : ''
    }
  `;
}

function renderActivityForm(): string {
  const d = ui.draft;
  const isEditing = Boolean(d.editingId);

  return `
    <form id="activity-form" class="card form-card" novalidate>
      <h2 class="form-card-title">${isEditing ? 'Edit Activity' : 'New Activity'}</h2>

      <div class="form-grid">
        <div class="field full">
          <label class="field-label" for="activity-name-input">Activity name</label>
          <input
            id="activity-name-input"
            class="input"
            type="text"
            placeholder="e.g. Morning stretch, Practice guitar, Read 20 pages"
            value="${escapeHtml(d.name)}"
            maxlength="120"
            required
          />
        </div>

        <div class="field full">
          <span class="field-label">Repeat schedule</span>
          <div class="segmented" role="radiogroup" aria-label="Repeat schedule">
            <button
              type="button"
              id="repeat-daily-btn"
              class="seg-btn ${d.repeatType === 'daily' ? 'active' : ''}"
              data-action="set-repeat-type"
              data-repeat="daily"
            >
              Every day
            </button>
            <button
              type="button"
              id="repeat-weekdays-btn"
              class="seg-btn ${d.repeatType === 'weekdays' ? 'active' : ''}"
              data-action="set-repeat-type"
              data-repeat="weekdays"
            >
              Specific weekdays
            </button>
          </div>

          ${
            d.repeatType === 'weekdays'
              ? `
                <div class="weekday-picker">
                  <div class="weekday-pills">
                    ${WEEKDAYS.map((wd) => {
                      const selected = d.days.includes(wd.day);
                      return `
                        <button
                          type="button"
                          class="day-pill ${selected ? 'selected' : ''}"
                          data-action="toggle-weekday"
                          data-day="${wd.day}"
                          aria-pressed="${selected ? 'true' : 'false'}"
                          title="${wd.full}"
                        >
                          ${wd.short}
                        </button>
                      `;
                    }).join('')}
                  </div>
                  <div class="preset-links">
                    <button type="button" class="preset-link" data-action="preset-days" data-days="1,2,3,4,5">Mon–Fri</button>
                    <button type="button" class="preset-link" data-action="preset-days" data-days="0,6">Weekends</button>
                    <button type="button" class="preset-link" data-action="preset-days" data-days="1,3,5">Mon · Wed · Fri</button>
                    <button type="button" class="preset-link" data-action="preset-days" data-days="2,4">Tue · Thu</button>
                  </div>
                </div>
              `
              : ''
          }
        </div>

        <div class="field">
          <label class="field-label" for="activity-time-input">Time</label>
          <input
            id="activity-time-input"
            class="input"
            type="time"
            value="${escapeHtml(d.time)}"
            required
          />
          <span class="field-hint">Sets the chronological order in Today (defaults to 9:00 AM).</span>
        </div>

        <div class="field">
          <label class="field-label" for="activity-start-input">Tracking start date</label>
          <input
            id="activity-start-input"
            class="input"
            type="date"
            max="${escapeHtml(getTodayDateKey())}"
            value="${escapeHtml(d.startDate)}"
          />
          <span class="field-hint">Used to calculate fair historical completion rates.</span>
        </div>

        <div class="field full">
          <label class="field-label" for="activity-notes-input">Notes (optional)</label>
          <input
            id="activity-notes-input"
            class="input"
            type="text"
            placeholder="Short cue or goal (shown subtly in Today)"
            value="${escapeHtml(d.notes)}"
            maxlength="180"
          />
        </div>
      </div>

      ${d.error ? `<div class="form-error">${escapeHtml(d.error)}</div>` : ''}

      <div class="form-actions">
        <button type="button" class="btn btn-ghost" data-action="cancel-form">Cancel</button>
        <button id="save-activity-btn" type="submit" class="btn btn-primary">
          ${isEditing ? 'Save changes' : 'Add activity'}
        </button>
      </div>
    </form>
  `;
}

function renderActivitiesView(): string {
  const active = sortActivitiesForDay(state.activities.filter((a) => !a.archived));
  const archived = sortActivitiesForDay(state.activities.filter((a) => a.archived));
  const showForm = ui.showAddForm || active.length === 0;

  return `
    <div class="page-header">
      <div>
        <h1 class="page-title">Activities</h1>
        <p class="page-subtitle">Add, edit, and organize your recurring daily and weekday routines.</p>
      </div>
      ${
        !showForm
          ? `<button id="new-activity-btn" class="btn btn-primary" data-action="open-new-activity">${ICONS.plus} Add activity</button>`
          : ''
      }
    </div>

    ${showForm ? renderActivityForm() : ''}

    ${
      active.length > 0
        ? `
          <div class="section-divider">
            <span class="section-label">Active (${active.length})</span>
            <span class="field-hint">Ordered by time, then custom order</span>
          </div>
          <div class="manage-list">
            ${active
              .map((act, idx) => {
                const prevSameBucket =
                  idx > 0 && active[idx - 1].time === act.time;
                const nextSameBucket =
                  idx < active.length - 1 && active[idx + 1].time === act.time;
                const confirmingDelete = ui.deleteConfirmId === act.id;

                return `
                  <div class="manage-row" data-activity-id="${escapeHtml(act.id)}">
                    <div class="manage-main">
                      <div class="manage-title-row">
                        <span class="manage-title">${escapeHtml(act.name)}</span>
                        <span class="schedule-pill">${escapeHtml(formatRepeatRule(act.repeat))}</span>
                        <span class="time-chip">${ICONS.clock} ${escapeHtml(formatTime12h(act.time))}</span>
                      </div>
                      ${act.notes ? `<div class="manage-notes">${escapeHtml(act.notes)}</div>` : ''}
                    </div>

                    <div class="manage-actions">
                      ${
                        confirmingDelete
                          ? `
                            <button class="btn btn-sm btn-danger" data-action="confirm-delete" data-id="${escapeHtml(act.id)}">Confirm delete</button>
                            <button class="btn btn-sm btn-ghost" data-action="cancel-delete">Cancel</button>
                          `
                          : `
                            ${
                              prevSameBucket || nextSameBucket
                                ? `
                                  <button class="icon-btn sm" data-action="move-up" data-id="${escapeHtml(act.id)}" title="Move up" aria-label="Move up" ${!prevSameBucket ? 'disabled' : ''}>${ICONS.arrowUp}</button>
                                  <button class="icon-btn sm" data-action="move-down" data-id="${escapeHtml(act.id)}" title="Move down" aria-label="Move down" ${!nextSameBucket ? 'disabled' : ''}>${ICONS.arrowDown}</button>
                                `
                                : ''
                            }
                            <button class="icon-btn sm" data-action="edit-activity" data-id="${escapeHtml(act.id)}" title="Edit" aria-label="Edit ${escapeHtml(act.name)}">${ICONS.edit}</button>
                            <button class="icon-btn sm" data-action="archive-activity" data-id="${escapeHtml(act.id)}" title="Archive (keeps history)" aria-label="Archive ${escapeHtml(act.name)}">${ICONS.archive}</button>
                            <button class="icon-btn sm" data-action="request-delete" data-id="${escapeHtml(act.id)}" title="Delete" aria-label="Delete ${escapeHtml(act.name)}">${ICONS.trash}</button>
                          `
                      }
                    </div>
                  </div>
                `;
              })
              .join('')}
          </div>
        `
        : ''
    }

    ${
      archived.length > 0
        ? `
          <div class="disclosure-box">
            <button class="disclosure-toggle" data-action="toggle-archived-manage">
              <span>${ui.showArchivedManage ? '▾' : '▸'} Archived activities (${archived.length})</span>
            </button>
            ${
              ui.showArchivedManage
                ? `
                  <div class="manage-list" style="margin-top: 10px;">
                    ${archived
                      .map(
                        (act) => `
                          <div class="manage-row">
                            <div class="manage-main">
                              <div class="manage-title-row">
                                <span class="manage-title" style="color: var(--text-muted);">${escapeHtml(act.name)}</span>
                                <span class="archived-tag">Archived${act.archivedAt ? ` ${escapeHtml(formatShortDate(act.archivedAt))}` : ''}</span>
                              </div>
                            </div>
                            <div class="manage-actions">
                              <button class="btn btn-sm" data-action="archive-activity" data-id="${escapeHtml(act.id)}">Restore</button>
                              <button class="btn btn-sm btn-danger" data-action="confirm-delete" data-id="${escapeHtml(act.id)}">Delete</button>
                            </div>
                          </div>
                        `,
                      )
                      .join('')}
                  </div>
                `
                : ''
            }
          </div>
        `
        : ''
    }
  `;
}

function renderHistoryView(): string {
  const todayKey = getTodayDateKey();
  const hasArchived = state.activities.some((a) => a.archived);
  const summary = computeOverallHistory(
    state,
    ui.historyRange,
    ui.historySort,
    ui.historyIncludeArchived,
    todayKey,
  );

  const rangeLabels: Array<{ key: HistoryRangeKey; label: string }> = [
    { key: '7d', label: '7D' },
    { key: '30d', label: '30D' },
    { key: '90d', label: '90D' },
    { key: 'all', label: 'All time' },
  ];

  const overallClass = formatRateClass(summary.overallRate);

  return `
    <div class="page-header">
      <div>
        <h1 class="page-title">History</h1>
        <p class="page-subtitle">Historical completion rate per activity across scheduled days.</p>
      </div>
    </div>

    <div class="history-controls">
      <div class="segmented" role="tablist" aria-label="Time range">
        ${rangeLabels
          .map(
            (r) => `
              <button
                id="range-${r.key}"
                class="seg-btn ${ui.historyRange === r.key ? 'active' : ''}"
                data-action="set-history-range"
                data-range="${r.key}"
              >
                ${r.label}
              </button>
            `,
          )
          .join('')}
      </div>

      <div class="history-right-controls">
        ${
          hasArchived
            ? `
              <label class="checkbox-label">
                <input
                  type="checkbox"
                  id="history-include-archived"
                  ${ui.historyIncludeArchived ? 'checked' : ''}
                />
                <span>Include archived</span>
              </label>
            `
            : ''
        }
        <select id="history-sort-select" class="select-input" aria-label="Sort activities">
          <option value="schedule" ${ui.historySort === 'schedule' ? 'selected' : ''}>Sort: Schedule</option>
          <option value="rate-desc" ${ui.historySort === 'rate-desc' ? 'selected' : ''}>Sort: Highest rate</option>
          <option value="rate-asc" ${ui.historySort === 'rate-asc' ? 'selected' : ''}>Sort: Lowest rate</option>
          <option value="name" ${ui.historySort === 'name' ? 'selected' : ''}>Sort: Name</option>
        </select>
      </div>
    </div>

    ${
      summary.perActivity.length === 0
        ? `
          <div class="card empty-state">
            <div class="empty-icon">${ICONS.sparkles}</div>
            <h2 class="empty-title">No history yet</h2>
            <p class="empty-text">
              Add your daily activities and check them off to see per-activity completion rates, streaks, and day-by-day consistency here.
            </p>
            <div class="empty-actions">
              <button class="btn btn-primary" data-action="open-new-activity">${ICONS.plus} Add activity</button>
              <button class="btn" data-action="load-sample">Try a sample routine</button>
            </div>
          </div>
        `
        : `
          <div class="summary-strip">
            <div class="card stat-card">
              <div class="stat-label">Overall Rate</div>
              <div class="stat-value tabular rate-pct ${overallClass}">
                ${summary.overallRate !== null ? `${summary.overallRate.toFixed(summary.overallRate % 1 === 0 ? 0 : 1)}%` : '—'}
              </div>
              <div class="stat-detail">${escapeHtml(formatShortDate(summary.rangeStart))} – Today</div>
            </div>

            <div class="card stat-card">
              <div class="stat-label">Check-ins</div>
              <div class="stat-value tabular">${summary.totalCompleted} <span style="font-size: 16px; color: var(--text-muted); font-weight: 600;">/ ${summary.totalScheduled}</span></div>
              <div class="stat-detail">Completed of scheduled</div>
            </div>

            <div class="card stat-card">
              <div class="stat-label">Perfect Days</div>
              <div class="stat-value tabular">${summary.perfectDays} <span style="font-size: 16px; color: var(--text-muted); font-weight: 600;">/ ${summary.activeDaysInRange}</span></div>
              <div class="stat-detail">Days with 100% done</div>
            </div>
          </div>

          <div class="history-list">
            ${summary.perActivity
              .map((item) => {
                const rateCls = formatRateClass(item.completionRate);
                const rateDisplay =
                  item.completionRate !== null
                    ? `${item.completionRate.toFixed(item.completionRate % 1 === 0 ? 0 : 1)}%`
                    : '—';
                const cols = item.recentCells.length;

                return `
                  <article class="card history-card" data-activity-id="${escapeHtml(item.activity.id)}">
                    <div class="history-card-top">
                      <div class="history-name-block">
                        <div class="history-name">
                          <span>${escapeHtml(item.activity.name)}</span>
                          ${item.activity.archived ? `<span class="archived-tag">Archived</span>` : ''}
                        </div>
                        <div class="history-sub">
                          <span>${escapeHtml(formatRepeatRule(item.activity.repeat))}</span>
                          ${item.activity.time ? `<span>·</span><span>${escapeHtml(formatTime12h(item.activity.time))}</span>` : ''}
                          <span>·</span>
                          <span>Streak: <strong class="tabular">${item.currentStreak}</strong> (best <span class="tabular">${item.bestStreak}</span>)</span>
                        </div>
                      </div>

                      <div class="rate-callout">
                        <div class="rate-pct tabular ${rateCls}">${rateDisplay}</div>
                        <div class="rate-fraction tabular">${item.completedScheduledDays} / ${item.scheduledDays} scheduled</div>
                      </div>
                    </div>

                    <div class="rate-bar-track">
                      <div class="rate-bar-fill ${rateCls}" style="width: ${item.completionRate ?? 0}%"></div>
                    </div>

                    <div class="history-strip-wrap">
                      <div class="day-strip" style="grid-template-columns: repeat(${cols}, minmax(0, 1fr));">
                        ${item.recentCells
                          .map((cell) => {
                            const statusText =
                              cell.status === 'completed'
                                ? 'Completed (click to undo)'
                                : cell.status === 'missed'
                                  ? 'Missed (click to mark done)'
                                  : cell.status === 'unscheduled'
                                    ? 'Not scheduled'
                                    : cell.status === 'before-start'
                                      ? 'Before start date'
                                      : 'Archived';
                            const interactive =
                              cell.status === 'completed' || cell.status === 'missed';
                            const dayLetter = WEEKDAYS[cell.weekday].letter;

                            return `
                              <button
                                type="button"
                                class="day-cell ${cell.status} ${interactive ? 'interactive' : ''}"
                                title="${escapeHtml(`${formatShortDate(cell.date)} — ${statusText}`)}"
                                ${
                                  interactive
                                    ? `data-action="toggle-history-cell" data-id="${escapeHtml(item.activity.id)}" data-date="${escapeHtml(cell.date)}"`
                                    : 'disabled'
                                }
                              >
                                ${cols <= 14 ? dayLetter : ''}
                              </button>
                            `;
                          })
                          .join('')}
                      </div>

                      <div class="history-footer">
                        <span>Last ${cols} days · click a scheduled day to toggle</span>
                        <span class="history-legend">
                          <span class="legend-item"><span class="legend-swatch done"></span> Done</span>
                          <span class="legend-item"><span class="legend-swatch missed"></span> Missed</span>
                          <span class="legend-item"><span class="legend-swatch off"></span> Off day</span>
                        </span>
                      </div>
                    </div>
                  </article>
                `;
              })
              .join('')}
          </div>
        `
    }
  `;
}

function renderDriveModal(): string {
  if (!ui.showDriveModal) return '';
  const cfg = getGoogleConfig();
  const isSignedIn = Boolean(authSession);

  return `
    <div class="modal-backdrop" data-action="close-modal">
      <div class="modal-card" role="dialog" aria-modal="true" aria-labelledby="drive-modal-title" data-stop-prop="true">
        <div class="modal-header">
          <h2 id="drive-modal-title" class="modal-title">Google Drive Sync</h2>
          <button class="icon-btn sm" data-action="close-modal" aria-label="Close modal">${ICONS.close}</button>
        </div>

        ${
          ui.driveError
            ? `<div class="notice-banner error"><span>${escapeHtml(ui.driveError)}</span></div>`
            : ''
        }

        ${
          isSignedIn
            ? `
              <div class="account-card">
                <div class="account-info">
                  <div class="account-name">${escapeHtml(userProfile?.name || 'Google Account')}</div>
                  <div class="account-email">
                    ${escapeHtml(userProfile?.email || 'Connected via Google Drive')}
                    ${driveFile ? ` · <a href="https://drive.google.com/file/d/${encodeURIComponent(driveFile.id)}/view" target="_blank" rel="noopener noreferrer">${escapeHtml(driveFile.name)}</a>` : ''}
                  </div>
                </div>
                <span class="sync-dot ${syncStatus}" title="Status: ${syncStatus}"></span>
              </div>

              <div class="modal-actions">
                ${
                  syncStatus === 'expired'
                    ? `<button class="btn btn-primary" data-action="google-signin">${ICONS.googleG} Reconnect Google</button>`
                    : `<button class="btn btn-primary" data-action="sync-now">Sync now</button>`
                }
                <button class="btn btn-danger" data-action="google-signout">Sign out</button>
              </div>
            `
            : `
              <p class="modal-text">
                Sign in with your Google account to automatically store and sync your activities and history privately in your own Google Drive (<span class="code-inline">dailies-data.json</span>).
              </p>
              <div class="modal-actions">
                <button
                  id="modal-google-signin-btn"
                  class="btn btn-primary"
                  data-action="google-signin"
                  ${!cfg.clientId && !cfg.authWorkerUrl ? 'disabled' : ''}
                >
                  ${ICONS.googleG} Sign in with Google
                </button>
              </div>
              ${
                !cfg.clientId && !cfg.authWorkerUrl
                  ? `<p class="field-hint" style="margin-top: 10px;">Configure your Google OAuth Client ID below (or set <span class="code-inline">VITE_GOOGLE_CLIENT_ID</span> in GitHub repo variables) to enable Sign-In.</p>`
                  : ''
              }
            `
        }

        <div class="modal-section">
          <details class="setup-details" ${!cfg.clientId && !cfg.authWorkerUrl ? 'open' : ''}>
            <summary>Google OAuth Configuration${cfg.fromEnv ? ' (loaded from deploy env)' : ''}</summary>
            <ol class="setup-steps">
              <li>Open Google Cloud Console → <strong>APIs &amp; Services → Credentials</strong> and enable the <strong>Google Drive API</strong>.</li>
              <li>Create or reuse a <strong>Web application</strong> OAuth Client ID and add <span class="code-inline">https://dailies.davidrayfu.com</span> (and <span class="code-inline">http://localhost:5173</span>) under <strong>Authorized JavaScript origins</strong>.</li>
              <li>Paste your Client ID below (or set <span class="code-inline">VITE_GOOGLE_CLIENT_ID</span> in GitHub Actions Variables).</li>
            </ol>

            <form id="google-config-form" style="display: flex; flex-direction: column; gap: 10px;">
              <div class="field">
                <label class="field-label" for="cfg-client-id">Google OAuth Client ID</label>
                <input
                  id="cfg-client-id"
                  class="input"
                  type="text"
                  placeholder="1234567890-abc....apps.googleusercontent.com"
                  value="${escapeHtml(cfg.clientId)}"
                />
              </div>
              <div class="field">
                <label class="field-label" for="cfg-worker-url">Auth Worker URL (optional, for persistent sign-in)</label>
                <input
                  id="cfg-worker-url"
                  class="input"
                  type="url"
                  placeholder="https://dailies-auth.<subdomain>.workers.dev"
                  value="${escapeHtml(cfg.authWorkerUrl)}"
                />
              </div>
              <div class="modal-actions">
                <button type="submit" class="btn btn-sm btn-primary">Save config</button>
                <button type="button" class="btn btn-sm btn-ghost" data-action="clear-google-config">Reset override</button>
              </div>
            </form>
          </details>
        </div>

        <div class="modal-section">
          <div class="field-label" style="margin-bottom: 8px;">Backup &amp; Portability</div>
          <div class="modal-actions">
            <button class="btn btn-sm" data-action="export-json">Export JSON</button>
            <label class="btn btn-sm" for="import-json-input" style="cursor: pointer;">Import JSON</label>
            <input id="import-json-input" type="file" accept="application/json,.json" class="sr-only" />
          </div>
        </div>
      </div>
    </div>
  `;
}

function renderMergeModal(): string {
  if (!ui.pendingMerge) return '';
  const isConflict = ui.pendingMerge.mode === 'conflict';
  const localCount = state.activities.length;
  const remoteCount = ui.pendingMerge.remoteState.activities.length;

  return `
    <div class="modal-backdrop">
      <div class="modal-card" role="dialog" aria-modal="true" aria-labelledby="merge-modal-title">
        <div class="modal-header">
          <h2 id="merge-modal-title" class="modal-title">
            ${isConflict ? 'Google Drive File Updated' : 'Sync Local & Google Drive Data'}
          </h2>
        </div>

        <p class="modal-text">
          ${
            isConflict
              ? `Your <span class="code-inline">dailies-data.json</span> file in Google Drive changed in another tab or device (${remoteCount} activities in Drive vs ${localCount} locally). How would you like to proceed?`
              : `You have ${localCount} ${localCount === 1 ? 'activity' : 'activities'} saved in this browser and ${remoteCount} in Google Drive. How would you like to combine them?`
          }
        </p>

        <div class="modal-actions" style="flex-direction: column; align-items: stretch;">
          <button class="btn btn-primary" data-action="resolve-merge" data-choice="merge">
            Merge both (recommended)
          </button>
          <button class="btn" data-action="resolve-merge" data-choice="remote">
            Use Google Drive version
          </button>
          <button class="btn btn-danger" data-action="resolve-merge" data-choice="local">
            Keep this browser's version &amp; overwrite Drive
          </button>
        </div>
      </div>
    </div>
  `;
}

function render(): void {
  const showBanner =
    syncStatus === 'expired'
      ? `
        <div class="notice-banner warning">
          <span>Your Google Drive session expired. Changes are saved locally until you reconnect.</span>
          <button class="btn btn-sm btn-primary" data-action="google-signin">Reconnect</button>
        </div>
      `
      : '';

  let viewHtml = '';
  if (ui.view === 'today') viewHtml = renderTodayView();
  else if (ui.view === 'activities') viewHtml = renderActivitiesView();
  else viewHtml = renderHistoryView();

  appEl.innerHTML = `
    <div class="app-shell">
      ${renderHeader()}
      <main class="main-content">
        ${showBanner}
        ${viewHtml}
      </main>
      <footer class="footer">
        <span>dailies.davidrayfu.com · Private local &amp; Google Drive storage</span>
        <a href="/privacy.html">Privacy Policy</a>
      </footer>
      ${renderDriveModal()}
      ${renderMergeModal()}
      ${ui.toastMessage ? `<div class="toast" role="status">${escapeHtml(ui.toastMessage)}</div>` : ''}
    </div>
  `;
}

/* ===== Event Delegation ===== */

appEl.addEventListener('click', (e) => {
  const target = e.target as HTMLElement;
  const actionEl = target.closest<HTMLElement>('[data-action]');
  if (!actionEl) return;

  const action = actionEl.dataset.action;

  if (action === 'close-modal') {
    if (target.closest('[data-stop-prop="true"]') && actionEl.classList.contains('modal-backdrop')) {
      return;
    }
    ui.showDriveModal = false;
    render();
    return;
  }

  if (action === 'nav') {
    const view = actionEl.dataset.view as ViewKey;
    if (view === 'today' || view === 'activities' || view === 'history') {
      ui.view = view;
      ui.deleteConfirmId = null;
      render();
    }
    return;
  }

  if (action === 'toggle-theme') {
    toggleTheme();
    return;
  }

  if (action === 'open-drive-modal') {
    ui.showDriveModal = true;
    render();
    return;
  }

  if (action === 'google-signin') {
    void handleSignInClick();
    return;
  }

  if (action === 'google-signout') {
    void handleSignOut();
    return;
  }

  if (action === 'sync-now') {
    void connectAndSyncDrive();
    return;
  }

  if (action === 'clear-google-config') {
    clearGoogleConfigOverride();
    showToast('Cleared local Google config override');
    render();
    return;
  }

  if (action === 'export-json') {
    exportStateJson();
    return;
  }

  if (action === 'resolve-merge') {
    const choice = actionEl.dataset.choice as 'merge' | 'remote' | 'local';
    if (choice) void resolveMergeChoice(choice);
    return;
  }

  if (action === 'step-date') {
    const delta = Number(actionEl.dataset.delta || '0');
    const next = addDays(ui.selectedDate, delta);
    const today = getTodayDateKey();
    if (next <= today) {
      ui.selectedDate = next;
      render();
    }
    return;
  }

  if (action === 'jump-today') {
    ui.selectedDate = getTodayDateKey();
    render();
    return;
  }

  if (action === 'toggle-complete') {
    const id = actionEl.dataset.id;
    if (id) {
      commitState(toggleCompletion(state, ui.selectedDate, id));
    }
    return;
  }

  if (action === 'toggle-unscheduled') {
    ui.showUnscheduledToday = !ui.showUnscheduledToday;
    render();
    return;
  }

  if (action === 'load-sample') {
    loadSampleRoutine();
    return;
  }

  if (action === 'open-new-activity') {
    openNewActivityForm();
    return;
  }

  if (action === 'edit-activity') {
    const id = actionEl.dataset.id;
    if (id) openEditActivityForm(id);
    return;
  }

  if (action === 'cancel-form') {
    ui.showAddForm = false;
    ui.draft = createBlankDraft();
    render();
    return;
  }

  if (action === 'set-repeat-type') {
    const rep = actionEl.dataset.repeat;
    if (rep === 'daily' || rep === 'weekdays') {
      ui.draft.repeatType = rep;
      ui.draft.error = '';
      render();
    }
    return;
  }

  if (action === 'toggle-weekday') {
    const day = Number(actionEl.dataset.day) as Weekday;
    if (ui.draft.days.includes(day)) {
      ui.draft.days = ui.draft.days.filter((d) => d !== day);
    } else {
      ui.draft.days = [...ui.draft.days, day].sort((a, b) => a - b);
    }
    ui.draft.error = '';
    render();
    return;
  }

  if (action === 'preset-days') {
    const days = (actionEl.dataset.days || '')
      .split(',')
      .map((s) => Number(s) as Weekday)
      .filter((n) => n >= 0 && n <= 6);
    ui.draft.days = days;
    ui.draft.error = '';
    render();
    return;
  }

  if (action === 'move-up') {
    const id = actionEl.dataset.id;
    if (id) moveActivityOrder(id, -1);
    return;
  }

  if (action === 'move-down') {
    const id = actionEl.dataset.id;
    if (id) moveActivityOrder(id, 1);
    return;
  }

  if (action === 'archive-activity') {
    const id = actionEl.dataset.id;
    if (id) toggleArchiveActivity(id);
    return;
  }

  if (action === 'request-delete') {
    ui.deleteConfirmId = actionEl.dataset.id || null;
    render();
    return;
  }

  if (action === 'cancel-delete') {
    ui.deleteConfirmId = null;
    render();
    return;
  }

  if (action === 'confirm-delete') {
    const id = actionEl.dataset.id;
    if (id) deleteActivityPermanently(id);
    return;
  }

  if (action === 'toggle-archived-manage') {
    ui.showArchivedManage = !ui.showArchivedManage;
    render();
    return;
  }

  if (action === 'set-history-range') {
    const range = actionEl.dataset.range as HistoryRangeKey;
    if (range) {
      ui.historyRange = range;
      render();
    }
    return;
  }

  if (action === 'toggle-history-cell') {
    const id = actionEl.dataset.id;
    const date = actionEl.dataset.date;
    if (id && date) {
      commitState(toggleCompletion(state, date, id));
    }
    return;
  }
});

appEl.addEventListener('input', (e) => {
  const target = e.target as HTMLInputElement;
  if (target.id === 'activity-name-input') {
    ui.draft.name = target.value;
    ui.draft.error = '';
  } else if (target.id === 'activity-time-input') {
    ui.draft.time = target.value;
    ui.draft.error = '';
  } else if (target.id === 'activity-start-input') {
    ui.draft.startDate = target.value;
  } else if (target.id === 'activity-notes-input') {
    ui.draft.notes = target.value;
  }
});

appEl.addEventListener('change', (e) => {
  const target = e.target as HTMLInputElement | HTMLSelectElement;
  if (target.id === 'history-sort-select') {
    ui.historySort = target.value as HistorySortKey;
    render();
  } else if (target.id === 'history-include-archived') {
    ui.historyIncludeArchived = (target as HTMLInputElement).checked;
    render();
  } else if (target.id === 'import-json-input') {
    const file = (target as HTMLInputElement).files?.[0];
    if (file) importStateFile(file);
  }
});

appEl.addEventListener('submit', (e) => {
  const form = e.target as HTMLFormElement;
  if (form.id === 'activity-form') {
    e.preventDefault();
    saveDraftActivity();
  } else if (form.id === 'google-config-form') {
    e.preventDefault();
    const clientInput = document.getElementById('cfg-client-id') as HTMLInputElement | null;
    const workerInput = document.getElementById('cfg-worker-url') as HTMLInputElement | null;
    saveGoogleConfigOverride(clientInput?.value || '', workerInput?.value || '');
    ui.driveError = null;
    showToast('Saved Google OAuth configuration');
    render();
  }
});

window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && ui.showDriveModal) {
    ui.showDriveModal = false;
    render();
  }
});

// Flush any pending debounced save immediately when switching away from the tab
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden' && saveTimer !== null && authSession && driveFile) {
    clearSyncTimers();
    void pushStateToDrive(false);
  }
});

// Auto-refresh from Drive when returning to the tab (only when idle with no unsaved edits)
window.addEventListener('focus', () => {
  if (
    authSession &&
    driveFile &&
    syncStatus === 'synced' &&
    !isSyncInFlight &&
    saveTimer === null &&
    retryTimer === null &&
    localRevision === syncedRevision
  ) {
    void connectAndSyncDrive({ silent: true });
  }
});

/* ===== Boot ===== */

async function bootstrap(): Promise<void> {
  initTheme();

  // Handle redirect hash from optional Cloudflare Worker OAuth flow
  const hashResult = consumeWorkerAuthHash();
  if (hashResult?.auth) {
    authSession = hashResult.auth;
    saveAuthSession(authSession);
    render();
    await connectAndSyncDrive();
    return;
  }
  if (hashResult?.error) {
    ui.driveError = `Google sign-in error: ${hashResult.error}`;
    ui.showDriveModal = true;
    render();
    return;
  }

  render();

  // Resume existing Google Drive session if valid (or refreshable via Worker)
  if (authSession) {
    const cfg = getGoogleConfig();
    if (Date.now() < authSession.expiresAt || (authSession.session && cfg.authWorkerUrl)) {
      await connectAndSyncDrive({ silent: true });
    } else if (driveFile) {
      syncStatus = 'expired';
      render();
    }
  }
}

void bootstrap();
