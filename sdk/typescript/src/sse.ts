import { FluxoraApiError, FluxoraClientError, StaleCursorError } from '../src/errors.js';

export interface StreamUpdateEnvelope {
  type: 'stream_update';
  streamId: string;
  eventId: string;
  payload: unknown;
  correlationId?: string;
}

export interface SubscribeStreamEventsOptions {
  /** Resume after this event ID. Updated automatically as frames arrive. */
  lastEventId?: string;
  /** Abort the active request, retry delay, and iteration. */
  signal?: AbortSignal;
}

interface SseFrame {
  event?: string;
  data?: string;
  id?: string;
  retry?: number;
}

const DEFAULT_RETRY_MS = 1_000;
const MAX_RETRY_MS = 30_000;
const MAX_CONSECUTIVE_FAILURES = 8;

/** Parse a Fetch response body as spec-compliant SSE frames. */
export async function* parseSseStream(stream: ReadableStream<Uint8Array>): AsyncGenerator<SseFrame> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let data: string[] = [];
  let event: string | undefined;
  let id: string | undefined;
  let retry: number | undefined;

  const dispatch = (): SseFrame | undefined => {
    const frame: SseFrame = {};
    if (data.length > 0) frame.data = data.join('\n');
    if (event !== undefined) frame.event = event;
    if (id !== undefined) frame.id = id;
    if (retry !== undefined) frame.retry = retry;
    data = [];
    event = undefined;
    id = undefined;
    retry = undefined;
    return Object.keys(frame).length ? frame : undefined;
  };

  const processLine = (line: string): SseFrame | undefined => {
    if (line === '') return dispatch();
    if (line.startsWith(':')) return undefined;
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    switch (field) {
      case 'data': data.push(value); break;
      case 'event': event = value; break;
      case 'id': if (!value.includes('\0')) id = value; break;
      case 'retry': if (/^\d+$/.test(value)) retry = Number(value); break;
      default: break;
    }
    return undefined;
  };

  try {
    let done = false;
    while (!done) {
      const chunk = await reader.read();
      done = chunk.done;
      if (chunk.value) buffer += decoder.decode(chunk.value, { stream: !done });
      if (done) buffer += decoder.decode();

      while (buffer.length) {
        const match = /\r\n|\r|\n/.exec(buffer);
        if (!match) break;
        if (match[0] === '\r' && match.index === buffer.length - 1 && !done) break;
        const line = buffer.slice(0, match.index);
        buffer = buffer.slice(match.index + match[0].length);
        const frame = processLine(line);
        if (frame) yield frame;
      }
      if (done) {
        if (buffer.length) {
          const frame = processLine(buffer);
          buffer = '';
          if (frame) yield frame;
        }
        // An incomplete event at EOF is intentionally discarded per SSE.
      }
    }
  } finally {
    try { await reader.cancel(); } catch { /* the stream may already be closed */ }
    reader.releaseLock();
  }
}

function parseRetryAfter(value: string | null): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1_000;
  const date = Date.parse(value);
  if (!Number.isNaN(date)) return Math.max(0, date - Date.now());
  return undefined;
}

async function responseError(response: Response): Promise<FluxoraApiError> {
  const text = await response.text().catch(() => '');
  let body: Record<string, unknown> = {};
  if (text) {
    try { body = JSON.parse(text) as Record<string, unknown>; } catch { body = { message: text }; }
  }
  const error = body.error && typeof body.error === 'object'
    ? body.error as Record<string, unknown>
    : undefined;
  const code = String(error?.code ?? body.code ?? 'HTTP_ERROR');
  const message = String(error?.message ?? body.message ?? response.statusText ?? `HTTP ${response.status}`);
  return new FluxoraApiError(response.status, code, message, error?.details ?? body.details,
    response.headers.get('x-request-id') ?? undefined);
}

function retryDelay(baseMs: number, failures: number): number {
  const exponential = Math.min(MAX_RETRY_MS, baseMs * (2 ** Math.max(0, failures - 1)));
  return Math.min(MAX_RETRY_MS, Math.round(exponential + Math.random() * Math.min(1_000, exponential * 0.1)));
}

function waitForRetry(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  if (ms <= 0) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => { cleanup(); resolve(true); }, ms);
    const onAbort = () => { clearTimeout(timer); cleanup(); resolve(false); };
    const cleanup = () => signal?.removeEventListener('abort', onAbort);
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });
}

