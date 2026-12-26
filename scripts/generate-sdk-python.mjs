#!/usr/bin/env node
/**
 * Companion generation script that produces a typed Python client SDK under `sdk/python/`
 * from `openapi.yaml`.
 *
 * Usage:
 *   node scripts/generate-sdk-python.mjs [--check] [--out-dir <path>] [--spec <path>]
 *
 * Options:
 *   --check       Drift check mode: compares generated output against existing files.
 *                 Exits 0 if identical, exits 1 if files differ or are missing.
 *   --out-dir     Output directory for the Python SDK (default: sdk/python).
 *   --spec        Path to openapi.yaml spec file (default: openapi.yaml).
 */

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

// Parse command line arguments
const args = process.argv.slice(2);
const isCheckMode = args.includes('--check');

let outDirArg = 'sdk/python';
const outDirIdx = args.indexOf('--out-dir');
if (outDirIdx !== -1 && args[outDirIdx + 1]) {
  outDirArg = args[outDirIdx + 1];
}

let specPathArg = 'openapi.yaml';
const specIdx = args.indexOf('--spec');
if (specIdx !== -1 && args[specIdx + 1]) {
  specPathArg = args[specIdx + 1];
}

const ROOT_DIR = process.cwd();
const SPEC_PATH = path.resolve(ROOT_DIR, specPathArg);
const OUT_DIR = path.resolve(ROOT_DIR, outDirArg);

/**
 * Lightweight recursive YAML parser for OpenAPI 3.x spec files.
 */
