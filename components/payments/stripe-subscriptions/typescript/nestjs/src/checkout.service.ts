// bkit:managed stripe-subscriptions@0.1.0
import { createHash } from 'node:crypto';
import type { SubscriptionRepository } from './repository';

/**
 * Creating checkout sessions.
 *
 * Two things go wrong here in production and both are handled below:
 * duplicate Stripe customers for one account, and duplicate charges from a
 * double-clicked upgrade button.
 */

/** The slice of the Stripe SDK this component uses, so it can be faked in tests. */
export interface StripeCheckoutClient {
  customers: {
    create(
      params: { metadata?: Record<string, string>; email?: string },
      options?: { idempotencyKey?: string },
    ): Promise<{ id: string }>;
  };
  checkout: {
    sessions: {
      create(
        params: Record<string, unknown>,
        options?: { idempotencyKey?: string },
      ): Promise<{ id: string; url: string | null }>;
    };
  };
}

export interface CheckoutRequest {
  accountId: string;
  priceId: string;
  email?: string;
  successUrl: string;
  cancelUrl: string;
  /**
   * Caller-supplied token making a retry of the SAME user intent collapse onto
   * one session. A page refresh or double click should not create two.
   */
  intentKey?: string;
}

export class CheckoutService {
  private readonly stripe: StripeCheckoutClient;
  private readonly repository: SubscriptionRepository;

  constructor(stripe: StripeCheckoutClient, repository: SubscriptionRepository) {
    this.stripe = stripe;
    this.repository = repository;
  }

  /**
   * Get or create the Stripe customer for an account.
   *
   * Invariant `customer-created-once`. Two concurrent checkout requests from
   * the same account must not create two Stripe customers — that splits the
   * billing history in two, and the second subscription is invisible to any
   * query scoped by customer.
   *
   * The idempotency key makes Stripe return the SAME customer for a retried
   * create, and `linkCustomer` relies on a unique constraint so only one
   * mapping can ever be stored. Belt and braces, because the failure is
   * expensive and effectively unrecoverable without manual cleanup.
   */
  async ensureCustomer(accountId: string, email?: string): Promise<string> {
    const existing = await this.repository.findCustomerId(accountId);
    if (existing) return existing;

    const created = await this.stripe.customers.create(
      { metadata: { account_id: accountId }, email },
      { idempotencyKey: `customer:${accountId}` },
    );

    // Returns the stored id if another request won the race, so both callers
    // converge on one customer regardless of who got there first.
    return this.repository.linkCustomer(accountId, created.id);
  }

  async createSession(request: CheckoutRequest): Promise<{ id: string; url: string | null }> {
    const customerId = await this.ensureCustomer(request.accountId, request.email);

    // Invariant `checkout-session-idempotent`. Derived from the full intent,
    // so a genuinely different request (different plan) still gets its own
    // session, while a repeat of the same one does not.
    const idempotencyKey =
      request.intentKey ??
      'checkout:' +
        createHash('sha256')
          .update([request.accountId, request.priceId, request.successUrl].join('|'))
          .digest('hex')
          .slice(0, 32);

    return this.stripe.checkout.sessions.create(
      {
        mode: 'subscription',
        customer: customerId,
        line_items: [{ price: request.priceId, quantity: 1 }],
        success_url: request.successUrl,
        cancel_url: request.cancelUrl,
        // Invariant `account-link-survives-checkout`. The webhook that arrives
        // later carries only Stripe ids; without this the subscription cannot
        // be attributed to an account. Set on the subscription itself, not
        // just the session — the session is not included in subscription events.
        subscription_data: { metadata: { account_id: request.accountId } },
        metadata: { account_id: request.accountId },
      },
      { idempotencyKey },
    );
  }
}