/** Internal transport used by FluxoraClient.subscribeStreamEvents. */
export async function* subscribeSseEvents(
  url: string,
  headers: Record<string, string>,
  options: SubscribeStreamEventsOptions = {},
): AsyncGenerator<StreamUpdateEnvelope> {
  let lastEventId = options.lastEventId;
  let retryMs = DEFAULT_RETRY_MS;
  let consecutiveFailures = 0;

  while (!options.signal?.aborted) {
    const requestHeaders: Record<string, string> = { ...headers, Accept: 'text/event-stream, application/json' };
    if (lastEventId !== undefined && lastEventId !== '') requestHeaders['Last-Event-ID'] = lastEventId;
    else delete requestHeaders['Last-Event-ID'];

    let retryAfterMs: number | undefined;
    try {
      const response = await fetch(url, {
        method: 'GET',
        headers: requestHeaders,
        signal: options.signal,
        cache: 'no-store',
      });

      if (response.status === 429) {
        retryAfterMs = parseRetryAfter(response.headers.get('retry-after'));
        const error = await responseError(response);
        await response.body?.cancel().catch(() => undefined);
        consecutiveFailures++;
        if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
          throw error;
        }
        const delay = retryAfterMs === undefined
          ? retryDelay(retryMs, consecutiveFailures)
          : retryAfterMs + Math.round(Math.random() * Math.min(1_000, retryAfterMs * 0.1));
        if (!(await waitForRetry(delay, options.signal))) return;
        continue;
      }

      if ([401, 403, 404].includes(response.status)) throw await responseError(response);
      if (!response.ok) {
        const error = await responseError(response);
        if (response.status < 500) throw error;
        retryAfterMs = parseRetryAfter(response.headers.get('retry-after'));
        consecutiveFailures++;
        if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) throw error;
        const delay = retryAfterMs === undefined
          ? retryDelay(retryMs, consecutiveFailures)
          : retryAfterMs + Math.round(Math.random() * Math.min(1_000, retryAfterMs * 0.1));
        if (!(await waitForRetry(delay, options.signal))) return;
        continue;
      }
      if (!response.body) throw new Error('SSE response did not include a readable body');

      let closeEvent = false;
      for await (const frame of parseSseStream(response.body)) {
        consecutiveFailures = 0;
        if (frame.retry !== undefined) retryMs = frame.retry;
        if (frame.id !== undefined) lastEventId = frame.id;

        if (frame.event === 'error') {
          let errorPayload: Record<string, unknown> = {};
          try { errorPayload = JSON.parse(frame.data ?? '{}') as Record<string, unknown>; } catch { /* preserve a useful typed fallback */ }
          const code = String(errorPayload.code ?? 'SSE_ERROR');
          if (code === 'STALE_CURSOR') {
            throw new StaleCursorError(String(errorPayload.message ?? 'SSE replay cursor is stale'), lastEventId);
          }
          throw new FluxoraApiError(0, code, String(errorPayload.message ?? 'SSE stream error'), errorPayload);
        }
        if (frame.event === 'close') {
          closeEvent = true;
          break;
        }
        if (frame.event !== 'stream_update' || frame.data === undefined) continue;

        let envelope: StreamUpdateEnvelope;
        try { envelope = JSON.parse(frame.data) as StreamUpdateEnvelope; }
        catch (err) { throw new FluxoraClientError(`Invalid stream_update JSON: ${String(err)}`); }
        if (!envelope || envelope.type !== 'stream_update' || typeof envelope.streamId !== 'string' || typeof envelope.eventId !== 'string') {
          throw new FluxoraClientError('Invalid stream_update envelope received from SSE endpoint');
        }
        if (!lastEventId) lastEventId = envelope.eventId;
        yield envelope;
      }

      if (options.signal?.aborted) return;
      if (closeEvent) consecutiveFailures = 0;
      else consecutiveFailures++;
      // A completed response is a normal reconnect boundary, including a clean EOF.
    } catch (error) {
      if (options.signal?.aborted) return;
      if (error instanceof StaleCursorError || error instanceof FluxoraApiError) throw error;
      consecutiveFailures++;
      if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
        throw error instanceof Error ? error : new FluxoraClientError(String(error));
      }
    }

    if (options.signal?.aborted) return;
    if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
      throw new FluxoraClientError(`SSE connection failed ${consecutiveFailures} consecutive times`);
    }
    const delay = retryAfterMs === undefined
      ? retryDelay(retryMs, Math.max(1, consecutiveFailures))
      : retryAfterMs + Math.round(Math.random() * Math.min(1_000, retryAfterMs * 0.1));
    if (!(await waitForRetry(delay, options.signal))) return;
  }
}
