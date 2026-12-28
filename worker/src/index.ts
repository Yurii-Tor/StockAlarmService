import { Hono } from 'hono';
import { api } from './routes/app';
import type { Env } from './env';
import { DispatcherDO } from './durable-objects/dispatcher';

export type { Env };
export { DispatcherDO };

/**
 * Worker entrypoint. One Worker serves four surfaces on a single origin:
 * static assets, the API, cron, and queue consumers (ADR-0004).
 */

const app = new Hono<{ Bindings: Env }>();

app.route('/api/v1', api);

// Everything else is the SPA, served from the same origin.
app.all('*', (c) => c.env.ASSETS.fetch(c.req.raw));

export default {
  fetch: app.fetch,

  async queue(batch: MessageBatch<unknown>): Promise<void> {
    // Retained Queue/DLQ bindings are unused by the T001 DO outbox.
    console.log(JSON.stringify({ event: 'unused_delivery_queue_batch', count: batch.messages.length }));
  },
} satisfies ExportedHandler<Env>;
