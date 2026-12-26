import type { PrincipalKind } from '../../../../shared/protocol';

/**
 * Pairing-kind options shown in the Backend sheet ("Pair another device").
 * Pure data so tests can pin the option set, labels, and per-kind hints
 * without rendering React Native. Order is the display order.
 */
export interface PairingKindOption {
  kind: PrincipalKind;
  label: string;
  hint: string;
}

export const PAIRING_KIND_OPTIONS: readonly PairingKindOption[] = [
  {
    kind: 'phone',
    label: 'Phone',
    hint: 'For another phone running WaveC: enter the payload in its Backend sheet (tap the Local pill).',
  },
  {
    kind: 'web',
    label: 'Web',
    hint: 'For WaveC Web in a browser: paste the payload into its pairing prompt.',
  },
  {
    kind: 'tv',
    label: 'TV',
    hint: 'For WaveC TV: create the code, then give it to WaveC within 10 minutes — the TV host redeems it and holds the token; nothing to type on the TV.',
  },
  {
    kind: 'watch',
    label: 'Watch',
    hint: 'For WaveC Watch: just open the app on the watch — it shows a 6-digit code and the approval card appears above. Or create a code here and type it on the watch (Type code instead).',
  },
  {
    kind: 'assistant',
    label: 'Assistant',
    hint: 'For your assistant: give it the payload so it can redeem its own revocable token.',
  },
];

/** Display label for any principal kind (incl. kinds not offered here,
 *  e.g. 'admin', and unknown future kinds from the backend). */
export function pairingKindLabel(kind: string): string {
  const known = PAIRING_KIND_OPTIONS.find((o) => o.kind === kind);
  if (known) return known.label;
  if (kind === 'admin') return 'Admin';
  return kind ? kind.charAt(0).toUpperCase() + kind.slice(1) : kind;
}

export function pairingKindHint(kind: PrincipalKind): string {
  return PAIRING_KIND_OPTIONS.find((o) => o.kind === kind)?.hint ?? '';
}
