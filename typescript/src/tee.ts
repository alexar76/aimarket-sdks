import { createHash } from 'crypto';
import {
  type TeeAttestation,
  type TeeReceipt,
  attestationCanonical,
  teeReceiptCanonical,
} from './models';
import { MarketSigner } from './signer';

/** Recognized TEE platform identifiers. */
export const TeePlatform = {
  awsNitro: 'aws_nitro',
  intelTdx: 'intel_tdx',
  amdSev: 'amd_sev',
  azureCc: 'azure_cc',
  all: new Set(['aws_nitro', 'intel_tdx', 'amd_sev', 'azure_cc']),
  displayNames: {
    aws_nitro: 'AWS Nitro Enclaves',
    intel_tdx: 'Intel TDX',
    amd_sev: 'AMD SEV-SNP',
    azure_cc: 'Azure Confidential Computing',
  },
  isSupported(platform: string): boolean {
    return TeePlatform.all.has(platform);
  },
} as const;

/** Result of a TEE attestation verification with detailed failure reasons. */
export interface TeeVerificationResult {
  isValid: boolean;
  failures: string[];
}

export function teeVerificationPass(): TeeVerificationResult {
  return { isValid: true, failures: [] };
}

export function teeVerificationFail(failures: string[]): TeeVerificationResult {
  return { isValid: false, failures };
}

/** Caches trusted code hashes fetched from the hub, with TTL expiry. */
export class TrustedHashCache {
  private readonly ttlMs: number;
  private readonly entries = new Map<string, { hash: string; expiresAt: number }>();

  constructor(ttlMs = 5 * 60 * 1000) {
    this.ttlMs = ttlMs;
  }

  get(key: string): string | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (Date.now() > entry.expiresAt) {
      this.entries.delete(key);
      return undefined;
    }
    return entry.hash;
  }

  set(key: string, hash: string): void {
    this.entries.set(key, { hash, expiresAt: Date.now() + this.ttlMs });
  }

  clear(): void {
    this.entries.clear();
  }

  get size(): number {
    return this.entries.size;
  }
}

function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

function attestationIsExpired(attestation: TeeAttestation): boolean {
  const ts = Date.parse(attestation.timestamp);
  if (Number.isNaN(ts)) return true;
  const ageS = (Date.now() - ts) / 1000;
  return ageS > attestation.ttl_s;
}

/** A `|` inside a field could be read as the start of another field of the signed text. */
function hasSeparator(...fields: Array<string | undefined>): boolean {
  return fields.some((f) => String(f ?? '').includes('|'));
}

/**
 * Verifies TEE attestations and receipts client-side, against the enclave key and the code hash
 * YOU configured. Neither has a default: without them everything is refused.
 *
 * The SDK does not read hardware evidence. Get the enclave key from a document you checked: for AWS
 * Nitro, `verify_nitro_attestation` in `aimarket-hub` returns it as `public_key`.
 */
export class TeeVerifier {
  private readonly signer: MarketSigner;
  private readonly trustedCodeHashes: Map<string, string>;
  private readonly hashCache: TrustedHashCache;
  private readonly enclavePublicKeys: Record<string, string>;
  /** Capabilities whose hash the caller set: a hub registry does not replace those. */
  private readonly pinned: Set<string>;
  lastFetch: Date | null = null;

  constructor(opts: {
    signer: MarketSigner;
    trustedCodeHashes?: Record<string, string>;
    hashCache?: TrustedHashCache;
    /** Enclave public key per platform (hex or base64). Required for anything to verify. */
    enclavePublicKeys?: Record<string, string>;
  }) {
    this.signer = opts.signer;
    this.trustedCodeHashes = new Map(Object.entries(opts.trustedCodeHashes ?? {}));
    this.hashCache = opts.hashCache ?? new TrustedHashCache();
    this.enclavePublicKeys = { ...PLACEHOLDER_ENCLAVE_KEYS, ...opts.enclavePublicKeys };
    this.pinned = new Set(this.trustedCodeHashes.keys());
  }

  trustCodeHash(capabilityId: string, codeHash: string): void {
    this.pinned.add(capabilityId);
    this.trustedCodeHashes.set(capabilityId, codeHash);
    this.hashCache.set(capabilityId, codeHash);
  }

  /**
   * Trust the hashes a hub publishes, except where you pinned one yourself. This trusts the hub:
   * to be protected FROM the hub's operator, pin the hash with `trustCodeHash`.
   */
  async fetchTrustedHashes(
    hubUrl: string,
    fetchFn: typeof fetch = fetch
  ): Promise<number> {
    try {
      const resp = await fetchFn(`${hubUrl.replace(/\/$/, '')}/.well-known/trusted-code-hashes.json`);
      if (!resp.ok) return -1;

      const data = (await resp.json()) as {
        hashes?: Array<{ capability_id?: string; code_hash?: string }>;
      };
      const hashes = data.hashes ?? [];
      for (const entry of hashes) {
        if (entry.capability_id && entry.code_hash && !this.pinned.has(entry.capability_id)) {
          this.hashCache.set(entry.capability_id, entry.code_hash);
          this.trustedCodeHashes.set(entry.capability_id, entry.code_hash);
        }
      }
      this.lastFetch = new Date();
      return hashes.length;
    } catch {
      return -1;
    }
  }

