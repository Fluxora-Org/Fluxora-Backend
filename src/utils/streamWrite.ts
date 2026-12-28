import type { Response } from 'express';

/**
 * Write a chunk, respecting backpressure.
 *
 * When the socket buffer is full `res.write` returns false; we then wait for
 * `drain` before producing more. Without this the whole export would pile up in
 * the process heap whenever the client reads slower than Postgres delivers —
 * exactly the failure this endpoint exists to avoid.
 *
 * @returns `false` if the response is no longer writable (client hung up).
 */
export async function writeChunk(res: Response, chunk: string): Promise<boolean> {
  if (res.writableEnded || res.destroyed) return false;
  if (res.write(chunk)) return true;

  await new Promise<void>((resolve) => {
    const done = (): void => {
      res.off('drain', done);
      res.off('close', done);
      res.off('error', done);
      resolve();
    };
    res.once('drain', done);
    res.once('close', done);
    res.once('error', done);
  });

  return !res.writableEnded && !res.destroyed;
}

