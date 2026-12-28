import json
import unittest
import urllib.error
from contextlib import contextmanager
from io import BytesIO
from unittest.mock import patch

from fluxora.client import FluxoraClient
from fluxora.exceptions import ApiError, IdempotencyConflictError


class ClientErrorTests(unittest.TestCase):
    @contextmanager
    def request_error(self, body, headers=None):
        error = urllib.error.HTTPError(
            "https://api.example.test/streams",
            409,
            "Conflict",
            headers or {},
            BytesIO(json.dumps(body).encode("utf-8")),
        )
        with patch("fluxora.client.urllib.request.urlopen", side_effect=error):
            with self.assertRaises(ApiError) as raised:
                FluxoraClient()._request("GET", "/streams")
            yield raised.exception

    def test_regular_conflict_parses_error_envelope(self):
        with self.request_error({
            "success": False,
            "error": {
                "code": "CONFLICT",
                "message": "Stream is already cancelled",
                "details": {"status": "cancelled"},
                "requestId": "body-request-id",
            },
            "meta": {"requestId": "meta-request-id"},
        }, {"x-request-id": "header-request-id"}) as error:
            self.assertIs(type(error), ApiError)
            self.assertEqual(error.code, "CONFLICT")
            self.assertEqual(error.message, "Stream is already cancelled")
            self.assertEqual(error.details, {"status": "cancelled"})
            self.assertEqual(error.request_id, "header-request-id")

    def test_idempotency_conflict_uses_hashes_from_error_details(self):
        with patch(
            "fluxora.client.urllib.request.urlopen",
            side_effect=urllib.error.HTTPError(
                "https://api.example.test/streams",
                409,
                "Conflict",
                {},
                BytesIO(json.dumps({
                    "error": {
                        "code": "IDEMPOTENCY_CONFLICT",
                        "message": "Idempotency key reused with different payload",
                        "details": {
                            "storedHash": "stored-digest",
                            "incomingHash": "incoming-digest",
                        },
                        "requestId": "error-request-id",
                    }
                }).encode("utf-8")),
            ),
        ):
            with self.assertRaises(IdempotencyConflictError) as raised:
                FluxoraClient()._request("POST", "/streams")

        self.assertEqual(raised.exception.code, "IDEMPOTENCY_CONFLICT")
        self.assertEqual(raised.exception.stored_hash, "stored-digest")
        self.assertEqual(raised.exception.incoming_hash, "incoming-digest")
        self.assertEqual(raised.exception.request_id, "error-request-id")

    def test_meta_request_id_is_used_as_last_fallback(self):
        with self.request_error({
            "error": {"code": "CONFLICT", "message": "Conflict"},
            "meta": {"requestId": "meta-request-id"},
        }) as error:
            self.assertEqual(error.request_id, "meta-request-id")


if __name__ == "__main__":
    unittest.main()
