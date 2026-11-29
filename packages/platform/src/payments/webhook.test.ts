import Stripe from "stripe";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { WEBHOOK_TOLERANCE_SECONDS, WebhookVerificationError, eventAccountId, verifyStripeWebhook } from "./webhook-verify";

vi.mock("server-only", () => ({}));
const { toPaymentEvent, applyPaymentEvents } = vi.hoisted(() => ({ toPaymentEvent: vi.fn(), applyPaymentEvents: vi.fn() }));
vi.mock("./stripe-events", () => ({ toPaymentEvent }));
vi.mock("./sync", () => ({ applyPaymentEvents }));

const { processStripeEvent, verifyStripeWebhook: reexportedVerify, WebhookVerificationError: reexportedError } = await import("./webhook");

const secret = "whsec_test_secret_for_unit_tests";
const otherSecret = "whsec_test_previous_secret";

const accountUpdated = {
  id: "evt_test_1",
  object: "event",
  type: "account.updated",
  account: "acct_test_facility",
  api_version: "2026-11-18.endive",
  created: 1_795_000_000,
  livemode: false,
  pending_webhooks: 1,
  request: { id: null, idempotency_key: null },
  data: {
    object: {
      id: "acct_test_facility",
      object: "account",
      charges_enabled: true,
      details_submitted: true,
      payouts_enabled: true,
    },
  },
};

function signed(payload: string, opts: { secret?: string; timestamp?: number } = {}) {
  return Stripe.webhooks.generateTestHeaderString({ payload, secret: opts.secret ?? secret, timestamp: opts.timestamp });
}

function verificationMessage(run: () => unknown): string {
  try {
    run();
  } catch (err) {
    expect(err).toBeInstanceOf(WebhookVerificationError);
    return (err as Error).message;
  }
  throw new Error("expected verification to fail");
}

describe("verifyStripeWebhook", () => {
  it("accepts a correctly signed raw body and parses the event", () => {
    const payload = JSON.stringify(accountUpdated);
    const event = verifyStripeWebhook(payload, signed(payload), secret);
    expect(event.id).toBe("evt_test_1");
    expect(event.type).toBe("account.updated");
    expect(eventAccountId(event)).toBe("acct_test_facility");
  });

  it("rejects a signature made with another secret", () => {
    const payload = JSON.stringify(accountUpdated);
    expect(() => verifyStripeWebhook(payload, signed(payload, { secret: "whsec_other" }), secret)).toThrow(WebhookVerificationError);
  });

  it("rejects a body changed after signing (including re-serialized JSON)", () => {
    const payload = JSON.stringify(accountUpdated, null, 2);
    const header = signed(payload);
    const tampered = payload.replace('"charges_enabled": true', '"charges_enabled": false');
    expect(() => verifyStripeWebhook(tampered, header, secret)).toThrow(WebhookVerificationError);
    expect(() => verifyStripeWebhook(JSON.stringify(JSON.parse(payload)), header, secret)).toThrow(WebhookVerificationError);
  });

  it("rejects stale timestamps (replay) outside the five-minute tolerance", () => {
    const payload = JSON.stringify(accountUpdated);
    const now = Math.floor(Date.now() / 1000);
    expect(WEBHOOK_TOLERANCE_SECONDS).toBe(300);
    expect(() => verifyStripeWebhook(payload, signed(payload, { timestamp: now - 3600 }), secret)).toThrow(WebhookVerificationError);
    expect(() => verifyStripeWebhook(payload, signed(payload, { timestamp: now - 400 }), secret)).toThrow(/tolerance/i);
    expect(verifyStripeWebhook(payload, signed(payload, { timestamp: now - 240 }), secret).id).toBe("evt_test_1");
  });

  it("rejects a missing header or a missing secret", () => {
    const payload = JSON.stringify(accountUpdated);
    expect(() => verifyStripeWebhook(payload, null, secret)).toThrow(/Missing Stripe-Signature/);
    expect(() => verifyStripeWebhook(payload, "", secret)).toThrow(/Missing Stripe-Signature/);
    expect(() => verifyStripeWebhook(payload, signed(payload), "")).toThrow(/STRIPE_WEBHOOK_SECRET/);
    expect(() => verifyStripeWebhook(payload, signed(payload), [])).toThrow(/STRIPE_WEBHOOK_SECRET/);
    expect(() => verifyStripeWebhook(payload, signed(payload), [" ", ""])).toThrow(/STRIPE_WEBHOOK_SECRET/);
  });

  it("accepts any of several secrets (Connect + platform endpoints, or a secret being rolled)", () => {
    const payload = JSON.stringify(accountUpdated);
    expect(verifyStripeWebhook(payload, signed(payload, { secret }), [otherSecret, secret]).id).toBe("evt_test_1");
    expect(verifyStripeWebhook(payload, signed(payload, { secret: otherSecret }), [otherSecret, secret]).id).toBe("evt_test_1");
    expect(() => verifyStripeWebhook(payload, signed(payload, { secret: "whsec_unknown" }), [otherSecret, secret])).toThrow(WebhookVerificationError);
  });

  it("never echoes the secret, the header or the body in its errors", () => {
    const payload = '{"id":"evt_secretish","card":"4242424242424242"';
    const header = signed(payload);
    const notJson = verificationMessage(() => verifyStripeWebhook(payload, header, secret));
    expect(notJson).toBe("Webhook body is not valid JSON.");
    const wrong = verificationMessage(() => verifyStripeWebhook(JSON.stringify(accountUpdated), header, [secret, otherSecret]));
    for (const message of [notJson, wrong]) {
      expect(message).not.toContain(secret);
      expect(message).not.toContain(otherSecret);
      expect(message).not.toContain("4242424242424242");
      expect(message).not.toContain(header);
    }
  });

  it("finds the account on platform events without event.account", () => {
    const payload = JSON.stringify({ ...accountUpdated, account: undefined });
    const event = verifyStripeWebhook(payload, signed(payload), secret);
    expect(eventAccountId(event)).toBe("acct_test_facility");
    const other = JSON.stringify({ ...accountUpdated, type: "payment_intent.canceled", account: undefined, data: { object: { id: "pi_1" } } });
    expect(eventAccountId(verifyStripeWebhook(other, signed(other), secret))).toBeNull();
  });
});

