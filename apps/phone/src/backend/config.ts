import Constants from 'expo-constants';
import * as SecureStore from 'expo-secure-store';
import { File, Paths } from 'expo-file-system';
import { parsePairingPayload, validateBackendUrl, type HouseholdRole, type PrincipalKind, type Scope } from '../../../../shared/protocol';
import {
  flushTelemetry,
  logEvent,
  registerTelemetrySender,
  trackApi,
  trackEvent,
} from '../diagnostics';

/**
 * Backend pairing config — the ONLY place backend credentials live.
 *
 * The app bundle contains no backend URL secret and no shared app secret.
 * Pairing (Settings → Connect backend) redeems a one-time code against
 * the owner's own backend and receives a per-device token, stored in the
 * iOS Keychain via expo-secure-store with
 * AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: readable for background wake after
 * first unlock, never migrated to another device via backup.
 *
 * Unpaired is a first-class state: podcasts (direct RSS), bundled tracks,
 * and Files imports all work local-only. Pairing adds library streaming,
 * podcast-state sync, remote commands, and push wake.
 */

export interface BackendConfig {
  backendUrl: string;
  deviceToken: string;
  principalId: string;
  kind: PrincipalKind;
  name: string;
  scopes: Scope[];
}

const KEY = 'wavec.backend.v1';
/** Pre-rename storage key: in-place updates from the legacy build must
 *  keep pairing, so load falls back to it and migrates forward. */
const LEGACY_KEY = 'chubby-sound.backend.v1';
const STORE_OPTIONS: SecureStore.SecureStoreOptions = {
  keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
  // Derived from the bundle ID so forks get their own Keychain service;
  // the official build resolves to the same service as before.
  keychainService: `${Constants.expoConfig?.ios?.bundleIdentifier ?? 'com.example.wavec'}.backend`,
};

let cached: BackendConfig | null | undefined; // undefined = not loaded yet
let loadPromise: Promise<BackendConfig | null> | null = null;
const listeners = new Set<(config: BackendConfig | null) => void>();

export function onBackendConfigChange(listener: (config: BackendConfig | null) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function emit(): void {
  for (const listener of listeners) {
    try { listener(cached ?? null); } catch { /* listener bugs must not break pairing */ }
  }
}

/**
 * Keychain entries survive app deletion on iOS; Documents do not. A
 * first-launch marker file lets a reinstall start unpaired instead of
 * silently resurrecting a token the user thought they deleted.
 */
async function clearStaleKeychainOnReinstall(): Promise<void> {
  try {
    const marker = new File(Paths.document, 'backend-pairing-marker.txt');
    if (!marker.exists) {
      await SecureStore.deleteItemAsync(KEY, STORE_OPTIONS).catch(() => undefined);
      await SecureStore.deleteItemAsync(LEGACY_KEY, STORE_OPTIONS).catch(() => undefined);
      marker.create({ intermediates: true });
      await marker.write('1');
    }
  } catch {
    // Best effort; a surviving token is still revocable server-side.
  }
}

export function loadBackendConfig(): Promise<BackendConfig | null> {
  if (cached !== undefined) return Promise.resolve(cached);
  if (!loadPromise) {
    loadPromise = (async () => {
      await clearStaleKeychainOnReinstall();
      try {
        let raw = await SecureStore.getItemAsync(KEY, STORE_OPTIONS);
        if (!raw) {
          // Legacy build stored pairing under the old key; migrate it
          // forward so an in-place update never forces a re-pair.
          raw = await SecureStore.getItemAsync(LEGACY_KEY, STORE_OPTIONS);
          if (raw) {
            await SecureStore.setItemAsync(KEY, raw, STORE_OPTIONS).catch(() => undefined);
            await SecureStore.deleteItemAsync(LEGACY_KEY, STORE_OPTIONS).catch(() => undefined);
          }
        }
        if (!raw) {
          cached = null;
          return cached;
        }
        const parsed = JSON.parse(raw) as Partial<BackendConfig>;
        const url = typeof parsed.backendUrl === 'string' ? validateBackendUrl(parsed.backendUrl) : { ok: false };
        if (!url.ok || typeof parsed.deviceToken !== 'string' || typeof parsed.principalId !== 'string') {
          cached = null;
          return cached;
        }
        cached = {
          backendUrl: url.url!,
          deviceToken: parsed.deviceToken,
          principalId: parsed.principalId,
          kind: (parsed.kind ?? 'phone') as PrincipalKind,
          name: typeof parsed.name === 'string' ? parsed.name : 'Phone',
          scopes: Array.isArray(parsed.scopes) ? parsed.scopes : [],
        };
        return cached;
      } catch (err) {
        logEvent('backend-config-load-failed', String(err).slice(0, 160));
        cached = null;
        return cached;
      }
    })();
  }
  return loadPromise;
}

/** Synchronous peek for render paths; null until loadBackendConfig resolves. */
export function backendConfigSync(): BackendConfig | null {
  return cached ?? null;
}

export function authHeaders(config: BackendConfig): Record<string, string> {
  return { Authorization: `Bearer ${config.deviceToken}` };
}

// Telemetry upload: diagnostics owns the queue, this module owns the
// credential. The token is used here and never passed to diagnostics.
// 4xx (revoked/validation) drops the batch so a poison queue cannot
// retry forever; 429/5xx/network retry with diagnostics-side backoff.
registerTelemetrySender(async (batch) => {
  const config = await loadBackendConfig();
  if (!config) return { status: 'unpaired' };
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 10_000);
    let res: Response;
    try {
      res = await fetch(`${config.backendUrl}/v2/telemetry/batch`, {
        method: 'POST',
        headers: { ...authHeaders(config), 'Content-Type': 'application/json' },
        body: JSON.stringify(batch),
        signal: ctrl.signal,
      });
    } finally {
      clearTimeout(timer);
    }
    if (res.ok) return { status: 'sent', httpStatus: res.status };
    if (res.status === 429 || res.status >= 500) {
      return { status: 'retry', httpStatus: res.status };
    }
    return { status: 'drop', httpStatus: res.status };
  } catch {
    return { status: 'retry' };
  }
});

