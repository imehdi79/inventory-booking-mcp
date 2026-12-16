import { createHash } from 'node:crypto';

/**
 * A deterministic Idempotency-Key: the same operation with the same inputs always gets the same
 * key, so a model (or a client) that repeats a call gets the first result instead of a second
 * hold or a second charge. Never taken from the model. Fits the engines' 8 to 128 [A-Za-z0-9_-].
 */
export function idempotencyKey(operation: string, inputs: readonly unknown[]): string {
  const digest = createHash('sha256')
    .update(JSON.stringify([operation, ...inputs]))
    .digest('base64url');
  return `${operation.replace(/[^A-Za-z0-9_-]/g, '-')}-${digest}`.slice(0, 128);
}

/** A one-way fingerprint of a secret, for mixing into a key without the secret itself. */
export function fingerprint(secret: string): string {
  return createHash('sha256').update(secret).digest('base64url').slice(0, 16);
}
