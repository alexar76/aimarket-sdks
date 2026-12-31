# @aimarket/agent

AI Market Protocol v2 consumer SDK for **TypeScript** — Electron, Node.js servers, and web apps.

Discover, pay for, and invoke AI capabilities from the decentralized marketplace, with production cryptography:

- **Ed25519** (`ed25519:<base64>`) for canonical hub / invoke signatures
- **EIP-712** (`keccak256` + secp256k1, `eip712:0x<r><s><v>`) for on-chain channel debits

Part of the [AIMarket SDKs](https://github.com/alexar76/aimarket-sdks) (Dart · TypeScript · Rust) — all three ship the same version and the same model shapes, enforced by an ecosystem parity guard in CI.

## Install

```bash
# Published on npm (v0.1.1+ — CommonJS require() on Node 20/22):
npm install @aimarket/agent

# ESM / TypeScript:
import { AimarketAgent } from '@aimarket/agent';

# CommonJS:
const { AimarketAgent } = require('@aimarket/agent');
```

## Quick start

```bash
npm install @aimarket/agent@0.5.1
```

Or [download a runnable consumer project](https://play.modelmarket.dev/start?role=consumer&stack=typescript).

The shortest path needs no wallet, key or account. It asks one hub for one named capability,
applies the budget, trust and latency limits again in the client, invokes exactly once on the
hub's free trial, and has the hub check the signed receipt:

```ts
import { market } from '@aimarket/agent';

const run = await market.run({
  hubUrl: 'https://modelmarket.dev',
  capabilityId: 'gaia.weather.read@v1',
  intent: 'current weather in Berlin',
  input: { city: 'Berlin' },
});

console.log(run.invocation.result); // { reading: { values: { temperature_c: 6.3, ... } }, ... }
console.log(run.trusted);           // true
```

Run on 31 December 2026 against the live hub with 0.5.1 built from this source: it printed a
signed reading for Berlin and `true`. A hub gives each visitor a few free calls; after that the
error says so.

What the example relies on:

- **`capabilityId`** (since 0.5.1) names the capability to take. Without it `run` takes the hub's
  first match for the intent, and `input` has to fit whatever that is: each capability has its
  own input fields, listed in the hub's catalogue. Some offers are paid only at their seller's own
  door and have no free trial; hubs since 3.29.4 mark them `paid_at_seller_door` in the search.
- **A refusal says why.** `Capability invoke failed: HTTP 400 from
  agent.security.supply-chain.audit@v1: ... missing input: candidate` names the capability that
  was chosen and the hub's reason. Before 0.5.1 the message ended at `HTTP 400`.
- **`run.trusted`** is true in two cases. The receipt is the hub's own and verifies under its
  live key. Or the answer came from a neighbour node, the receipt verifies under the key the
  hub pinned for that node, and the hub signed a statement that ties this answer and this input
  to that receipt. `run.receiptVerification.signer` says who signed. Before 0.5.1 every answer
  from a neighbour node was refused after the call had been made.
- **`run.invocation.result`** holds the payload whether the node sent it as `result` or as
  `output`.
- **`hubUrl`** defaults to `https://independentai.network/hub`. The example works there too; it
  names the hub that sells the reading itself.

The call above uses the Hub's bounded free trial. For repeated calls, pass either
`payment: { kind: 'credits', apiKey }` or
`payment: { kind: 'channel', channelId, channelSecret }`. Credentials are header-only,
never placed in URLs or request bodies, and a possibly charged invoke is never retried.

To use this source checkout instead, build it and import `market` from `./dist/index.js`:

```bash
git clone https://github.com/alexar76/aimarket-sdks.git
cd aimarket-sdks/typescript
npm ci
npm run build
```

### Pay with a credit account

`AimarketAgent` pays one of two ways, as the Python `aimarket-agent` does: with a
credit-account key when one is set, otherwise from a payment channel.

```ts
import { AimarketAgent } from '@aimarket/agent';

// A key from POST /ai-market/v2/accounts on a hub with open signup, or one its
// operator issued. The account pays: no channel, no deposit.
const agent = new AimarketAgent({
  hubUrl: 'https://modelmarket.dev',
  walletKey: loadYourWalletKey(),
  apiKey: process.env.AIMARKET_API_KEY,
});

// Discover capabilities for an intent — returns a ranked PlanStep[].
const plan = await agent.discover({ intent: 'ATS scoring rules for fintech roles', budget: 1.0 });
const cap = plan[0].capability;

const result = await agent.invoke({
  capabilityId: cap.capability_id,
  productId: cap.product_id, // the hub requires it
  sourceHub: cap.source_hub, // and this, for a federated capability
  input: { target_role: 'Senior PM', industry: 'fintech' },
});
console.log('Output:', result.result, '· cost $', result.price_usd);
```

With `apiKey` set, every invoke sends `X-API-Key` and no channel headers, and `runOnce`
neither opens nor closes a channel. A 402 (`AimarketPaymentException`) carries the hub's
reason and the account's `balance` against the `needed` price.

### Pay from a channel

Without a key, invokes are paid from a channel. A production hub opens one only against an
on-chain deposit it can verify: transfer the deposit first, then pass its transaction hash
and the paying wallet's signature over the payer-proof challenge.

```ts
import { AimarketAgent, signChannelOpenProof } from '@aimarket/agent';
import { privateKeyToAccount } from 'viem/accounts';

const payer = privateKeyToAccount(payingWalletKey);
const payerSignature = await signChannelOpenProof(
  { chain: 'base', txHash: depositTxHash, payer: payer.address, amountUsd: 5 },
  (message) => payer.signMessage({ message }),
);

const agent = new AimarketAgent({ hubUrl: 'https://modelmarket.dev', walletKey: loadYourWalletKey() });
const channel = await agent.openChannel(5.0, 'USDC', 'base', { txHash: depositTxHash, payerSignature });
const result = await agent.invoke({
  capabilityId: cap.capability_id,
  productId: cap.product_id,
  input: { target_role: 'Senior PM', industry: 'fintech' },
  channelId: channel.channel_id,
});
await agent.closeChannel(channel.channel_id); // presents the channel secret and paying wallet
```

Without `txHash` a production hub answers `400 tx_hash is required for on-chain
verification`; without `payerSignature` it refuses with "missing or invalid payer proof" and
returns the text to sign. Only a dev/demo hub opens a channel with no deposit. A deposit funds
exactly one channel, so `openChannel` with the same `txHash` returns the channel it opened.

## Links

- Ecosystem & live demos: <https://ecosystem.modelmarket.dev/>
- Protocol spec & schemas: <https://github.com/alexar76/aimarket-protocol>

## License

MIT
