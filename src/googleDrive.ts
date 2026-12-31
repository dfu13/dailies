import { computeStateFingerprint, normalizeState } from './model';
import type {
  ConnectedDriveFile,
  DailiesState,
  GoogleUserProfile,
  StoredAuthSession,
} from './types';

export const DRIVE_FILE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
export const DRIVE_FILE_NAME = 'dailies-data.json';

export class GoogleApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = 'GoogleApiError';
    this.status = status;
  }
}

export class DriveConflictError extends Error {
  remoteState: DailiesState;
  remoteFingerprint: string;
  remoteFile: ConnectedDriveFile;
  constructor(remoteState: DailiesState, remoteFingerprint: string, remoteFile: ConnectedDriveFile) {
    super('Your Dailies Drive file was updated on another device or tab.');
    this.name = 'DriveConflictError';
    this.remoteState = remoteState;
    this.remoteFingerprint = remoteFingerprint;
    this.remoteFile = remoteFile;
  }
}

declare global {
  interface Window {
    google?: {
      accounts?: {
        oauth2?: {
          initTokenClient: (config: {
            client_id: string;
            scope: string;
            callback: (resp: {
              access_token?: string;
              expires_in?: number;
              error?: string;
              error_description?: string;
            }) => void;
            error_callback?: (err: { type?: string; message?: string }) => void;
          }) => {
            requestAccessToken: (override?: { prompt?: string }) => void;
          };
          revoke: (token: string, done?: () => void) => void;
        };
      };
    };
  }
}

function waitFor(check: () => boolean, timeoutMs = 8000): Promise<void> {
  if (check()) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const timer = window.setInterval(() => {
      if (check()) {
        window.clearInterval(timer);
        resolve();
      } else if (Date.now() - start > timeoutMs) {
        window.clearInterval(timer);
        reject(
          new Error(
            'Google Identity script failed to load. Check your internet connection or ad blocker.',
          ),
        );
      }
    }, 80);
  });
}

export async function signInWithGoogle(
  clientId: string,
  prompt: '' | 'consent' | 'select_account' = '',
): Promise<{ accessToken: string; expiresAt: number }> {
  if (!clientId) {
    throw new Error('Google OAuth Client ID is not configured yet.');
  }
  await waitFor(() => Boolean(window.google?.accounts?.oauth2));

  return new Promise((resolve, reject) => {
    const tokenClient = window.google!.accounts!.oauth2!.initTokenClient({
      client_id: clientId,
      scope: DRIVE_FILE_SCOPE,
      callback: (resp) => {
        if (resp.error || !resp.access_token) {
          reject(new Error(resp.error_description || resp.error || 'Google sign-in failed'));
          return;
        }
        const ttlSec = typeof resp.expires_in === 'number' ? resp.expires_in : 3600;
        resolve({
          accessToken: resp.access_token,
          expiresAt: Date.now() + Math.max(60, ttlSec - 120) * 1000,
        });
      },
      error_callback: (err) => {
        reject(new Error(err.message || err.type || 'Google sign-in popup was closed'));
      },
    });

    tokenClient.requestAccessToken({ prompt });
  });
}

export function revokeGoogleToken(accessToken: string | null): void {
  if (accessToken && window.google?.accounts?.oauth2) {
    try {
      window.google.accounts.oauth2.revoke(accessToken);
    } catch {
      // ignore
    }
  }
}

export function startWorkerSignIn(workerUrl: string): void {
  const loginUrl = new URL(`${workerUrl.replace(/\/+$/, '')}/auth/login`);
  loginUrl.searchParams.set('origin', window.location.origin);
  loginUrl.searchParams.set('returnPath', `${window.location.pathname}${window.location.search}`);
  window.location.assign(loginUrl.toString());
}

