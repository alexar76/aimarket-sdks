import {
  AimarketException,
  AimarketNetworkException,
  AimarketPaymentException,
  AimarketSafetyException,
} from './errors';
import {
  type InvokeResult,
  type PlanStep,
  type SearchMatch,
  type SearchResponse,
  searchMatchToPlanStep,
  withResult,
} from './models';

const DEFAULT_HUB = 'https://independentai.network/hub';
const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_INPUT_BYTES = 128 * 1024;
const MAX_REASON_CHARS = 300;
// The Hub's verifier takes 256 KiB; leave room for the envelope.
const MAX_VERIFY_BYTES = 240 * 1024;

export type MarketPayment =
  | { kind: 'trial'; visitorId?: string }
  | { kind: 'credits'; apiKey: string }
  | { kind: 'channel'; channelId: string; channelSecret: string };

export interface MarketRunOptions {
  /** Natural-language job to search for. */
  intent: string;
  /** Input sent only after an offer passes the local budget/trust/latency checks. */
  input: Record<string, unknown>;
  /**
   * Take this capability and no other. The search still runs for `intent`; if the capability
   * is not among the offers that pass the limits, nothing is invoked. Without it the Hub's
   * first eligible match is used, and `input` has to fit whatever that turns out to be.
   */
  capabilityId?: string;
  /** Independent AI Hub by default; include /hub for a subpath deployment. */
  hubUrl?: string;
  /** Maximum routed price for the selected offer. Defaults to $0.25. */
  budgetUsd?: number;
  /** Minimum advertised trust score. Defaults to 0.3. */
  minTrust?: number;
  /** Maximum advertised p50 latency. Defaults to 10 seconds. */
  maxLatencyMs?: number;
  category?: string;
  /** Trial is the zero-setup default. Credentials are sent only as headers. */
  payment?: MarketPayment;
  /** Optional Pay-on-Verified request block forwarded to the Hub. */
  verify?: Record<string, unknown>;
  /** Require a Hub-verified receipt by default. */
  receiptPolicy?: 'require' | 'verify-if-present' | 'off';
  timeoutMs?: number;
  affiliate?: string;
  /** Injectable fetch for tests or custom runtimes. */
  fetch?: typeof fetch;
}

export interface ReceiptVerification {
  valid: boolean;
  classical_valid: boolean;
  pq_present: boolean;
  pq_valid: boolean | null;
  /** Hub 3.20.0+: whether the ML-DSA key was pinned (this hub's own, or one pinned for the peer). */
  pq_pinned?: boolean | null;
  algorithm: string;
  signature_version: string | null;
  signer_matches_live_key: boolean;
  policy_requires_pq: boolean;
  /** Whose pinned key the receipt verified under: this Hub's address, or a neighbour's. */
  signer?: string | null;
  /**
   * The Hub's signed statement that ties this answer and this input to this receipt
   * (`receipt_binding`), as the Hub checked it. Present when the answer carried one.
   */
  binding?: {
    valid: boolean;
    signature_valid?: boolean;
    signer?: string;
    hub_matches?: boolean;
    names_this_receipt?: boolean;
    output_matches?: boolean;
    input_matches?: boolean;
    detail?: string;
  };
}

export interface MarketRunResult {
  intent: string;
  selected: PlanStep;
  invocation: InvokeResult;
  receiptVerification?: ReceiptVerification;
  trusted: boolean;
  paymentKind: MarketPayment['kind'];
  protocolVersion: 'v2';
}

let processVisitorId: string | undefined;

