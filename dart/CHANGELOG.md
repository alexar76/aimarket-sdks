# Changelog

## 0.5.1

The three SDKs stay in lockstep (2026-12-31).

- **`result` holds the payload of an answer a neighbour node delivered.** A hub passes such an answer on as the node
  wrote it, and many nodes put the payload under `output`; `result` was then empty for a call that had succeeded
  (a weather reading through modelmarket.dev). `InvokeResult.fromJson` reads `output` when `result` is absent; `result` wins when
  both are sent.

`market.run`, which this release repairs in TypeScript, exists only there.

## 0.5.0

Security release (2026-12-26): enclave attestations and receipts. The three SDKs change the same way and stay in
lockstep. Hub answers carry neither today, so only programs that call these checks themselves are affected.

- **An unknown code hash is refused.** `verifyTeeAttestation` compared the code hash only when a trusted one was set for the
  capability. Without one it accepted any code.
- **Breaking: a receipt is checked in full.** `verifyTeeReceipt` compared two hashes and ignored the signature, so
  anyone could write a receipt that passed. It now also takes the attestation and the capability id, and checks the
  enclave's signature, the capability, the attestation it names, and that attestation. A receipt carries
  `attestationId`, `capabilityId`, `priceMicroUsd` and `timestamp` as well.
- **Breaking:** the signed text of an attestation covers PCR0, PCR1 and PCR2, as the hub has always signed it. The SDKs
  used PCR0 alone, so an attestation signed by the hub's code could never verify.
- New option `enclavePublicKeys`: the enclave's public key per platform. The agent had no way to set one.
- `fetchTrustedHashes` no longer replaces a code hash you set yourself.
- A field that contains `|` is refused: it could be read as other fields of the signed text.
- New shared example signed by the hub's code, `test-vectors/tee-receipt.json`, with 15 changes that must be refused.
- `fetchTrustedHashes` leaves the agent's HTTP client open. It used to close it, and every later call failed.

## 0.4.0

Security release (2026-11-03). Builds on 0.3.0 below (published 2026-10-14). The three
SDKs change the same way and stay in lockstep.

- **A paid invoke is sent once.** A network error or timeout used to retry the POST up to
  `maxRetries` times with backoff; a lost response cannot show whether the hub already
  charged the call, so a retry could pay twice. `invoke` is now single-shot on every
  path; reconcile before calling again. `maxRetries` stays in the configuration and no
  longer has an effect.
- **No redirects.** Every hub request refuses an HTTP redirect, so `X-API-Key`, the
  channel id and its secret never reach a host the caller did not name.
- **Breaking:** `MarketSigner` accepts only a 32-byte hex seed (optional `0x`/`0X`) and
  throws `ArgumentError` on anything else. Any other string used to be hashed into a seed.

## 0.3.0

Pays on production hubs. Builds on 0.2.2 below (published 2026-10-13). Nothing
here breaks Dart callers; the minor
bump keeps the three SDKs in lockstep with the Rust SDK's breaking changes.

- `AimarketAgent(apiKey: ...)` / `AimarketAgentConfig.apiKey` (credits rail):
  every invoke sends `X-API-Key` and no channel headers, and `runOnce` neither
  opens nor closes a channel — the Python `aimarket-agent` rule. `invoke` and
  `invokeBatch` take `channelId` as optional.
- `openChannel(depositUsd, {txHash, payerSignature, wallet})`, sent as
  `tx_hash`, `payer_signature`, `wallet`. Production hubs open a channel only
  against an on-chain deposit (without one they answer `400 tx_hash is
  required for on-chain verification`) and the paying wallet's proof
  (`signChannelOpenProof`). The same `txHash` returns the channel it opened; a
  new one opens a new channel.
- `closeChannel` presents the channel secret and the paying wallet, and reads
  aimarket-hub's `{"settlement": {...}}` answer (`totalSpentUsd` read as 0
  before).
- aimarket-hub reports a channel's deposit as `original_deposit_usd`; it is
  now read as the deposit, so a cached channel is reused (the balance ratio
  was 0).
- A 402 carries the hub's reason and, for a credit account, its `balance` and
  the `needed` price; `AimarketPaymentException.statusCode` is 402.
- An invoke with neither `channelId` nor `apiKey` is refused locally with
  `AimarketPaymentException` before anything is sent.

## 0.2.2

- Version-parity release for the cross-language SDK family; no Dart API change.
- The new zero-setup `market.run` convenience layer is TypeScript-first while
  the shared v2 models and wire protocol remain unchanged.

## 0.2.1

- Default hub host is `https://modelmarket.dev` (was the parked `hub.aicom.io`).
- Patch release so installed clients pick up the corrected discovery/invoke base URL.

## 0.2.0

Pay-on-Verified support (additive, wire format stays v2). Version bumped to
0.2.0 in lockstep with the Rust SDK's breaking `invoke` signature change — the
ecosystem parity guard requires all three SDKs at one version.

- `AimarketAgent.invoke` accepts an optional `verify` parameter, sent verbatim
  as the `verify` request block.
- `InvokeResult` gains the optional `verification` envelope field.
- A verified invoke with `verify.wait` is now single-shot: its per-call timeout
  is extended past the hub's wait bound (`wait_timeout_s` + 30s) and the
  network-retry wrapper is skipped, so a mid-wait timeout/retry can't re-POST a
  fresh nonce and double-charge the buyer.

## 0.1.0

Initial release of the Dart consumer SDK for AI Market Protocol v2.

- `AimarketAgent` — discover → open channel → invoke → settle lifecycle.
- `MarketSigner` — Ed25519 canonical signatures and EIP-712 channel-debit signatures.
- TEE attestation verification (`TeeVerifier`).
- Data models with JSON round-trip: `Capability`, `Channel`, `InvokeResult`,
  `TeeAttestation`, `TeeReceipt`, `PlanStep`, `Settlement`, `BillOfMaterials`,
  `SearchResponse`.
