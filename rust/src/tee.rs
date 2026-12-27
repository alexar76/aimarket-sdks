use crate::models::{TeeAttestation, TeeReceipt};
use crate::signer::MarketSigner;
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

/// Recognized TEE platform identifiers.
pub mod platform {
    pub const AWS_NITRO: &str = "aws_nitro";
    pub const INTEL_TDX: &str = "intel_tdx";
    pub const AMD_SEV: &str = "amd_sev";
    pub const AZURE_CC: &str = "azure_cc";

    pub fn is_supported(platform: &str) -> bool {
        matches!(
            platform,
            AWS_NITRO | INTEL_TDX | AMD_SEV | AZURE_CC
        )
    }
}

#[derive(Debug, Clone)]
pub struct TeeVerificationResult {
    pub is_valid: bool,
    pub failures: Vec<String>,
}

impl TeeVerificationResult {
    pub fn pass() -> Self {
        Self {
            is_valid: true,
            failures: vec![],
        }
    }

    pub fn fail(failures: Vec<String>) -> Self {
        Self {
            is_valid: false,
            failures,
        }
    }
}

pub struct TrustedHashCache {
    ttl: Duration,
    entries: HashMap<String, (String, SystemTime)>,
}

impl TrustedHashCache {
    pub fn new(ttl: Duration) -> Self {
        Self {
            ttl,
            entries: HashMap::new(),
        }
    }

    pub fn get(&mut self, key: &str) -> Option<String> {
        let (hash, expires_at) = self.entries.get(key)?;
        if SystemTime::now() > *expires_at {
            self.entries.remove(key);
            return None;
        }
        Some(hash.clone())
    }

    pub fn set(&mut self, key: &str, hash: &str) {
        let expires_at = SystemTime::now() + self.ttl;
        self.entries
            .insert(key.to_string(), (hash.to_string(), expires_at));
    }
}

/// Placeholder values registered for each supported platform. These are NOT
/// real trust anchors — they exist only so the verifier knows which platforms
/// it expects an operator to configure. A configured key MUST replace them via
/// [`TeeVerifier::with_enclave_keys`] before any attestation can pass; an
/// unreplaced default is treated as "unconfigured" and fails closed (see
/// [`is_placeholder_enclave_key`]).
const DEFAULT_ENCLAVE_PUBLIC_KEYS: &[(&str, &str)] = &[
    ("aws_nitro", "nitro_enclave_pubkey_hex"),
    ("intel_tdx", "tdx_enclave_pubkey_hex"),
    ("amd_sev", "sev_enclave_pubkey_hex"),
    ("azure_cc", "azure_cc_pubkey_hex"),
];

/// Returns `true` if `key` is one of the built-in placeholder enclave keys, i.e.
/// no real trust anchor has been configured for the platform. Such keys must
/// never be accepted as a valid signer.
fn is_placeholder_enclave_key(key: &str) -> bool {
    DEFAULT_ENCLAVE_PUBLIC_KEYS
        .iter()
        .any(|(_, placeholder)| *placeholder == key)
}

/// A `|` inside a field could be read as the start of another field of the signed text.
fn has_separator(fields: &[&str]) -> bool {
    fields.iter().any(|f| f.contains('|'))
}

/// Verifies TEE attestations and receipts client-side, against the enclave key and the code hash
/// YOU configured. Neither has a default: without them everything is refused.
///
/// The SDK does not read hardware evidence. Get the enclave key from a document you checked: for
/// AWS Nitro, `verify_nitro_attestation` in `aimarket-hub` returns it as `public_key`.
pub struct TeeVerifier {
    signer: MarketSigner,
    trusted_code_hashes: HashMap<String, String>,
    /// Capabilities whose hash the caller set: a hub registry does not replace those.
    pinned: HashSet<String>,
    hash_cache: TrustedHashCache,
    enclave_public_keys: HashMap<String, String>,
}

impl TeeVerifier {
    pub fn new(wallet_key_hex: &str, trusted: HashMap<String, String>) -> Self {
        Self::with_enclave_keys(wallet_key_hex, trusted, HashMap::new())
    }

    pub fn with_enclave_keys(
        wallet_key_hex: &str,
        trusted: HashMap<String, String>,
        enclave_overrides: HashMap<String, String>,
    ) -> Self {
        let mut enclave_public_keys: HashMap<String, String> = DEFAULT_ENCLAVE_PUBLIC_KEYS
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect();
        enclave_public_keys.extend(enclave_overrides);
        Self {
            signer: MarketSigner::new(wallet_key_hex),
            pinned: trusted.keys().cloned().collect(),
            trusted_code_hashes: trusted,
            hash_cache: TrustedHashCache::new(Duration::from_secs(300)),
            enclave_public_keys,
        }
    }

