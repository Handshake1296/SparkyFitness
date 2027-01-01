import { formatWithOptions } from 'node:util';
import {
  SpanStatusCode,
  trace,
  type Attributes,
  type Span,
} from '@opentelemetry/api';
import { logs, SeverityNumber } from '@opentelemetry/api-logs';

/**
 * Tracing and log helpers on top of the OpenTelemetry API only. Without the
 * SDK (config/telemetrySdk.ts, started when an OTLP endpoint is configured)
 * every call here is a no-op, so callers never check whether export is on.
 */

const INSTRUMENTATION_NAME = 'sparkyfitness-server';
const MAX_LOG_BODY_CHARS = 8_000;

const SEVERITY: Record<string, SeverityNumber> = {
  DEBUG: SeverityNumber.DEBUG,
  INFO: SeverityNumber.INFO,
  WARN: SeverityNumber.WARN,
  ERROR: SeverityNumber.ERROR,
};

let logExportEnabled = false;

/** Set by the SDK once a log exporter is registered. */
export function setLogExportEnabled(enabled: boolean): void {
  logExportEnabled = enabled;
}

export function isLogExportEnabled(): boolean {
  return logExportEnabled;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Runs `fn` inside a span that is the active one for everything it awaits.
 * A thrown error is recorded on the span and rethrown.
 */
export async function withSpan<T>(
  name: string,
  attributes: Attributes,
  fn: (span: Span) => Promise<T>
): Promise<T> {
  return trace
    .getTracer(INSTRUMENTATION_NAME)
    .startActiveSpan(name, { attributes }, async (span) => {
      try {
        return await fn(span);
      } catch (error) {
        span.recordException(
          error instanceof Error ? error : errorMessage(error)
        );
        span.setStatus({
          code: SpanStatusCode.ERROR,
          message: errorMessage(error),
        });
        throw error;
      } finally {
        span.end();
      }
    });
}

/** Adds attributes to the span that is active right now, if there is one. */
export function annotateSpan(attributes: Attributes): void {
  trace.getActiveSpan()?.setAttributes(attributes);
}

/** Adds a timestamped event to the span that is active right now. */
export function addSpanEvent(name: string, attributes?: Attributes): void {
  trace.getActiveSpan()?.addEvent(name, attributes);
}

/** Marks the active span as failed without an exception having been thrown. */
export function failSpan(message: string): void {
  trace.getActiveSpan()?.setStatus({ code: SpanStatusCode.ERROR, message });
}

/**
 * Sends one server log line as an OpenTelemetry log record. The SDK stamps it
 * with the active trace and span, which is what links a line to its trace.
 */
export function emitLogRecord(
  level: string,
  message: unknown,
  args: unknown[]
): void {
  if (!logExportEnabled) return;
  const severityText = level.toUpperCase();
  const severityNumber = SEVERITY[severityText];
  if (severityNumber === undefined) return;
  try {
    const formatted = formatWithOptions(
      { depth: 4, breakLength: Infinity, compact: true },
      message,
      ...args
    );
    const failure = args.find((arg): arg is Error => arg instanceof Error);
    logs.getLogger(INSTRUMENTATION_NAME).emit({
      severityNumber,
      severityText,
      body:
        formatted.length > MAX_LOG_BODY_CHARS
          ? `${formatted.slice(0, MAX_LOG_BODY_CHARS)}…`
          : formatted,
      attributes: failure
        ? {
            'exception.type': failure.name,
            'exception.message': failure.message,
            ...(failure.stack ? { 'exception.stacktrace': failure.stack } : {}),
          }
        : undefined,
    });
  } catch {
    // Telemetry must never break the code path that logged.
  }
}