export function consumeWorkerAuthHash(): { auth?: StoredAuthSession; error?: string } | null {
  const rawHash = window.location.hash || '';
  const authPrefix = rawHash.startsWith('#dailies_auth=')
    ? '#dailies_auth='
    : rawHash.startsWith('#veli_auth=')
      ? '#veli_auth='
      : null;
  const errPrefix = rawHash.startsWith('#dailies_auth_error=')
    ? '#dailies_auth_error='
    : rawHash.startsWith('#veli_auth_error=')
      ? '#veli_auth_error='
      : null;

  if (!authPrefix && !errPrefix) {
    return null;
  }

  // Strip sensitive token payload from URL bar immediately
  try {
    window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}`);
  } catch {
    // ignore
  }

  if (errPrefix) {
    return { error: decodeURIComponent(rawHash.slice(errPrefix.length)) };
  }

  try {
    const b64url = rawHash.slice(authPrefix!.length);
    const b64 = b64url.replace(/-/g, '+').replace(/_/g, '/');
    const pad = b64.length % 4 === 0 ? '' : '='.repeat(4 - (b64.length % 4));
    const binary = atob(b64 + pad);
    const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
    const json = new TextDecoder().decode(bytes);
    const parsed = JSON.parse(json) as Partial<StoredAuthSession>;

    if (typeof parsed.accessToken === 'string' && typeof parsed.expiresAt === 'number') {
      return {
        auth: {
          accessToken: parsed.accessToken,
          expiresAt: parsed.expiresAt,
          session: typeof parsed.session === 'string' ? parsed.session : '',
        },
      };
    }
  } catch {
    return { error: 'Could not decode Google sign-in response.' };
  }
  return { error: 'Incomplete Google sign-in response.' };
}

export async function refreshWorkerSession(
  workerUrl: string,
  session: string,
): Promise<StoredAuthSession> {
  const res = await fetch(`${workerUrl.replace(/\/+$/, '')}/auth/refresh`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ session }),
  });

  const data = (await res.json().catch(() => ({}))) as {
    accessToken?: string;
    expiresAt?: number;
    session?: string;
    error?: string;
    detail?: string;
  };

  if (!res.ok || !data.accessToken || !data.expiresAt) {
    throw new GoogleApiError(
      data.detail || data.error || 'Session refresh expired. Please sign in again.',
      res.status || 401,
    );
  }

  return {
    accessToken: data.accessToken,
    expiresAt: data.expiresAt,
    session: data.session || session,
  };
}

export async function logoutWorkerSession(workerUrl: string, session: string): Promise<void> {
  if (!workerUrl || !session) return;
  try {
    await fetch(`${workerUrl.replace(/\/+$/, '')}/auth/logout`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ session }),
    });
  } catch {
    // best-effort logout
  }
}

async function driveFetch<T>(
  url: string,
  accessToken: string,
  init: RequestInit = {},
): Promise<T> {
  const headers = new Headers(init.headers || {});
  headers.set('Authorization', `Bearer ${accessToken}`);

  const res = await fetch(url, { ...init, headers, cache: 'no-store' });
  if (!res.ok) {
    let msg = `Google Drive request failed (${res.status})`;
    try {
      const errJson = (await res.json()) as { error?: { message?: string } };
      if (errJson.error?.message) msg = errJson.error.message;
    } catch {
      // ignore non-JSON body
    }
    throw new GoogleApiError(msg, res.status);
  }
  return (await res.json()) as T;
}

export async function fetchDriveUserProfile(
  accessToken: string,
): Promise<GoogleUserProfile | null> {
  try {
    const data = await driveFetch<{
      user?: { displayName?: string; emailAddress?: string; photoLink?: string };
    }>(
      'https://www.googleapis.com/drive/v3/about?fields=user(displayName,emailAddress,photoLink)',
      accessToken,
    );
    if (data.user?.emailAddress || data.user?.displayName) {
      return {
        name: data.user.displayName || data.user.emailAddress || 'Google User',
        email: data.user.emailAddress || '',
        photoUrl: data.user.photoLink,
      };
    }
  } catch {
    // Non-fatal
  }
  return null;
}

export async function findDailiesDriveFile(
  accessToken: string,
): Promise<ConnectedDriveFile | null> {
  const q = encodeURIComponent(`name = '${DRIVE_FILE_NAME}' and trashed = false`);
  const url = `https://www.googleapis.com/drive/v3/files?q=${q}&spaces=drive&orderBy=modifiedTime%20desc&pageSize=5&fields=files(id,name,modifiedTime,headRevisionId)`;
  const data = await driveFetch<{
    files?: Array<{
      id?: string;
      name?: string;
      modifiedTime?: string;
      headRevisionId?: string;
    }>;
  }>(url, accessToken);

  const first = data.files?.[0];
  if (!first?.id) return null;
  return {
    id: first.id,
    name: first.name || DRIVE_FILE_NAME,
    modifiedTime: first.modifiedTime || '',
    headRevisionId: first.headRevisionId || '',
  };
}