    pub fn trust_code_hash(&mut self, capability_id: &str, code_hash: &str) {
        self.pinned.insert(capability_id.to_string());
        self.remember(capability_id, code_hash);
    }

    fn remember(&mut self, capability_id: &str, code_hash: &str) {
        self.trusted_code_hashes
            .insert(capability_id.to_string(), code_hash.to_string());
        self.hash_cache.set(capability_id, code_hash);
    }

    /// Trust every entry of a hub's code registry — the body of
    /// `{hub}/.well-known/trusted-code-hashes.json`, `{"hashes": [{"capability_id", "code_hash"}]}`.
    ///
    /// This trusts the hub: to be protected FROM the hub's operator, pin the hash with
    /// [`TeeVerifier::trust_code_hash`]. A pinned hash is never replaced by the registry.
    ///
    /// Entries missing either field are skipped. Returns how many entries the document lists,
    /// the count the TypeScript and Dart SDKs return from `fetchTrustedHashes`.
    pub fn load_trusted_hashes(&mut self, registry: &serde_json::Value) -> usize {
        let Some(entries) = registry.get("hashes").and_then(|h| h.as_array()) else {
            return 0;
        };
        for entry in entries {
            let capability_id = entry.get("capability_id").and_then(|v| v.as_str());
            let code_hash = entry.get("code_hash").and_then(|v| v.as_str());
            if let (Some(capability_id), Some(code_hash)) = (capability_id, code_hash) {
                if !self.pinned.contains(capability_id) {
                    self.remember(capability_id, code_hash);
                }
            }
        }
        entries.len()
    }

    pub fn verify_attestation_detailed(
        &mut self,
        att: &TeeAttestation,
        capability_id: &str,
    ) -> TeeVerificationResult {
        let failures = self.attestation_failures(att, capability_id, true);
        if failures.is_empty() {
            TeeVerificationResult::pass()
        } else {
            TeeVerificationResult::fail(failures)
        }
    }

    fn attestation_failures(
        &mut self,
        att: &TeeAttestation,
        capability_id: &str,
        must_be_fresh: bool,
    ) -> Vec<String> {
        let mut failures = Vec::new();

        if !platform::is_supported(&att.platform) {
            failures.push(format!("Unsupported TEE platform: {}", att.platform));
        }

        if chrono_like_parse(&att.timestamp).is_err() {
            failures.push(format!("Invalid attestation timestamp: {}", att.timestamp));
        } else if must_be_fresh && att.is_expired() {
            failures.push("Attestation expired".into());
        }

        if att.pcr_values.is_empty() {
            failures.push("PCR values are empty — attestation lacks hardware proof".into());
        }
        if has_separator(&[
            &att.platform,
            &att.enclave_id,
            &att.code_hash,
            att.pcr("pcr0"),
            att.pcr("pcr1"),
            att.pcr("pcr2"),
            &att.instance_id,
            &att.region,
            &att.timestamp,
        ]) {
            failures.push("A field of the attestation contains '|'".into());
        }

        let expected = self
            .hash_cache
            .get(capability_id)
            .or_else(|| self.trusted_code_hashes.get(capability_id).cloned());
        match expected.filter(|hash| !hash.is_empty()) {
            None => failures.push(format!(
                "No trusted code hash for {capability_id}: set one with trust_code_hash"
            )),
            Some(expected_hash) if att.code_hash != expected_hash => failures.push(format!(
                "Code hash mismatch: expected {}, got {}",
                expected_hash, att.code_hash
            )),
            Some(_) => {}
        }

        match self.enclave_public_keys.get(&att.platform) {
            Some(key) if is_placeholder_enclave_key(key) => failures.push(format!(
                "Enclave public key for platform {} is unconfigured (default placeholder); \
                 refusing to trust attestation",
                att.platform
            )),
            Some(key) if !self.signer.verify(key, &att.signature, &att.canonical()) => {
                failures.push("Enclave signature verification failed".into());
            }
            None => failures.push(format!(
                "No known enclave public key for platform: {}",
                att.platform
            )),
            _ => {}
        }
        failures
    }

