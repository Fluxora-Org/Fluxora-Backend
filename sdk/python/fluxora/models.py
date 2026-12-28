"""
Generated typed models from openapi.yaml components.schemas.

TypedDict keeps the wire-format dictionary shape and existing dict access
backward compatible. Required keys are inherited from a private required
TypedDict; optional keys are declared with total=False.
"""

from __future__ import annotations

from typing import Any, Dict, List, Literal, Optional, Union
from typing import TypedDict


class _AcceptedResponseRequired(TypedDict):
    data: AcceptedResponseData
    meta: ResponseMeta
    success: Literal[True]

class AcceptedResponse(TypedDict):
    data: AcceptedResponseData
    meta: ResponseMeta
    success: Literal[True]

class AcceptedResponseData(TypedDict, total=False):
    status: str

class _CancelStreamResponseRequired(TypedDict):
    data: CancelStreamResponseData
    meta: ResponseMeta
    success: Literal[True]

class CancelStreamResponse(TypedDict):
    data: CancelStreamResponseData
    meta: ResponseMeta
    success: Literal[True]

class CancelStreamResponseData(TypedDict, total=False):
    id: str
    message: str

class _ChallengeResponseRequired(TypedDict):
    data: ChallengeResponseData
    success: Literal[True]

class ChallengeResponse(TypedDict):
    data: ChallengeResponseData
    success: Literal[True]

class _ChallengeResponseDataRequired(TypedDict):
    address: str
    challenge: str
    domain: str
    expiresAt: str
    issuedAt: str
    nonce: str

class ChallengeResponseData(TypedDict):
    address: str
    challenge: str
    domain: str
    expiresAt: str
    issuedAt: str
    nonce: str

class _CreateStreamRequestRequired(TypedDict):
    depositAmount: str
    ratePerSecond: str
    recipient: str
    sender: str
    startTime: int

class CreateStreamRequest(TypedDict):
    depositAmount: str
    ratePerSecond: str
    recipient: str
    sender: str
    startTime: int

class _ErrorResponseRequired(TypedDict):
    error: ErrorResponseError
    success: Literal[False]

class ErrorResponse(TypedDict):
    error: ErrorResponseError
    success: Literal[False]

class _ErrorResponseErrorRequired(TypedDict):
    code: Literal["VALIDATION_ERROR", "NOT_FOUND", "CONFLICT", "UNAUTHORIZED", "FORBIDDEN", "PAYLOAD_TOO_LARGE", "TOO_MANY_REQUESTS", "REQUEST_TIMEOUT", "SERVICE_UNAVAILABLE", "INTERNAL_ERROR", "DECIMAL_ERROR", "UNSUPPORTED_MEDIA_TYPE", "GATEWAY_TIMEOUT", "NOT_ACCEPTABLE", "PERSISTED_QUERY_INVALID", "PERSISTED_QUERY_UNSUPPORTED_VERSION", "PERSISTED_QUERY_INVALID_HASH", "PERSISTED_QUERY_HASH_MISMATCH", "PERSISTED_QUERY_NOT_FOUND", "GRAPHQL_PARSE_ERROR", "FEATURE_FLAG_DISABLED", "CONFIGURATION_ERROR", "RESTORE_ERROR", "PERSISTENCE_ERROR", "API_KEY_ERROR", "DIAGNOSTICS_ERROR", "SERVICE_SHUTTING_DOWN", "HEALTH_CHECK_ERROR", "CONSUMER_SUSPENDED", "ENTRY_ALREADY_REPLAYED", "INVALID_REQUEST", "ENDPOINT_RETIRED", "QUEUE_ERROR", "INVALID_DELIVERY_ID", "DELIVERY_NOT_FOUND", "INVALID_PAGINATION", "INVALID_OUTBOX_FILTER", "INVALID_RETRY_REQUEST", "DLQ_ITEM_NOT_FOUND", "DLQ_PROCESS_ERROR", "DLQ_RETRY_ERROR", "INVALID_ENDPOINT_URL", "OUTBOX_PROCESSING_ERROR", "INVALID_CLEANUP_REQUEST", "CLEANUP_ERROR", "CORS_ORIGIN_DENIED", "RATE_LIMIT_EXCEEDED", "INVALID_ADDRESS", "ERASURE_FAILED", "INTERNAL_CALLER_ADDRESS_MISSING", "unsupported_media_type", "payload_too_large", "invalid_encoding", "payload_too_deep", "invalid_json", "missing_secret", "missing_delivery_id", "missing_timestamp", "missing_signature", "invalid_timestamp", "timestamp_outside_tolerance", "previous_secret_expired", "signature_mismatch", "duplicate_delivery", "UNSUPPORTED_VERSION", "IDEMPOTENCY_CONFLICT"]
    message: str

class ErrorResponseError(_ErrorResponseErrorRequired, total=False):
    details: Optional[Any]
    requestId: str

class _EventReplayResponseRequired(TypedDict):
    data: EventReplayResponseData
    meta: ResponseMeta
    success: Literal[True]

class EventReplayResponse(TypedDict):
    data: EventReplayResponseData
    meta: ResponseMeta
    success: Literal[True]

class _EventReplayResponseDataRequired(TypedDict):
    events: List[StreamEventRecord]
    limit: int
    offset: int
    total: int