describe("processStripeEvent", () => {
  const event = accountUpdated as unknown as Stripe.Event;
  const mapped = { eventId: "evt_test_1", sourceType: "account.updated", accountId: "acct_test_facility", observedAt: new Date(), livemode: false, kind: "ignored" };

  beforeEach(() => {
    toPaymentEvent.mockReset();
    applyPaymentEvents.mockReset();
  });

  it("re-exports the verifier for the route", () => {
    expect(reexportedVerify).toBe(verifyStripeWebhook);
    expect(reexportedError).toBe(WebhookVerificationError);
  });

  it("maps the event and applies it through the sync layer", async () => {
    toPaymentEvent.mockResolvedValue(mapped);
    applyPaymentEvents.mockResolvedValue({ applied: 1, duplicates: 0, ignored: 0 });
    expect(await processStripeEvent(event)).toEqual({ duplicate: false, outcome: "applied" });
    expect(toPaymentEvent).toHaveBeenCalledWith(event);
    expect(applyPaymentEvents).toHaveBeenCalledWith([mapped]);
  });

  it("reports duplicates and ignored events", async () => {
    toPaymentEvent.mockResolvedValue(mapped);
    applyPaymentEvents.mockResolvedValueOnce({ applied: 0, duplicates: 1, ignored: 0 });
    expect(await processStripeEvent(event)).toEqual({ duplicate: true, outcome: "duplicate" });
    applyPaymentEvents.mockResolvedValueOnce({ applied: 0, duplicates: 0, ignored: 1 });
    expect(await processStripeEvent(event)).toEqual({ duplicate: false, outcome: "ignored" });
  });

  it("lets failures propagate so the route answers 500 and Stripe retries", async () => {
    toPaymentEvent.mockRejectedValueOnce(new Error("Stripe unreachable"));
    await expect(processStripeEvent(event)).rejects.toThrow("Stripe unreachable");
    expect(applyPaymentEvents).not.toHaveBeenCalled();
    toPaymentEvent.mockResolvedValueOnce(mapped);
    applyPaymentEvents.mockRejectedValueOnce(new Error("database unavailable"));
    await expect(processStripeEvent(event)).rejects.toThrow("database unavailable");
  });
});