    pub fn verify_attestation(&mut self, att: &TeeAttestation, capability_id: &str) -> bool {
        self.verify_attestation_detailed(att, capability_id).is_valid
    }

    /// True when the enclave of `attestation` signed that it was given `sent_input` for
    /// `capability_id` and answered `received_output`. Both texts are the RFC 8785 form of the
    /// value (sorted keys, no spaces), which is what the enclave hashed.
    ///
    /// The attestation is checked again here (platform, code hash, signature) except for its age:
    /// a long call may outlive it. Check the age with [`TeeVerifier::verify_attestation`] before
    /// you send the input.
    pub fn verify_receipt(
        &mut self,
        receipt: &TeeReceipt,
        sent_input: &str,
        received_output: &str,
        attestation: &TeeAttestation,
        capability_id: &str,
    ) -> bool {
        if receipt.input_hash != sha256_hex(sent_input)
            || receipt.output_hash != sha256_hex(received_output)
            || receipt.capability_id != capability_id
            || receipt.attestation_id != attestation.enclave_id
            || has_separator(&[
                &receipt.receipt_id,
                &receipt.attestation_id,
                capability_id,
                &receipt.timestamp,
            ])
            || !self
                .attestation_failures(attestation, capability_id, false)
                .is_empty()
        {
            return false;
        }
        self.enclave_public_keys
            .get(&attestation.platform)
            .is_some_and(|key| self.signer.verify(key, &receipt.signature, &receipt.canonical()))
    }
}

fn sha256_hex(input: &str) -> String {
    let mut h = Sha256::new();
    h.update(input.as_bytes());
    hex::encode(h.finalize())
}

impl TeeReceipt {
    /// The text the enclave signs.
    pub fn canonical(&self) -> String {
        format!(
            "receipt_id:{}|attestation_id:{}|capability_id:{}|input_hash:{}|output_hash:{}|price_micro_usd:{}|timestamp:{}",
            self.receipt_id,
            self.attestation_id,
            self.capability_id,
            self.input_hash,
            self.output_hash,
            self.price_micro_usd,
            self.timestamp,
        )
    }
}

impl TeeAttestation {
    fn pcr(&self, name: &str) -> &str {
        self.pcr_values.get(name).map_or("", |v| v)
    }

    pub fn canonical(&self) -> String {
        format!(
            "platform:{}|enclave_id:{}|code_hash:{}|pcr0:{}|pcr1:{}|pcr2:{}|instance:{}|region:{}|timestamp:{}|ttl:{}",
            self.platform,
            self.enclave_id,
            self.code_hash,
            self.pcr("pcr0"),
            self.pcr("pcr1"),
            self.pcr("pcr2"),
            self.instance_id,
            self.region,
            self.timestamp,
            self.ttl_s,
        )
    }

    pub fn is_expired(&self) -> bool {
        let Ok(parsed) = chrono_like_parse(&self.timestamp) else {
            return true;
        };
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs() as i64;
        now - parsed > self.ttl_s
    }
}

/// Parse an ISO-8601 UTC timestamp (`YYYY-MM-DDThh:mm:ss[.fff][Z]`) into a Unix
/// epoch in seconds.
///
/// Implemented without a date-library dependency, but using a correct,
/// leap-year-aware calendar conversion (Howard Hinnant's "days from civil"
/// algorithm) rather than a fixed 365-day-year / 30-day-month approximation.
/// All fields are range-validated, so a malformed or out-of-range timestamp
/// returns `Err(())` and the caller fails closed (treats the attestation as
/// expired) instead of computing a bogus epoch.
fn chrono_like_parse(ts: &str) -> Result<i64, ()> {
    let trimmed = ts.trim_end_matches('Z');
    let (date_part, time_part) = trimmed.split_once('T').ok_or(())?;

    let (year, month, day) = {
        let mut parts = date_part.split('-');
        (
            parts.next().ok_or(())?.parse::<i64>().map_err(|_| ())?,
            parts.next().ok_or(())?.parse::<i64>().map_err(|_| ())?,
            parts.next().ok_or(())?.parse::<i64>().map_err(|_| ())?,
        )
    };
    let (hour, minute, second) = {
        let sec = time_part.split('.').next().unwrap_or(time_part);
        let mut parts = sec.split(':');
        (
            parts.next().ok_or(())?.parse::<i64>().map_err(|_| ())?,
            parts.next().ok_or(())?.parse::<i64>().map_err(|_| ())?,
            parts.next().ok_or(())?.parse::<i64>().map_err(|_| ())?,
        )
    };

    if !(1..=12).contains(&month) || !(0..=23).contains(&hour) || !(0..=59).contains(&minute) {
        return Err(());
    }
    // Allow second == 60 to tolerate leap seconds, as ISO-8601 permits.
    if !(0..=60).contains(&second) {
        return Err(());
    }
    if day < 1 || day > days_in_month(year, month) {
        return Err(());
    }

    let days = days_from_civil(year, month, day);
    Ok(days * 86_400 + hour * 3_600 + minute * 60 + second)
}

