"""
Fluxora HTTP Client
~~~~~~~~~~~~~~~~~~~

Main client interface for interacting with Fluxora Backend API endpoints.
"""

import email.utils
import json
import random
import time
import urllib.request
import urllib.parse
import urllib.error
from typing import Optional, Dict, Any, Union, List, Callable, cast
from dataclasses import dataclass
from datetime import timezone
from typing import Optional, Dict, Any, Union, List, Tuple, Sequence
from typing import Optional, Dict, Any, Union, List, Iterator

from .exceptions import ApiError, IdempotencyConflictError, ValidationError
from .idempotency import generate_idempotency_key
from .models import (
    CancelStreamResponse,
    ChallengeResponse,
    CreateStreamRequest,
    HealthResponse,
    LivenessResponse,
    ReadinessResponse,
    RootResponse,
    SessionResponse,
    Stream,
    StreamListResponse,
)
from .pagination import StreamPaginator
from .sse import iter_sse_events


@dataclass
class RetryConfig:
    """
    Opt-in retry policy configuration.

    Retries are disabled by default (max_attempts=1) for backward compatibility.
    """
    max_attempts: int = 1
    base_delay_ms: int = 250
    max_delay_ms: int = 10000
    retry_on: Tuple[int, ...] = (429, 503)


def parse_retry_after_ms(
    header_value: Optional[str],
    max_delay_ms: int,
    now_ts: Optional[float] = None,
) -> Optional[int]:
    """
    Parse a Retry-After header (delta-seconds or HTTP-date) into milliseconds,
    capped by max_delay_ms. Returns None when absent or unparseable.
    """
    if not header_value:
        return None
    trimmed = header_value.strip()
    if not trimmed:
        return None

    try:
        seconds = float(trimmed)
        if seconds >= 0 and seconds == seconds and seconds != float("inf"):
            return min(max_delay_ms, max(0, round(seconds * 1000)))
    except ValueError:
        pass

    try:
        dt = email.utils.parsedate_to_datetime(trimmed)
        if dt is not None:
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=timezone.utc)
            now = time.time() if now_ts is None else now_ts
            delta_ms = max(0, round((dt.timestamp() - now) * 1000))
            return min(max_delay_ms, delta_ms)
    except (TypeError, ValueError, OverflowError):
        pass

    return None


def calculate_backoff_delay_ms(
    attempt_index: int,
    base_delay_ms: int,
    max_delay_ms: int,
) -> int:
    """Full-jitter exponential backoff matching calculateNextRetryDelay in src/lib/retry.ts."""
    exponential = base_delay_ms * (2 ** attempt_index)
    capped = min(max_delay_ms, exponential)
    return max(0, round(random.random() * capped))


