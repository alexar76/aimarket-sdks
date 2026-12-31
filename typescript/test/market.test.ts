import { describe, expect, it } from 'vitest';
import {
  AimarketException,
  AimarketNetworkException,
  AimarketPaymentException,
  AimarketSafetyException,
  market,
} from '../src';
import { MockFetch } from './mockFetch';

const HUB = 'https://independentai.network/hub';

function searchUrl(intent = 'audit my agent'): string {
  const query = new URLSearchParams({
    intent,
    budget: '0.25',
    min_trust: '0.3',
    max_latency_ms: '10000',
    limit: '10',
  });
  return `${HUB}/ai-market/v2/search?${query}`;
}

function searchBody(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    query: 'audit my agent',
    matches: [{
      capability_id: 'aegis.audit@v1',
      product_id: 'aegis',
      name: 'AEGIS Audit',
      description: 'Audits agent execution',
      routed_price_usd: 0.04,
      score: 0.97,
      trust_score: 0.91,
      p50_latency_ms: 230,
      source_hub: 'local',
      ...overrides,
    }],
    protocol_version: 'v2',
  });
}

function invokeBody(): string {
  return JSON.stringify({
    success: true,
    result: { findings: [] },
    price_usd: 0.04,
    latency_ms: 240,
    receipt: {
      receipt_id: 'rcpt_1',
      signature: { algorithm: 'ed25519', value: 'sig', pq_value: 'pq' },
    },
  });
}

function verificationBody(valid = true): string {
  return JSON.stringify({
    valid,
    classical_valid: valid,
    pq_present: true,
    pq_valid: valid,
    algorithm: 'ed25519+ml-dsa-65',
    signature_version: 'v3',
    signer_matches_live_key: valid,
    policy_requires_pq: true,
  });
}