function defaultVisitorId(): string {
  if (processVisitorId) return processVisitorId;
  const random = globalThis.crypto?.randomUUID?.() ??
    `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  processVisitorId = `sdk-${random}`.slice(0, 96);
  return processVisitorId;
}

function finiteNumber(name: string, value: number, min: number, max: number): number {
  if (!Number.isFinite(value) || value < min || value > max) {
    throw new AimarketException(`${name} must be between ${min} and ${max}`);
  }
  return value;
}

function normalizedHubUrl(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new AimarketException('hubUrl must be an absolute URL');
  }
  const local = ['localhost', '127.0.0.1', '::1'].includes(parsed.hostname);
  if (parsed.protocol !== 'https:' && !(local && parsed.protocol === 'http:')) {
    throw new AimarketException('hubUrl must use HTTPS (HTTP is allowed only on localhost)');
  }
  if (parsed.username || parsed.password) {
    throw new AimarketException('hubUrl must not contain credentials');
  }
  parsed.search = '';
  parsed.hash = '';
  return parsed.toString().replace(/\/$/, '');
}

async function jsonBody<T>(response: Response): Promise<T> {
  try {
    return await response.json() as T;
  } catch {
    throw new AimarketException(`Hub returned invalid JSON (HTTP ${response.status})`);
  }
}

/** Whether a binding was signed with the Hub's own key: the verifier names that Hub, or "self". */
function sameHub(signer: unknown, hubUrl: string): boolean {
  if (typeof signer !== 'string' || !signer) return false;
  return signer === 'self' || signer.replace(/\/+$/, '') === hubUrl;
}

function selectedPrice(match: SearchMatch): number {
  const raw: unknown = match.routed_price_usd ?? match.price_per_call_usd;
  if (raw === undefined || raw === null || raw === '') return Number.NaN;
  return Number(raw);
}

/** Text from a remote Hub, made safe for an error message: one line, bounded. */
function plainText(value: string, limit: number): string {
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, limit);
}

/**
 * The Hub's own words about a refusal. "HTTP 400" alone told a newcomer nothing: the Hub had
 * said which input field was missing, and the SDK dropped it.
 *
 * Anything this SDK sent as a credential is cut out, in case a Hub echoes its request.
 */
async function refusalReason(response: Response, secrets: string[]): Promise<string> {
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return '';
  }
  const parts: string[] = [];
  const say = (value: unknown): void => {
    if (typeof value !== 'string') return;
    const text = plainText(value, MAX_REASON_CHARS);
    if (text && !parts.includes(text)) parts.push(text);
  };
  const read = (value: unknown, depth: number): void => {
    if (!value || typeof value !== 'object' || depth > 2) return;
    if (Array.isArray(value)) {
      // A validation error: a list of { loc, msg }.
      for (const item of value.slice(0, 3)) {
        const entry = item as { loc?: unknown; msg?: unknown };
        const where = Array.isArray(entry?.loc) ? entry.loc.filter((part) => part !== 'body').join('.') : '';
        if (typeof entry?.msg === 'string') say(where ? `${where}: ${entry.msg}` : entry.msg);
      }
      return;
    }
    const data = value as Record<string, unknown>;
    say(data.error);
    if (typeof data.detail === 'string') say(data.detail);
    else read(data.detail, depth + 1);
    say(data.message);
    if (Array.isArray(data.missing)) {
      const names = data.missing.filter((name): name is string => typeof name === 'string').slice(0, 10);
      if (names.length) say(`missing input: ${names.join(', ')}`);
    }
  };
  read(body, 0);
  let reason = parts.join(': ');
  for (const secret of secrets) {
    if (secret.length >= 4) reason = reason.split(secret).join('[redacted]');
  }
  return reason.slice(0, MAX_REASON_CHARS);
}

function chooseOffer(
  response: SearchResponse,
  budgetUsd: number,
  minTrust: number,
  maxLatencyMs: number,
  capabilityId = ''
): PlanStep | undefined {
  const match = (response.matches ?? []).find((candidate) => {
    if (capabilityId && candidate.capability_id !== capabilityId) return false;
    const price = selectedPrice(candidate);
    const trust = Number(candidate.trust_score ?? 0);
    const latency = Number(candidate.p50_latency_ms ?? Number.POSITIVE_INFINITY);
    return Number.isFinite(price) && price >= 0 && price <= budgetUsd &&
      Number.isFinite(trust) && trust >= minTrust &&
      Number.isFinite(latency) && latency <= maxLatencyMs;
  });
  return match ? searchMatchToPlanStep(match) : undefined;
}

async function fetchWithTimeout(
  fetchFn: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchFn(url, { redirect: 'error', ...init, signal: controller.signal });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    const reason = controller.signal.aborted
      ? `timed out after ${timeoutMs} ms`
      : detail;
    throw new AimarketNetworkException(`Hub request failed: ${reason}`);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * One safe market transaction: search, select, invoke once, and verify the receipt.
 *
 * The invoke is deliberately never retried. A lost response can still represent a
 * successful paid debit, so automatic retry would risk charging twice.
 */
async function run(options: MarketRunOptions): Promise<MarketRunResult> {
  const intent = options.intent?.trim();
  if (!intent || intent.length > 2_000) {
    throw new AimarketException('intent must contain 1 to 2000 characters');
  }
  let encodedInput: string;
  try {
    const serialized = JSON.stringify(options.input);
    if (typeof serialized !== 'string') {
      throw new TypeError('not a JSON value');
    }
    encodedInput = serialized;
  } catch {
    throw new AimarketException('input must be JSON-serializable');
  }
  if (new TextEncoder().encode(encodedInput).byteLength > MAX_INPUT_BYTES) {
    throw new AimarketException('input exceeds 128 KiB');
  }

  const hubUrl = normalizedHubUrl(options.hubUrl ?? DEFAULT_HUB);
  const budgetUsd = finiteNumber('budgetUsd', options.budgetUsd ?? 0.25, 0, 1_000_000);
  const minTrust = finiteNumber('minTrust', options.minTrust ?? 0.3, 0, 1);
  const maxLatencyMs = finiteNumber(
    'maxLatencyMs', options.maxLatencyMs ?? 10_000, 1, 3_600_000
  );
  const timeoutMs = finiteNumber('timeoutMs', options.timeoutMs ?? DEFAULT_TIMEOUT_MS, 100, 600_000);
  const fetchFn = options.fetch ?? fetch;
  const affiliate = (options.affiliate ?? 'aimarket-sdk-ts-market-run').slice(0, 128);

  const capabilityId = options.capabilityId?.trim() ?? '';
  if (capabilityId.length > 256) throw new AimarketException('capabilityId exceeds 256 characters');

  const query = new URLSearchParams({
    intent,
    budget: String(budgetUsd),
    min_trust: String(minTrust),
    max_latency_ms: String(Math.floor(maxLatencyMs)),
    // A named capability need not be the Hub's first answer to the intent.
    limit: capabilityId ? '50' : '10',
  });
  const category = options.category?.trim() ?? '';
  if (category.length > 128) throw new AimarketException('category exceeds 128 characters');
  if (category) query.set('category', category);

  const search = await fetchWithTimeout(
    fetchFn,
    `${hubUrl}/ai-market/v2/search?${query}`,
    { headers: { 'X-AIMarket-Affiliate': affiliate } },
    timeoutMs
  );
  if (!search.ok) {
    throw new AimarketException(`Market search failed: HTTP ${search.status}`);
  }
  const searchResult = await jsonBody<SearchResponse>(search);
  const selected = chooseOffer(searchResult, budgetUsd, minTrust, maxLatencyMs, capabilityId);
  if (!selected) {
    if (capabilityId) {
      const offered = (searchResult.matches ?? []).slice(0, 5)
        .map((candidate) => plainText(String(candidate.capability_id ?? ''), 80)).filter(Boolean);
      throw new AimarketException(
        `${capabilityId} is not among the offers this Hub has for "${intent}" within the budget, trust ` +
        `and latency limits` + (offered.length ? ` (it offers: ${offered.join(', ')})` : '')
      );
    }
    throw new AimarketException(`No eligible capability found for: ${intent}`);
  }

  const payment = options.payment ?? { kind: 'trial' as const };
  const secrets: string[] = [];
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'X-AIMarket-Affiliate': affiliate,
    'X-AIMarket-Route-Ok': '1',
  };
  if (payment.kind === 'trial') {
    headers['X-AIMarket-Sandbox-Visitor'] = payment.visitorId?.trim() || defaultVisitorId();
  } else if (payment.kind === 'credits') {
    if (!payment.apiKey?.trim()) throw new AimarketException('credits apiKey is required');
    headers['X-API-Key'] = payment.apiKey.trim();
    secrets.push(payment.apiKey.trim());
  } else {
    if (!payment.channelId?.trim() || !payment.channelSecret?.trim()) {
      throw new AimarketException('channelId and channelSecret are required');
    }
    headers['X-Payment-Channel'] = payment.channelId.trim();
    headers['X-Payment-Channel-Secret'] = payment.channelSecret.trim();
    secrets.push(payment.channelSecret.trim());
  }

  const body: Record<string, unknown> = {
    capability_id: selected.capability.capability_id,
    product_id: selected.capability.product_id,
    source_hub: selected.capability.source_hub,
    input: options.input,
    // Server-side compare-and-set closes the search→invoke reprice window.
    max_price_usd: budgetUsd,
  };
  if (options.verify) body.verify = options.verify;

  const invoked = await fetchWithTimeout(
    fetchFn,
    `${hubUrl}/ai-market/v2/invoke`,
    { method: 'POST', headers, body: JSON.stringify(body) },
    timeoutMs
  );
  const chosen = selected.capability.capability_id;
  if (invoked.status === 402) {
    const reason = await refusalReason(invoked, secrets);
    throw new AimarketPaymentException(
      `Payment or free-trial allowance is required for ${chosen}` + (reason ? `: ${reason}` : '')
    );
  }
  if (invoked.status === 403) {
    const reason = await refusalReason(invoked, secrets);
    throw new AimarketSafetyException(
      `Invocation of ${chosen} was blocked by the Hub safety policy` + (reason ? `: ${reason}` : '')
    );
  }
  if (invoked.status === 409) {
    throw new AimarketException(
      'The selected capability now costs more than budgetUsd; search again before invoking',
      409
    );
  }
  if (!invoked.ok) {
    const reason = await refusalReason(invoked, secrets);
    throw new AimarketException(
      `Capability invoke failed: HTTP ${invoked.status} from ${chosen}` + (reason ? `: ${reason}` : ''),
      invoked.status
    );
  }
  // As received: the binding is checked against the answer's own bytes, before `withResult`.
  const answered = await jsonBody<InvokeResult & { receipt_binding?: Record<string, unknown> }>(invoked);
  const invocation: InvokeResult = withResult(answered);

  const receiptPolicy = options.receiptPolicy ?? 'require';
  let receiptVerification: ReceiptVerification | undefined;
  if (receiptPolicy !== 'off' && invocation.receipt) {
    const verify = (payload: string): Promise<Response> => fetchWithTimeout(
      fetchFn,
      `${hubUrl}/ai-market/v2/receipts/verify`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-AIMarket-Affiliate': affiliate },
        body: payload,
      },
      timeoutMs
    );
    const plain = JSON.stringify({ receipt: invocation.receipt });
    // An answer another node delivered carries that node's receipt and the Hub's binding of
    // it. The Hub checks the binding against the answer and the input, so both go along.
    const bound = answered.receipt_binding
      ? JSON.stringify({
        receipt: invocation.receipt,
        receipt_binding: answered.receipt_binding,
        response: answered,
        input: options.input,
      })
      : '';
    const withBinding = Boolean(bound) && new TextEncoder().encode(bound).byteLength <= MAX_VERIFY_BYTES;
    let verified = await verify(withBinding ? bound : plain);
    if (withBinding && [400, 413, 422].includes(verified.status)) {
      // A Hub that does not take a binding still verifies the receipt. Asking again is safe:
      // verification charges nothing.
      verified = await verify(plain);
    }
    if (!verified.ok) {
      throw new AimarketSafetyException(`Receipt verification unavailable: HTTP ${verified.status}`);
    }
    receiptVerification = await jsonBody<ReceiptVerification>(verified);
  }

  const check = receiptVerification;
  const pqHolds = Boolean(check && (!check.policy_requires_pq || check.pq_valid === true));
  // The Hub's own receipt: its signature under the Hub's live key.
  const ownReceipt = Boolean(check?.valid && check.signer_matches_live_key);
  // A neighbour's receipt: valid under the key the Hub pinned for that neighbour, and bound to
  // this answer and this input by a statement the Hub itself signed. Before 0.5.1 such an
  // answer was refused after the call had been made, whatever the receipt said.
  const binding = check?.binding;
  const routedReceipt = Boolean(
    check?.valid && !check.signer_matches_live_key && binding?.valid === true &&
    binding.output_matches === true && binding.input_matches === true &&
    sameHub(binding.signer, hubUrl)
  );
  const trusted = (ownReceipt || routedReceipt) && pqHolds;
  if (receiptPolicy === 'require' && !trusted) {
    throw new AimarketSafetyException(
      !invocation.receipt ? 'Hub returned no signed receipt'
        : check?.valid && !check.signer_matches_live_key
          ? 'The receipt is from another node and the Hub did not bind it to this answer'
          : 'Hub receipt verification failed'
    );
  }

  return {
    intent,
    selected,
    invocation,
    receiptVerification,
    trusted,
    paymentKind: payment.kind,
    protocolVersion: 'v2',
  };
}

/** Zero-setup market entry point: `await market.run({ intent, input })`. */
export const market = Object.freeze({ run });
