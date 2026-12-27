// TEE receipts against test-vectors/tee-receipt.json, signed by the hub.
import 'dart:convert';
import 'dart:io';

import 'package:aimarket_agent/aimarket_agent.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:test/test.dart';

void main() {
  final v = jsonDecode(File('../test-vectors/tee-receipt.json').readAsStringSync())
      as Map<String, dynamic>;
  final capability = v['capabilityId'] as String;
  final keys = {'aws_nitro': v['enclavePublicKeyHex'] as String};
  final hashes = {capability: v['codeHash'] as String};
  final attestation = TeeAttestation.fromJson(v['attestation'] as Map<String, dynamic>);
  final receipt = TeeReceipt.fromJson(v['receipt'] as Map<String, dynamic>);

  AimarketAgent agent(
          {Map<String, String>? codeHashes,
          Map<String, String>? enclaveKeys,
          http.Client? client}) =>
      AimarketAgent(
        hubUrl: 'http://127.0.0.1:9',
        walletKey: '11' * 32,
        trustedCodeHashes: codeHashes,
        enclavePublicKeys: enclaveKeys,
        httpClient: client,
      );

  bool check(AimarketAgent a, [Map<String, dynamic> change = const {}]) => a.verifyTeeReceipt(
        TeeReceipt.fromJson({...receipt.toJson(), ...?change['receipt'] as Map<String, dynamic>?}),
        change['input'] as String? ?? v['input'] as String,
        change['output'] as String? ?? v['output'] as String,
        TeeAttestation.fromJson(
            {...attestation.toJson(), ...?change['attestation'] as Map<String, dynamic>?}),
        capability,
      );

  final configured = agent(codeHashes: {...hashes}, enclaveKeys: keys);

  test('builds the text the hub signed', () {
    expect(attestation.canonical, v['attestationCanonical']);
    expect(receipt.canonical, v['receiptCanonical']);
    expect(receipt.toJson(), v['receipt']);
  });

  test('accepts the attestation and the receipt', () {
    expect(configured.verifyTeeAttestation(attestation, capability), isTrue);
    expect(check(configured), isTrue);
  });

  for (final change in (v['refused'] as List).cast<Map<String, dynamic>>()) {
    test('refuses: ${change['name']}', () => expect(check(configured, change), isFalse));
  }

  test('refuses everything without a trusted code hash or without an enclave key', () {
    for (final a in [agent(enclaveKeys: keys), agent(codeHashes: {...hashes}), agent()]) {
      expect(a.verifyTeeAttestation(attestation, capability), isFalse);
      expect(check(a), isFalse);
    }
    String why({Map<String, String>? codeHashes, Map<String, String>? enclaveKeys}) => TeeVerifier(
          signer: MarketSigner(privateKeyHex: '11' * 32),
          trustedCodeHashes: codeHashes,
          enclavePublicKeys: enclaveKeys,
        ).verifyAttestationDetailed(attestation, capability).failures.join('; ');
    expect(why(enclaveKeys: keys),
        'No trusted code hash for $capability: set one with trustCodeHash');
    expect(why(codeHashes: {...hashes}), contains('unconfigured'));
  });

  test('keeps a pinned hash when the hub registry names another one', () async {
    http.Client registry(String hash) => MockClient((_) async => http.Response(
        jsonEncode({
          'hashes': [
            {'capability_id': capability, 'code_hash': hash}
          ]
        }),
        200));
    final pinned =
        agent(codeHashes: {...hashes}, enclaveKeys: keys, client: registry('ff' * 32));
    expect(await pinned.fetchTrustedHashes(), 1);
    expect(check(pinned), isTrue);
    final trusting = agent(enclaveKeys: keys, client: registry(v['codeHash'] as String));
    expect(check(trusting), isFalse);
    await trusting.fetchTrustedHashes();
    expect(check(trusting), isTrue);
  });
}
