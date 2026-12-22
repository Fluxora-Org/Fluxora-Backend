import email.message
import io
import json
import unittest
import urllib.error
from unittest.mock import patch

from fluxora import FluxoraClient, StaleCursorError
from fluxora.exceptions import ApiError
from fluxora.sse import _iter_sse_frames


class FakeResponse:
    def __init__(self, body):
        self._body = io.BytesIO(body.encode("utf-8"))
        self.closed = False

    def readline(self):
        return self._body.readline()

    def close(self):
        self.closed = True


class SseParserTests(unittest.TestCase):
    def test_ignores_comments_and_joins_multiple_data_lines(self):
        response = FakeResponse(
            ": heartbeat\r\nretry: 250\r\nid: evt-9\r\nevent: stream_update\r\n"
            "data: {\"type\":\"stream_update\",\r\ndata: \"eventId\":\"evt-9\"}\r\n\r\n"
        )
        frames = list(_iter_sse_frames(response))
        self.assertEqual(len(frames), 1)
        self.assertEqual(frames[0]["event"], "stream_update")
        self.assertEqual(frames[0]["id"], "evt-9")
        self.assertEqual(frames[0]["retry"], 250)
        self.assertEqual(frames[0]["data"], '{"type":"stream_update",\n"eventId":"evt-9"}')


class SseSubscriptionTests(unittest.TestCase):
    def test_yields_update_and_reconnects_with_latest_id_and_api_key(self):
        first = FakeResponse(
            "retry: 0\n\nid: evt-1\nevent: stream_update\n"
            'data: {"type":"stream_update","streamId":"stream-1","eventId":"evt-1","payload":{"status":"active"}}\n\n'
        )
        second = FakeResponse(
            'event: error\ndata: {"code":"STALE_CURSOR","message":"expired"}\n\n'
        )
        calls = []

        def fake_urlopen(request, timeout):
            calls.append((request, timeout))
            return first if len(calls) == 1 else second

        client = FluxoraClient(api_key="test-api-key")
        updates = client.subscribe_stream_events("stream-1", last_event_id="evt-0")
        with patch("fluxora.sse.urllib.request.urlopen", side_effect=fake_urlopen), patch("fluxora.sse.time.sleep"):
            update = next(updates)
            self.assertEqual(update["eventId"], "evt-1")
            with self.assertRaises(StaleCursorError) as raised:
                next(updates)

        self.assertEqual(raised.exception.code, "STALE_CURSOR")
        self.assertEqual(calls[0][0].get_header("Last-event-id"), "evt-0")
        self.assertEqual(calls[0][0].get_header("X-api-key"), "test-api-key")
        self.assertEqual(calls[1][0].get_header("Last-event-id"), "evt-1")
        self.assertTrue(first.closed)
        self.assertTrue(second.closed)

    def test_close_event_reconnects_from_initial_cursor(self):
        first = FakeResponse('retry: 0\n\nevent: close\ndata: {"reason":"max_duration"}\n\n')
        second = FakeResponse('event: error\ndata: {"code":"STALE_CURSOR"}\n\n')
        requests = []

        def fake_urlopen(request, timeout):
            requests.append(request)
            return first if len(requests) == 1 else second

        updates = FluxoraClient(api_key="key").subscribe_stream_events("stream-1", "evt-start")
        with patch("fluxora.sse.urllib.request.urlopen", side_effect=fake_urlopen), patch("fluxora.sse.time.sleep"):
            with self.assertRaises(StaleCursorError):
                next(updates)
        self.assertEqual(len(requests), 2)
        self.assertEqual(requests[1].get_header("Last-event-id"), "evt-start")

    def test_retries_429_after_retry_after(self):
        headers = email.message.Message()
        headers["Retry-After"] = "0"
        throttled = urllib.error.HTTPError("https://example.test", 429, "busy", headers, io.BytesIO(b'{"message":"busy"}'))
        stale = FakeResponse('event: error\ndata: {"code":"STALE_CURSOR"}\n\n')
        requests = []

        def fake_urlopen(request, timeout):
            requests.append(request)
            if len(requests) == 1:
                raise throttled
            return stale

        updates = FluxoraClient(api_key="key").subscribe_stream_events("stream-1")
        with patch("fluxora.sse.urllib.request.urlopen", side_effect=fake_urlopen), patch("fluxora.sse.time.sleep") as sleep:
            with self.assertRaises(StaleCursorError):
                next(updates)
        self.assertEqual(len(requests), 2)
        sleep.assert_called_once()
        self.assertEqual(sleep.call_args.args[0], 0)

    def test_401_is_terminal_and_not_retried(self):
        headers = email.message.Message()
        error = urllib.error.HTTPError(
            "https://example.test", 401, "unauthorized", headers,
            io.BytesIO(b'{"error":{"code":"UNAUTHORIZED","message":"bad key"}}'),
        )
        updates = FluxoraClient(api_key="bad").subscribe_stream_events("stream-1")
        with patch("fluxora.sse.urllib.request.urlopen", side_effect=error) as urlopen:
            with self.assertRaises(ApiError) as raised:
                next(updates)
        self.assertEqual(raised.exception.status_code, 401)
        urlopen.assert_called_once()

    def test_stops_after_bounded_transient_failures(self):
        headers = email.message.Message()
        headers["Retry-After"] = "0"
        updates = FluxoraClient(api_key="key").subscribe_stream_events("stream-1")
        with patch(
            "fluxora.sse.urllib.request.urlopen",
            side_effect=lambda *args, **kwargs: urllib.error.HTTPError(
                "https://example.test", 503, "unavailable", headers, io.BytesIO(b'{"message":"busy"}')
            ),
        ) as urlopen, patch("fluxora.sse.time.sleep"):
            with self.assertRaises(ApiError):
                next(updates)
        self.assertEqual(urlopen.call_count, 8)


if __name__ == "__main__":
    unittest.main()
