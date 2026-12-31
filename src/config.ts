import type { ConnectedDriveFile, DailiesState, GoogleConfig, StoredAuthSession } from './types';
import { createEmptyState, normalizeState } from './model';

const LOCAL_STATE_KEY = 'dailies_state_v1';
const CONFIG_OVERRIDE_KEY = 'dailies_google_config_override_v1';
const AUTH_SESSION_KEY = 'dailies_auth_session_v1';
const DRIVE_FILE_META_KEY = 'dailies_drive_file_v1';
const THEME_KEY = 'dailies_theme_v1';

function normalizeUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, '');
}

export function loadLocalState(): DailiesState {
  try {
    const raw = window.localStorage.getItem(LOCAL_STATE_KEY);
    if (!raw) return createEmptyState();
    return normalizeState(JSON.parse(raw));
  } catch {
    return createEmptyState();
  }
}

export function saveLocalState(state: DailiesState): void {
  try {
    window.localStorage.setItem(LOCAL_STATE_KEY, JSON.stringify(state));
  } catch {
    // ignore quota errors
  }
}

export function getGoogleConfig(): GoogleConfig {
  const envClientId = (import.meta.env.VITE_GOOGLE_CLIENT_ID || '').trim();
  const envWorkerUrl = normalizeUrl(import.meta.env.VITE_AUTH_WORKER_URL || '');

  let override: Partial<GoogleConfig> = {};
  try {
    const raw = window.localStorage.getItem(CONFIG_OVERRIDE_KEY);
    if (raw) override = JSON.parse(raw) as Partial<GoogleConfig>;
  } catch {
    // ignore
  }

  return {
    clientId: (envClientId || override.clientId || '').trim(),
    authWorkerUrl: normalizeUrl(envWorkerUrl || override.authWorkerUrl || ''),
    fromEnv: Boolean(envClientId),
  };
}

export function saveGoogleConfigOverride(clientId: string, authWorkerUrl = ''): void {
  try {
    window.localStorage.setItem(
      CONFIG_OVERRIDE_KEY,
      JSON.stringify({
        clientId: clientId.trim(),
        authWorkerUrl: normalizeUrl(authWorkerUrl),
      }),
    );
  } catch {
    // ignore
  }
}

export function clearGoogleConfigOverride(): void {
  try {
    window.localStorage.removeItem(CONFIG_OVERRIDE_KEY);
  } catch {
    // ignore
  }
}

export function getSavedAuthSession(): StoredAuthSession | null {
  try {
    const raw = window.localStorage.getItem(AUTH_SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredAuthSession>;
    if (typeof parsed.accessToken === 'string' && typeof parsed.expiresAt === 'number') {
      return {
        accessToken: parsed.accessToken,
        expiresAt: parsed.expiresAt,
        session: typeof parsed.session === 'string' ? parsed.session : '',
      };
    }
  } catch {
    // ignore
  }
  return null;
}

export function saveAuthSession(auth: StoredAuthSession): void {
  try {
    window.localStorage.setItem(AUTH_SESSION_KEY, JSON.stringify(auth));
  } catch {
    // ignore
  }
}

export function clearSavedAuthSession(): void {
  try {
    window.localStorage.removeItem(AUTH_SESSION_KEY);
  } catch {
    // ignore
  }
}

const LAST_SYNCED_STATE_KEY = 'dailies_last_synced_state_v1';

export function loadLastSyncedState(): DailiesState | null {
  try {
    const raw = window.localStorage.getItem(LAST_SYNCED_STATE_KEY);
    if (!raw) return null;
    return normalizeState(JSON.parse(raw));
  } catch {
    return null;
  }
}

export function saveLastSyncedState(state: DailiesState): void {
  try {
    window.localStorage.setItem(LAST_SYNCED_STATE_KEY, JSON.stringify(state));
  } catch {
    // ignore quota errors
  }
}

export function clearLastSyncedState(): void {
  try {
    window.localStorage.removeItem(LAST_SYNCED_STATE_KEY);
  } catch {
    // ignore
  }
}

export function getSavedDriveFile(): ConnectedDriveFile | null {
  try {
    const raw = window.localStorage.getItem(DRIVE_FILE_META_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<ConnectedDriveFile>;
    if (typeof parsed.id === 'string' && parsed.id) {
      return {
        id: parsed.id,
        name: typeof parsed.name === 'string' && parsed.name ? parsed.name : 'dailies-data.json',
        modifiedTime: typeof parsed.modifiedTime === 'string' ? parsed.modifiedTime : '',
        headRevisionId: typeof parsed.headRevisionId === 'string' ? parsed.headRevisionId : '',
      };
    }
  } catch {
    // ignore
  }
  return null;
}

export function saveDriveFileMeta(file: ConnectedDriveFile): void {
  try {
    window.localStorage.setItem(DRIVE_FILE_META_KEY, JSON.stringify(file));
  } catch {
    // ignore
  }
}

export function clearSavedDriveFile(): void {
  try {
    window.localStorage.removeItem(DRIVE_FILE_META_KEY);
  } catch {
    // ignore
  }
}

export function getSavedTheme(): 'light' | 'dark' | null {
  try {
    const val = window.localStorage.getItem(THEME_KEY);
    if (val === 'light' || val === 'dark') return val;
  } catch {
    // ignore
  }
  return null;
}

export function saveTheme(theme: 'light' | 'dark'): void {
  try {
    window.localStorage.setItem(THEME_KEY, theme);
  } catch {
    // ignore
  }
}