describe('market.run', () => {
  it('searches, invokes once as a trial, and verifies the hybrid receipt', async () => {
    const mock = new MockFetch();
    mock.expectGet(searchUrl(), 200, searchBody());
    mock.expectPost(`${HUB}/ai-market/v2/invoke`, 200, invokeBody());
    mock.expectPost(`${HUB}/ai-market/v2/receipts/verify`, 200, verificationBody());

    const result = await market.run({
      intent: 'audit my agent',
      input: { trace: 'safe sample' },
      payment: { kind: 'trial', visitorId: 'visitor-stable' },
      fetch: mock.fetch,
    });

    expect(result.trusted).toBe(true);
    expect(result.selected.capability.capability_id).toBe('aegis.audit@v1');
    expect(result.paymentKind).toBe('trial');
    expect(mock.requestLog).toEqual([
      `GET ${searchUrl()}`,
      `POST ${HUB}/ai-market/v2/invoke`,
      `POST ${HUB}/ai-market/v2/receipts/verify`,
    ]);
    expect(mock.headerLog[1].get('X-AIMarket-Sandbox-Visitor')).toBe('visitor-stable');
    expect(mock.headerLog[1].get('X-AIMarket-Route-Ok')).toBe('1');
    const invoke = JSON.parse(mock.bodyLog[1]);
    expect(invoke).toMatchObject({
      capability_id: 'aegis.audit@v1',
      product_id: 'aegis',
      source_hub: 'local',
      input: { trace: 'safe sample' },
      max_price_usd: 0.25,
    });
  });

  it('sends channel credentials only as headers', async () => {
    const mock = new MockFetch();
    mock.expectGet(searchUrl(), 200, searchBody());
    mock.expectPost(`${HUB}/ai-market/v2/invoke`, 200, invokeBody());

    await market.run({
      intent: 'audit my agent',
      input: {},
      payment: { kind: 'channel', channelId: 'channel-1', channelSecret: 'secret-1' },
      receiptPolicy: 'off',
      fetch: mock.fetch,
    });

    expect(mock.headerLog[1].get('X-Payment-Channel')).toBe('channel-1');
    expect(mock.headerLog[1].get('X-Payment-Channel-Secret')).toBe('secret-1');
    expect(mock.bodyLog[1]).not.toContain('secret-1');
    expect(mock.requestLog.join('\n')).not.toContain('secret-1');
  });

  it('refuses a server match that violates the local budget', async () => {
    const mock = new MockFetch();
    mock.expectGet(searchUrl(), 200, searchBody({ routed_price_usd: 99 }));
    await expect(market.run({
      intent: 'audit my agent', input: {}, fetch: mock.fetch,
    })).rejects.toBeInstanceOf(AimarketException);
    expect(mock.requestCount).toBe(1);
  });

  it('fails closed when a match has no explicit price', async () => {
    const mock = new MockFetch();
    mock.expectGet(searchUrl(), 200, searchBody({
      routed_price_usd: undefined,
      price_per_call_usd: undefined,
    }));
    await expect(market.run({
      intent: 'audit my agent', input: {}, fetch: mock.fetch,
    })).rejects.toThrow('No eligible capability');
    expect(mock.requestCount).toBe(1);
  });

  it('rejects non-serializable input before any network request', async () => {
    const mock = new MockFetch();
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    await expect(market.run({
      intent: 'audit my agent', input: cyclic, fetch: mock.fetch,
    })).rejects.toThrow('JSON-serializable');
    expect(mock.requestCount).toBe(0);
  });

  it('fails closed on an invalid receipt', async () => {
    const mock = new MockFetch();
    mock.expectGet(searchUrl(), 200, searchBody());
    mock.expectPost(`${HUB}/ai-market/v2/invoke`, 200, invokeBody());
    mock.expectPost(`${HUB}/ai-market/v2/receipts/verify`, 200, verificationBody(false));
    await expect(market.run({
      intent: 'audit my agent', input: {}, fetch: mock.fetch,
    })).rejects.toBeInstanceOf(AimarketSafetyException);
  });

  it('surfaces 402 and never retries a possibly charged invoke', async () => {
    const mock = new MockFetch();
    mock.expectGet(searchUrl(), 200, searchBody());
    mock.expectPost(`${HUB}/ai-market/v2/invoke`, 402, JSON.stringify({ error: 'payment_required' }));
    await expect(market.run({
      intent: 'audit my agent', input: {}, fetch: mock.fetch,
    })).rejects.toBeInstanceOf(AimarketPaymentException);
    expect(mock.requestLog.filter((item) => item.includes('/invoke'))).toHaveLength(1);
  });

  it('says what the Hub said when an invoke is refused', async () => {
    const mock = new MockFetch();
    mock.expectGet(searchUrl(), 200, searchBody());
    mock.expectPost(`${HUB}/ai-market/v2/invoke`, 400, JSON.stringify({
      detail: { error: 'incomplete_input', missing: ['candidate'], message: 'input is incomplete' },
    }));
    const error = await market.run({
      intent: 'audit my agent', input: { trace: 'x' }, fetch: mock.fetch,
    }).catch((caught) => caught);
    expect(error).toBeInstanceOf(AimarketException);
    expect(error.statusCode).toBe(400);
    expect(error.message).toBe(
      'Capability invoke failed: HTTP 400 from aegis.audit@v1: incomplete_input: input is incomplete: ' +
      'missing input: candidate'
    );
    expect(mock.requestLog.filter((item) => item.includes('/invoke'))).toHaveLength(1);
  });

  it('keeps a refusal to one bounded line and cuts out its own credentials', async () => {
    const mock = new MockFetch();
    mock.expectGet(searchUrl(), 200, searchBody());
    mock.expectPost(`${HUB}/ai-market/v2/invoke`, 402, JSON.stringify({
      error: 'payment_required',
      detail: `key sk-live-123456 has no credit\n\u0007${'x'.repeat(2000)}`,
    }));
    const error = await market.run({
      intent: 'audit my agent', input: {}, fetch: mock.fetch,
      payment: { kind: 'credits', apiKey: 'sk-live-123456' },
    }).catch((caught) => caught);
    expect(error).toBeInstanceOf(AimarketPaymentException);
    expect(error.message).toContain('payment_required: key [redacted] has no credit');
    expect(error.message).not.toContain('sk-live-123456');
    expect(error.message).not.toMatch(/[\n\u0007]/);
    expect(error.message.length).toBeLessThan(400);
  });

  it('still fails with the status alone when the refusal is not JSON', async () => {
    const mock = new MockFetch();
    mock.expectGet(searchUrl(), 200, searchBody());
    mock.expectPost(`${HUB}/ai-market/v2/invoke`, 500, '<html>bad gateway</html>');
    await expect(market.run({
      intent: 'audit my agent', input: {}, fetch: mock.fetch,
    })).rejects.toThrow('Capability invoke failed: HTTP 500 from aegis.audit@v1');
  });

  it('takes the named capability and no other', async () => {
    const mock = new MockFetch();
    const body = JSON.parse(searchBody());
    body.matches.push({ ...body.matches[0], capability_id: 'gaia.weather.read@v1', product_id: 'gaia.gateway',
      source_hub: 'https://iot.modelmarket.dev', routed_price_usd: 0.001 });
    mock.expectGet(searchUrl('audit my agent').replace('limit=10', 'limit=50'), 200, JSON.stringify(body));
    mock.expectPost(`${HUB}/ai-market/v2/invoke`, 200, invokeBody());
    const result = await market.run({
      intent: 'audit my agent', input: { city: 'Berlin' }, capabilityId: 'gaia.weather.read@v1',
      receiptPolicy: 'off', fetch: mock.fetch,
    });
    expect(result.selected.capability.capability_id).toBe('gaia.weather.read@v1');
    expect(JSON.parse(mock.bodyLog[1])).toMatchObject({
      capability_id: 'gaia.weather.read@v1', product_id: 'gaia.gateway', source_hub: 'https://iot.modelmarket.dev',
    });
  });

  it('invokes nothing when the named capability is not offered', async () => {
    const mock = new MockFetch();
    mock.expectGet(searchUrl('audit my agent').replace('limit=10', 'limit=50'), 200, searchBody());
    const error = await market.run({
      intent: 'audit my agent', input: {}, capabilityId: 'gaia.weather.read@v1', fetch: mock.fetch,
    }).catch((caught) => caught);
    expect(error.message).toContain('gaia.weather.read@v1 is not among the offers');
    expect(error.message).toContain('it offers: aegis.audit@v1');
    expect(mock.requestLog.filter((item) => item.includes('/invoke'))).toHaveLength(0);
  });

  it('puts a neighbour node\'s output where result is read', async () => {
    const mock = new MockFetch();
    mock.expectGet(searchUrl(), 200, searchBody());
    mock.expectPost(`${HUB}/ai-market/v2/invoke`, 200, JSON.stringify({
      ok: true, success: true, output: { reading: { temperature_c: 6.3 } }, price_usd: 0, latency_ms: 9,
    }));
    const result = await market.run({
      intent: 'audit my agent', input: {}, receiptPolicy: 'off', fetch: mock.fetch,
    });
    expect(result.invocation.result).toEqual({ reading: { temperature_c: 6.3 } });
  });

  describe('an answer another node delivered', () => {
    const routedAnswer = (): string => JSON.stringify({
      ok: true, success: true, output: { reading: { temperature_c: 6.3 } }, price_usd: 0, latency_ms: 9,
      receipt: { nonce: 'n1', signature: { algorithm: 'ed25519', public_key: 'peer', value: 'sig' } },
      receipt_binding: { v: 3, hub: HUB, receipt_nonce: 'n1', output_member: 'output' },
    });
    const peerVerdict = (binding?: Record<string, unknown>): string => JSON.stringify({
      valid: true, classical_valid: true, pq_present: false, pq_valid: null, algorithm: 'ed25519',
      signature_version: 1, signer: 'https://iot.modelmarket.dev', signer_matches_live_key: false,
      policy_requires_pq: false, ...(binding ? { binding } : {}),
    });
    const goodBinding = {
      valid: true, signature_valid: true, signer: HUB, hub_matches: true, names_this_receipt: true,
      output_matches: true, input_matches: true,
    };

    it('is trusted when the Hub bound it to the neighbour\'s receipt', async () => {
      const mock = new MockFetch();
      mock.expectGet(searchUrl(), 200, searchBody());
      mock.expectPost(`${HUB}/ai-market/v2/invoke`, 200, routedAnswer());
      mock.expectPost(`${HUB}/ai-market/v2/receipts/verify`, 200, peerVerdict(goodBinding));
      const result = await market.run({ intent: 'audit my agent', input: { city: 'Berlin' }, fetch: mock.fetch });
      expect(result.trusted).toBe(true);
      expect(result.receiptVerification?.signer).toBe('https://iot.modelmarket.dev');
      const sent = JSON.parse(mock.bodyLog[2]);
      expect(sent.input).toEqual({ city: 'Berlin' });
      expect(sent.receipt_binding.receipt_nonce).toBe('n1');
      expect(sent.response.output).toEqual({ reading: { temperature_c: 6.3 } });
      expect(sent.response.result).toBeUndefined(); // the answer as received, not as normalised
    });

    it.each([
      ['no binding in the verdict', undefined],
      ['a binding that does not hold', { ...goodBinding, valid: false }],
      ['a binding that does not cover the output', { ...goodBinding, output_matches: undefined }],
      ['a binding that does not cover the input', { ...goodBinding, input_matches: false }],
      ['a binding signed by someone else', { ...goodBinding, signer: 'https://iot.modelmarket.dev' }],
    ])('is refused with %s', async (_name, binding) => {
      const mock = new MockFetch();
      mock.expectGet(searchUrl(), 200, searchBody());
      mock.expectPost(`${HUB}/ai-market/v2/invoke`, 200, routedAnswer());
      mock.expectPost(`${HUB}/ai-market/v2/receipts/verify`, 200, peerVerdict(binding));
      await expect(market.run({ intent: 'audit my agent', input: {}, fetch: mock.fetch }))
        .rejects.toThrow('The receipt is from another node and the Hub did not bind it to this answer');
      expect(mock.requestLog.filter((item) => item.includes('/invoke'))).toHaveLength(1);
    });

    it('asks again with the receipt alone when a Hub does not take a binding', async () => {
      const mock = new MockFetch();
      mock.expectGet(searchUrl(), 200, searchBody());
      mock.expectPost(`${HUB}/ai-market/v2/invoke`, 200, routedAnswer());
      mock.expectPost(`${HUB}/ai-market/v2/receipts/verify`, 422, '{}');
      mock.expectPost(`${HUB}/ai-market/v2/receipts/verify`, 200, peerVerdict());
      const result = await market.run({
        intent: 'audit my agent', input: {}, receiptPolicy: 'verify-if-present', fetch: mock.fetch,
      });
      expect(result.trusted).toBe(false);
      expect(JSON.parse(mock.bodyLog[3])).toEqual({ receipt: JSON.parse(routedAnswer()).receipt });
      expect(mock.requestLog.filter((item) => item.includes('/invoke'))).toHaveLength(1);
    });
  });

  it('surfaces an atomic price-limit conflict and never retries invoke', async () => {
    const mock = new MockFetch();
    mock.expectGet(searchUrl(), 200, searchBody());
    mock.expectPost(`${HUB}/ai-market/v2/invoke`, 409, JSON.stringify({
      error: 'price_limit_exceeded',
      maximum_price_usd: 0.25,
      current_price_usd: 0.30,
    }));

    const error = await market.run({
      intent: 'audit my agent', input: {}, fetch: mock.fetch,
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(AimarketException);
    expect((error as AimarketException).statusCode).toBe(409);
    expect((error as Error).message).toContain('search again');
    expect(mock.requestLog.filter((item) => item.includes('/invoke'))).toHaveLength(1);
  });

  it('rejects insecure remote Hub URLs before sending data', async () => {
    await expect(market.run({
      hubUrl: 'http://example.com/hub',
      intent: 'audit my agent',
      input: {},
      fetch: new MockFetch().fetch,
    })).rejects.toThrow('HTTPS');
  });

  it('classifies transport failures as network errors', async () => {
    const failingFetch = (async () => {
      throw new TypeError('offline');
    }) as typeof fetch;
    await expect(market.run({
      intent: 'audit my agent', input: {}, fetch: failingFetch,
    })).rejects.toBeInstanceOf(AimarketNetworkException);
  });
});
