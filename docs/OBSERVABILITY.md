# Observability and client failures

The backend writes one JSON object per log line through Pino. HTTP logs include
`reqId`, method, sanitized path, status, response time, service, and environment.
Send a valid `X-Request-ID` to continue an upstream correlation ID; otherwise the
backend creates a UUID and returns it in `X-Request-ID`. The browser may read this
header through CORS.

Request bodies, query strings, IP addresses, cookies, authorization headers,
captcha responses, and response headers are not logged. Pino redaction adds a
second defense for common credential, token, email, and password fields. Reset
and email-verification tokens in URL paths are replaced before logging. Keep new
logs structured and do not place personal or secret values inside message text.

Configure the minimum level with `LOG_LEVEL` (`info` by default). Liveness traffic
is excluded from access logs and traces. Client errors have a stable JSON shape:

```json
{
    "statusCode": 400,
    "code": "VALIDATION_ERROR",
    "message": "Validation failed",
    "requestId": "b7bf2bc4-...",
    "details": ["email must be valid"]
}
```

Expected 4xx failures are recorded by the access log. Unexpected 5xx failures
also include the exception type and stack frames, with raw provider messages and
nested causes omitted. Profile-image cleanup failures emit a warning while the
successful profile update remains successful.
BullMQ jobs carry the request and W3C trace context in BullMQ's telemetry metadata,
without changing the product payload. Worker failures include queue, job, and
originating request identifiers.

## Optional OpenTelemetry

Tracing is disabled unless explicitly enabled:

```dotenv
OTEL_ENABLED=true
OTEL_SERVICE_NAME=my-product-backend
OTEL_EXPORTER_OTLP_ENDPOINT=http://otel-collector:4318
```

The Node SDK exports OTLP/HTTP traces and honors standard OpenTelemetry variables,
including `OTEL_EXPORTER_OTLP_HEADERS` and the trace-specific endpoint/headers.
Prefer an OpenTelemetry Collector between the application and a vendor backend.
Database, Redis, inbound/outbound HTTP, Nest/Express, and queue processing spans
share trace context. JSON logs include `traceId` and `spanId` while a span is active.

The ESM entry point initializes the SDK and loader hook before importing the
application. Exports allow only method/status/system/operation/request-ID
attributes. Span names use the instrumentation scope; raw URL paths/queries, SQL,
exception events, and arbitrary attributes are excluded. Automatic resource
detection is disabled to avoid exporting process arguments or machine metadata.
Metrics and OpenTelemetry log export are disabled; application logs remain on stdout.

Do not enable the exporter until its endpoint is reachable from the backend
network. Export failure never changes an API response, but it produces diagnostic
output and loses traces. `pnpm test:unit` checks automatic HTTP and manual span
export against a disposable local receiver, including sensitive-data exclusion.
The integration runner deliberately ignores your exporter settings. For a real
collector, enable it on a development deployment, call `/api/config`, and search
the returned request ID in both application logs and the trace backend.

## Node telemetry

Run `./connect.sh` from the repository root and enter the client’s pairing code in the NodeStats dashboard. The Rust client sends readings directly to your NodeStats backend. The [client guide](../client/README.md) covers supported sensors, permissions and workload monitoring.

## Frontend error contract

Web and Electron requests use the same client. It applies a 15-second
deadline, safely handles empty/non-JSON responses, validates success payloads with
Zod, and classifies cancellation, offline/network failures, timeout, validation,
session expiry, forbidden access, rate limiting, server failure, and invalid
responses. Retryable failures are marked on `ApiError`; mutations are never
retried automatically. Native 401 responses clear the secure session and notify
the session store.

User-visible server errors include the request reference when available. Support
can search that value in JSON logs without asking for credentials or personal data.
