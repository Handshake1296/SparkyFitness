import { context, trace } from '@opentelemetry/api';
import { logs } from '@opentelemetry/api-logs';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { OTLPLogExporter } from '@opentelemetry/exporter-logs-otlp-proto';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-proto';
import {
  defaultResource,
  detectResources,
  envDetector,
  resourceFromAttributes,
} from '@opentelemetry/resources';
import {
  BatchLogRecordProcessor,
  LoggerProvider,
  SimpleLogRecordProcessor,
  type LogRecordExporter,
} from '@opentelemetry/sdk-logs';
import {
  BatchSpanProcessor,
  SimpleSpanProcessor,
  TracerProvider,
  type SpanExporter,
} from '@opentelemetry/sdk-trace';
import { setLogExportEnabled } from './telemetry.js';

const DEFAULT_SERVICE_NAME = 'sparkyfitness-server';

export interface TelemetrySignals {
  traces: boolean;
  logs: boolean;
}

interface TelemetryOptions {
  /** Tests pass in-memory exporters; these export on every record. */
  spanExporter?: SpanExporter;
  logExporter?: LogRecordExporter;
}

let tracerProvider: TracerProvider | null = null;
let loggerProvider: LoggerProvider | null = null;
let contextManager: AsyncLocalStorageContextManager | null = null;

function isSet(value: string | undefined): boolean {
  return Boolean(value?.trim());
}

/**
 * Which signals the standard OpenTelemetry variables ask for. Nothing is
 * exported unless an OTLP endpoint is set: telemetry names foods and weights,
 * so it is an explicit opt-in.
 */
export function resolveTelemetrySignals(
  env: NodeJS.ProcessEnv = process.env
): TelemetrySignals {
  if (env.OTEL_SDK_DISABLED?.trim().toLowerCase() === 'true') {
    return { traces: false, logs: false };
  }
  const shared = isSet(env.OTEL_EXPORTER_OTLP_ENDPOINT);
  const wanted = (exporter: string | undefined) =>
    exporter?.trim().toLowerCase() !== 'none';
  return {
    traces:
      wanted(env.OTEL_TRACES_EXPORTER) &&
      (shared || isSet(env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT)),
    logs:
      wanted(env.OTEL_LOGS_EXPORTER) &&
      (shared || isSet(env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT)),
  };
}

/**
 * Starts trace and log export over OTLP (http/protobuf). The exporters read
 * OTEL_EXPORTER_OTLP_* themselves (endpoint, headers, timeout, compression).
 * Returns the signals that were switched on.
 */
export function startTelemetry(
  options: TelemetryOptions = {}
): TelemetrySignals {
  if (tracerProvider || loggerProvider) {
    return {
      traces: Boolean(tracerProvider),
      logs: Boolean(loggerProvider),
    };
  }
  const configured = resolveTelemetrySignals();
  const signals: TelemetrySignals = {
    traces: configured.traces || Boolean(options.spanExporter),
    logs: configured.logs || Boolean(options.logExporter),
  };
  if (!signals.traces && !signals.logs) return signals;

  // OTEL_SERVICE_NAME and OTEL_RESOURCE_ATTRIBUTES win over the default name.
  const resource = defaultResource()
    .merge(resourceFromAttributes({ 'service.name': DEFAULT_SERVICE_NAME }))
    .merge(detectResources({ detectors: [envDetector] }));

  // Spans nest and log records find their trace only through this.
  contextManager = new AsyncLocalStorageContextManager().enable();
  context.setGlobalContextManager(contextManager);

  if (signals.traces) {
    tracerProvider = new TracerProvider({
      resource,
      spanProcessors: [
        options.spanExporter
          ? new SimpleSpanProcessor({ exporter: options.spanExporter })
          : new BatchSpanProcessor({ exporter: new OTLPTraceExporter() }),
      ],
    });
    trace.setGlobalTracerProvider(tracerProvider);
  }
  if (signals.logs) {
    loggerProvider = new LoggerProvider({
      resource,
      processors: [
        options.logExporter
          ? new SimpleLogRecordProcessor({ exporter: options.logExporter })
          : new BatchLogRecordProcessor({ exporter: new OTLPLogExporter() }),
      ],
    });
    logs.setGlobalLoggerProvider(loggerProvider);
    setLogExportEnabled(true);
  }
  return signals;
}

/**
 * Sends what is still buffered and stops exporting. Never throws, and gives
 * up after `timeoutMs` so an unreachable collector cannot hold a shutdown.
 */
export async function shutdownTelemetry(timeoutMs = 3_000): Promise<void> {
  if (!tracerProvider && !loggerProvider) return;
  setLogExportEnabled(false);
  const providers = [tracerProvider, loggerProvider];
  tracerProvider = null;
  loggerProvider = null;
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    Promise.allSettled(providers.map((provider) => provider?.shutdown())),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
      timer.unref();
    }),
  ]);
  clearTimeout(timer);
  trace.disable();
  logs.disable();
  if (contextManager) {
    contextManager.disable();
    context.disable();
    contextManager = null;
  }
}