class EventReplayResponseData(_EventReplayResponseDataRequired, total=False):
    nextCursor: Optional[str]

class _HealthResponseRequired(TypedDict):
    data: HealthResponseData
    meta: ResponseMeta
    success: Literal[True]

class HealthResponse(TypedDict):
    data: HealthResponseData
    meta: ResponseMeta
    success: Literal[True]

class HealthResponseData(TypedDict, total=False):
    contractAddresses: Dict[str, Any]
    indexer: HealthResponseDataIndexer
    network: str
    service: str
    status: Literal["ok", "degraded", "shutting_down"]
    timestamp: str

class HealthResponseDataIndexer(TypedDict, total=False):
    status: Literal["ok", "stalled", "starting", "unknown"]

class _LivenessResponseRequired(TypedDict):
    data: LivenessResponseData
    meta: ResponseMeta
    success: Literal[True]

class LivenessResponse(TypedDict):
    data: LivenessResponseData
    meta: ResponseMeta
    success: Literal[True]

class LivenessResponseData(TypedDict, total=False):
    report: Dict[str, Any]

class _PrivacyConsentRequired(TypedDict):
    analytics_optout: bool
    biometric_processing_consent: bool
    marketing_optout: bool

class PrivacyConsent(_PrivacyConsentRequired, total=False):
    created_at: str
    updated_at: str

class _PrivacyConsentResponseRequired(TypedDict):
    data: PrivacyConsentResponseData
    meta: ResponseMeta
    success: Literal[True]

class PrivacyConsentResponse(TypedDict):
    data: PrivacyConsentResponseData
    meta: ResponseMeta
    success: Literal[True]

class _PrivacyConsentResponseDataRequired(TypedDict):
    consent: PrivacyConsent

class PrivacyConsentResponseData(TypedDict):
    consent: PrivacyConsent

class _ReadinessResponseRequired(TypedDict):
    data: ReadinessResponseData
    meta: ResponseMeta
    success: Literal[True]

class ReadinessResponse(TypedDict):
    data: ReadinessResponseData
    meta: ResponseMeta
    success: Literal[True]

class ReadinessResponseData(TypedDict, total=False):
    report: Dict[str, Any]

class _ResponseMetaRequired(TypedDict):
    timestamp: str

class ResponseMeta(_ResponseMetaRequired, total=False):
    requestId: str

class _RootResponseRequired(TypedDict):
    data: RootResponseData
    meta: ResponseMeta
    success: Literal[True]

class RootResponse(TypedDict):
    data: RootResponseData
    meta: ResponseMeta
    success: Literal[True]

class RootResponseData(TypedDict, total=False):
    docs: str
    name: str
    version: str

class _SessionResponseRequired(TypedDict):
    data: SessionResponseData
    meta: ResponseMeta
    success: Literal[True]

class SessionResponse(TypedDict):
    data: SessionResponseData
    meta: ResponseMeta
    success: Literal[True]

class SessionResponseData(TypedDict, total=False):
    token: str
    user: SessionResponseDataUser

class SessionResponseDataUser(TypedDict, total=False):
    address: str
    role: str

class _StreamRequired(TypedDict):
    depositAmount: str
    endTime: int
    id: str
    ratePerSecond: str
    recipient: str
    sender: str
    startTime: int
    status: Literal["active", "paused", "completed", "cancelled"]

class Stream(TypedDict):
    depositAmount: str
    endTime: int
    id: str
    ratePerSecond: str
    recipient: str
    sender: str
    startTime: int
    status: Literal["active", "paused", "completed", "cancelled"]

class _StreamEventRecordRequired(TypedDict):
    contractId: str
    eventId: str
    eventIndex: int
    happenedAt: str
    ingestedAt: str
    ledger: int
    ledgerHash: str
    operationIndex: int
    payload: Dict[str, Any]
    topic: str
    txHash: str
    txIndex: int

class StreamEventRecord(TypedDict):
    contractId: str
    eventId: str
    eventIndex: int
    happenedAt: str
    ingestedAt: str
    ledger: int
    ledgerHash: str
    operationIndex: int
    payload: Dict[str, Any]
    topic: str
    txHash: str
    txIndex: int

class _StreamListResponseRequired(TypedDict):
    data: StreamListResponseData
    meta: ResponseMeta
    success: Literal[True]

class StreamListResponse(TypedDict):
    data: StreamListResponseData
    meta: ResponseMeta
    success: Literal[True]

class _StreamListResponseDataRequired(TypedDict):
    has_more: bool
    next_cursor: Optional[str]
    streams: List[Stream]

class StreamListResponseData(_StreamListResponseDataRequired, total=False):
    total: Optional[int]

class _StreamResponseRequired(TypedDict):
    has_more: bool
    next_cursor: Optional[str]
    streams: List[Stream]

class StreamResponse(_StreamResponseRequired, total=False):
    total: Optional[int]

class _StreamUpdateResponseRequired(TypedDict):
    data: Stream
    meta: ResponseMeta
    success: Literal[True]

class StreamUpdateResponse(TypedDict):
    data: Stream
    meta: ResponseMeta
    success: Literal[True]

class _SuccessResponseRequired(TypedDict):
    data: Any
    meta: ResponseMeta
    success: Literal[True]

class SuccessResponse(TypedDict):
    data: Any
    meta: ResponseMeta
    success: Literal[True]
