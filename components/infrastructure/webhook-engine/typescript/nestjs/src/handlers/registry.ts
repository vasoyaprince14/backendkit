// bkit:managed webhook-engine@0.1.0
import type { WebhookHandler } from '../types';
import { ExampleSubscriptionHandler } from './example.handler';

/**
 * Register your handlers here.
 *
 * This file is yours to edit — `bkit diff` treats it as expected drift and
 * `bkit update` will not overwrite it.
 *
 * Multiple handlers may claim the same event type; they run in order and a
 * throw from any one of them retries the whole event. Handlers must therefore
 * be idempotent: the engine guarantees an event is *delivered* once, but a
 * handler that fails halfway through will be re-run from the start.
 */
export const handlers: readonly WebhookHandler[] = [new ExampleSubscriptionHandler()];
