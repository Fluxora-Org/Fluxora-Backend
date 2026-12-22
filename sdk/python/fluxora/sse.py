"""SSE parsing and reconnect transport for the generated Fluxora SDK."""

import datetime
import email.utils
import json
import random
import time
import urllib.error
import urllib.request
from typing import Any, Dict, Iterator, Optional

from .exceptions import ApiError, StaleCursorError

_DEFAULT_RETRY_MS = 1_000
_MAX_RETRY_MS = 30_000
_MAX_CONSECUTIVE_FAILURES = 8


def _parse_retry_after(value: Optional[str]) -> Optional[float]:
    if not value:
        return None
    try:
        return max(0.0, float(value) * 1_000)
    except (TypeError, ValueError):
        try:
            parsed = email.utils.parsedate_to_datetime(value)
            if parsed.tzinfo is None:
                parsed = parsed.replace(tzinfo=datetime.timezone.utc)
            return max(0.0, (parsed - datetime.datetime.now(datetime.timezone.utc)).total_seconds() * 1_000)
        except (TypeError, ValueError, OverflowError):
            return None


def _backoff_ms(retry_ms: int, failures: int) -> float:
    base = min(_MAX_RETRY_MS, retry_ms * (2 ** max(0, failures - 1)))
    return min(_MAX_RETRY_MS, base + random.uniform(0, min(1_000, base * 0.1)))


def _read_error(error: urllib.error.HTTPError) -> ApiError:
    raw = error.read()
    payload: Dict[str, Any] = {}
    if raw:
        try:
            decoded = raw.decode("utf-8", errors="replace") if isinstance(raw, bytes) else str(raw)
            body = json.loads(decoded)
            if isinstance(body, dict):
                payload = body
        except (ValueError, TypeError):
            payload = {"message": str(raw)}
    nested = payload.get("error") if isinstance(payload.get("error"), dict) else {}
    code = nested.get("code") or payload.get("code") or "HTTP_ERROR"
    message = nested.get("message") or payload.get("message") or str(error.reason)
    request_id = error.headers.get("x-request-id") if error.headers else None
    return ApiError(error.code, str(code), str(message), payload.get("details"), request_id)


def _iter_sse_frames(response: Any) -> Iterator[Dict[str, Any]]:
    """Yield SSE frames; data fields are joined with newline as required by SSE."""
    data = []
    event = None
    event_id = None
    retry = None

    while True:
        raw_line = response.readline()
        if not raw_line:
            # SSE deliberately discards a frame that was not terminated by a blank line.
            return
        line = raw_line.decode("utf-8", errors="replace") if isinstance(raw_line, bytes) else str(raw_line)
        line = line.rstrip("\r\n")
        if line == "":
            frame: Dict[str, Any] = {}
            if data:
                frame["data"] = "\n".join(data)
            if event is not None:
                frame["event"] = event
            if event_id is not None:
                frame["id"] = event_id
            if retry is not None:
                frame["retry"] = retry
            data = []
            event = None
            event_id = None
            retry = None
            if frame:
                yield frame
            continue
        if line.startswith(":"):
            continue

        field, separator, value = line.partition(":")
        if separator and value.startswith(" "):
            value = value[1:]
        if field == "data":
            data.append(value)
        elif field == "event":
            event = value
        elif field == "id" and "\x00" not in value:
            event_id = value
        elif field == "retry" and value.isdigit():
            retry = int(value)