class FluxoraClient:
    """
    Synchronous HTTP Client for the Fluxora API.

    :param base_url: Base HTTP URL of the Fluxora service (e.g. 'http://localhost:3000').
    :param api_key: Optional API key for header authentication.
    :param bearer_token: Optional JWT token for Bearer authentication.
    :param timeout: Request timeout in seconds (default 30.0).
    :param retry: Optional RetryConfig or dict enabling opt-in retries (default: 1 attempt).
    """

    def __init__(
        self,
        base_url: str = "http://localhost:3000",
        api_key: Optional[str] = None,
        bearer_token: Optional[str] = None,
        timeout: float = 30.0,
        retry: Optional[Union[RetryConfig, Dict[str, Any]]] = None,
    ):
        self.base_url = base_url.rstrip("/")
        self.api_key = api_key
        self.bearer_token = bearer_token
        self.timeout = timeout
        self.retry = self._normalize_retry(retry)
        self.headers: Dict[str, str] = {
            "User-Agent": "FluxoraPythonSDK/0.2.0",
            "User-Agent": "FluxoraPythonSDK/0.2.0",
            "Accept": "application/json",
        }

    @staticmethod
    def _normalize_retry(retry: Optional[Union[RetryConfig, Dict[str, Any]]]) -> RetryConfig:
        if retry is None:
            return RetryConfig()
        if isinstance(retry, RetryConfig):
            return RetryConfig(
                max_attempts=max(1, int(retry.max_attempts)),
                base_delay_ms=max(0, int(retry.base_delay_ms)),
                max_delay_ms=max(0, int(retry.max_delay_ms)),
                retry_on=tuple(retry.retry_on),
            )
        if isinstance(retry, dict):
            max_attempts = retry.get("max_attempts", retry.get("maxAttempts", 1))
            base_delay_ms = retry.get("base_delay_ms", retry.get("baseDelayMs", 250))
            max_delay_ms = retry.get("max_delay_ms", retry.get("maxDelayMs", 10000))
            retry_on = retry.get("retry_on", retry.get("retryOn", (429, 503)))
            return RetryConfig(
                max_attempts=max(1, int(max_attempts)),
                base_delay_ms=max(0, int(base_delay_ms)),
                max_delay_ms=max(0, int(max_delay_ms)),
                retry_on=tuple(retry_on),
            )
        return RetryConfig()

    def set_bearer_token(self, token: str) -> None:
        """Set or update the active Bearer JWT auth token."""
        self.bearer_token = token

    def set_api_key(self, api_key: str) -> None:
        """Set or update the active API key."""
        self.api_key = api_key

    def _request(
        self,
        method: str,
        path: str,
        params: Optional[Dict[str, Any]] = None,
        json_data: Optional[Any] = None,
        headers: Optional[Dict[str, str]] = None,
        allow_retry: bool = False,
    ) -> Dict[str, Any]:
        """
        Internal HTTP transport wrapper using Python standard urllib.
        """
        url = f"{self.base_url}{path}"
        if params:
            clean_params = {k: v for k, v in params.items() if v is not None}
            if clean_params:
                encoded = urllib.parse.urlencode(clean_params)
                url = f"{url}?{encoded}"

        req_headers = dict(self.headers)
        if self.bearer_token:
            req_headers["Authorization"] = f"Bearer {self.bearer_token}"
        if self.api_key:
            req_headers["X-API-Key"] = self.api_key
        if headers:
            req_headers.update(headers)

        body_bytes = None
        if json_data is not None:
            body_bytes = json.dumps(json_data).encode("utf-8")
            req_headers["Content-Type"] = "application/json"

        upper_method = method.upper()
        has_idempotency_key = any(
            k.lower() == "idempotency-key" and isinstance(v, str) and len(v.strip()) > 0
            for k, v in req_headers.items()
        )
        is_safe_method = upper_method in ("GET", "HEAD")
        is_idempotent_post = upper_method == "POST" and has_idempotency_key
        is_opt_in_mutation = upper_method in ("PATCH", "DELETE") and allow_retry
        can_retry_method = is_safe_method or is_idempotent_post or is_opt_in_mutation

        max_attempts = self.retry.max_attempts
        base_delay_ms = self.retry.base_delay_ms
        max_delay_ms = self.retry.max_delay_ms
        retry_on = self.retry.retry_on

        for attempt in range(1, max_attempts + 1):
            req = urllib.request.Request(
                url,
                data=body_bytes,
                headers=req_headers,
                method=upper_method,
            )

            try:
                with urllib.request.urlopen(req, timeout=self.timeout) as resp:
                    resp_bytes = resp.read()
                    if not resp_bytes:
                        return {}
                    return json.loads(resp_bytes.decode("utf-8"))
            except urllib.error.HTTPError as err:
                err_bytes = err.read()
                err_data: Dict[str, Any] = {}
                if err_bytes:
                    try:
                        parsed = json.loads(err_bytes.decode("utf-8"))
                        err_data = parsed if isinstance(parsed, dict) else {"message": str(parsed)}
                    except Exception:
                        err_data = {"message": err_bytes.decode("utf-8", errors="ignore")}

                err_obj = err_data.get("error") if isinstance(err_data.get("error"), dict) else None
                req_id = (
                    (err.headers.get("x-request-id") if err.headers else None)
                    or (err_data.get("meta", {}).get("requestId") if isinstance(err_data.get("meta"), dict) else None)
                    or (err_obj.get("requestId") if err_obj else None)
                )
                if err_obj is not None:
                    err_code = str(err_obj.get("code") or err_data.get("code") or "HTTP_ERROR")
                    err_msg = str(err_obj.get("message") or err_data.get("message") or err.reason)
                    details = err_obj.get("details") if "details" in err_obj else err_data.get("details")
                else:
                    err_code = (
                        err_data.get("error")
                        if isinstance(err_data.get("error"), str)
                        else str(err_data.get("code") or "HTTP_ERROR")
                    )
                    err_msg = str(err_data.get("message") or err.reason)
                    details = err_data.get("details")

                hint = ""
                if isinstance(details, dict) and isinstance(details.get("hint"), str):
                    hint = details["hint"]

                is_idempotency_conflict = (
                    err_code.upper() == "IDEMPOTENCY_CONFLICT"
                    or (
                        err.code == 409
                        and (
                            "stored_hash" in err_data
                            or "incoming_hash" in err_data
                            or (isinstance(details, dict) and ("stored_hash" in details or "incoming_hash" in details))
                        )
                    )
                )

                is_in_flight_conflict = (
                    err.code == 409
                    and not is_idempotency_conflict
                    and is_idempotent_post
                    and err_code.upper() == "CONFLICT"
                    and (
                        "in-flight" in hint.lower()
                        or "already being processed" in err_msg.lower()
                    )
                )

        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as resp:
                resp_bytes = resp.read()
                if not resp_bytes:
                    return {}
                return cast(Dict[str, Any], json.loads(resp_bytes.decode("utf-8")))
        except urllib.error.HTTPError as err:
            err_bytes = err.read()
            err_data = {}
            if err_bytes:
                try:
                    err_data = json.loads(err_bytes.decode("utf-8"))
                except Exception:
                    err_data = {"message": err_bytes.decode("utf-8", errors="ignore")}

            req_id = err.headers.get("x-request-id") or err_data.get("meta", {}).get("requestId")
            raw_error = err_data.get("error")
            err_code = raw_error if isinstance(raw_error, str) else "HTTP_ERROR"
            err_msg = err_data.get("message") or err_data.get("error", {}).get("message") if isinstance(err_data.get("error"), dict) else str(err.reason)

            # Handle 409 Idempotency Conflict per src/validation/idempotency.ts
            if err.code == 409 or err_code == "idempotency_conflict":
                stored_hash = err_data.get("stored_hash")
                incoming_hash = err_data.get("incoming_hash")
            error_data = err_data.get("error")
            if isinstance(error_data, dict):
                err_code = error_data.get("code") or "HTTP_ERROR"
                err_msg = error_data.get("message") or err_data.get("message") or str(err.reason)
                err_details = error_data.get("details")
                error_request_id = error_data.get("requestId")
            else:
                err_code = error_data if isinstance(error_data, str) else err_data.get("code")
                err_code = err_code or "HTTP_ERROR"
                err_msg = err_data.get("message") or str(err.reason)
                err_details = err_data.get("details")
                error_request_id = None

            meta = err_data.get("meta")
            meta_request_id = meta.get("requestId") if isinstance(meta, dict) else None
            req_id = err.headers.get("x-request-id") or error_request_id or meta_request_id

            if err_code == "IDEMPOTENCY_CONFLICT":
                stored_hash = err_details.get("storedHash") if isinstance(err_details, dict) else None
                incoming_hash = err_details.get("incomingHash") if isinstance(err_details, dict) else None
                raise IdempotencyConflictError(
                if is_idempotency_conflict:
                    stored_hash = err_data.get("stored_hash") or (
                        details.get("stored_hash") if isinstance(details, dict) else None
                    )
                    incoming_hash = err_data.get("incoming_hash") or (
                        details.get("incoming_hash") if isinstance(details, dict) else None
                    )
                    raise IdempotencyConflictError(
                        status_code=err.code,
                        code="idempotency_conflict",
                        message=err_msg or "Idempotency key collision with differing payload",
                        stored_hash=stored_hash,
                        incoming_hash=incoming_hash,
                        details=err_data,
                        request_id=req_id,
                    )

                is_retryable_status = (err.code in retry_on) or is_in_flight_conflict
                if can_retry_method and is_retryable_status and attempt < max_attempts:
                    retry_after_header = err.headers.get("Retry-After") if err.headers else None
                    retry_after_ms = parse_retry_after_ms(retry_after_header, max_delay_ms)
                    delay_ms = (
                        retry_after_ms
                        if retry_after_ms is not None
                        else calculate_backoff_delay_ms(attempt - 1, base_delay_ms, max_delay_ms)
                    )
                    time.sleep(delay_ms / 1000.0)
                    continue

                if err.code == 409 and not is_in_flight_conflict:
                    raise IdempotencyConflictError(
                        status_code=err.code,
                        code="idempotency_conflict",
                        message=err_msg or "Idempotency key collision with differing payload",
                        stored_hash=err_data.get("stored_hash"),
                        incoming_hash=err_data.get("incoming_hash"),
                        details=err_data,
                        request_id=req_id,
                    )

                raise ApiError(
                    status_code=err.code,
                    code=err_code,
                    message=err_msg or f"HTTP {err.code}",
                    details=details,
                    message=err_msg,
                    stored_hash=stored_hash,
                    incoming_hash=incoming_hash,
                    details=err_details,
                    request_id=req_id,
                )
            except urllib.error.URLError as err:
                if is_safe_method and attempt < max_attempts:
                    delay_ms = calculate_backoff_delay_ms(attempt - 1, base_delay_ms, max_delay_ms)
                    time.sleep(delay_ms / 1000.0)
                    continue
                raise ApiError(
                    status_code=0,
                    code="NETWORK_ERROR",
                    message=str(err.reason),
                )

        raise ApiError(status_code=0, code="RETRY_EXHAUSTED", message="Request failed after maximum retry attempts")
            raise ApiError(
                status_code=err.code,
                code=err_code,
                message=err_msg,
                details=err_details,
                request_id=req_id,
            )
        except urllib.error.URLError as err:
            raise ApiError(
                status_code=0,
                code="NETWORK_ERROR",
                message=str(err.reason),
            )

    # --- System Endpoints ---

    def get_root(self) -> RootResponse:
        """GET / - Service metadata and version information."""
        return cast(RootResponse, self._request("GET", "/"))

    def get_health(self) -> HealthResponse:
        """GET /health - Service health status."""
        return cast(HealthResponse, self._request("GET", "/health"))

    def get_health_ready(self) -> ReadinessResponse:
        """GET /health/ready - Service readiness probe."""
        return cast(ReadinessResponse, self._request("GET", "/health/ready"))

    def get_health_live(self) -> LivenessResponse:
        """GET /health/live - Service liveness probe."""
        return cast(LivenessResponse, self._request("GET", "/health/live"))

    # --- Auth Endpoints ---

    def create_auth_challenge(self, address: str) -> ChallengeResponse:
        """
        POST /api/auth/challenge - Request a single-use Stellar authentication challenge.

        :param address: Stellar G-address public key.
        """
        response = self._request("POST", "/api/auth/challenge", json_data={"address": address})
        return cast(ChallengeResponse, response)

    def create_session(
        self,
        address: str,
        signer: Callable[[str], str],
    ) -> SessionResponse:
        """
        POST /api/auth/challenge + POST /api/auth/session - Issue JWT session token
        after signing a server-issued single-use challenge.

        :param address: Stellar G-address public key.
        :param signer: Callback accepting the canonical challenge string and returning a base64/hex Ed25519 signature.
        """
        challenge_resp = self.create_auth_challenge(address)
        challenge_data = challenge_resp.get("data", challenge_resp) if isinstance(challenge_resp, dict) else {}
        challenge = challenge_data.get("challenge") if isinstance(challenge_data, dict) else None
        if not challenge:
            raise ValidationError("Auth challenge response did not contain a challenge")
        signature = signer(challenge)
        if not signature:
            raise ValidationError("signer returned an empty signature for create_session")
        response = self._request(
            "POST",
            "/api/auth/session",
            json_data={"address": address, "challenge": challenge, "signature": signature},
        )
        return cast(SessionResponse, response)

    # --- Stream Endpoints ---

    def create_stream(
        self,
        stream_data: CreateStreamRequest,
        idempotency_key: Optional[str] = None,
    ) -> Stream:
        """
        POST /api/streams - Create a streaming payment with mandatory Idempotency-Key.

        :param stream_data: Stream payload dictionary (sender, recipient, amount, asset).
        :param idempotency_key: Unique idempotency key (auto-generated if omitted).
        """
        key = idempotency_key or generate_idempotency_key()
        headers = {"Idempotency-Key": key}
        response = self._request("POST", "/api/streams", json_data=stream_data, headers=headers)
        return cast(Stream, response.get("data", response))

    def list_streams(
        self,
        limit: int = 20,
        cursor: Optional[str] = None,
        status: Optional[str] = None,
        sender: Optional[str] = None,
        recipient: Optional[str] = None,
        include_total: bool = False,
    ) -> StreamPaginator[Stream]:
        max_pages: int = 10000,
    ) -> StreamPaginator[Dict[str, Any]]:
        """
        GET /api/streams - List streams using cursor pagination per paginationSchema.ts.

        :param limit: Results per page (1..100, default 20).
        :param cursor: Opaque cursor string from previous response.
        :param status: Filter by stream status.
        :param sender: Filter by sender Stellar address.
        :param recipient: Filter by recipient Stellar address.
        :param include_total: Whether to compute total match count.
        :param max_pages: Safety cap on the number of pages fetched (default 10000).
        :return: StreamPaginator instance.
        """
        def fetch_page(**kw: Any) -> StreamListResponse:
            params: Dict[str, Any] = {
                "limit": kw.get("limit", limit),
                "cursor": kw.get("cursor"),
                "status": kw.get("status"),
                "sender": kw.get("sender"),
                "recipient": kw.get("recipient"),
            }
            if kw.get("include_total"):
                params["include_total"] = "true"
            return cast(StreamListResponse, self._request("GET", "/api/streams", params=params))

        return StreamPaginator(
            fetch_page=fetch_page,
            limit=limit,
            status=status,
            sender=sender,
            recipient=recipient,
            include_total=include_total,
            max_pages=max_pages,
        )

    def get_stream(self, stream_id: str) -> Stream:
    def subscribe_stream_events(self, stream_id: str, last_event_id: Optional[str] = None) -> Iterator[Dict[str, Any]]:
        """Subscribe to the resumable SSE stream and yield update envelopes.

        Close the returned generator to release its active urllib response.
        A stale replay cursor raises :class:`StaleCursorError` so callers can
        resync from a trusted checkpoint.
        """
        if not stream_id:
            raise ValidationError("stream_id is required")
        headers = dict(self.headers)
        headers["Accept"] = "text/event-stream, application/json"
        if self.bearer_token:
            headers["Authorization"] = f"Bearer {self.bearer_token}"
        if self.api_key:
            headers["X-API-Key"] = self.api_key
        url = f"{self.base_url}/api/streams/{urllib.parse.quote(stream_id, safe='')}/events"
        return iter_sse_events(url, headers, last_event_id, self.timeout)

    def get_stream(self, stream_id: str) -> Dict[str, Any]:
        """GET /api/streams/{streamId} - Get stream details by ID."""
        response = self._request("GET", f"/api/streams/{stream_id}")
        data = response.get("data", response)
        if isinstance(data, dict) and "stream" in data:
            return cast(Stream, data["stream"])
        return cast(Stream, data)
        return self._request("GET", f"/api/streams/{urllib.parse.quote(stream_id, safe='')}")
    def get_stream(self, stream_id: str) -> Dict[str, Any]:
        """
        GET /api/streams/{streamId} - Get stream details by ID.

        Returns the stream object directly (unwrapped from the response envelope),
        matching the shape returned by the TypeScript SDK's getStream method.

        .. note::
            **Breaking change from v0.1.x**: previous versions returned the full
            ``{ success, data: { stream }, meta }`` envelope. v0.2.0 onwards returns
            ``data["stream"]`` directly, matching the TypeScript SDK behaviour.

        :param stream_id: The stream identifier.
        :raises ValidationError: When ``stream_id`` is empty.
        :raises ApiError: On 404 (not found) or 503.
        """
        if not stream_id:
            raise ValidationError("stream_id is required")
        res = self._request("GET", f"/api/streams/{stream_id}")
        return res.get("data", {}).get("stream", res)

    def update_stream_status(
        self,
        stream_id: str,
        new_status: str,
    ) -> Dict[str, Any]:
        """
        PATCH /api/streams/{streamId}/status - Transition a stream to a new lifecycle status.

        :param stream_id: The stream identifier.
        :param new_status: Target status. Must be one of ``active``, ``paused``,
            ``completed``, or ``cancelled``.
        :raises ValidationError: When ``stream_id`` is empty or ``new_status`` is not
            one of the permitted values.
        :raises ApiError: On 409 (invalid state transition) or 404.
        """
        if not stream_id:
            raise ValidationError("stream_id is required")
        allowed = {"active", "paused", "completed", "cancelled"}
        if new_status not in allowed:
            raise ValidationError(
                f"new_status must be one of: {', '.join(sorted(allowed))}"
            )
        res = self._request(
            "PATCH",
            f"/api/streams/{stream_id}/status",
            json_data={"status": new_status},
        )
        return res.get("data", res)

    def poll_stream_events(
        self,
        stream_id: str,
        since: Optional[str] = None,
        timeout: int = 30,
    ) -> Dict[str, Any]:
        """GET /api/streams/{streamId}/poll - Long-polling stream updates."""
        params: Dict[str, Any] = {"timeout": timeout}
        if since:
            params["since"] = since
        return self._request("GET", f"/api/streams/{urllib.parse.quote(stream_id, safe='')}/poll", params=params)

    def cancel_stream(self, stream_id: str) -> CancelStreamResponse:
        """DELETE /api/streams/{streamId}/poll or /api/streams/{streamId} - Cancel a stream."""
        return cast(CancelStreamResponse, self._request("DELETE", f"/api/streams/{stream_id}/poll"))
    def cancel_stream(self, stream_id: str, retry: bool = False) -> Dict[str, Any]:
        """DELETE /api/streams/{streamId}/poll or /api/streams/{streamId} - Cancel a stream."""
        return self._request("DELETE", f"/api/streams/{stream_id}/poll", allow_retry=retry)
        return self._request("DELETE", f"/api/streams/{urllib.parse.quote(stream_id, safe='')}/poll")
    def cancel_stream(self, stream_id: str) -> Dict[str, Any]:
        """DELETE /api/streams/{streamId} - Cancel a stream."""
        return self._request("DELETE", f"/api/streams/{stream_id}")

    # --- Privacy Endpoints ---

    def get_privacy_policy(self) -> Dict[str, Any]:
        """
        GET /api/privacy/policy - Retrieve the PII policy document.

        Returns the full policy document including field classifications, retention
        schedule, and trust boundaries. The response is returned as-is (no envelope
        unwrapping) matching the TypeScript SDK behaviour.

        :return: Policy document dict with ``piiPolicy``, ``service``, ``version``,
            and ``_links`` keys.
        """
        return self._request("GET", "/api/privacy/policy")

    def get_privacy_retention(self) -> Dict[str, Any]:
        """
        GET /api/privacy/retention - Retrieve the data retention schedule.

        Returns the complete data-retention schedule for every class of persisted data.
        The response is returned as-is (no envelope unwrapping) matching the TypeScript
        SDK behaviour.

        :return: Dict with ``retentionSchedule``, ``legalHold``, and ``_links`` keys.
        """
        return self._request("GET", "/api/privacy/retention")

    def put_privacy_consent(
        self,
        address: str,
        analytics_optout: bool,
        marketing_optout: bool,
        biometric_processing_consent: bool,
    ) -> Dict[str, Any]:
        """
        PUT /api/privacy/consent - Record or update a user's privacy consent.

        The plaintext Stellar address is accepted only at the HTTP boundary; the server
        converts it to a keyed HMAC and never stores it in plaintext.

        Returns the ``consent`` object directly (unwrapped from ``data.consent``),
        matching the shape returned by the TypeScript SDK's ``putPrivacyConsent``.

        :param address: Stellar public key identifying the user (G + 55 base32 chars).
        :param analytics_optout: Whether the user opts out of analytics.
        :param marketing_optout: Whether the user opts out of marketing.
        :param biometric_processing_consent: Whether the user consents to biometric processing.
        :raises ApiError: On 400 (invalid address / body) or 503 (pool exhausted).
        """
        body = {
            "address": address,
            "analytics_optout": analytics_optout,
            "marketing_optout": marketing_optout,
            "biometric_processing_consent": biometric_processing_consent,
        }
        res = self._request("PUT", "/api/privacy/consent", json_data=body)
        return res.get("data", {}).get("consent", res)

    def get_privacy_consent(self, address: str) -> Dict[str, Any]:
        """
        GET /api/privacy/consent/{address} - Fetch a user's current consent record.

        Returns the ``consent`` object directly (unwrapped from ``data.consent``),
        matching the shape returned by the TypeScript SDK's ``getPrivacyConsent``.

        :param address: Stellar public key of the user whose consent record to retrieve.
        :raises ValidationError: When ``address`` is empty.
        :raises ApiError: On 400 (invalid address), 404 (not found), or 503 (pool exhausted).
        """
        if not address:
            raise ValidationError("address is required")
        res = self._request("GET", f"/api/privacy/consent/{address}")
        return res.get("data", {}).get("consent", res)
    def cancel_stream(self, stream_id: str) -> Dict[str, Any]:
        """DELETE /api/streams/{streamId} - Cancel a stream."""
        return self._request("DELETE", f"/api/streams/{stream_id}")

    # --- Webhook Endpoints ---

    def queue_webhook(
        self,
        event: Dict[str, Any],
        endpoint_url: str,
        secret: str,
        priority: str = "normal",
    ) -> Dict[str, Any]:
        """POST /internal/webhooks/queue - Queue a webhook delivery."""
        payload = {
            "event": event,
            "endpointUrl": endpoint_url,
            "secret": secret,
            "priority": priority,
        }
        return self._request("POST", "/internal/webhooks/queue", json_data=payload)

    def get_webhook_delivery(self, delivery_id: str) -> Dict[str, Any]:
        """GET /internal/webhooks/deliveries/{deliveryId} - Get webhook status."""
        return self._request("GET", f"/internal/webhooks/deliveries/{delivery_id}")
        """GET /api/webhooks/deliveries/{deliveryId} - Get webhook status."""
        return self._request("GET", f"/api/webhooks/deliveries/{urllib.parse.quote(delivery_id, safe='')}")

    def list_outbox(self, priority: Optional[str] = None, status: str = "ready") -> Dict[str, Any]:
        """GET /internal/webhooks/outbox - List webhook outbox items."""
        return self._request("GET", "/internal/webhooks/outbox", params={"priority": priority, "status": status})

    def list_dlq(self, limit: int = 50) -> Dict[str, Any]:
        """GET /internal/webhooks/dlq - List dead-letter queue items."""
        return self._request("GET", "/internal/webhooks/dlq", params={"limit": limit})

    def retry_dlq(self, dlq_id: str, secret: str) -> Dict[str, Any]:
        """POST /internal/webhooks/dlq/{dlqId}/retry - Retry dead-letter queue item."""
        return self._request("POST", f"/internal/webhooks/dlq/{dlq_id}/retry", json_data={"secret": secret})
        """POST /api/webhooks/dlq/{dlqId}/retry - Retry dead-letter queue item."""
        return self._request("POST", f"/api/webhooks/dlq/{urllib.parse.quote(dlq_id, safe='')}/retry", json_data={"secret": secret})

    def get_circuit_breakers(self, endpoint_url: Optional[str] = None) -> Dict[str, Any]:
        """GET /internal/webhooks/circuit-breakers - Inspect circuit breaker states."""
        return self._request("GET", "/internal/webhooks/circuit-breakers", params={"endpointUrl": endpoint_url})

    def reset_circuit_breaker(self, endpoint_url: str) -> Dict[str, Any]:
        """POST /internal/webhooks/circuit-breakers/{endpointUrl}/reset - Reset circuit breaker."""
        encoded_url = urllib.parse.quote(endpoint_url, safe="")
        return self._request("POST", f"/internal/webhooks/circuit-breakers/{encoded_url}/reset")
        return self._request("POST", f"/api/webhooks/circuit-breakers/{urllib.parse.quote(endpoint_url, safe='')}/reset")

    def get_metrics(self) -> Dict[str, Any]:
        """GET /internal/webhooks/metrics - Get webhook delivery metrics."""
        return self._request("GET", "/internal/webhooks/metrics")

    # --- Internal Endpoints ---

    
    def start_indexer_replay(self, contract_id: str, ledger: int) -> Dict[str, Any]:
        """POST /internal/indexer/events/replay - Trigger historical contract event replay."""
        return self._request("POST", "/internal/indexer/events/replay", json_data={"contract_id": contract_id, "ledger": ledger})
