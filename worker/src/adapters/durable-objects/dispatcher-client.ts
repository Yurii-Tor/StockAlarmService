import type { Env } from '../../env';

export const DISPATCHER_INSTANCE_NAME = 'stockalarm-personal-scheduler-v1';

export class DispatcherClientError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** Routes all scheduler calls to one stable, Worker-private DO identity. */
export async function callDispatcher<T>(
  env: Env,
  action: string,
  body: Record<string, unknown>,
): Promise<T> {
  const id = env.DISPATCHER.idFromName(DISPATCHER_INSTANCE_NAME);
  const stub = env.DISPATCHER.get(id);
  const response = await stub.fetch(
    new Request('https://dispatcher.internal/' + action, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  );
  const payload = await response.json().catch(() => null) as
    | { result?: T; detail?: string }
    | null;
  if (!response.ok) {
    throw new DispatcherClientError(response.status, payload?.detail ?? 'Scheduler request failed.');
  }
  return payload?.result as T;
}