export async function getDriveFileMeta(
  accessToken: string,
  fileId: string,
): Promise<ConnectedDriveFile> {
  const url = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?fields=id,name,modifiedTime,headRevisionId,trashed`;
  const data = await driveFetch<{
    id?: string;
    name?: string;
    modifiedTime?: string;
    headRevisionId?: string;
    trashed?: boolean;
  }>(url, accessToken);

  if (!data.id || data.trashed) {
    throw new GoogleApiError('Dailies file was deleted or trashed in Google Drive.', 404);
  }
  return {
    id: data.id,
    name: data.name || DRIVE_FILE_NAME,
    modifiedTime: data.modifiedTime || '',
    headRevisionId: data.headRevisionId || '',
  };
}

export async function readDailiesDriveFile(
  accessToken: string,
  fileId: string,
): Promise<{ file: ConnectedDriveFile; state: DailiesState; fingerprint: string }> {
  const file = await getDriveFileMeta(accessToken, fileId);
  const url = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`;
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${accessToken}` },
    cache: 'no-store',
  });

  if (!res.ok) {
    throw new GoogleApiError(`Failed to read Dailies file (${res.status})`, res.status);
  }

  let parsed: unknown = null;
  const text = await res.text();
  if (text.trim()) {
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new GoogleApiError('The dailies-data.json file in Drive contains invalid JSON.', 422);
    }
  }

  const state = normalizeState(parsed);
  return {
    file,
    state,
    fingerprint: computeStateFingerprint(state),
  };
}

export async function createDailiesDriveFile(
  accessToken: string,
  state: DailiesState,
): Promise<{ file: ConnectedDriveFile; fingerprint: string }> {
  const boundary = `dailies_boundary_${Date.now().toString(36)}`;
  const metadata = {
    name: DRIVE_FILE_NAME,
    mimeType: 'application/json',
    description: 'Daily activities and completion history for dailies.davidrayfu.com',
    appProperties: { app: 'dailies' },
  };
  const payloadJson = JSON.stringify(state, null, 2);

  const body =
    `--${boundary}\r\n` +
    `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
    `${JSON.stringify(metadata)}\r\n` +
    `--${boundary}\r\n` +
    `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
    `${payloadJson}\r\n` +
    `--${boundary}--`;

  const created = await driveFetch<{
    id: string;
    name: string;
    modifiedTime: string;
    headRevisionId?: string;
  }>(
    'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,modifiedTime,headRevisionId',
    accessToken,
    {
      method: 'POST',
      headers: {
        'Content-Type': `multipart/related; boundary=${boundary}`,
      },
      body,
    },
  );

  return {
    file: {
      id: created.id,
      name: created.name || DRIVE_FILE_NAME,
      modifiedTime: created.modifiedTime || '',
      headRevisionId: created.headRevisionId || '',
    },
    fingerprint: computeStateFingerprint(state),
  };
}

export async function saveDailiesDriveFile(
  accessToken: string,
  fileId: string,
  state: DailiesState,
  options?: {
    expectedHeadRevisionId?: string | null;
    expectedModifiedTime?: string | null;
    expectedFingerprint?: string | null;
    force?: boolean;
  },
): Promise<{ file: ConnectedDriveFile; fingerprint: string }> {
  const nextFingerprint = computeStateFingerprint(state);

  // Pre-write revision check: prefer immutable headRevisionId over modifiedTime
  if (!options?.force && (options?.expectedHeadRevisionId || options?.expectedModifiedTime)) {
    const latestMeta = await getDriveFileMeta(accessToken, fileId);
    const revChanged = options.expectedHeadRevisionId
      ? Boolean(latestMeta.headRevisionId && latestMeta.headRevisionId !== options.expectedHeadRevisionId)
      : Boolean(latestMeta.modifiedTime && latestMeta.modifiedTime !== options.expectedModifiedTime);

    if (revChanged) {
      const remote = await readDailiesDriveFile(accessToken, fileId);
      // If remote already matches what we're writing, skip redundant upload
      if (remote.fingerprint === nextFingerprint) {
        return { file: remote.file, fingerprint: remote.fingerprint };
      }
      // Only flag divergence if remote actually differs from our last synced snapshot
      if (options.expectedFingerprint && remote.fingerprint !== options.expectedFingerprint) {
        throw new DriveConflictError(remote.state, remote.fingerprint, remote.file);
      }
    }
  }

  const updated = await driveFetch<{
    id: string;
    name: string;
    modifiedTime: string;
    headRevisionId?: string;
  }>(
    `https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(fileId)}?uploadType=media&fields=id,name,modifiedTime,headRevisionId`,
    accessToken,
    {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json; charset=UTF-8',
      },
      body: JSON.stringify(state, null, 2),
    },
  );

  return {
    file: {
      id: updated.id,
      name: updated.name || DRIVE_FILE_NAME,
      modifiedTime: updated.modifiedTime || '',
      headRevisionId: updated.headRevisionId || '',
    },
    fingerprint: nextFingerprint,
  };
}