export type PairResult =
  | { ok: true; config: BackendConfig }
  | { ok: false; error: string };

/**
 * Redeem a pairing code/payload against a backend. The user confirms the
 * origin in Settings before this runs; the code travels in the POST body,
 * never in a URL.
 */
export async function pairWithBackend(input: {
  backendUrl: string;
  pairingInput: string;
  deviceName: string;
}): Promise<PairResult> {
  const payload = parsePairingPayload(input.pairingInput);
  if (!payload) return { ok: false, error: 'That does not look like a pairing code or payload.' };
  const rawUrl = payload.backend ?? input.backendUrl;
  const validated = validateBackendUrl(rawUrl);
  if (!validated.ok || !validated.url) {
    return { ok: false, error: 'Backend URL must be an https:// address with no query string.' };
  }
  const backendUrl = validated.url;
  const pairStartedAt = Date.now();
  try {
    const health = await fetch(`${backendUrl}/v2/health`);
    const healthBody = (await health.json().catch(() => null)) as { service?: string } | null;
    if (!health.ok || (healthBody?.service !== 'wavec' && healthBody?.service !== 'chubby-sound')) {
      return { ok: false, error: 'That address is not a WaveC backend.' };
    }
    const res = await fetch(`${backendUrl}/v2/pair/redeem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: payload.pairingCode, name: input.deviceName || 'Phone' }),
    });
    const body = (await res.json().catch(() => null)) as {
      principalId?: string; kind?: PrincipalKind; name?: string;
      scopes?: Scope[]; deviceToken?: string; error?: string;
    } | null;
    if (!res.ok || !body?.deviceToken || !body.principalId) {
      const reason = body?.error;
      return {
        ok: false,
        error: reason === 'expired'
          ? 'That pairing code expired. Create a fresh one and try again.'
          : reason === 'already-used'
            ? 'That pairing code was already used. Create a fresh one.'
            : reason === 'locked'
              ? 'Too many attempts on that code. Create a fresh one.'
              : 'Pairing failed. Check the backend URL and code, then try again.',
      };
    }
    const config: BackendConfig = {
      backendUrl,
      deviceToken: body.deviceToken,
      principalId: body.principalId,
      kind: body.kind ?? 'phone',
      name: body.name ?? input.deviceName ?? 'Phone',
      scopes: body.scopes ?? [],
    };
    await SecureStore.setItemAsync(KEY, JSON.stringify(config), STORE_OPTIONS);
    cached = config;
    loadPromise = Promise.resolve(config);
    logEvent('backend-paired', `${config.kind} ${config.principalId.slice(0, 12)}`);
    trackEvent('backend.paired', { outcome: 'succeeded', durationMs: Date.now() - pairStartedAt });
    emit();
    void flushTelemetry('paired');
    return { ok: true, config };
  } catch (err) {
    logEvent('backend-pair-failed', String(err).slice(0, 160));
    trackApi('pairing', pairStartedAt, false);
    return { ok: false, error: 'Could not reach that backend. Check the URL and your connection.' };
  }
}

/** Disconnect this device: forget the token locally. Server-side
 *  revocation is separate (Settings lists principals when paired). */
export async function disconnectBackend(): Promise<void> {
  try {
    await SecureStore.deleteItemAsync(KEY, STORE_OPTIONS);
    await SecureStore.deleteItemAsync(LEGACY_KEY, STORE_OPTIONS);
  } catch {
    // Still clear the in-memory copy below.
  }
  cached = null;
  loadPromise = Promise.resolve(null);
  logEvent('backend-disconnected');
  trackEvent('backend.disconnected', { outcome: 'observed' });
  emit();
}

export interface PrincipalInfo {
  principalId: string;
  kind: PrincipalKind;
  name: string;
  scopes: Scope[];
  createdAt: number;
  expiresAt: number | null;
  revokedAt: number | null;
  lastUsedAt: number | null;
  isSelf: boolean;
}

export async function listPrincipals(config: BackendConfig): Promise<PrincipalInfo[] | null> {
  try {
    const res = await fetch(`${config.backendUrl}/v2/admin/principals`, { headers: authHeaders(config) });
    if (!res.ok) return null;
    const body = (await res.json()) as { principals?: PrincipalInfo[] };
    return Array.isArray(body.principals) ? body.principals : null;
  } catch {
    return null;
  }
}

export async function revokePrincipal(config: BackendConfig, principalId: string): Promise<boolean> {
  try {
    const res = await fetch(`${config.backendUrl}/v2/admin/revoke`, {
      method: 'POST',
      headers: { ...authHeaders(config), 'Content-Type': 'application/json' },
      body: JSON.stringify({ principalId }),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export async function createPairingCode(
  config: BackendConfig, kind: PrincipalKind,
): Promise<{ pairingCode: string; payload: unknown; expiresAt: number } | null> {
  try {
    const res = await fetch(`${config.backendUrl}/v2/admin/pairing-codes`, {
      method: 'POST',
      headers: { ...authHeaders(config), 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind }),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as { pairingCode?: string; payload?: unknown; expiresAt?: number };
    if (!body.pairingCode) return null;
    return { pairingCode: body.pairingCode, payload: body.payload, expiresAt: body.expiresAt ?? 0 };
  } catch {
    return null;
  }
}

/** Reverse pairing: a device (watch) asked to pair and is showing a
 *  6-digit code; this phone approves/denies after the owner compares
 *  codes. The code is a comparison check, not a credential — the
 *  backend only delivers the token to the request's poll secret. */
export interface PendingPairRequest {
  requestId: string;
  userCode: string;
  deviceName: string;
  deviceType: string;
  createdAt: number;
  expiresAt: number;
}

export async function listPairRequests(
  config: BackendConfig,
): Promise<PendingPairRequest[] | null> {
  try {
    const res = await fetch(`${config.backendUrl}/v2/pair/requests`, {
      headers: authHeaders(config),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as { requests?: PendingPairRequest[] };
    return Array.isArray(body.requests) ? body.requests : null;
  } catch {
    return null;
  }
}

export async function decidePairRequest(
  config: BackendConfig, requestId: string, approve: boolean,
  binding?: { profileId?: string; role?: HouseholdRole },
): Promise<boolean> {
  try {
    const res = await fetch(
      `${config.backendUrl}/v2/pair/${approve ? 'approve' : 'deny'}`,
      {
        method: 'POST',
        headers: { ...authHeaders(config), 'Content-Type': 'application/json' },
        body: JSON.stringify({ requestId, ...(approve ? binding : undefined) }),
      },
    );
    return res.ok;
  } catch {
    return false;
  }
}

/** Household profiles: approval binds a device to a profile + role;
 *  kid/shared profiles may carry server-side allowlist restrictions. */
export interface HouseholdProfile {
  profileId: string;
  name: string;
  role: HouseholdRole;
  restrictions: { playlistIds?: string[]; trackIds?: string[] } | null;
  createdAt: number;
}

export async function listProfiles(config: BackendConfig): Promise<HouseholdProfile[] | null> {
  try {
    const res = await fetch(`${config.backendUrl}/v2/admin/profiles`, { headers: authHeaders(config) });
    if (!res.ok) return null;
    const body = (await res.json()) as { profiles?: HouseholdProfile[] };
    return Array.isArray(body.profiles) ? body.profiles : null;
  } catch { return null; }
}

export async function createProfile(
  config: BackendConfig, name: string, role: HouseholdRole,
): Promise<HouseholdProfile | null> {
  try {
    const res = await fetch(`${config.backendUrl}/v2/admin/profiles`, {
      method: 'POST',
      headers: { ...authHeaders(config), 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, role }),
    });
    if (!res.ok) return null;
    return (await res.json()) as HouseholdProfile;
  } catch { return null; }
}

/** Generate the printed recovery code (shown once; store on paper). */
export async function generateRecoveryCode(config: BackendConfig): Promise<string | null> {
  try {
    const res = await fetch(`${config.backendUrl}/v2/admin/recovery-code`, {
      method: 'POST', headers: authHeaders(config),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as { recoveryCode?: string };
    return body.recoveryCode ?? null;
  } catch { return null; }
}