  verifyAttestationDetailed(
    attestation: TeeAttestation,
    capabilityId: string
  ): TeeVerificationResult {
    const failures = this.attestationFailures(attestation, capabilityId, true);
    return failures.length === 0 ? teeVerificationPass() : teeVerificationFail(failures);
  }

  private attestationFailures(
    attestation: TeeAttestation,
    capabilityId: string,
    mustBeFresh: boolean
  ): string[] {
    const failures: string[] = [];

    if (!TeePlatform.isSupported(attestation.platform)) {
      failures.push(`Unsupported TEE platform: ${attestation.platform}`);
    }

    const ts = Date.parse(attestation.timestamp);
    if (Number.isNaN(ts)) {
      failures.push(`Invalid attestation timestamp: ${attestation.timestamp}`);
    } else if (mustBeFresh && attestationIsExpired(attestation)) {
      const ageS = Math.floor((Date.now() - ts) / 1000);
      failures.push(`Attestation expired (age: ${ageS}s, ttl: ${attestation.ttl_s}s)`);
    }

    const pcrs = attestation.pcr_values ?? {};
    if (Object.keys(pcrs).length === 0) {
      failures.push('PCR values are empty — attestation lacks hardware proof');
    }
    if (
      hasSeparator(attestation.platform, attestation.enclave_id, attestation.code_hash, pcrs.pcr0,
        pcrs.pcr1, pcrs.pcr2, attestation.instance_id, attestation.region, attestation.timestamp)
    ) {
      failures.push("A field of the attestation contains '|'");
    }

    const expectedHash =
      this.hashCache.get(capabilityId) ?? this.trustedCodeHashes.get(capabilityId);
    if (!expectedHash) {
      failures.push(`No trusted code hash for ${capabilityId}: set one with trustCodeHash`);
    } else if (attestation.code_hash !== expectedHash) {
      failures.push(
        `Code hash mismatch: expected ${expectedHash}, got ${attestation.code_hash}`
      );
    }

    const enclaveKey = this.enclavePublicKeys[attestation.platform];
    if (!enclaveKey) {
      failures.push(`No known enclave public key for platform: ${attestation.platform}`);
    } else if (PLACEHOLDERS.has(enclaveKey)) {
      failures.push(
        `Enclave public key for platform ${attestation.platform} is unconfigured: set enclavePublicKeys`
      );
    } else if (
      pcrs !== attestation.pcr_values ||
      !this.signer.verify(enclaveKey, attestation.signature, attestationCanonical(attestation))
    ) {
      failures.push('Enclave signature verification failed');
    }
    return failures;
  }

  verifyAttestation(attestation: TeeAttestation, capabilityId: string): boolean {
    return this.verifyAttestationDetailed(attestation, capabilityId).isValid;
  }

  /**
   * True when the enclave of `attestation` signed that it was given `sentInput` for `capabilityId`
   * and answered `receivedOutput`. Both texts are the RFC 8785 form of the value (sorted keys, no
   * spaces), which is what the enclave hashed.
   *
   * The attestation is checked again here (platform, code hash, signature) except for its age: a
   * long call may outlive it. Check the age with `verifyAttestation` before you send the input.
   */
  verifyReceipt(
    receipt: TeeReceipt,
    sentInput: string,
    receivedOutput: string,
    attestation: TeeAttestation,
    capabilityId: string
  ): boolean {
    if (!receipt || !attestation || !receipt.signature) return false;
    if (receipt.input_hash !== sha256Hex(sentInput)) return false;
    if (receipt.output_hash !== sha256Hex(receivedOutput)) return false;
    if (receipt.capability_id !== capabilityId) return false;
    if (receipt.attestation_id !== attestation.enclave_id) return false;
    if (hasSeparator(receipt.receipt_id, receipt.attestation_id, capabilityId, receipt.timestamp)) {
      return false;
    }
    if (this.attestationFailures(attestation, capabilityId, false).length > 0) return false;
    const enclaveKey = this.enclavePublicKeys[attestation.platform];
    return this.signer.verify(enclaveKey, receipt.signature, teeReceiptCanonical(receipt));
  }
}

/** Not keys: they mark a platform whose key the caller has not configured, and never verify. */
const PLACEHOLDER_ENCLAVE_KEYS: Record<string, string> = {
  aws_nitro: 'nitro_enclave_pubkey_hex',
  intel_tdx: 'tdx_enclave_pubkey_hex',
  amd_sev: 'sev_enclave_pubkey_hex',
  azure_cc: 'azure_cc_pubkey_hex',
};
const PLACEHOLDERS = new Set(Object.values(PLACEHOLDER_ENCLAVE_KEYS));
