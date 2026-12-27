/// Local TEE attestation verification, against the enclave key and the code hash
/// YOU configured. Neither has a default: without them everything is refused.
///
/// The SDK does not read hardware evidence. Get the enclave key from a document
/// you checked: for AWS Nitro, `verify_nitro_attestation` in `aimarket-hub`
/// returns it as `public_key`.
library;

import 'dart:convert';

import 'package:crypto/crypto.dart';
import 'package:http/http.dart' as http;

import 'models.dart';
import 'signer.dart';

// ── Platform Constants ──────────────────────────────────────────────────────

/// Recognized TEE platform identifiers.
///
/// Each constant maps to a platform supported by the AI Market protocol.
abstract final class TeePlatform {
  static const String awsNitro = 'aws_nitro';
  static const String intelTdx = 'intel_tdx';
  static const String amdSev = 'amd_sev';
  static const String azureCc = 'azure_cc';

  /// All supported platforms.
  static const Set<String> all = {awsNitro, intelTdx, amdSev, azureCc};

  /// Human-readable names for each platform.
  static const Map<String, String> displayNames = {
    awsNitro: 'AWS Nitro Enclaves',
    intelTdx: 'Intel TDX',
    amdSev: 'AMD SEV-SNP',
    azureCc: 'Azure Confidential Computing',
  };

  /// Whether [platform] is a recognized TEE platform.
  static bool isSupported(String platform) => all.contains(platform);
}

// ── Verification Result ─────────────────────────────────────────────────────

/// Result of a TEE attestation verification with detailed failure reasons.
///
/// Unlike a simple boolean, this preserves every check that failed so
/// callers can log or display specific issues without re-implementing
/// the verification logic.
class TeeVerificationResult {
  /// Whether all checks passed and the attestation is trustworthy.
  final bool isValid;

  /// Human-readable list of failures (empty when [isValid] is true).
  final List<String> failures;

  const TeeVerificationResult({
    required this.isValid,
    this.failures = const [],
  });

  /// A passing result (no failures).
  static const TeeVerificationResult pass =
      TeeVerificationResult(isValid: true);

  /// Create a failing result with one or more failure reasons.
  factory TeeVerificationResult.fail(List<String> failures) {
    return TeeVerificationResult(isValid: false, failures: failures);
  }

  /// Create a failing result from a single failure reason.
  factory TeeVerificationResult.failSingle(String reason) {
    return TeeVerificationResult(isValid: false, failures: [reason]);
  }
}

// ── Trusted Hash Cache ─────────────────────────────────────────────────────

/// Caches trusted code hashes fetched from the hub, with TTL expiry.
///
/// This prevents redundant network calls while ensuring stale hashes
/// are eventually refreshed. The default TTL is 5 minutes.
class TrustedHashCache {
  final Duration ttl;
  final Map<String, _CachedEntry> _cache = {};

  TrustedHashCache({this.ttl = const Duration(minutes: 5)});

  /// Get a cached hash for [key], or null if expired or missing.
  String? get(String key) {
    final entry = _cache[key];
    if (entry == null) return null;
    if (DateTime.now().toUtc().isAfter(entry.expiresAt)) {
      _cache.remove(key);
      return null;
    }
    return entry.hash;
  }

  /// Set a hash for [key] with the configured TTL.
  void set(String key, String hash) {
    _cache[key] = _CachedEntry(
      hash: hash,
      expiresAt: DateTime.now().toUtc().add(ttl),
    );
  }

  /// Remove all entries from the cache.
  void clear() => _cache.clear();

  /// Number of cached entries.
  int get length => _cache.length;
}

/// Internal cache entry with expiry timestamp.
class _CachedEntry {
  final String hash;
  final DateTime expiresAt;
  const _CachedEntry({required this.hash, required this.expiresAt});
}

// ── Verifier ───────────────────────────────────────────────────────────────

