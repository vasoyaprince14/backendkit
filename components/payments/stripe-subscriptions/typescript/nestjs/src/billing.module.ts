// bkit:managed stripe-subscriptions@0.1.0
import { Module, Logger, Injectable, Inject } from '@nestjs/common';
import { Pool } from 'pg';
import Stripe from 'stripe';
import { PostgresSubscriptionRepository } from './postgres-repository';
import { CheckoutService } from './checkout.service';
import { ReconciliationService } from './reconciliation.service';
import { SubscriptionHandler } from './handlers/subscription.handler';
import { hasEntitlement, type Entitlement } from './entitlement';
import { DEFAULT_ENTITLEMENT_POLICY, type EntitlementPolicy } from './types';

export const STRIPE_CLIENT = Symbol('STRIPE_CLIENT');
export const SUBSCRIPTION_REPOSITORY = Symbol('SUBSCRIPTION_REPOSITORY');
export const BILLING_POOL = Symbol('BILLING_POOL');
export const ENTITLEMENT_POLICY = Symbol('ENTITLEMENT_POLICY');

/**
 * The service your application code actually calls.
 *
 * Kept deliberately small: `check()` is a database read and a pure function.
 * Invariant `entitlement-check-never-calls-stripe` — do not add a Stripe call
 * here, or every request in your application inherits Stripe's latency and
 * uptime.
 */
@Injectable()
export class EntitlementService {
  private readonly repository: PostgresSubscriptionRepository;
  private readonly policy: EntitlementPolicy;

  constructor(
    @Inject(SUBSCRIPTION_REPOSITORY) repository: PostgresSubscriptionRepository,
    @Inject(ENTITLEMENT_POLICY) policy: EntitlementPolicy,
  ) {
    this.repository = repository;
    this.policy = policy;
  }

  async check(accountId: string): Promise<Entitlement> {
    const subscription = await this.repository.findActiveForAccount(accountId);
    return hasEntitlement(subscription, { policy: this.policy });
  }

  async isEntitled(accountId: string): Promise<boolean> {
    return (await this.check(accountId)).granted;
  }
}

function readPolicy(): EntitlementPolicy {
  const hours = process.env['BILLING_PAST_DUE_GRACE_HOURS'];
  if (!hours) return DEFAULT_ENTITLEMENT_POLICY;

  const parsed = Number.parseInt(hours, 10);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(
      `BILLING_PAST_DUE_GRACE_HOURS must be a non-negative integer, got "${hours}"`,
    );
  }
  return { pastDueGraceMs: parsed * 60 * 60 * 1000 };
}

@Module({
  providers: [
    {
      provide: BILLING_POOL,
      useFactory: () => new Pool({ connectionString: process.env['DATABASE_URL'] }),
    },
    {
      provide: STRIPE_CLIENT,
      useFactory: () => {
        const key = process.env['STRIPE_SECRET_KEY'];
        if (!key) {
          // Fail at startup rather than on the first customer's checkout.
          throw new Error('STRIPE_SECRET_KEY is not set; billing cannot start.');
        }
        return new Stripe(key);
      },
    },
    { provide: ENTITLEMENT_POLICY, useFactory: readPolicy },
    {
      provide: SUBSCRIPTION_REPOSITORY,
      useFactory: (pool: Pool) => new PostgresSubscriptionRepository(pool),
      inject: [BILLING_POOL],
    },
    {
      provide: CheckoutService,
      useFactory: (stripe: Stripe, repository: PostgresSubscriptionRepository) =>
        new CheckoutService(stripe as never, repository),
      inject: [STRIPE_CLIENT, SUBSCRIPTION_REPOSITORY],
    },
    {
      provide: ReconciliationService,
      useFactory: (stripe: Stripe, repository: PostgresSubscriptionRepository) => {
        const logger = new Logger('Reconciliation');
        return new ReconciliationService(stripe as never, repository, (drift) =>
          // Steady drift means webhook delivery is broken and reconciliation
          // is masking the cause. Worth an alert, not just a log line.
          logger.warn(
            `billing drift corrected: ${drift.subscriptionId} ${drift.was} -> ${drift.now}`,
          ),
        );
      },
      inject: [STRIPE_CLIENT, SUBSCRIPTION_REPOSITORY],
    },
    {
      // Supplied here, but DELIVERED by webhook-engine. Register it in
      // src/webhooks/handlers/registry.ts — see the README.
      provide: SubscriptionHandler,
      useFactory: (repository: PostgresSubscriptionRepository) =>
        new SubscriptionHandler(repository),
      inject: [SUBSCRIPTION_REPOSITORY],
    },
    EntitlementService,
  ],
  exports: [
    EntitlementService,
    CheckoutService,
    ReconciliationService,
    SubscriptionHandler,
    SUBSCRIPTION_REPOSITORY,
  ],
})
export class BillingModule {}
