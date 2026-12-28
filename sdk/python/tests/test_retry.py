import email.utils
import io
import json
import time
import unittest
import urllib.error
from unittest.mock import patch

from fluxora import FluxoraClient, RetryConfig
from fluxora.client import parse_retry_after_ms, calculate_backoff_delay_ms
from fluxora.exceptions import ApiError, IdempotencyConflictError


class FakeResponse:
    def __init__(self, body: dict, status: int = 200):
        self._data = json.dumps(body).encode("utf-8")
        self.status = status

    def read(self) -> bytes:
        return self._data

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb):
        return False


def make_http_error(status: int, body: dict, headers: dict | None = None) -> urllib.error.HTTPError:
    raw = json.dumps(body).encode("utf-8")
    return urllib.error.HTTPError(
        url="http://localhost:3000/test",
        code=status,
        msg="Error",
        hdrs=headers or {},
        fp=io.BytesIO(raw),
    )


class TestPythonSdkRetry(unittest.TestCase):
    def test_retries_disabled_by_default(self):
        client = FluxoraClient(base_url="http://localhost:3000")
        err = make_http_error(503, {"error": {"code": "UNAVAILABLE", "message": "down"}}, {"Retry-After": "1"})
        with patch("urllib.request.urlopen", side_effect=[err]) as mock_open, patch("time.sleep") as mock_sleep:
            with self.assertRaises(ApiError) as ctx:
                client.get_health()
            self.assertEqual(ctx.exception.status_code, 503)
            self.assertEqual(mock_open.call_count, 1)
            mock_sleep.assert_not_called()

    def test_429_honours_retry_after_delta_seconds(self):
        client = FluxoraClient(
            base_url="http://localhost:3000",
            retry=RetryConfig(max_attempts=3, base_delay_ms=100, max_delay_ms=5000),
        )
        err = make_http_error(429, {"error": {"code": "RATE_LIMITED", "message": "slow"}}, {"Retry-After": "2"})
        ok = FakeResponse({"status": "ok"})
        with patch("urllib.request.urlopen", side_effect=[err, ok]) as mock_open, patch("time.sleep") as mock_sleep:
            res = client.get_health()
            self.assertEqual(res["status"], "ok")
            self.assertEqual(mock_open.call_count, 2)
            mock_sleep.assert_called_once_with(2.0)

    def test_retry_after_http_date_capped_by_max_delay_ms(self):
        now = time.time()
        future_date = email.utils.formatdate(now + 60, usegmt=True)
        parsed = parse_retry_after_ms(future_date, max_delay_ms=3000, now_ts=now)
        self.assertEqual(parsed, 3000)

    def test_503_exhausts_attempts_and_raises_last_error(self):
        client = FluxoraClient(
            base_url="http://localhost:3000",
            retry=RetryConfig(max_attempts=3, base_delay_ms=100, max_delay_ms=1000),
        )
        errs = [
            make_http_error(503, {"error": {"code": "UNAVAILABLE", "message": "fail-1"}}),
            make_http_error(503, {"error": {"code": "UNAVAILABLE", "message": "fail-2"}}),
            make_http_error(503, {"error": {"code": "UNAVAILABLE", "message": "fail-3"}}),
        ]
        with patch("urllib.request.urlopen", side_effect=errs) as mock_open, patch("time.sleep") as mock_sleep:
            with self.assertRaises(ApiError) as ctx:
                client.get_health()
            self.assertEqual(ctx.exception.status_code, 503)
            self.assertEqual(ctx.exception.message, "fail-3")
            self.assertEqual(mock_open.call_count, 3)
            self.assertEqual(mock_sleep.call_count, 2)

    def test_create_stream_reuses_same_idempotency_key_across_retries(self):
        client = FluxoraClient(
            base_url="http://localhost:3000",
            retry=RetryConfig(max_attempts=3, base_delay_ms=10, max_delay_ms=100),
        )
        seen_keys = []

        def fake_urlopen(req, timeout=30.0):
            seen_keys.append(req.get_header("Idempotency-key"))
            if len(seen_keys) < 3:
                raise make_http_error(503, {"error": {"code": "UNAVAILABLE", "message": "retry"}}, {"Retry-After": "0"})
            return FakeResponse({"id": "stream-1"})

        with patch("urllib.request.urlopen", side_effect=fake_urlopen), patch("time.sleep"):
            res = client.create_stream({"sender": "G1", "recipient": "G2", "amount": "10", "asset": "XLM"})
            self.assertEqual(res["id"], "stream-1")
            self.assertEqual(len(seen_keys), 3)
            self.assertIsNotNone(seen_keys[0])
            self.assertEqual(seen_keys[0], seen_keys[1])
            self.assertEqual(seen_keys[1], seen_keys[2])

    def test_409_in_flight_retried_for_idempotent_post(self):
        client = FluxoraClient(
            base_url="http://localhost:3000",
            retry=RetryConfig(max_attempts=3, base_delay_ms=10, max_delay_ms=100),
        )
        in_flight = make_http_error(
            409,
            {
                "error": {
                    "code": "CONFLICT",
                    "message": "An identical request is already being processed",
                    "details": {"hint": "Retry after the in-flight request completes"},
                }
            },
        )
        ok = FakeResponse({"id": "stream-2"})
        with patch("urllib.request.urlopen", side_effect=[in_flight, ok]) as mock_open, patch("time.sleep"):
            res = client.create_stream({"sender": "G1"}, idempotency_key="key-1")
            self.assertEqual(res["id"], "stream-2")
            self.assertEqual(mock_open.call_count, 2)

    def test_409_idempotency_conflict_never_retried(self):
        client = FluxoraClient(
            base_url="http://localhost:3000",
            retry=RetryConfig(max_attempts=3, base_delay_ms=10, max_delay_ms=100, retry_on=(409, 429, 503)),
        )
        conflict = make_http_error(
            409,
            {
                "error": {"code": "IDEMPOTENCY_CONFLICT", "message": "Payload mismatch"},
                "stored_hash": "aaa",
                "incoming_hash": "bbb",
            },
        )
        with patch("urllib.request.urlopen", side_effect=[conflict]) as mock_open, patch("time.sleep") as mock_sleep:
            with self.assertRaises(IdempotencyConflictError):
                client.create_stream({"sender": "G1"}, idempotency_key="key-1")
            self.assertEqual(mock_open.call_count, 1)
            mock_sleep.assert_not_called()

    def test_delete_not_retried_by_default_but_opt_in_works(self):
        client = FluxoraClient(
            base_url="http://localhost:3000",
            retry=RetryConfig(max_attempts=3, base_delay_ms=10, max_delay_ms=100),
        )
        err1 = make_http_error(503, {"error": {"code": "UNAVAILABLE", "message": "busy"}})
        err2 = make_http_error(503, {"error": {"code": "UNAVAILABLE", "message": "busy"}})
        ok = FakeResponse({"id": "stream-1", "message": "cancelled"})
        with patch("urllib.request.urlopen", side_effect=[err1, err2, ok]) as mock_open, patch("time.sleep"):
            with self.assertRaises(ApiError):
                client.cancel_stream("stream-1")
            self.assertEqual(mock_open.call_count, 1)

            res = client.cancel_stream("stream-1", retry=True)
            self.assertEqual(res["id"], "stream-1")
            self.assertEqual(mock_open.call_count, 3)

    def test_network_error_retried_for_get(self):
        client = FluxoraClient(
            base_url="http://localhost:3000",
            retry=RetryConfig(max_attempts=2, base_delay_ms=10, max_delay_ms=100),
        )
        net_err = urllib.error.URLError("connection reset")
        ok = FakeResponse({"status": "ok"})
        with patch("urllib.request.urlopen", side_effect=[net_err, ok]) as mock_open, patch("time.sleep"):
            res = client.get_health()
            self.assertEqual(res["status"], "ok")
            self.assertEqual(mock_open.call_count, 2)

    def test_backoff_helper(self):
        with patch("random.random", return_value=0.5):
            self.assertEqual(calculate_backoff_delay_ms(0, 250, 1000), 125)
        with patch("random.random", return_value=1.0):
            self.assertEqual(calculate_backoff_delay_ms(3, 250, 1000), 1000)


if __name__ == "__main__":
    unittest.main()
