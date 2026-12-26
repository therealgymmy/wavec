import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  PAIRING_KIND_OPTIONS,
  pairingKindHint,
  pairingKindLabel,
} from '../src/logic/pairingKinds.ts';

test('pairing options: phone/web/tv/watch/assistant in display order', () => {
  assert.deepEqual(
    PAIRING_KIND_OPTIONS.map((o) => o.kind),
    ['phone', 'web', 'tv', 'watch', 'assistant'],
  );
  assert.deepEqual(
    PAIRING_KIND_OPTIONS.map((o) => o.label),
    ['Phone', 'Web', 'TV', 'Watch', 'Assistant'],
  );
});

test('pairing options: every kind has a non-empty hint', () => {
  for (const o of PAIRING_KIND_OPTIONS) {
    assert.ok(o.hint.length > 20, `${o.kind} hint too short`);
    assert.equal(pairingKindHint(o.kind), o.hint);
  }
});

test('pairing hint: TV tells the owner to hand the code to WaveC, nothing typed on TV', () => {
  const hint = pairingKindHint('tv');
  assert.match(hint, /give it to WaveC within 10 minutes/);
  assert.match(hint, /TV host redeems it/);
  assert.match(hint, /nothing to type on the TV/);
});

test('pairing hint: Web is for WaveC Web in a browser', () => {
  assert.match(pairingKindHint('web'), /WaveC Web in a browser/);
});

test('pairingKindLabel: tv/web render as TV/Web, admin and unknowns stay readable', () => {
  assert.equal(pairingKindLabel('tv'), 'TV');
  assert.equal(pairingKindLabel('web'), 'Web');
  assert.equal(pairingKindLabel('phone'), 'Phone');
  assert.equal(pairingKindLabel('admin'), 'Admin');
  assert.equal(pairingKindLabel('speaker'), 'Speaker');
});
