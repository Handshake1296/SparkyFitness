import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { SpanStatusCode } from '@opentelemetry/api';
import { InMemoryLogRecordExporter } from '@opentelemetry/sdk-logs';
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace';
import { resolveTelemetrySignals } from '../config/telemetrySdk.js';

describe('resolveTelemetrySignals', () => {
  it('exports nothing until an OTLP endpoint is set', () => {
    expect(resolveTelemetrySignals({})).toEqual({ traces: false, logs: false });
    // Compose passes unset variables through as empty strings.
    expect(
      resolveTelemetrySignals({ OTEL_EXPORTER_OTLP_ENDPOINT: '  ' })
    ).toEqual({ traces: false, logs: false });
  });

  it('turns both signals on for the shared endpoint and honours the off switches', () => {
    const endpoint = { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://collector:4318' };
    expect(resolveTelemetrySignals(endpoint)).toEqual({
      traces: true,
      logs: true,
    });
    expect(
      resolveTelemetrySignals({ ...endpoint, OTEL_LOGS_EXPORTER: 'none' })
    ).toEqual({ traces: true, logs: false });
    expect(
      resolveTelemetrySignals({ ...endpoint, OTEL_SDK_DISABLED: 'true' })
    ).toEqual({ traces: false, logs: false });
    expect(
      resolveTelemetrySignals({
        OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: 'http://tempo:4318/v1/traces',
      })
    ).toEqual({ traces: true, logs: false });
  });
});

describe('telemetry export', () => {
  const spanExporter = new InMemorySpanExporter();
  const logExporter = new InMemoryLogRecordExporter();
  let log: typeof import('../config/logging.js').log;
  let annotateSpan: typeof import('../config/telemetry.js').annotateSpan;
  let withSpan: typeof import('../config/telemetry.js').withSpan;
  let shutdownTelemetry: typeof import('../config/telemetrySdk.js').shutdownTelemetry;

  beforeAll(async () => {
    // The Docker default: the console stays quiet, the export does not.
    // The log level is read when the module loads, so load a fresh set.
    vi.stubEnv('SPARKY_FITNESS_LOG_LEVEL', 'ERROR');
    vi.resetModules();
    ({ log } = await import('../config/logging.js'));
    ({ annotateSpan, withSpan } = await import('../config/telemetry.js'));
    const sdk = await import('../config/telemetrySdk.js');
    shutdownTelemetry = sdk.shutdownTelemetry;
    sdk.startTelemetry({ spanExporter, logExporter });
  });

  afterEach(() => {
    spanExporter.reset();
    logExporter.reset();
  });

  afterAll(async () => {
    await shutdownTelemetry();
    vi.unstubAllEnvs();
  });

  it('nests spans and stamps a log line with the span it was written in', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});

    await withSpan('outer', { step: 'outer' }, async () => {
      await withSpan('inner', {}, async () => {
        annotateSpan({ outcome: 'used' });
        log('info', 'route chosen', { grams: 312 });
      });
    });

    const [inner, outer] = spanExporter.getFinishedSpans();
    expect(inner?.name).toBe('inner');
    expect(inner?.attributes.outcome).toBe('used');
    expect(inner?.parentSpanContext?.spanId).toBe(outer?.spanContext().spanId);

    const [record] = logExporter.getFinishedLogRecords();
    expect(record?.body).toBe('route chosen { grams: 312 }');
    expect(record?.severityText).toBe('INFO');
    expect(record?.spanContext?.traceId).toBe(inner?.spanContext().traceId);
    expect(record?.spanContext?.spanId).toBe(inner?.spanContext().spanId);
    // Exported, but not printed at the ERROR console level.
    expect(info).not.toHaveBeenCalled();
    info.mockRestore();
  });

  it('keeps debug lines out of the export unless the console level is DEBUG', () => {
    log('debug', 'full payload');

    expect(logExporter.getFinishedLogRecords()).toHaveLength(0);
  });

  it('marks a span whose work threw as failed and rethrows', async () => {
    await expect(
      withSpan('failing', {}, async () => {
        throw new Error('scale offline');
      })
    ).rejects.toThrow('scale offline');

    const [span] = spanExporter.getFinishedSpans();
    expect(span?.status).toEqual({
      code: SpanStatusCode.ERROR,
      message: 'scale offline',
    });
    expect(span?.events[0]?.name).toBe('exception');
  });
});
