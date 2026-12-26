# shared

Pure TypeScript shared by phone, backend, and tests (WebCrypto only,
no platform imports): pairing/token/scope rules (`protocol.ts`),
household roles + scope derivation, backend-URL/short-handle
validation, signed-media URL mint/verify, podcast sync merge,
waveform peaks (`waveform.ts`), remote-start decisions
(`remoteStart.ts`), and the telemetry schema (`telemetry.ts`,
opt-in; ingestion off by default on the backend).