def iter_sse_events(
    url: str,
    headers: Dict[str, str],
    last_event_id: Optional[str] = None,
    timeout: float = 30.0,
) -> Iterator[Dict[str, Any]]:
    """Yield stream_update envelopes and reconnect with the latest SSE event ID."""
    cursor = last_event_id
    retry_ms = _DEFAULT_RETRY_MS
    failures = 0

    while True:
        request_headers = dict(headers)
        request_headers["Accept"] = "text/event-stream, application/json"
        if cursor:
            request_headers["Last-Event-ID"] = cursor
        else:
            request_headers.pop("Last-Event-ID", None)
        request = urllib.request.Request(url, headers=request_headers, method="GET")
        retry_after_ms = None

        try:
            response = urllib.request.urlopen(request, timeout=timeout)
        except urllib.error.HTTPError as error:
            status = error.code
            if status == 429:
                retry_after_ms = _parse_retry_after(error.headers.get("Retry-After") if error.headers else None)
            elif status in (401, 403, 404) or status < 500:
                raise _read_error(error)
            else:
                retry_after_ms = _parse_retry_after(error.headers.get("Retry-After") if error.headers else None)
            api_error = _read_error(error)
            failures += 1
            if failures >= _MAX_CONSECUTIVE_FAILURES:
                raise api_error
            delay = _backoff_ms(retry_ms, failures) if retry_after_ms is None else retry_after_ms + random.uniform(0, min(1_000, retry_after_ms * 0.1))
            time.sleep(delay / 1_000.0)
            continue
        except urllib.error.URLError as error:
            failures += 1
            if failures >= _MAX_CONSECUTIVE_FAILURES:
                raise ApiError(0, "NETWORK_ERROR", str(error.reason))
            time.sleep(_backoff_ms(retry_ms, failures) / 1_000.0)
            continue
        except OSError as error:
            failures += 1
            if failures >= _MAX_CONSECUTIVE_FAILURES:
                raise ApiError(0, "NETWORK_ERROR", str(error))
            time.sleep(_backoff_ms(retry_ms, failures) / 1_000.0)
            continue

        explicit_close = False
        read_failed = False
        try:
            for frame in _iter_sse_frames(response):
                if "retry" in frame:
                    retry_ms = frame["retry"]
                if "id" in frame:
                    cursor = frame["id"]
                if frame.get("event") == "error":
                    try:
                        error_data = json.loads(frame.get("data", "{}"))
                    except (ValueError, TypeError):
                        error_data = {}
                    code = str(error_data.get("code", "SSE_ERROR")) if isinstance(error_data, dict) else "SSE_ERROR"
                    message = str(error_data.get("message", "SSE stream error")) if isinstance(error_data, dict) else "SSE stream error"
                    if code == "STALE_CURSOR":
                        raise StaleCursorError(message, cursor)
                    raise ApiError(0, code, message, error_data)
                if frame.get("event") == "close":
                    explicit_close = True
                    break
                if frame.get("event") != "stream_update" or "data" not in frame:
                    continue
                try:
                    envelope = json.loads(frame["data"])
                except (ValueError, TypeError) as error:
                    raise ApiError(0, "SSE_PROTOCOL_ERROR", "Invalid stream_update JSON") from error
                if not isinstance(envelope, dict) or envelope.get("type") != "stream_update" or not isinstance(envelope.get("eventId"), str):
                    raise ApiError(0, "SSE_PROTOCOL_ERROR", "Invalid stream_update envelope")
                if not cursor:
                    cursor = envelope["eventId"]
                yield envelope
        except StaleCursorError:
            raise
        except ApiError:
            raise
        except (OSError, UnicodeError) as error:
            read_failed = True
            failures += 1
            if failures >= _MAX_CONSECUTIVE_FAILURES:
                raise ApiError(0, "NETWORK_ERROR", str(error)) from error
        finally:
            try:
                response.close()
            except Exception:
                pass

        if explicit_close:
            failures = 0
        elif not read_failed:
            failures += 1  # a response ending without a typed close needs resumption
        if failures >= _MAX_CONSECUTIVE_FAILURES:
            raise ApiError(0, "NETWORK_ERROR", "SSE connection closed repeatedly")
        delay = _backoff_ms(retry_ms, max(1, failures)) if retry_after_ms is None else retry_after_ms + random.uniform(0, min(1_000, retry_after_ms * 0.1))
        time.sleep(delay / 1_000.0)
