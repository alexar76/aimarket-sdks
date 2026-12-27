import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  AimarketAgent,
  MarketSigner,
  TeeVerifier,
  attestationCanonical,
  teeReceiptCanonical,
  type TeeAttestation,
  type TeeReceipt,
} from '../src';

const v = JSON.parse(
  readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), '../../test-vectors/tee-receipt.json'),
    'utf8'
  )
);
const WALLET = '11'.repeat(32);
const keys = { aws_nitro: v.enclavePublicKeyHex as string };
const hashes = { [v.capabilityId as string]: v.codeHash as string };
const agent = (extra = {}) =>
  new AimarketAgent({ hubUrl: 'http://127.0.0.1:9', walletKey: WALLET, ...extra });
const check = (a: AimarketAgent, change: Record<string, any> = {}) =>
  a.verifyTeeReceipt(
    { ...v.receipt, ...change.receipt } as TeeReceipt,
    change.input ?? v.input,
    change.output ?? v.output,
    { ...v.attestation, ...change.attestation } as TeeAttestation,
    v.capabilityId
  );

describe('TEE receipts (test-vectors/tee-receipt.json, signed by the hub)', () => {
  const configured = agent({ trustedCodeHashes: hashes, enclavePublicKeys: keys });

  it('builds the text the hub signed', () => {
    expect(attestationCanonical(v.attestation)).toBe(v.attestationCanonical);
    expect(teeReceiptCanonical(v.receipt)).toBe(v.receiptCanonical);
  });

  it('accepts the attestation and the receipt', () => {
    expect(configured.verifyTeeAttestation(v.attestation, v.capabilityId)).toBe(true);
    expect(check(configured)).toBe(true);
  });

  it.each(v.refused.map((c: { name: string }) => [c.name, c]))('refuses: %s', (_name, change) => {
    expect(check(configured, change as Record<string, any>)).toBe(false);
  });

  it('refuses everything without a trusted code hash or without an enclave key', () => {
    const noHash = agent({ enclavePublicKeys: keys });
    const noKey = agent({ trustedCodeHashes: hashes });
    for (const a of [noHash, noKey, agent()]) {
      expect(a.verifyTeeAttestation(v.attestation, v.capabilityId)).toBe(false);
      expect(check(a)).toBe(false);
    }
    const signer = new MarketSigner(WALLET);
    const why = (opts: object) =>
      new TeeVerifier({ signer, ...opts })
        .verifyAttestationDetailed(v.attestation, v.capabilityId)
        .failures.join('; ');
    expect(why({ enclavePublicKeys: keys })).toBe(
      `No trusted code hash for ${v.capabilityId}: set one with trustCodeHash`
    );
    expect(why({ trustedCodeHashes: hashes })).toContain('unconfigured');
  });

  it('refuses the old three-argument call instead of answering from the hashes alone', () => {
    const old = configured.verifyTeeReceipt as unknown as (...a: unknown[]) => boolean;
    expect(old.call(configured, v.receipt, v.input, v.output)).toBe(false);
  });

  it('keeps a pinned hash when the hub registry names another one', async () => {
    const registry = (hash: string) =>
      (async () =>
        new Response(
          JSON.stringify({ hashes: [{ capability_id: v.capabilityId, code_hash: hash }] })
        )) as unknown as typeof fetch;
    const pinned = agent({
      trustedCodeHashes: hashes,
      enclavePublicKeys: keys,
      fetch: registry('ff'.repeat(32)),
    });
    expect(await pinned.fetchTrustedHashes()).toBe(1);
    expect(check(pinned)).toBe(true);
    const trusting = agent({ enclavePublicKeys: keys, fetch: registry(v.codeHash) });
    expect(check(trusting)).toBe(false);
    await trusting.fetchTrustedHashes();
    expect(check(trusting)).toBe(true);
  });
});
