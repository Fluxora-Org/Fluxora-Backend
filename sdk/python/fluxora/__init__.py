"""
Fluxora Python Client SDK
~~~~~~~~~~~~~~~~~~~~~~~~~

Typed client library for consuming Fluxora HTTP API services.
"""

from .client import FluxoraClient, RetryConfig
from .pagination import StreamPaginator
from .idempotency import generate_idempotency_key, canonicalize_body, hash_body
from .exceptions import (
    FluxoraError,
    ApiError,
    IdempotencyConflictError,
    ValidationError,
    StaleCursorError,
)
from .fixtures import OPENAPI_FIXTURES
from .models import (
    AcceptedResponse,
    CancelStreamResponse,
    ChallengeResponse,
    CreateStreamRequest,
    ErrorResponse,
    EventReplayResponse,
    HealthResponse,
    LivenessResponse,
    PrivacyConsent,
    PrivacyConsentResponse,
    ReadinessResponse,
    ResponseMeta,
    RootResponse,
    SessionResponse,
    Stream,
    StreamEventRecord,
    StreamListResponse,
    StreamResponse,
    StreamUpdateResponse,
    SuccessResponse,
)

__version__ = "0.2.0"

__all__ = [
    "FluxoraClient",
    "RetryConfig",
    "StreamPaginator",
    "generate_idempotency_key",
    "canonicalize_body",
    "hash_body",
    "FluxoraError",
    "ApiError",
    "IdempotencyConflictError",
    "ValidationError",
    "StaleCursorError",
    "OPENAPI_FIXTURES",
    "AcceptedResponse",
    "CancelStreamResponse",
    "ChallengeResponse",
    "CreateStreamRequest",
    "ErrorResponse",
    "EventReplayResponse",
    "HealthResponse",
    "LivenessResponse",
    "PrivacyConsent",
    "PrivacyConsentResponse",
    "ReadinessResponse",
    "ResponseMeta",
    "RootResponse",
    "SessionResponse",
    "Stream",
    "StreamEventRecord",
    "StreamListResponse",
    "StreamResponse",
    "StreamUpdateResponse",
    "SuccessResponse",
]