/// `true` for Gregorian leap years.
fn is_leap_year(year: i64) -> bool {
    (year % 4 == 0 && year % 100 != 0) || year % 400 == 0
}

/// Number of days in `month` (1–12) of `year`, leap-year aware.
fn days_in_month(year: i64, month: i64) -> i64 {
    match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if is_leap_year(year) => 29,
        2 => 28,
        _ => 0,
    }
}

/// Days since the Unix epoch (1970-01-01) for a proleptic Gregorian date.
///
/// Howard Hinnant's `days_from_civil`: exact for any `month` in `1..=12` and
/// `day` in `1..=31`, correctly accounting for leap years and month lengths.
fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    // Shift the year so that the leap day falls at the end of the era's cycle.
    let y = if month <= 2 { year - 1 } else { year };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400; // [0, 399]
    let doy = (153 * (if month > 2 { month - 3 } else { month + 9 }) + 2) / 5 + day - 1; // [0, 365]
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy; // [0, 146096]
    era * 146_097 + doe - 719_468
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    fn sample_attestation(signer: &MarketSigner) -> TeeAttestation {
        let att = TeeAttestation {
            platform: "aws_nitro".into(),
            enclave_id: "enclave-1".into(),
            code_hash: "abc123".into(),
            pcr_values: HashMap::from([("pcr0".into(), "pcr0val".into())]),
            instance_id: "i-1".into(),
            region: "us-east-1".into(),
            timestamp: "2099-01-01T00:00:00Z".into(),
            ttl_s: 300,
            signature: String::new(),
        };
        let canonical = att.canonical();
        TeeAttestation {
            signature: signer.sign(&canonical),
            ..att
        }
    }

    #[test]
    fn verifies_with_trusted_hash() {
        let signer = MarketSigner::new("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60");
        let att = sample_attestation(&signer);
        let mut verifier = TeeVerifier::with_enclave_keys(
            "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60",
            HashMap::from([("cap-1".into(), "abc123".into())]),
            HashMap::from([("aws_nitro".into(), signer.public_key_hex())]),
        );
        assert!(verifier.verify_attestation(&att, "cap-1"));
    }

    #[test]
    fn a_loaded_registry_is_enforced_and_skips_incomplete_entries() {
        let signer = MarketSigner::new("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60");
        let att = sample_attestation(&signer); // code_hash "abc123"
        let mut verifier = TeeVerifier::with_enclave_keys(
            "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60",
            HashMap::new(),
            HashMap::from([("aws_nitro".into(), signer.public_key_hex())]),
        );
        let listed = verifier.load_trusted_hashes(&serde_json::json!({"hashes": [
            {"capability_id": "cap-1", "code_hash": "abc123"},
            {"capability_id": "cap-2", "code_hash": "def456"},
            {"capability_id": "cap-3"},
            {"code_hash": "orphan"},
        ]}));
        assert_eq!(listed, 4);
        assert!(verifier.verify_attestation(&att, "cap-1"));
        let result = verifier.verify_attestation_detailed(&att, "cap-2");
        assert!(!result.is_valid);
        assert!(
            result
                .failures
                .iter()
                .any(|f| f.contains("Code hash mismatch")),
            "{:?}",
            result.failures
        );
    }

    #[test]
    fn a_registry_without_hashes_trusts_nothing() {
        let mut verifier = TeeVerifier::new("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60", HashMap::new());
        assert_eq!(verifier.load_trusted_hashes(&serde_json::json!({})), 0);
        assert_eq!(
            verifier.load_trusted_hashes(&serde_json::json!({"hashes": "nope"})),
            0
        );
    }

    #[test]
    fn rejects_unsupported_platform() {
        let signer = MarketSigner::new("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60");
        let mut att = sample_attestation(&signer);
        att.platform = "bogus".into();
        let mut verifier = TeeVerifier::new("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60", HashMap::new());
        let result = verifier.verify_attestation_detailed(&att, "cap-1");
        assert!(!result.is_valid);
    }

    #[test]
    fn rejects_default_enclave_key_fails_closed() {
        // No enclave override: the platform key stays a placeholder, which must
        // never be trusted even when everything else about the attestation is
        // self-consistent and signed.
        let signer = MarketSigner::new("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60");
        let att = sample_attestation(&signer);
        let mut verifier =
            TeeVerifier::new("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60", HashMap::from([("cap-1".into(), "abc123".into())]));
        let result = verifier.verify_attestation_detailed(&att, "cap-1");
        assert!(!result.is_valid);
        assert!(
            result.failures.iter().any(|f| f.contains("unconfigured")),
            "expected an unconfigured-key failure, got {:?}",
            result.failures
        );
    }

    #[test]
    fn epoch_matches_known_unix_timestamps() {
        assert_eq!(chrono_like_parse("1970-01-01T00:00:00Z"), Ok(0));
        assert_eq!(chrono_like_parse("2000-01-01T00:00:00Z"), Ok(946_684_800));
        // 2021-01-01T00:00:00Z — verifies post-2020 leap years are counted.
        assert_eq!(chrono_like_parse("2021-01-01T00:00:00Z"), Ok(1_609_459_200));
        assert_eq!(chrono_like_parse("2009-02-13T23:31:30Z"), Ok(1_234_567_890));
    }

    #[test]
    fn leap_day_and_month_boundaries() {
        // 2020 is a leap year: Feb 29 exists and maps to the correct epoch.
        assert_eq!(chrono_like_parse("2020-02-29T00:00:00Z"), Ok(1_582_934_400));
        // 2020-03-01 is exactly one day after the leap day.
        assert_eq!(
            chrono_like_parse("2020-03-01T00:00:00Z"),
            Ok(1_582_934_400 + 86_400)
        );
        // Crossing a non-Feb month boundary (Jan has 31 days).
        assert_eq!(
            chrono_like_parse("2021-02-01T00:00:00Z").unwrap()
                - chrono_like_parse("2021-01-01T00:00:00Z").unwrap(),
            31 * 86_400
        );
    }

    #[test]
    fn rejects_invalid_calendar_dates() {
        // 2021 is not a leap year, so Feb 29 is invalid and must fail to parse.
        assert_eq!(chrono_like_parse("2021-02-29T00:00:00Z"), Err(()));
        // 1900 is divisible by 100 but not 400 — not a leap year.
        assert_eq!(chrono_like_parse("1900-02-29T00:00:00Z"), Err(()));
        // 2000 is divisible by 400 — a leap year, so Feb 29 is valid.
        assert!(chrono_like_parse("2000-02-29T00:00:00Z").is_ok());
        // Out-of-range fields.
        assert_eq!(chrono_like_parse("2021-13-01T00:00:00Z"), Err(()));
        assert_eq!(chrono_like_parse("2021-04-31T00:00:00Z"), Err(()));
        assert_eq!(chrono_like_parse("2021-01-01T24:00:00Z"), Err(()));
    }

    #[test]
    fn leap_year_helpers() {
        assert!(is_leap_year(2020));
        assert!(is_leap_year(2000));
        assert!(!is_leap_year(1900));
        assert!(!is_leap_year(2021));
        assert_eq!(days_in_month(2020, 2), 29);
        assert_eq!(days_in_month(2021, 2), 28);
        assert_eq!(days_in_month(2021, 4), 30);
        assert_eq!(days_in_month(2021, 12), 31);
    }

    #[test]
    fn expiry_uses_correct_calendar_math() {
        // An attestation issued just before a leap day with a short TTL must be
        // considered expired "now" (2026), and a far-future one must not.
        let mut att = TeeAttestation {
            platform: "aws_nitro".into(),
            enclave_id: "e".into(),
            code_hash: "h".into(),
            pcr_values: HashMap::from([("pcr0".into(), "v".into())]),
            instance_id: "i".into(),
            region: "r".into(),
            timestamp: "2020-02-29T00:00:00Z".into(),
            ttl_s: 300,
            signature: String::new(),
        };
        assert!(att.is_expired(), "old attestation must be expired");
        att.timestamp = "2099-12-31T23:59:59Z".into();
        assert!(!att.is_expired(), "far-future attestation must not be expired");
        // Unparseable timestamp fails closed (treated as expired).
        att.timestamp = "not-a-timestamp".into();
        assert!(att.is_expired());
    }
}
