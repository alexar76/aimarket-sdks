//! TEE receipts against test-vectors/tee-receipt.json, signed by the hub.
use aimarket_agent::models::{TeeAttestation, TeeReceipt};
use aimarket_agent::{AimarketAgent, AimarketAgentConfig, TeeVerifier};
use serde_json::Value;
use std::collections::HashMap;

fn vector() -> Value {
    serde_json::from_str(include_str!("../../test-vectors/tee-receipt.json")).unwrap()
}

fn text<'a>(v: &'a Value, key: &str) -> &'a str {
    v[key].as_str().unwrap()
}

/// `base` with the fields of `change` put over it.
fn with(base: &Value, change: &Value) -> Value {
    let mut out = base.clone();
    for (key, value) in change.as_object().into_iter().flatten() {
        out[key] = value.clone();
    }
    out
}

fn keys(v: &Value) -> HashMap<String, String> {
    HashMap::from([("aws_nitro".into(), text(v, "enclavePublicKeyHex").into())])
}

fn hashes(v: &Value) -> HashMap<String, String> {
    HashMap::from([(text(v, "capabilityId").into(), text(v, "codeHash").into())])
}

fn verifier(trusted: HashMap<String, String>, keys: HashMap<String, String>) -> TeeVerifier {
    TeeVerifier::with_enclave_keys(&"11".repeat(32), trusted, keys)
}

fn check(verifier: &mut TeeVerifier, v: &Value, change: &Value) -> bool {
    let receipt: TeeReceipt = serde_json::from_value(with(&v["receipt"], &change["receipt"])).unwrap();
    let att: TeeAttestation =
        serde_json::from_value(with(&v["attestation"], &change["attestation"])).unwrap();
    verifier.verify_receipt(
        &receipt,
        change["input"].as_str().unwrap_or(text(v, "input")),
        change["output"].as_str().unwrap_or(text(v, "output")),
        &att,
        text(v, "capabilityId"),
    )
}

#[test]
fn builds_the_text_the_hub_signed() {
    let v = vector();
    let att: TeeAttestation = serde_json::from_value(v["attestation"].clone()).unwrap();
    let receipt: TeeReceipt = serde_json::from_value(v["receipt"].clone()).unwrap();
    assert_eq!(att.canonical(), text(&v, "attestationCanonical"));
    assert_eq!(receipt.canonical(), text(&v, "receiptCanonical"));
}

#[test]
fn accepts_the_genuine_pair_and_refuses_every_change() {
    let v = vector();
    let mut configured = verifier(hashes(&v), keys(&v));
    assert!(check(&mut configured, &v, &Value::Null));
    let refused = v["refused"].as_array().unwrap();
    assert!(refused.len() >= 15);
    for change in refused {
        assert!(!check(&mut configured, &v, change), "accepted: {}", change["name"]);
    }
}

#[test]
fn refuses_everything_without_a_trusted_hash_or_an_enclave_key() {
    let v = vector();
    let att: TeeAttestation = serde_json::from_value(v["attestation"].clone()).unwrap();
    let cap = text(&v, "capabilityId");
    for (trusted, keys, reason) in [
        (HashMap::new(), keys(&v), "No trusted code hash"),
        (hashes(&v), HashMap::new(), "unconfigured"),
    ] {
        let mut incomplete = verifier(trusted, keys);
        let result = incomplete.verify_attestation_detailed(&att, cap);
        assert_eq!(result.failures.len(), 1, "{:?}", result.failures);
        assert!(result.failures[0].contains(reason), "{:?}", result.failures);
        assert!(!check(&mut incomplete, &v, &Value::Null));
    }
}

#[test]
fn a_registry_does_not_replace_a_pinned_hash() {
    let v = vector();
    let listed = |hash: &str| serde_json::json!({"hashes": [{"capability_id": text(&v, "capabilityId"), "code_hash": hash}]});
    let mut pinned = verifier(hashes(&v), keys(&v));
    assert_eq!(pinned.load_trusted_hashes(&listed(&"ff".repeat(32))), 1);
    assert!(check(&mut pinned, &v, &Value::Null));
    let mut trusting = verifier(HashMap::new(), keys(&v));
    trusting.load_trusted_hashes(&listed(text(&v, "codeHash")));
    assert!(check(&mut trusting, &v, &Value::Null));
}

#[test]
fn the_agent_takes_the_enclave_key_from_its_configuration() {
    let v = vector();
    let att: TeeAttestation = serde_json::from_value(v["attestation"].clone()).unwrap();
    let receipt: TeeReceipt = serde_json::from_value(v["receipt"].clone()).unwrap();
    let cap = text(&v, "capabilityId");
    let agent = AimarketAgent::with_config(AimarketAgentConfig {
        enclave_public_keys: keys(&v),
        ..AimarketAgentConfig::new("http://127.0.0.1:9", &"11".repeat(32))
    });
    assert!(!agent.verify_tee_attestation(&att, cap));
    agent.trust_code_hash(cap, text(&v, "codeHash"));
    assert!(agent.verify_tee_attestation(&att, cap));
    assert!(agent.verify_tee_receipt(&receipt, text(&v, "input"), text(&v, "output"), &att, cap));
    assert!(!agent.verify_tee_receipt(&receipt, text(&v, "input"), "{}", &att, cap));
}