function parseSimpleYaml(yamlString) {
  const lines = yamlString.split(/\r?\n/);
  let lineIdx = 0;

  function getIndent(line) {
    const match = line.match(/^(\s*)/);
    return match ? match[1].length : 0;
  }

  function parseBlock(baseIndent) {
    let result = null;
    let isMap = false;
    let isArray = false;

    while (lineIdx < lines.length) {
      const line = lines[lineIdx];
      const trimmed = line.trim();

      if (!trimmed || trimmed.startsWith('#')) {
        lineIdx++;
        continue;
      }

      const currentIndent = getIndent(line);
      if (currentIndent < baseIndent) {
        break;
      }

      if (trimmed.startsWith('- ')) {
        if (result === null) {
          result = [];
          isArray = true;
        } else if (!isArray) {
          break;
        }

        const itemContent = trimmed.slice(2).trim();
        if (itemContent.includes(': ') || itemContent.endsWith(':')) {
          // Object item in list
          lines[lineIdx] = ' '.repeat(currentIndent + 2) + itemContent;
          const subObj = parseBlock(currentIndent + 2);
          result.push(subObj);
        } else {
          result.push(parseScalarValue(itemContent));
          lineIdx++;
        }
      } else if (trimmed.includes(':') || trimmed.endsWith(':')) {
        if (result === null) {
          result = {};
          isMap = true;
        } else if (!isMap) {
          break;
        }

        const colonIdx = trimmed.indexOf(':');
        const key = trimmed.slice(0, colonIdx).trim().replace(/^['"]|['"]$/g, '');
        let valueStr = trimmed.slice(colonIdx + 1).trim();

        lineIdx++;

        if (valueStr === '|' || valueStr === '>-' || valueStr === '>') {
          // Multiline block scalar
          let scalarLines = [];
          const blockIndent = currentIndent + 2;
          while (lineIdx < lines.length) {
            const nextLine = lines[lineIdx];
            if (!nextLine.trim()) {
              scalarLines.push('');
              lineIdx++;
              continue;
            }
            if (getIndent(nextLine) < blockIndent) {
              break;
            }
            scalarLines.push(nextLine.slice(blockIndent));
            lineIdx++;
          }
          result[key] = scalarLines.join('\n').trim();
        } else if (!valueStr) {
          // Nested block object/array
          if (lineIdx < lines.length && getIndent(lines[lineIdx]) > currentIndent) {
            result[key] = parseBlock(getIndent(lines[lineIdx]));
          } else {
            result[key] = null;
          }
        } else {
          result[key] = parseScalarValue(valueStr);
        }
      } else {
        lineIdx++;
      }
    }

    return result ?? {};
  }

  function parseScalarValue(val) {
    if (val === 'true') return true;
    if (val === 'false') return false;
    if (val === 'null' || val === '~') return null;
    if (/^-?\d+$/.test(val)) return parseInt(val, 10);
    if (/^-?\d+\.\d+$/.test(val)) return parseFloat(val);
    if ((val.startsWith("'") && val.endsWith("'")) || (val.startsWith('"') && val.endsWith('"'))) {
      return val.slice(1, -1);
    }
    // Simple array syntax e.g. [scheduled, active]
    if (val.startsWith('[') && val.endsWith(']')) {
      return val
        .slice(1, -1)
        .split(',')
        .map((s) => parseScalarValue(s.trim().replace(/^['"]|['"]$/g, '')));
    }
    return val;
  }

  return parseBlock(0);
}

/**
 * Load OpenAPI spec file.
 */
function loadSpec(specPath) {
  if (!fs.existsSync(specPath)) {
    throw new Error(`OpenAPI spec file not found at ${specPath}`);
  }
  const raw = fs.readFileSync(specPath, 'utf8');
  return parseSimpleYaml(raw);
}

function toPascalCase(value) {
  return value
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join('');
}

function pythonLiteral(value) {
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'boolean') return value ? 'True' : 'False';
  if (value === null) return 'None';
  return String(value);
}

function schemaNameFromRef(ref) {
  const match = ref.match(/^#\/components\/schemas\/(.+)$/);
  if (!match) {
    throw new Error(`Unsupported schema reference: ${ref}`);
  }
  return match[1];
}

function generatePythonModels(spec) {
  const schemas = spec.components?.schemas;
  if (!schemas || typeof schemas !== 'object') {
    throw new Error('openapi.yaml is missing components.schemas');
  }

  const definitions = new Map();

  function collectSchema(name, schema, context = name) {
    if (!schema || typeof schema !== 'object') {
      throw new Error(`Schema ${name} must be an object`);
    }

    if (schema.$ref) {
      definitions.set(name, { kind: 'alias', schema });
      return;
    }

    const enumValues = Array.isArray(schema.enum) ? schema.enum : null;
    if (enumValues) {
      definitions.set(name, { kind: 'enum', schema });
      return;
    }

    const properties = schema.properties && typeof schema.properties === 'object'
      ? schema.properties
      : null;
    const isObject = schema.type === 'object' || properties;

    if (isObject && properties) {
      definitions.set(name, { kind: 'object', schema });
      for (const propertyName of Object.keys(properties).sort()) {
        const propertySchema = properties[propertyName];
        const childName = `${context}${toPascalCase(propertyName)}`;
        if (propertySchema?.type === 'object' && propertySchema.properties) {
          collectSchema(childName, propertySchema, childName);
        } else if (
          propertySchema?.type === 'array'
          && propertySchema.items?.type === 'object'
          && propertySchema.items.properties
        ) {
          collectSchema(`${childName}Item`, propertySchema.items, `${childName}Item`);
        }
      }
      return;
    }

    definitions.set(name, { kind: 'alias', schema });
  }

  for (const name of Object.keys(schemas).sort()) {
    collectSchema(name, schemas[name]);
  }

  function schemaType(schema, context) {
    if (schema?.$ref) {
      return schemaNameFromRef(schema.$ref);
    }

    if (Array.isArray(schema?.enum)) {
      return `Literal[${schema.enum.map(pythonLiteral).join(', ')}]`;
    }

    if (Array.isArray(schema?.oneOf)) {
      return `Union[${schema.oneOf.map((item) => schemaType(item, context)).join(', ')}]`;
    }

    if (Array.isArray(schema?.anyOf)) {
      return `Union[${schema.anyOf.map((item) => schemaType(item, context)).join(', ')}]`;
    }

    if (Array.isArray(schema?.allOf)) {
      return `Union[${schema.allOf.map((item) => schemaType(item, context)).join(', ')}]`;
    }

    let result;
    if (schema?.properties) {
      result = context;
    } else switch (schema?.type) {
      case 'array': {
        const itemContext = `${context}Item`;
        result = `List[${schemaType(schema.items || {}, itemContext)}]`;
        break;
      }
      case 'object': {
        if (schema.properties && Object.keys(schema.properties).length > 0) {
          result = context;
        } else if (schema.additionalProperties && schema.additionalProperties !== true) {
          result = `Dict[str, ${schemaType(schema.additionalProperties, context)}]`;
        } else {
          result = 'Dict[str, Any]';
        }
        break;
      }
      case 'integer':
        result = 'int';
        break;
      case 'number':
        result = 'float';
        break;
      case 'boolean':
        result = 'bool';
        break;
      case 'string':
        result = 'str';
        break;
      default:
        result = 'Any';
    }

    return schema?.nullable ? `Optional[${result}]` : result;
  }

  function renderObject(name, schema) {
    const properties = schema.properties || {};
    const required = new Set(Array.isArray(schema.required) ? schema.required : []);
    const requiredNames = Object.keys(properties).filter((key) => required.has(key)).sort();
    const optionalNames = Object.keys(properties).filter((key) => !required.has(key)).sort();
    const lines = [];

    const renderField = (propertyName) => {
      const propertySchema = properties[propertyName];
      const childContext = `${name}${toPascalCase(propertyName)}`;
      return `    ${propertyName}: ${schemaType(propertySchema, childContext)}`;
    };

    if (requiredNames.length > 0) {
      lines.push(`class _${name}Required(TypedDict):`);
      lines.push(...requiredNames.map(renderField));
      lines.push('');
    }

    if (optionalNames.length > 0) {
      if (requiredNames.length > 0) {
        lines.push(`class ${name}(_${name}Required, total=False):`);
      } else {
        lines.push(`class ${name}(TypedDict, total=False):`);
      }
      lines.push(...optionalNames.map(renderField));
    } else {
      lines.push(`class ${name}(TypedDict):`);
      lines.push(...requiredNames.map(renderField));
    }

    return lines.join('\n');
  }

  const rendered = [];
  for (const name of [...definitions.keys()].sort()) {
    const definition = definitions.get(name);
    if (definition.kind === 'object') {
      rendered.push(renderObject(name, definition.schema));
    } else if (definition.kind === 'enum') {
      const values = definition.schema.enum.map(pythonLiteral).join(', ');
      rendered.push(`${name} = Literal[${values}]`);
    } else {
      const type = schemaType(definition.schema, name);
      rendered.push(`${name} = ${type}`);
    }
  }

  return `"""
Generated typed models from openapi.yaml components.schemas.

TypedDict keeps the wire-format dictionary shape and existing dict access
backward compatible. Required keys are inherited from a private required
TypedDict; optional keys are declared with total=False.
"""

from __future__ import annotations

from typing import Any, Dict, List, Literal, Optional, Union
from typing import TypedDict


${rendered.join('\n\n')}
`;
}

/**
 * Generate Python SDK files.
 */
function generatePythonSdk(spec) {
  const files = {};
  const modelNames = Object.keys(spec.components?.schemas || {}).sort();
  const modelImports = modelNames.map((name) => `    ${name},`).join('\n');
  const modelExports = modelNames.map((name) => `    "${name}",`).join('\n');

  // 1. pyproject.toml
  files['pyproject.toml'] = `[build-system]
requires = ["flit_core >=3.2,<4"]
build-backend = "flit.core.buildapi"

[project]
name = "fluxora-sdk"
version = "${spec.info?.version || '0.1.0'}"
description = "${(spec.info?.description || 'Fluxora Client SDK').split('\n')[0]}"
readme = "README.md"
authors = [
    { name = "Fluxora Team" }
]
license = { file = "LICENSE" }
classifiers = [
    "Development Status :: 4 - Beta",
    "Intended Audience :: Developers",
    "License :: OSI Approved :: MIT License",
    "Programming Language :: Python :: 3",
    "Programming Language :: Python :: 3.8",
    "Programming Language :: Python :: 3.9",
    "Programming Language :: Python :: 3.10",
    "Programming Language :: Python :: 3.11",
    "Programming Language :: Python :: 3.12",
    "Topic :: Software Development :: Libraries :: Python Modules",
]
requires-python = ">=3.8"
dependencies = []

[project.urls]
Homepage = "https://github.com/Fluxora-Org/Fluxora-Backend"
Repository = "https://github.com/Fluxora-Org/Fluxora-Backend"
`;

  // 2. README.md
  files['README.md'] = `# Fluxora Python Client SDK

Typed Python client for the Fluxora HTTP API generated directly from \`openapi.yaml\`.

## Features
- **Zero External Dependencies**: Built strictly using standard Python libraries (\`urllib.request\`, \`json\`, \`typing\`).
- **Generated Wire Models**: Every \`components.schemas\` entry is emitted as a \`TypedDict\` or typed alias, preserving camelCase keys and dict access while providing strict static types.
- **Cursor Pagination**: Native support for server-driven cursor pagination per \`src/validation/paginationSchema.ts\` semantics (\`cursor\`, \`limit\` 1..100, \`status\`, \`sender\`, \`recipient\`, \`include_total\`).
- **Idempotency Header & Collision Handling**: Built-in support for \`Idempotency-Key\` headers and canonical SHA-256 body hashing per \`src/validation/idempotency.ts\`.
- **Stream Status Management**: \`update_stream_status\` transitions streams through the \`active → paused → completed / cancelled\` lifecycle.
- **Privacy Consent API**: \`get_privacy_policy\`, \`get_privacy_retention\`, \`put_privacy_consent\`, and \`get_privacy_consent\` match the TypeScript SDK's privacy surface exactly.
- **Complete Endpoint Coverage**: Supports streams, privacy, webhooks, auth, health monitoring, and internal operational routes.
- **Consistent Return Shapes**: \`get_stream\` and consent calls unwrap envelope data to match the TypeScript SDK, so both SDKs return the same object shapes.
- **Resumable SSE subscriptions**: Reconnects with \`Last-Event-ID\`, bounded backoff, and typed stale-cursor errors.
- **Complete Endpoint Coverage**: Supports streams, webhooks, auth, health monitoring, and internal operational routes.
- **NatSpec / Docstrings**: Full type annotations and Sphinx/Google style docstrings on all methods and models.

## Migration from v0.1.x

### \`get_stream\` return shape changed

v0.1.x returned the full response envelope:
\`\`\`python
# v0.1.x
result = client.get_stream("stream-abc-0")
stream = result["data"]["stream"]  # manual unwrap needed
\`\`\`

v0.2.0 unwraps the envelope automatically to match the TypeScript SDK:
\`\`\`python
# v0.2.0
stream = client.get_stream("stream-abc-0")  # returns stream object directly
print(stream["id"], stream["status"])
\`\`\`

## Installation

\`\`\`bash
pip install fluxora-sdk
\`\`\`

## Quickstart

\`\`\`python
from fluxora import FluxoraClient, StreamPaginator, generate_idempotency_key

# Initialize client
client = FluxoraClient(base_url="http://localhost:3000")

# 1. Check system health
health = client.get_health()
print(f"Service status: {health.get('status')}")

# 2. Create an auth session by signing a server-issued challenge
session = client.create_session(
    address="GBBD47UZQ5CYVVEUVRYNQZX3G5KRZTAYF5XSVS2UKMCCWW5LJJLXNVQX",
    signer=lambda challenge: sign_with_stellar_keypair(challenge),
)
client.set_bearer_token(session.get("data", session).get("token"))

# 3. Create a stream with idempotency key
idempotency_key = generate_idempotency_key()
stream = client.create_stream(
    idempotency_key=idempotency_key,
    stream_data={
        "sender": "GBBD47UZQ5CYVVEUVRYNQZX3G5KRZTAYF5XSVS2UKMCCWW5LJJLXNVQX",
        "recipient": "GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN",
        "depositAmount": "100.5000000",
        "ratePerSecond": "0.0000116",
        "startTime": 1700000000
    }
)
print(f"Created stream ID: {stream.get('id')}")

# 4. Update stream status
updated = client.update_stream_status(stream["id"], "paused")
print(f"Stream status: {updated['status']}")

# 5. List streams using StreamPaginator for cursor pagination
paginator: StreamPaginator = client.list_streams(limit=20, status="active")
for page in paginator:
    for stream in page:
        print(f"Stream: {stream.get('id')} - {stream.get('status')}")

# Alternatively, auto-paginate through individual items
for stream in client.list_streams(limit=10).auto_paginate():
    print(f"Stream item: {stream.get('id')}")
\`\`\`

## Privacy Consent API

\`\`\`python
# Fetch the PII policy document
policy = client.get_privacy_policy()
print(policy["piiPolicy"]["summary"])

# Fetch the data retention schedule
retention = client.get_privacy_retention()
print(retention["retentionSchedule"])

# Record or update a user's consent preferences
consent = client.put_privacy_consent(
    address="GBBD47UZQ5CYVVEUVRYNQZX3G5KRZTAYF5XSVS2UKMCCWW5LJJLXNVQX",
    analytics_optout=True,
    marketing_optout=False,
    biometric_processing_consent=True,
)
print(consent["analytics_optout"])

# Retrieve a user's stored consent record
consent = client.get_privacy_consent(
    "GBBD47UZQ5CYVVEUVRYNQZX3G5KRZTAYF5XSVS2UKMCCWW5LJJLXNVQX"
)
print(consent["updated_at"])
\`\`\`
## Server-Sent Events

\`client.subscribe_stream_events(stream_id, last_event_id=None)\` yields parsed \`stream_update\` envelopes and reconnects using the latest \`Last-Event-ID\`. It sends the configured API-key/Bearer headers, observes the server retry directive and HTTP \`Retry-After\`, and applies bounded jitter/backoff. Close the returned generator to stop and release the active response. A stale replay cursor raises \`StaleCursorError\` (\`STALE_CURSOR\`); resync from a trusted checkpoint before subscribing again. The request accepts both \`text/event-stream\` and \`application/json\` to satisfy API content negotiation.

## Handling Idempotency Conflicts

When a POST request is replayed with an existing \`Idempotency-Key\` but a different payload, the API raises an \`IdempotencyConflictError\` (HTTP 409):

\`\`\`python
from fluxora.exceptions import IdempotencyConflictError

try:
    client.create_stream(
        idempotency_key="reused-key",
        stream_data={"sender": "G...", "recipient": "G...", "amount": "50"}
    )
except IdempotencyConflictError as err:
    print(f"Conflict detected! Stored hash: {err.stored_hash}, Incoming hash: {err.incoming_hash}")
\`\`\`

## Model Design and Type Checking

The generated models are \`TypedDict\` definitions rather than dataclasses. This
keeps the wire-format dictionary shape, preserves existing \`dict\` access, and
avoids a runtime conversion layer. Keys are emitted with their exact OpenAPI
camelCase names. Required keys are inherited from private required TypedDicts;
optional keys use \`total=False\`.

Run the SDK through mypy in strict mode:

\`\`\`bash
cd sdk/python
python3 -m mypy --strict fluxora
\`\`\`

## Retries

Retries are **opt-in** and default to a single attempt (\`max_attempts=1\`) for backward compatibility:

\`\`\`python
from fluxora import FluxoraClient, RetryConfig

client = FluxoraClient(
    base_url="http://localhost:3000",
    retry=RetryConfig(
        max_attempts=3,
        base_delay_ms=250,
        max_delay_ms=10000,
        retry_on=(429, 503),
    ),
)
\`\`\`

- **Safe & idempotent only**: \`GET\`/\`HEAD\` and \`POST\` requests carrying an \`Idempotency-Key\` (such as \`create_stream\`) are eligible for retry. \`PATCH\` and \`DELETE\` are never retried unless opted in per call (\`retry=True\`).
- **\`Retry-After\`**: Delta-seconds and HTTP-date headers are honoured and capped by \`max_delay_ms\`; otherwise full-jitter exponential backoff is used.
- **In-flight 409**: \`409 CONFLICT\` with the server's in-flight hint is retried for idempotent \`POST\`s; \`409 IDEMPOTENCY_CONFLICT\` is never retried.
- **Network errors**: Transient \`URLError\` failures are retried for \`GET\`/\`HEAD\` requests.

## License
MIT
`;

  // 3. fluxora/__init__.py
  files['fluxora/__init__.py'] = `"""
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
${modelImports}
)

__version__ = "${spec.info?.version || '0.1.0'}"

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
${modelExports}
]
`;

  // 4. fluxora/exceptions.py
  files['fluxora/exceptions.py'] = `"""
Typed exception definitions for the Fluxora SDK.
"""

from typing import Optional, Any


class FluxoraError(Exception):
    """Base exception class for all errors raised by the Fluxora SDK."""
    pass


class ApiError(FluxoraError):
    """
    Raised when the API returns a non-2xx status code.

    :param status_code: HTTP status code returned by the server.
    :param code: Error code string (e.g. 'VALIDATION_ERROR', 'NOT_FOUND').
    :param message: Human-readable error description.
    :param details: Additional error payload details dictionary.
    :param request_id: Unique correlation/request ID attached to the response.
    """
    def __init__(
        self,
        status_code: int,
        code: str,
        message: str,
        details: Optional[Any] = None,
        request_id: Optional[str] = None,
    ):
        super().__init__(f"[{status_code}] {code}: {message}")
        self.status_code = status_code
        self.code = code
        self.message = message
        self.details = details
        self.request_id = request_id


class IdempotencyConflictError(ApiError):
    """
    Raised when an HTTP 409 Conflict occurs due to reusing an Idempotency-Key
    with a modified payload (per src/validation/idempotency.ts semantics).

    :param stored_hash: SHA-256 digest of the original request body stored in cache.
    :param incoming_hash: SHA-256 digest of the new request body.
    """
    def __init__(
        self,
        status_code: int,
        code: str,
        message: str,
        stored_hash: Optional[str] = None,
        incoming_hash: Optional[str] = None,
        details: Optional[Any] = None,
        request_id: Optional[str] = None,
    ):
        super().__init__(status_code, code, message, details=details, request_id=request_id)
        self.stored_hash = stored_hash
        self.incoming_hash = incoming_hash


class ValidationError(FluxoraError):
    """Raised when client-side input validation fails prior to HTTP dispatch."""
    pass


class StaleCursorError(FluxoraError):
    """Raised when an SSE replay cursor is stale and the caller must resync."""
    code = "STALE_CURSOR"

    def __init__(self, message: str, cursor: Optional[str] = None):
        super().__init__(message)
        self.message = message
        self.cursor = cursor
`;

  // 5. fluxora/idempotency.py
  files['fluxora/idempotency.py'] = `"""
Idempotency Utilities
~~~~~~~~~~~~~~~~~~~~~

Header and payload hashing utilities matching src/validation/idempotency.ts
and src/middleware/idempotency.ts semantics.
"""

import uuid
import json
import hashlib
from typing import Any


def generate_idempotency_key() -> str:
    """
    Generate an opaque UUID v4 idempotency key string suitable for HTTP headers.

    :return: 36-character UUID string matching [A-Za-z0-9:_-] charset.
    """
    return str(uuid.uuid4())


def canonicalize_body(body: Any) -> str:
    """
    Canonicalize a JSON payload recursively by sorting object keys and removing whitespace.
    Mirrors JavaScript canonicalizeBody() in src/middleware/idempotency.ts.

    :param body: JSON-serializable structure (dict, list, int, float, str, bool, None).
    :return: Deterministic canonical string representation.
    """
    if body is None or not isinstance(body, (dict, list)):
        if body is None:
            return "null"
        return json.dumps(body, separators=(',', ':'))

    if isinstance(body, list):
        items = [canonicalize_body(item) for item in body]
        return f"[{','.join(items)}]"

    sorted_keys = sorted(body.keys())
    parts = [f'"{k}":{canonicalize_body(body[k])}' for k in sorted_keys]
    return f"{{{','.join(parts)}}}"


def hash_body(body: Any) -> str:
    """
    Calculate the SHA-256 fingerprint digest of a canonicalized request body.
    Mirrors hashBody() in src/middleware/idempotency.ts.

    :param body: Request body structure.
    :return: 64-character lowercase hex digest string.
    """
    canonical = canonicalize_body(body)
    return hashlib.sha256(canonical.encode('utf-8')).hexdigest()
`;

  // 6. fluxora/pagination.py
  files['fluxora/pagination.py'] = `"""
Cursor Pagination Helpers
~~~~~~~~~~~~~~~~~~~~~~~~~

Iterator implementing cursor-based pagination semantics per src/validation/paginationSchema.ts.
"""

from typing import TypeVar, Generic, List, Optional, Callable, Iterator, Any, Mapping, cast

T = TypeVar("T")

DEFAULT_MAX_PAGES = 10000


class StreamPaginator(Generic[T]):
    """
    Cursor-based pagination helper for listing streams.

    Automatically handles fetching pages, managing opaque cursor tokens (\`next_cursor\`),
    and enforcing limit constraints (1..100, default 20) per src/validation/paginationSchema.ts.

    The server returns a page shaped as::

        {"streams": [...], "has_more": bool, "next_cursor": str | None, "total?": int}

    nested under \`\`res["data"]\`\`. \`\`meta.next_cursor\`\` is still honoured as a
    backward-compatible fallback.

    :param fetch_page: Function executing HTTP page request with query parameters.
    :param limit: Results per page (1..100, default 20).
    :param status: Optional stream status filter ('scheduled', 'active', 'paused', 'completed', 'cancelled').
    :param sender: Optional Stellar sender address filter.
    :param recipient: Optional Stellar recipient address filter.
    :param include_total: Whether to compute point-in-time total match count.
    :param max_pages: Safety cap on the number of pages fetched (default 10000).
    """

    def __init__(
        self,
        fetch_page: Callable[..., Mapping[str, Any]],
        limit: int = 20,
        status: Optional[str] = None,
        sender: Optional[str] = None,
        recipient: Optional[str] = None,
        include_total: bool = False,
        max_pages: int = DEFAULT_MAX_PAGES,
        maxPages: Optional[int] = None,
        **kwargs: Any,
    ):
        # Backward/TS-style compatibility: allow a params dict to be passed
        # positionally or via \`\`params=\`\`.
        params = None
        if isinstance(limit, dict):
            params = limit
            limit = 20
        if isinstance(kwargs.get("params"), dict):
            params = kwargs.pop("params")
        if params is not None:
            limit = params.get("limit", limit)
            status = params.get("status", status)
            sender = params.get("sender", sender)
            recipient = params.get("recipient", recipient)
            include_total = params.get("include_total", params.get("includeTotal", include_total))
            max_pages = params.get("max_pages", params.get("maxPages", max_pages))

        if maxPages is not None:
            max_pages = maxPages
        if "maxPages" in kwargs and kwargs.get("maxPages") is not None:
            max_pages = kwargs.pop("maxPages")

        if limit < 1 or limit > 100:
            raise ValueError("limit must be an integer between 1 and 100 per paginationSchema")
        self.fetch_page = fetch_page
        self.limit = limit
        self.status = status
        self.sender = sender
        self.recipient = recipient
        self.include_total = include_total
        self.max_pages = max_pages
        self._max_pages = max_pages
        self._next_cursor: Optional[str] = None
        self._has_more: bool = True
        self._page_count: int = 0
        self.total: Optional[int] = None
        self._total: Optional[int] = None

    def __iter__(self) -> Iterator[List[T]]:
        """Iterate page-by-page, yielding lists of items."""
        return self

    def __next__(self) -> List[T]:
        if not self._has_more:
            raise StopIteration
        if self._page_count >= self._max_pages:
            self._has_more = False
            raise StopIteration

        res = self.fetch_page(
            cursor=self._next_cursor,
            limit=self.limit,
            status=self.status,
            sender=self.sender,
            recipient=self.recipient,
            include_total=self.include_total,
        )

        page_data = res.get("data", [])
        data = page_data
        if isinstance(page_data, dict) and "streams" in page_data:
            data = page_data["streams"]
        meta = res.get("meta", {})

        next_cursor = None
        if isinstance(page_data, dict):
            next_cursor = page_data.get("next_cursor")
        elif isinstance(meta, dict):
            next_cursor = meta.get("next_cursor")
        # Read the page from \`\`res["data"]\`\` (server envelope) with backward
        # compatibility for callers that pass the page directly.
        if isinstance(res, dict) and "data" in res:
            page = res["data"]
        else:
            page = res.get("data", {}) if isinstance(res, dict) else getattr(res, "data", {})

        if isinstance(page, dict):
            if "streams" in page:
                streams = page["streams"]
            else:
                streams = page.get("streams", [])
            has_more = page.get("has_more", False)
            next_cursor = page.get("next_cursor")
        elif isinstance(page, list):
            streams = page
            has_more = False
            next_cursor = None
        else:
            streams = getattr(page, "streams", []) if hasattr(page, "streams") else []
            has_more = getattr(page, "has_more", False) if hasattr(page, "has_more") else False
            next_cursor = getattr(page, "next_cursor", None) if hasattr(page, "next_cursor") else None

        # Backward compatibility: fall back to meta.next_cursor.
        if next_cursor is None:
            meta = None
            if isinstance(res, dict):
                meta = res.get("meta", {})
            else:
                meta = getattr(res, "meta", None)
            if isinstance(meta, dict):
                next_cursor = meta.get("next_cursor")
            elif hasattr(meta, "next_cursor"):
                next_cursor = getattr(meta, "next_cursor")

        # Expose total when include_total=True (or whenever the server sends it).
        if isinstance(page, dict) and "total" in page:
            self.total = page.get("total")
            self._total = self.total
        elif hasattr(page, "total"):
            self.total = getattr(page, "total")
            self._total = self.total

        self._page_count += 1
        if next_cursor and has_more:
            self._next_cursor = next_cursor
        else:
            self._has_more = False

        return cast(List[T], data)
        return streams

    def auto_paginate(self) -> Iterator[T]:
        """
        Flatten page iterations into a continuous generator of individual items.

        :return: Generator yielding single items sequentially across all pages.
        """
        for page in self:
            for item in page:
                yield item

    # Convenience aliases mirroring the TypeScript paginator.
    @property
    def has_more_pages(self) -> bool:
        return self._has_more

    @property
    def pages_fetched(self) -> int:
        return self._page_count

    @property
    def current_cursor(self) -> Optional[str]:
        return self._next_cursor
`;

  // 7. fluxora/models.py
  files['fluxora/models.py'] = generatePythonModels(spec);

  // 8. fluxora/client.py
  files['fluxora/sse.py'] = fs.readFileSync(path.join(ROOT_DIR, 'scripts/sdk-templates/sse.py'), 'utf8');
  files['fluxora/client.py'] = `"""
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
            "User-Agent": "FluxoraPythonSDK/${spec.info?.version || '0.1.0'}",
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
        A stale replay cursor raises :class:\`StaleCursorError\` so callers can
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
            \`\`{ success, data: { stream }, meta }\`\` envelope. v0.2.0 onwards returns
            \`\`data["stream"]\`\` directly, matching the TypeScript SDK behaviour.

        :param stream_id: The stream identifier.
        :raises ValidationError: When \`\`stream_id\`\` is empty.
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
        :param new_status: Target status. Must be one of \`\`active\`\`, \`\`paused\`\`,
            \`\`completed\`\`, or \`\`cancelled\`\`.
        :raises ValidationError: When \`\`stream_id\`\` is empty or \`\`new_status\`\` is not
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

        :return: Policy document dict with \`\`piiPolicy\`\`, \`\`service\`\`, \`\`version\`\`,
            and \`\`_links\`\` keys.
        """
        return self._request("GET", "/api/privacy/policy")

    def get_privacy_retention(self) -> Dict[str, Any]:
        """
        GET /api/privacy/retention - Retrieve the data retention schedule.

        Returns the complete data-retention schedule for every class of persisted data.
        The response is returned as-is (no envelope unwrapping) matching the TypeScript
        SDK behaviour.

        :return: Dict with \`\`retentionSchedule\`\`, \`\`legalHold\`\`, and \`\`_links\`\` keys.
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

        Returns the \`\`consent\`\` object directly (unwrapped from \`\`data.consent\`\`),
        matching the shape returned by the TypeScript SDK's \`\`putPrivacyConsent\`\`.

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

        Returns the \`\`consent\`\` object directly (unwrapped from \`\`data.consent\`\`),
        matching the shape returned by the TypeScript SDK's \`\`getPrivacyConsent\`\`.

        :param address: Stellar public key of the user whose consent record to retrieve.
        :raises ValidationError: When \`\`address\`\` is empty.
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
`;

  // 9. LICENSE  (referenced by the `license = { file = "LICENSE" }` metadata
  //    in pyproject.toml; without it flit cannot build the sdist/wheel)
  files['LICENSE'] = `MIT License

Copyright (c) Fluxora contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
`;

  // 10. fluxora/py.typed  (PEP 561 marker — zero-byte file)
  files['fluxora/py.typed'] = '';

  return files;
}

/**
 * Main execution function.
 */
function main() {
  console.log(`[SDK Generator] Loading OpenAPI spec from ${SPEC_PATH}...`);
  const spec = loadSpec(SPEC_PATH);
  console.log(`[SDK Generator] Generating Python SDK for ${spec.info?.title || 'Fluxora API'} v${spec.info?.version || '0.1.0'}...`);

  const generatedFiles = generatePythonSdk(spec);

  if (isCheckMode) {
    console.log(`[SDK Generator] Running in DRIFT CHECK mode (--check)...`);
    let hasDrift = false;

    for (const [relativePath, expectedContent] of Object.entries(generatedFiles)) {
      const fullPath = path.resolve(OUT_DIR, relativePath);
      if (!fs.existsSync(fullPath)) {
        console.error(`[DRIFT DETECTED] Missing file: ${relativePath}`);
        hasDrift = true;
        continue;
      }
      const existingContent = fs.readFileSync(fullPath, 'utf8');
      if (existingContent.replace(/\r\n/g, '\n') !== expectedContent.replace(/\r\n/g, '\n')) {
        console.error(`[DRIFT DETECTED] Content mismatch in file: ${relativePath}`);
        hasDrift = true;
      }
    }

    if (hasDrift) {
      console.error(`\n[DRIFT CHECK FAILED] Generated Python SDK code has drifted from ${specPathArg}. Re-run generator to update.`);
      process.exit(1);
    } else {
      console.log(`\n[DRIFT CHECK PASSED] Python SDK code is completely up-to-date with ${specPathArg}.`);
      process.exit(0);
    }
  } else {
    console.log(`[SDK Generator] Writing files to ${OUT_DIR}...`);
    for (const [relativePath, content] of Object.entries(generatedFiles)) {
      const fullPath = path.resolve(OUT_DIR, relativePath);
      fs.mkdirSync(path.dirname(fullPath), { recursive: true });
      fs.writeFileSync(fullPath, content, 'utf8');
      console.log(`  + Wrote ${relativePath}`);
    }
    console.log(`\n[SDK Generator] Successfully generated Python SDK in ${OUT_DIR}`);
  }
}

main();
