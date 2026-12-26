import { useCallback, useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { BlurView } from 'expo-blur';
import { parsePairingPayload, validateBackendUrl, type PrincipalKind } from '../../../../shared/protocol';
import { PAIRING_KIND_OPTIONS, pairingKindHint, pairingKindLabel } from '../logic/pairingKinds';
import {
  createPairingCode,
  decidePairRequest,
  disconnectBackend,
  listPairRequests,
  listPrincipals,
  listProfiles,
  loadBackendConfig,
  onBackendConfigChange,
  pairWithBackend,
  revokePrincipal,
  type BackendConfig,
  type PendingPairRequest,
  type HouseholdProfile,
  type PrincipalInfo,
} from '../backend/config';
import { loadTelemetryOptIn, setTelemetryOptIn } from '../diagnostics';

/**
 * Backend settings: connect/disconnect this phone, pair an assistant or
 * watch, list/revoke principals. Unpaired is fully usable local-only;
 * pairing adds library streaming, podcast sync, remote commands, push.
 *
 * The pairing flow shows the backend origin for confirmation before
 * redeeming — a malicious QR/payload must not silently point the app at
 * someone else's server.
 */

const CREAM = '#fff4e0';
const INK = '#241407';
const MUTED = 'rgba(255,244,224,0.78)';
const ACCENT = '#ff5a76';
const TEAL = '#6fd3c9';
const BORDER = 'rgba(255,244,224,0.16)';

export default function BackendSettings({
  visible,
  onClose,
  notice,
  initialPairingInput,
}: {
  visible: boolean;
  onClose: () => void;
  notice: (msg: string) => void;
  /** Pairing deep link from a QR scan (wavec://pair?…): prefilled,
   *  origin confirmation still required before redeeming. */
  initialPairingInput?: string | null;
}) {
  const [config, setConfig] = useState<BackendConfig | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [backendUrl, setBackendUrl] = useState('');
  const [pairingInput, setPairingInput] = useState('');
  const [deviceName, setDeviceName] = useState('iPhone');
  const [confirmOrigin, setConfirmOrigin] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [principals, setPrincipals] = useState<PrincipalInfo[] | null>(null);
  const [newCode, setNewCode] = useState<{ kind: PrincipalKind; payload: string } | null>(null);
  const [pairRequests, setPairRequests] = useState<PendingPairRequest[]>([]);
  const [decidingId, setDecidingId] = useState<string | null>(null);
  const [pairKind, setPairKind] = useState<PrincipalKind>('phone');
  const [profiles, setProfiles] = useState<HouseholdProfile[]>([]);
  const [selectedProfileId, setSelectedProfileId] = useState<string | null>(null);
  const [telemetryOn, setTelemetryOn] = useState(true); // default on; stored off loads over it
  useEffect(() => { void loadTelemetryOptIn().then(setTelemetryOn); }, [visible]);
  useEffect(() => {
    if (!visible || !config) return;
    void listProfiles(config).then((p) => { if (p) setProfiles(p); });
  }, [visible, config]);

  const refreshPrincipals = useCallback(async (cfg: BackendConfig | null) => {
    if (!cfg) {
      setPrincipals(null);
      return;
    }
    setPrincipals(await listPrincipals(cfg));
  }, []);

  useEffect(() => {
    if (!visible || !initialPairingInput) return;
    setPairingInput(initialPairingInput);
    const payload = parsePairingPayload(initialPairingInput);
    const validated = payload ? validateBackendUrl(payload.backend ?? '') : null;
    if (validated?.ok && validated.url) setConfirmOrigin(new URL(validated.url).origin);
    else setError('That QR code did not contain a valid backend pairing payload.');
  }, [visible, initialPairingInput]);

  useEffect(() => {
    if (!visible) return;
    void loadBackendConfig().then((cfg) => {
      setConfig(cfg);
      setLoaded(true);
      void refreshPrincipals(cfg);
    });
    return onBackendConfigChange((cfg) => {
      setConfig(cfg);
      void refreshPrincipals(cfg);
    });
  }, [visible, refreshPrincipals]);

  // Reverse pairing: while this sheet is open and connected, poll for
  // devices asking to pair (watch shows a 6-digit code; owner compares
  // and approves here — no typing on either device).
  useEffect(() => {
    if (!visible || !config) {
      setPairRequests([]);
      return;
    }
    let cancelled = false;
    const poll = async () => {
      const requests = await listPairRequests(config);
      if (!cancelled && requests) setPairRequests(requests);
    };
    void poll();
    const timer = setInterval(() => void poll(), 3000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [visible, config]);

  const decideRequest = async (req: PendingPairRequest, approve: boolean) => {
    if (!config) return;
    setDecidingId(req.requestId);
    setError(null);
    const ok = await decidePairRequest(config, req.requestId, approve,
      selectedProfileId ? { profileId: selectedProfileId } : undefined);
    setDecidingId(null);
    if (ok) {
      setPairRequests((prev) => prev.filter((r) => r.requestId !== req.requestId));
      notice(approve
        ? `Approved ${req.deviceName} — it will finish pairing itself.`
        : `Denied ${req.deviceName}.`);
      if (approve) {
        // The device claims its token on its next poll (~seconds);
        // refresh the principals list once it should have landed.
        setTimeout(() => void refreshPrincipals(config), 5000);
      }
    } else {
      setError('That request may have expired. Check the code on the device and try again.');
      const requests = await listPairRequests(config);
      if (requests) setPairRequests(requests);
    }
  };

  const beginPair = () => {
    setError(null);
    const payload = parsePairingPayload(pairingInput);
    if (!payload) {
      setError('Paste a pairing payload or type the XXXXX-XXXXX code from your backend setup page.');
      return;
    }
    const validated = validateBackendUrl(payload.backend ?? backendUrl);
    if (!validated.ok || !validated.url) {
      setError('Backend URL must be an https:// address (your Worker URL).');
      return;
    }
    setConfirmOrigin(new URL(validated.url).origin);
  };

  const confirmPair = async () => {
    setBusy(true);
    setError(null);
    const result = await pairWithBackend({ backendUrl, pairingInput, deviceName });
    setBusy(false);
    setConfirmOrigin(null);
    if (result.ok) {
      setPairingInput('');
      notice('Connected to your backend — library and podcast sync are on.');
    } else {
      setError(result.error);
    }
  };

  const makeCode = async (kind: PrincipalKind) => {
    if (!config) return;
    setBusy(true);
    setError(null);
    const created = await createPairingCode(config, kind);
    setBusy(false);
    if (created) {
      setNewCode({ kind, payload: JSON.stringify(created.payload) });
    } else {
      setError('Could not create a pairing code. Check your connection.');
    }
  };

  return (
    <Modal visible={visible} animationType="slide" transparent onRequestClose={onClose}>
      <View style={s.backdrop}>
        <BlurView intensity={70} tint="systemThinMaterialDark" style={s.sheet}>
          <ScrollView contentContainerStyle={s.content} keyboardShouldPersistTaps="handled">
            <View style={s.headerRow}>
              <Text style={s.title}>Backend</Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Close backend settings"
                onPress={onClose}
                hitSlop={10}
                style={({ pressed }) => [s.closePill, pressed && s.pressed]}
              >
                <Text style={s.closeText}>Done</Text>
              </Pressable>
            </View>

            {!loaded ? (
              <ActivityIndicator color={ACCENT} />
            ) : config ? (
              <>
                <Text style={s.body}>
                  Connected to <Text style={s.strong}>{config.backendUrl}</Text> as{' '}
                  {config.name} ({pairingKindLabel(config.kind)}). Library streaming, podcast sync,
                  remote commands, and push wake are on.
                </Text>

                <Text style={s.section}>Diagnostics telemetry</Text>
                <Text style={s.muted}>
                  On by default. Coarse app-health events (no titles,
                  URLs, tokens, or pairing codes) go only to your own
                  backend — never to a third party. Turn it off here
                  anytime; the choice sticks.
                </Text>
                <View style={s.row}>
                  <Pressable
                    accessibilityRole="switch"
                    accessibilityState={{ checked: telemetryOn }}
                    accessibilityLabel="Diagnostics telemetry"
                    onPress={() => {
                      const next = !telemetryOn;
                      setTelemetryOn(next);
                      void setTelemetryOptIn(next);
                    }}
                    style={[s.pill, telemetryOn && s.pillSelected]}
                  >
                    <Text style={s.pillText}>{telemetryOn ? 'Telemetry on' : 'Telemetry off'}</Text>
                  </Pressable>
                </View>

                <Text style={s.section}>Pair another device</Text>
                {pairRequests.map((req) => (
                  <View key={req.requestId} style={s.approveBox}>
                    <Text style={s.body}>
                      <Text style={s.strong}>{req.deviceName}</Text> wants to pair
                    </Text>
                    <Text style={s.approveCode}>
                      {req.userCode.slice(0, 3)} {req.userCode.slice(3)}
                    </Text>
                    <Text style={s.muted}>
                      Make sure this matches the code on your{' '}
                      {req.deviceType === 'watch' ? 'watch' : 'device'}.
                      Only approve if you just started pairing it.
                    </Text>
                    {profiles.length > 0 ? (
                      <>
                        <Text style={s.muted}>Assign to profile:</Text>
                        <View style={s.row}>
                          <Pressable
                            accessibilityRole="button"
                            accessibilityLabel="No profile"
                            onPress={() => setSelectedProfileId(null)}
                            style={[s.pill, selectedProfileId === null && s.pillSelected]}
                          >
                            <Text style={s.pillText}>No profile</Text>
                          </Pressable>
                          {profiles.map((p) => (
                            <Pressable
                              key={p.profileId}
                              accessibilityRole="button"
                              accessibilityLabel={`Assign to ${p.name}, ${p.role}`}
                              onPress={() => setSelectedProfileId(p.profileId)}
                              style={[s.pill, selectedProfileId === p.profileId && s.pillSelected]}
                            >
                              <Text style={s.pillText}>{p.name} · {p.role}</Text>
                            </Pressable>
                          ))}
                        </View>
                      </>
                    ) : null}
                    <View style={s.row}>
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={`Approve pairing for ${req.deviceName}, code ${req.userCode}`}
                        disabled={decidingId !== null}
                        onPress={() => void decideRequest(req, true)}
                        style={({ pressed }) => [s.primaryPill, pressed && s.pressed]}
                      >
                        {decidingId === req.requestId
                          ? <ActivityIndicator color={INK} size="small" />
                          : <Text style={s.primaryText}>Approve</Text>}
                      </Pressable>
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={`Deny pairing for ${req.deviceName}`}
                        disabled={decidingId !== null}
                        onPress={() => void decideRequest(req, false)}
                        style={({ pressed }) => [s.pill, pressed && s.pressed]}
                      >
                        <Text style={s.pillText}>Deny</Text>
                      </Pressable>
                    </View>
                  </View>
                ))}
                <Text style={s.muted}>
                  Watch: just open WaveC on the watch — it shows a code,
                  and the approval card appears here. Nothing to type.
                  For other devices, pick a kind and create a one-time
                  code (10 minutes). Each device or assistant gets its
                  own revocable token.
                </Text>
                <View style={s.row}>
                  {PAIRING_KIND_OPTIONS.map((option) => {
                    const selected = pairKind === option.kind;
                    return (
                      <Pressable
                        key={option.kind}
                        accessibilityRole="button"
                        accessibilityLabel={`Pair a ${option.label}`}
                        accessibilityState={{ selected, disabled: busy }}
                        disabled={busy}
                        onPress={() => setPairKind(option.kind)}
                        style={({ pressed }) => [
                          s.pill,
                          selected && s.pillSelected,
                          pressed && s.pressed,
                        ]}
                      >
                        <Text
                          maxFontSizeMultiplier={1.3}
                          style={[s.pillText, selected && s.pillTextSelected]}
                        >
                          {option.label}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
                <Text style={s.muted}>{pairingKindHint(pairKind)}</Text>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`Create ${pairingKindLabel(pairKind)} pairing code`}
                  disabled={busy}
                  onPress={() => void makeCode(pairKind)}
                  style={({ pressed }) => [s.primaryPill, s.createCodePill, pressed && s.pressed]}
                >
                  {busy
                    ? <ActivityIndicator color={INK} size="small" />
                    : (
                      <Text maxFontSizeMultiplier={1.3} style={s.primaryText}>
                        Create {pairingKindLabel(pairKind)} pairing code
                      </Text>
                    )}
                </Pressable>
                {newCode ? (
                  <View style={s.codeBox}>
                    <Text style={s.muted}>
                      {pairingKindLabel(newCode.kind)} pairing payload (one use, 10 min):
                    </Text>
                    <Text selectable style={s.codeText}>{newCode.payload}</Text>
                    <Text style={s.muted}>{pairingKindHint(newCode.kind)}</Text>
                  </View>
                ) : null}

                <Text style={s.section}>Paired principals</Text>
                {principals === null ? (
                  <Text style={s.muted}>Could not load the list (offline?).</Text>
                ) : principals.length === 0 ? (
                  <Text style={s.muted}>None yet.</Text>
                ) : (
                  principals.map((p) => (
                    <View key={p.principalId} style={s.principalRow}>
                      <View style={s.flex}>
                        <Text style={s.body}>
                          {p.name} <Text style={s.muted}>· {pairingKindLabel(p.kind)}{p.isSelf ? ' · this device' : ''}</Text>
                        </Text>
                        <Text style={s.muted}>
                          {p.revokedAt
                            ? 'Revoked'
                            : p.expiresAt
                              ? `Expires ${new Date(p.expiresAt).toLocaleDateString()}`
                              : 'No expiry'}
                          {p.lastUsedAt ? ` · last used ${new Date(p.lastUsedAt).toLocaleDateString()}` : ''}
                        </Text>
                      </View>
                      {!p.revokedAt && !p.isSelf ? (
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={`Revoke ${p.name}`}
                          disabled={busy}
                          onPress={() => {
                            setBusy(true);
                            void revokePrincipal(config, p.principalId).then(async (ok) => {
                              setBusy(false);
                              if (ok) {
                                notice(`Revoked ${p.name}.`);
                                await refreshPrincipals(config);
                              } else {
                                setError('Revoke failed. Check your connection.');
                              }
                            });
                          }}
                          style={({ pressed }) => [s.revokePill, pressed && s.pressed]}
                        >
                          <Text style={s.revokeText}>Revoke</Text>
                        </Pressable>
                      ) : null}
                    </View>
                  ))
                )}

                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Disconnect this device from the backend"
                  disabled={busy}
                  onPress={() => {
                    void disconnectBackend().then(() => {
                      setNewCode(null);
                      notice('Disconnected. Podcasts and local music keep working.');
                    });
                  }}
                  style={({ pressed }) => [s.dangerPill, pressed && s.pressed]}
                >
                  <Text style={s.dangerText}>Disconnect this device</Text>
                </Pressable>
                <Text style={s.muted}>
                  Disconnect forgets the token on this phone only. To kill it
                  server-side too, revoke this device from another paired phone
                  or follow the recovery steps in the setup docs.
                </Text>
              </>
            ) : (
              <>
                <Text style={s.body}>
                  Not connected. WaveC works local-only: podcasts stream
                  direct from publishers, bundled and imported tracks play offline.
                </Text>
                <Text style={s.muted}>
                  Connect your own self-hosted backend to add your music library,
                  podcast-state sync across devices, remote commands from your
                  assistant, and push wake. Deploy one from the project README,
                  open its /setup page and scan the QR code with your camera, or paste the pairing payload here.
                  No account, no shared secret in the app — this phone gets its
                  own revocable token, kept in the Keychain.
                </Text>
                <Text style={s.label}>Backend URL</Text>
                <TextInput
                  value={backendUrl}
                  onChangeText={setBackendUrl}
                  placeholder="https://music.example.com"
                  placeholderTextColor="rgba(255,244,224,0.4)"
                  autoCapitalize="none"
                  autoCorrect={false}
                  keyboardType="url"
                  style={s.input}
                />
                <Text style={s.label}>Pairing payload or code</Text>
                <TextInput
                  value={pairingInput}
                  onChangeText={setPairingInput}
                  placeholder='{"v":1,"backend":"https://…","pairingCode":"XXXXX-XXXXX"}'
                  placeholderTextColor="rgba(255,244,224,0.4)"
                  autoCapitalize="characters"
                  autoCorrect={false}
                  multiline
                  style={[s.input, s.inputMultiline]}
                />
                <Text style={s.label}>Device name</Text>
                <TextInput
                  value={deviceName}
                  onChangeText={setDeviceName}
                  placeholder="iPhone"
                  placeholderTextColor="rgba(255,244,224,0.4)"
                  style={s.input}
                />
                {confirmOrigin ? (
                  <View style={s.codeBox}>
                    <Text style={s.body}>
                      Connect this phone to <Text style={s.strong}>{confirmOrigin}</Text>?
                      Only continue if that is your own backend.
                    </Text>
                    <View style={s.row}>
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel="Confirm backend connection"
                        disabled={busy}
                        onPress={() => void confirmPair()}
                        style={({ pressed }) => [s.primaryPill, pressed && s.pressed]}
                      >
                        {busy
                          ? <ActivityIndicator color={INK} size="small" />
                          : <Text style={s.primaryText}>Connect</Text>}
                      </Pressable>
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel="Cancel backend connection"
                        disabled={busy}
                        onPress={() => setConfirmOrigin(null)}
                        style={({ pressed }) => [s.pill, pressed && s.pressed]}
                      >
                        <Text style={s.pillText}>Cancel</Text>
                      </Pressable>
                    </View>
                  </View>
                ) : (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="Connect backend"
                    disabled={busy}
                    onPress={beginPair}
                    style={({ pressed }) => [s.primaryPill, s.primaryWide, pressed && s.pressed]}
                  >
                    <Text style={s.primaryText}>Connect backend</Text>
                  </Pressable>
                )}
              </>
            )}
            {error ? <Text style={s.error}>{error}</Text> : null}
          </ScrollView>
        </BlurView>
      </View>
    </Modal>
  );
}

const s = StyleSheet.create({
  backdrop: { flex: 1, backgroundColor: 'rgba(10,6,4,0.55)', justifyContent: 'flex-end' },
  sheet: { maxHeight: '92%', borderTopLeftRadius: 28, borderTopRightRadius: 28, overflow: 'hidden' },
  content: { padding: 22, paddingBottom: 40, gap: 10 },
  headerRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  title: { color: CREAM, fontSize: 26, fontWeight: '800' },
  closePill: { borderWidth: 1, borderColor: BORDER, borderRadius: 999, paddingHorizontal: 16, paddingVertical: 8, minHeight: 44, justifyContent: 'center' },
  closeText: { color: CREAM, fontWeight: '700' },
  body: { color: CREAM, fontSize: 15, lineHeight: 21 },
  strong: { color: TEAL, fontWeight: '700' },
  muted: { color: MUTED, fontSize: 13.5, lineHeight: 19 },
  section: { color: CREAM, fontSize: 17, fontWeight: '800', marginTop: 14 },
  label: { color: MUTED, fontSize: 13, fontWeight: '700', marginTop: 8 },
  input: {
    borderWidth: 1, borderColor: BORDER, borderRadius: 12, color: CREAM,
    paddingHorizontal: 14, paddingVertical: 12, fontSize: 15,
    backgroundColor: 'rgba(255,244,224,0.06)', minHeight: 48,
  },
  inputMultiline: { minHeight: 64, textAlignVertical: 'top' },
  row: { flexDirection: 'row', gap: 10, flexWrap: 'wrap', marginTop: 6 },
  pill: { borderWidth: 1, borderColor: BORDER, borderRadius: 999, paddingHorizontal: 18, minHeight: 44, justifyContent: 'center', backgroundColor: 'rgba(255,244,224,0.06)' },
  pillSelected: { borderColor: ACCENT, backgroundColor: 'rgba(255,90,118,0.28)' },
  pillText: { color: MUTED, fontWeight: '700' },
  pillTextSelected: { color: CREAM, fontWeight: '800' },
  createCodePill: { marginTop: 4, alignSelf: 'flex-start' },
  primaryPill: { backgroundColor: ACCENT, borderRadius: 999, paddingHorizontal: 22, minHeight: 48, justifyContent: 'center', alignItems: 'center' },
  primaryWide: { marginTop: 14 },
  primaryText: { color: INK, fontWeight: '800', fontSize: 16 },
  dangerPill: { borderWidth: 1, borderColor: 'rgba(255,90,118,0.6)', borderRadius: 999, minHeight: 48, justifyContent: 'center', alignItems: 'center', marginTop: 16 },
  dangerText: { color: ACCENT, fontWeight: '800' },
  revokePill: { borderWidth: 1, borderColor: 'rgba(255,90,118,0.6)', borderRadius: 999, paddingHorizontal: 14, minHeight: 44, justifyContent: 'center' },
  revokeText: { color: ACCENT, fontWeight: '700', fontSize: 13 },
  codeBox: { borderWidth: 1, borderColor: BORDER, borderRadius: 14, padding: 14, gap: 8, marginTop: 8 },
  approveBox: {
    borderWidth: 1.5, borderColor: ACCENT, borderRadius: 16, padding: 16,
    gap: 8, marginTop: 8, backgroundColor: 'rgba(255,90,118,0.12)',
  },
  approveCode: {
    color: CREAM, fontSize: 34, fontWeight: '800', letterSpacing: 6,
    fontVariant: ['tabular-nums'],
  },
  codeText: { color: TEAL, fontSize: 13, lineHeight: 18 },
  principalRow: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 8, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: BORDER },
  flex: { flex: 1 },
  error: { color: '#ffb3c0', fontSize: 14, lineHeight: 20, marginTop: 8 },
  pressed: { opacity: 0.72 },
});
