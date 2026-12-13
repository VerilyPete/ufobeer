import { CleanupMessageSchema, EnrichmentMessageSchema } from '../schemas/request';
import type { CleanupMessage, EnrichmentMessage } from '../types';

export function toEnrichmentMessage(body: unknown): EnrichmentMessage | null {
  const parsed = EnrichmentMessageSchema.safeParse(body);
  if (!parsed.success) return null;
  return {
    beerId: parsed.data.beerId,
    beerName: parsed.data.beerName,
    brewer: parsed.data.brewer,
    descriptionHash: parsed.data.descriptionHash ?? null,
  };
}

export function toCleanupMessage(body: unknown): CleanupMessage | null {
  const parsed = CleanupMessageSchema.safeParse(body);
  if (!parsed.success) return null;
  return {
    beerId: parsed.data.beerId,
    beerName: parsed.data.beerName,
    brewer: parsed.data.brewer,
    brewDescription: parsed.data.brewDescription,
    ...(parsed.data.descriptionHash !== undefined ? { descriptionHash: parsed.data.descriptionHash } : {}),
  };
}

const withBody = <T>(message: Message<unknown>, body: T): Message<T> => ({
  id: message.id,
  timestamp: message.timestamp,
  attempts: message.attempts,
  body,
  ack: () => message.ack(),
  retry: (options?: QueueRetryOptions) => message.retry(options),
});

const ackInvalid = (queue: string, message: Message<unknown>, requestId: string): void => {
  console.error(JSON.stringify({
    level: 'error',
    event: 'queue.invalid_message',
    queue,
    messageId: message.id,
    attempts: message.attempts,
    requestId,
  }));
  message.ack();
};

export function validatedBatch<T>(
  batch: MessageBatch<unknown>,
  toBody: (body: unknown) => T | null,
  requestId: string
): MessageBatch<T> {
  const messages = batch.messages.flatMap((message) => {
    const body = toBody(message.body);
    if (body === null) {
      ackInvalid(batch.queue, message, requestId);
      return [];
    }
    return [withBody(message, body)];
  });
  return {
    queue: batch.queue,
    metadata: batch.metadata,
    messages,
    ackAll: () => messages.forEach((message) => message.ack()),
    retryAll: (options?: QueueRetryOptions) => messages.forEach((message) => message.retry(options)),
  };
}
