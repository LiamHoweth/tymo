import Stripe from "stripe";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { env, processStripeEvent } = vi.hoisted(() => ({
  env: { stripeWebhookSecrets: [] as string[] },
  processStripeEvent: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@tymo/shared/env", async (importOriginal) => ({ ...(await importOriginal<object>()), env }));
// Real signature verification; only the database-backed processing is mocked.
vi.mock("@tymo/platform/payments/webhook", async () => {
  const verify = await import("@tymo/platform/payments/webhook-verify");
  return { verifyStripeWebhook: verify.verifyStripeWebhook, WebhookVerificationError: verify.WebhookVerificationError, processStripeEvent };
});

const { POST } = await import("./route");

const SECRET = "whsec_route_test_secret";
const OTHER = "whsec_route_previous_secret";
const URL_ = "http://localhost:3002/api/stripe/webhook";

const event = {
  id: "evt_route_1",
  object: "event",
  type: "payment_intent.succeeded",
  account: "acct_test_facility",
  api_version: "2026-11-18.endive",
  created: 1_795_000_000,
  livemode: false,
  pending_webhooks: 1,
  request: { id: null, idempotency_key: null },
  data: { object: { id: "pi_1", object: "payment_intent", receipt_email: "renter@example.com" } },
};

function post(body: string, headers: Record<string, string> = {}) {
  return new Request(URL_, { method: "POST", body, headers: { "content-type": "application/json", ...headers } });
}

function signedPost(payload: string, secret = SECRET) {
  return post(payload, { "stripe-signature": Stripe.webhooks.generateTestHeaderString({ payload, secret }) });
}

let logs: string[];

beforeEach(() => {
  env.stripeWebhookSecrets = [SECRET];
  processStripeEvent.mockReset();
  logs = [];
  for (const level of ["info", "warn", "error", "log"] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    });
  }
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("POST /api/stripe/webhook", () => {
  it("verifies, processes and acknowledges a signed event", async () => {
    processStripeEvent.mockResolvedValue({ duplicate: false, outcome: "applied" });
    const payload = JSON.stringify(event);
    const response = await POST(signedPost(payload));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ received: true, duplicate: false });
    expect(processStripeEvent).toHaveBeenCalledTimes(1);
    expect(processStripeEvent.mock.calls[0][0]).toMatchObject({ id: "evt_route_1", type: "payment_intent.succeeded" });
    expect(logs).toEqual(["[stripe] payment_intent.succeeded evt_route_1 account=acct_test_facility applied"]);
    // No payload or customer details in logs.
    expect(logs.join("\n")).not.toContain("renter@example.com");
  });

  it("acknowledges a duplicate delivery", async () => {
    processStripeEvent.mockResolvedValue({ duplicate: true, outcome: "duplicate" });
    const response = await POST(signedPost(JSON.stringify(event)));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ received: true, duplicate: true });
  });

  it("accepts the second of two configured secrets", async () => {
    env.stripeWebhookSecrets = [OTHER, SECRET];
    processStripeEvent.mockResolvedValue({ duplicate: false, outcome: "ignored" });
    expect((await POST(signedPost(JSON.stringify(event), SECRET))).status).toBe(200);
  });

  it("rejects a bad signature with a generic 400 and logs the reason server-side only", async () => {
    const payload = JSON.stringify(event);
    const response = await POST(signedPost(payload, "whsec_someone_else"));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Invalid signature" });
    expect(processStripeEvent).not.toHaveBeenCalled();
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatch(/^\[stripe\] webhook rejected: WebhookVerificationError: /);
    expect(logs[0]).not.toContain(SECRET);
    expect(logs[0]).not.toContain("renter@example.com");
  });

  it("rejects a missing signature header", async () => {
    const response = await POST(post(JSON.stringify(event)));
    expect(response.status).toBe(400);
    expect(processStripeEvent).not.toHaveBeenCalled();
  });

  it("answers 503 when no signing secret is configured", async () => {
    env.stripeWebhookSecrets = [];
    const response = await POST(signedPost(JSON.stringify(event)));
    expect(response.status).toBe(503);
    expect(processStripeEvent).not.toHaveBeenCalled();
  });

  it("answers 413 for bodies over 1 MB without verifying them", async () => {
    const big = JSON.stringify({ ...event, padding: "x".repeat(1024 * 1024) });
    const response = await POST(signedPost(big));
    expect(response.status).toBe(413);
    expect(processStripeEvent).not.toHaveBeenCalled();
  });

  it("answers 413 from a declared Content-Length before reading", async () => {
    const response = await POST(post("{}", { "content-length": String(2 * 1024 * 1024), "stripe-signature": "t=1,v1=x" }));
    expect(response.status).toBe(413);
  });

  it("answers 500 when processing fails so Stripe retries, logging one redacted line", async () => {
    processStripeEvent.mockRejectedValue(new Error("Invalid API Key provided: sk_test_****abcd"));
    const response = await POST(signedPost(JSON.stringify(event)));
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "Processing failed" });
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatch(/^\[stripe\] payment_intent\.succeeded evt_route_1 account=acct_test_facility failed: Error: /);
    expect(logs[0]).not.toContain("sk_test_");
  });
});