/// Verifies TEE attestations and receipts client-side.
///
/// ## Flow
///
/// 1. Before invoking a capability, call [verifyAttestation] or
///    [verifyAttestationDetailed] to check the enclave's claim.
/// 2. After receiving the output, call [verifyReceipt] to confirm that the
///    attested enclave signed this input and this output.
///
/// Set the code hash with [trustCodeHash], or take it from the hub's registry
/// with [fetchTrustedHashes]. The registry is the hub's word: to be protected
/// FROM the hub's operator, pin the hash yourself. A pinned hash is never
/// replaced by the registry.
class TeeVerifier {
  final MarketSigner _signer;

  /// Known-good code hashes for trusted capabilities.
  final Map<String, String> _trustedCodeHashes;

  /// Cache for hub-fetched trusted hashes.
  final TrustedHashCache _hashCache;

  final Map<String, String> _enclavePublicKeys;

  /// Capabilities whose hash the caller set: a registry does not replace those.
  final Set<String> _pinned;

  TeeVerifier({
    required MarketSigner signer,
    Map<String, String>? trustedCodeHashes,
    TrustedHashCache? hashCache,
    Map<String, String>? enclavePublicKeys,
  })  : _signer = signer,
        _trustedCodeHashes = trustedCodeHashes ?? {},
        _hashCache = hashCache ?? TrustedHashCache(),
        _pinned = {...?trustedCodeHashes?.keys},
        _enclavePublicKeys = {
          ..._placeholderEnclaveKeys,
          ...?enclavePublicKeys,
        };

  /// Register a known-good code hash for a capability.
  void trustCodeHash(String capabilityId, String codeHash) {
    _pinned.add(capabilityId);
    _trustedCodeHashes[capabilityId] = codeHash;
    _hashCache.set(capabilityId, codeHash);
  }

  /// Fetch trusted code hashes from the hub's well-known endpoint.
  ///
  /// The hub exposes its trusted code registry at the well-known path:
  /// `{hubUrl}/.well-known/trusted-code-hashes.json`
  ///
  /// Each entry maps a capability ID pattern to an acceptable code hash.
  /// Results are cached locally with a configurable TTL.
  ///
  /// Returns the number of hashes fetched, or -1 on failure.
  Future<int> fetchTrustedHashes(String hubUrl, {http.Client? client}) async {
    final httpClient = client ?? http.Client();
    try {
      final uri = Uri.parse('$hubUrl/.well-known/trusted-code-hashes.json');
      final resp = await httpClient.get(uri);
      if (resp.statusCode != 200) return -1;

      final data = json.decode(resp.body) as Map<String, dynamic>;
      final hashes = data['hashes'] as List<dynamic>? ?? [];
      for (final entry in hashes) {
        final e = entry as Map<String, dynamic>;
        final capId = e['capability_id'] as String?;
        final codeHash = e['code_hash'] as String?;
        if (capId != null && codeHash != null && !_pinned.contains(capId)) {
          _hashCache.set(capId, codeHash);
          _trustedCodeHashes[capId] = codeHash;
        }
      }
      return hashes.length;
    } finally {
      if (client == null) httpClient.close(); // the caller's client stays open
    }
  }

  /// Verify a TEE attestation with full result details.
  ///
  /// Returns a [TeeVerificationResult] that captures every check outcome
  /// rather than failing fast, so callers can understand what went wrong.
  TeeVerificationResult verifyAttestationDetailed(
      TeeAttestation attestation, String capabilityId) {
    final failures =
        _attestationFailures(attestation, capabilityId, mustBeFresh: true);
    if (failures.isEmpty) return TeeVerificationResult.pass;
    return TeeVerificationResult.fail(failures);
  }

