// bkit:managed webhook-engine@0.1.0
import {
  Module,
  Logger,
  type OnApplicationShutdown,
  type OnModuleInit,
  Injectable,
  Inject,
} from '@nestjs/common';
import { Pool } from 'pg';
import { WebhookController } from './webhook.controller';
import { WebhookIngest } from './ingest';
import { WebhookDispatcher } from './dispatch';
import { PostgresWebhookRepository } from './postgres-repository';
import { loadWebhookConfig, type WebhookConfig } from './webhook.config';
import { handlers } from './handlers/registry';

export const WEBHOOK_CONFIG = Symbol('WEBHOOK_CONFIG');
export const WEBHOOK_POOL = Symbol('WEBHOOK_POOL');
export const WEBHOOK_REPOSITORY = Symbol('WEBHOOK_REPOSITORY');

/**
 * Polls for due events on an interval.
 *
 * An interval poller is the right default: it needs no broker, survives
 * restarts (state lives in the table, not in memory), and processes a backlog
 * that accumulated while the service was down. Swap it for a queue consumer
 * once throughput justifies the operational cost — the dispatcher itself does
 * not care what calls processBatch().
 */
@Injectable()
export class WebhookPoller implements OnModuleInit, OnApplicationShutdown {
  private readonly logger = new Logger(WebhookPoller.name);
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  private readonly dispatcher: WebhookDispatcher;
  private readonly config: WebhookConfig;

  constructor(
    @Inject(WebhookDispatcher) dispatcher: WebhookDispatcher,
    @Inject(WEBHOOK_CONFIG) config: WebhookConfig,
  ) {
    this.dispatcher = dispatcher;
    this.config = config;
  }

  onModuleInit(): void {
    this.timer = setInterval(() => void this.tick(), this.config.pollIntervalMs);
    // Do not hold the event loop open purely to poll.
    this.timer.unref?.();
  }

  onApplicationShutdown(): void {
    if (this.timer) clearInterval(this.timer);
  }

  private async tick(): Promise<void> {
    // Guard against overlapping runs: a slow batch must not have a second
    // batch started on top of it, or the attempt counters race.
    if (this.running) return;
    this.running = true;
    try {
      const summary = await this.dispatcher.processBatch();
      if (summary.claimed > 0) {
        this.logger.log(
          `webhooks: ${summary.processed} processed, ${summary.retried} retried, ` +
            `${summary.deadLettered} dead-lettered, ${summary.superseded} superseded`,
        );
      }
    } catch (error) {
      // A failure to poll must never kill the process.
      this.logger.error(`webhook poll failed: ${(error as Error).message}`);
    } finally {
      this.running = false;
    }
  }
}

@Module({
  controllers: [WebhookController],
  providers: [
    {
      provide: WEBHOOK_CONFIG,
      useFactory: () => loadWebhookConfig(),
    },
    {
      provide: WEBHOOK_POOL,
      useFactory: () => new Pool({ connectionString: process.env['DATABASE_URL'] }),
    },
    {
      provide: WEBHOOK_REPOSITORY,
      useFactory: (pool: Pool) => new PostgresWebhookRepository(pool),
      inject: [WEBHOOK_POOL],
    },
    {
      provide: WebhookIngest,
      useFactory: (repository: PostgresWebhookRepository, config: WebhookConfig) => {
        const logger = new Logger('WebhookIngest');
        return new WebhookIngest({
          repository,
          secret: config.signingSecret,
          toleranceSeconds: config.toleranceSeconds,
          onEvent: ({ level, message, data }) => logger[level](`${message} ${JSON.stringify(data)}`),
        });
      },
      inject: [WEBHOOK_REPOSITORY, WEBHOOK_CONFIG],
    },
    {
      provide: WebhookDispatcher,
      useFactory: (repository: PostgresWebhookRepository, config: WebhookConfig) => {
        const logger = new Logger('WebhookDispatcher');
        return new WebhookDispatcher({
          repository,
          handlers,
          maxAttempts: config.maxAttempts,
          batchSize: config.batchSize,
          onEvent: ({ level, message, data }) => logger[level](`${message} ${JSON.stringify(data)}`),
        });
      },
      inject: [WEBHOOK_REPOSITORY, WEBHOOK_CONFIG],
    },
    WebhookPoller,
  ],
  exports: [WebhookIngest, WebhookDispatcher, WEBHOOK_REPOSITORY],
})
export class WebhookModule {}