  List<String> _attestationFailures(
      TeeAttestation attestation, String capabilityId,
      {required bool mustBeFresh}) {
    final failures = <String>[];

    // 1. Platform check.
    if (!TeePlatform.isSupported(attestation.platform)) {
      failures.add('Unsupported TEE platform: ${attestation.platform}');
    }

    // 2. Expiry check — parse ISO 8601 timestamp properly.
    final ts = attestation.timestampUtc;
    if (ts == null) {
      failures.add('Invalid attestation timestamp: ${attestation.timestamp}');
    } else if (mustBeFresh && attestation.isExpired) {
      final age = DateTime.now().toUtc().difference(ts).inSeconds;
      failures.add(
          'Attestation expired (age: ${age}s, ttl: ${attestation.ttlS}s)');
    }

    // 3. PCR values must be non-empty for hardware attestations.
    if (attestation.pcrValues.isEmpty) {
      failures.add('PCR values are empty — attestation lacks hardware proof');
    }
    if (_hasSeparator([
      attestation.platform,
      attestation.enclaveId,
      attestation.codeHash,
      for (final pcr in const ['pcr0', 'pcr1', 'pcr2'])
        attestation.pcrValues[pcr] ?? '',
      attestation.instanceId,
      attestation.region,
      attestation.timestamp,
    ])) {
      failures.add("A field of the attestation contains '|'");
    }

    // 4. Code hash check against trusted registry.
    final expectedHash =
        _hashCache.get(capabilityId) ?? _trustedCodeHashes[capabilityId];
    if (expectedHash == null || expectedHash.isEmpty) {
      failures.add(
          'No trusted code hash for $capabilityId: set one with trustCodeHash');
    } else if (attestation.codeHash != expectedHash) {
      failures.add(
          'Code hash mismatch: expected $expectedHash, got ${attestation.codeHash}');
    }

    // 5. Enclave signature verification.
    final enclaveKey = _enclavePublicKeys[attestation.platform];
    if (enclaveKey == null) {
      failures.add(
          'No known enclave public key for platform: ${attestation.platform}');
    } else if (_placeholderEnclaveKeys.containsValue(enclaveKey)) {
      failures.add('Enclave public key for platform ${attestation.platform} is '
          'unconfigured: set enclavePublicKeys');
    } else if (!_signer.verify(
        enclaveKey, attestation.signature, attestation.canonical)) {
      failures.add('Enclave signature verification failed');
    }
    return failures;
  }

  /// Verify a TEE attestation BEFORE sending data.
  ///
  /// Returns true if the attestation is valid, not expired, and the code
  /// hash matches a trusted value. For detailed diagnostics, use
  /// [verifyAttestationDetailed].
  bool verifyAttestation(TeeAttestation attestation, String capabilityId) {
    return verifyAttestationDetailed(attestation, capabilityId).isValid;
  }

  /// Verify a TEE receipt AFTER receiving output.
  ///
  /// True when the enclave of [attestation] signed that it was given
  /// [sentInput] for [capabilityId] and answered [receivedOutput]. Both texts
  /// are the RFC 8785 form of the value (sorted keys, no spaces), which is what
  /// the enclave hashed.
  ///
  /// The attestation is checked again here (platform, code hash, signature)
  /// except for its age: a long call may outlive it. Check the age with
  /// [verifyAttestation] before you send the input.
  bool verifyReceipt(TeeReceipt receipt, String sentInput,
      String receivedOutput, TeeAttestation attestation, String capabilityId) {
    if (receipt.inputHash != _sha256Hex(sentInput)) return false;
    if (receipt.outputHash != _sha256Hex(receivedOutput)) return false;
    if (receipt.capabilityId != capabilityId) return false;
    if (receipt.attestationId != attestation.enclaveId) return false;
    if (_hasSeparator([
      receipt.receiptId,
      receipt.attestationId,
      capabilityId,
      receipt.timestamp,
    ])) {
      return false;
    }
    if (_attestationFailures(attestation, capabilityId, mustBeFresh: false)
        .isNotEmpty) {
      return false;
    }
    return _signer.verify(_enclavePublicKeys[attestation.platform]!,
        receipt.signature, receipt.canonical);
  }

  static String _sha256Hex(String text) =>
      sha256.convert(utf8.encode(text)).toString();

  /// A `|` inside a field could be read as the start of another field of the
  /// signed text.
  static bool _hasSeparator(List<String> fields) =>
      fields.any((f) => f.contains('|'));
}

/// Not keys: they mark a platform whose key the caller has not configured, and
/// never verify.
const _placeholderEnclaveKeys = <String, String>{
  'aws_nitro': 'nitro_enclave_pubkey_hex',
  'intel_tdx': 'tdx_enclave_pubkey_hex',
  'amd_sev': 'sev_enclave_pubkey_hex',
  'azure_cc': 'azure_cc_pubkey_hex',
};
