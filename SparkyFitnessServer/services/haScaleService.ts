import { LIVE_SCALE_JITTER_GRAMS } from '@workspace/shared';
import { log } from '../config/logging.js';
import { shutdownSignal } from '../utils/shutdownHooks.js';

const MAX_EVENTS_PER_SECOND = 5;
const IDLE_CLOSE_MS = 10_000;
const STATE_TIMEOUT_MS = 5_000;

export interface ScaleReading {
  grams: number | null;
  volumeMl: number | null;
  unit: string | null;
  stable: boolean | null;
  connected: boolean;
  /** When the weight last really changed; a flicker of a gram or two is not a change. */
  updatedAt: string;
}

type HomeAssistantState = {
  state?: unknown;
  attributes?: Record<string, unknown>;
  s?: unknown;
  a?: Record<string, unknown>;
  /** last_changed, in seconds since the epoch. */
  lc?: unknown;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * When the weight last changed, never later than now: the state that arrives
 * on connecting can be hours old, and Home Assistant's clock may run ahead.
 */
function changedAtIso(lastChanged: unknown): string {
  const now = Date.now();
  const changedAt =
    typeof lastChanged === 'number' &&
    Number.isFinite(lastChanged) &&
    lastChanged > 0
      ? lastChanged * 1000
      : now;
  return new Date(Math.min(now, changedAt)).toISOString();
}

type Listener = (reading: ScaleReading) => void;

interface ScaleConfig {
  websocketUrl: string;
  token: string;
  entityId: string;
  stableEntityId: string | null;
}

function readScaleConfig(): ScaleConfig | null {
  const rawUrl = process.env.SPARKY_FITNESS_HA_URL?.trim();
  const token = process.env.SPARKY_FITNESS_HA_TOKEN?.trim();
  const entityId = process.env.SPARKY_FITNESS_HA_SCALE_ENTITY_ID?.trim();
  const stableEntityId =
    process.env.SPARKY_FITNESS_HA_SCALE_STABLE_ENTITY_ID?.trim() || null;

  if (!rawUrl && !token && !entityId && !stableEntityId) return null;
  if (!rawUrl || !token || !entityId) {
    throw new Error(
      'SPARKY_FITNESS_HA_URL, SPARKY_FITNESS_HA_TOKEN, and SPARKY_FITNESS_HA_SCALE_ENTITY_ID must be configured together.'
    );
  }

  const entityPattern = /^[a-z0-9_]+\.[a-z0-9_]+$/i;
  if (!entityPattern.test(entityId)) {
    throw new Error('SPARKY_FITNESS_HA_SCALE_ENTITY_ID is invalid.');
  }
  if (stableEntityId && !entityPattern.test(stableEntityId)) {
    throw new Error('SPARKY_FITNESS_HA_SCALE_STABLE_ENTITY_ID is invalid.');
  }

  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error('SPARKY_FITNESS_HA_URL must be a valid URL.');
  }
  if (
    !['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !['', '/'].includes(url.pathname)
  ) {
    throw new Error(
      'SPARKY_FITNESS_HA_URL must be an origin using http(s) or ws(s), without credentials, a path, query, or fragment.'
    );
  }
  url.protocol =
    url.protocol === 'https:' || url.protocol === 'wss:' ? 'wss:' : 'ws:';
  url.pathname = '/api/websocket';

  return {
    websocketUrl: url.toString(),
    token,
    entityId,
    stableEntityId,
  };
}

function parseNumericState(value: unknown): number | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  if (typeof value === 'string' && !value.trim()) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

export function parseScaleReading(
  rawState: unknown,
  unitValue: unknown,
  stableValue: unknown,
  updatedAt = new Date().toISOString()
): ScaleReading {
  const value = parseNumericState(rawState);
  const unit =
    typeof unitValue === 'string' && unitValue.trim() ? unitValue.trim() : null;
  const normalizedUnit = unit?.toLowerCase() ?? null;
  const connected = value !== null;
  let grams: number | null = null;
  let volumeMl: number | null = null;

  if (connected && value !== null) {
    if (normalizedUnit === 'g') grams = value;
    else if (normalizedUnit === 'oz') grams = value * 28.3495;
    else if (normalizedUnit === 'ml water') {
      grams = value;
      volumeMl = value;
    } else if (normalizedUnit === 'ml milk') {
      grams = value * 1.03;
      volumeMl = value;
    } else if (normalizedUnit === 'ml') {
      volumeMl = value;
    }
  }

  const stableState =
    typeof stableValue === 'string' ? stableValue.toLowerCase() : stableValue;
  const stable =
    stableState === 'on' || stableState === true
      ? true
      : stableState === 'off' || stableState === false
        ? false
        : null;

  return {
    grams,
    volumeMl,
    unit,
    stable,
    connected,
    updatedAt,
  };
}

function stateValue(state: HomeAssistantState | undefined): unknown {
  return state?.state ?? state?.s;
}

function stateAttributes(
  state: HomeAssistantState | undefined
): Record<string, unknown> | undefined {
  return state?.attributes ?? state?.a;
}

/** The amount a state stands for, to compare with another; null without one. */
function stateAmount(state: HomeAssistantState | undefined): number | null {
  const reading = parseScaleReading(
    stateValue(state),
    stateAttributes(state)?.unit_of_measurement,
    null
  );
  return reading.grams ?? reading.volumeMl;
}

function currentConfig(): ScaleConfig | null {
  return readScaleConfig();
}

class HaScaleService {
  private socket: WebSocket | null = null;
  private config: ScaleConfig | null = null;
  private stateByEntity = new Map<string, HomeAssistantState>();
  private lastScaleUpdateAt: string | null = null;
  /** The amount at `lastScaleUpdateAt`, which later readings are compared with. */
  private settledAmount: number | null = null;
  private listeners = new Set<Listener>();
  private subscriptionRequestId = 2;
  private reconnectAttempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private throttleTimer: ReturnType<typeof setTimeout> | null = null;
  private lastBroadcastAt = 0;
  private pendingBroadcast = false;
  private initialStateWaiters = new Set<{
    resolve: (reading: ScaleReading) => void;
    reject: (error: Error) => void;
    timeout: ReturnType<typeof setTimeout>;
  }>();
  private readonly handleShutdown = (): void => {
    this.clearTimers();
    this.closeSocket();
    const error = new Error('Server is shutting down.');
    for (const waiter of this.initialStateWaiters) {
      clearTimeout(waiter.timeout);
      waiter.reject(error);
    }
    this.initialStateWaiters.clear();
    for (const listener of this.listeners) listener(this.reading());
    this.listeners.clear();
  };

  constructor() {
    shutdownSignal.addEventListener('abort', this.handleShutdown, {
      once: true,
    });
  }

  isAvailable(): boolean {
    return currentConfig() !== null;
  }

  async current(timeoutMs = STATE_TIMEOUT_MS): Promise<ScaleReading> {
    // Every read restarts the idle time, so the connection is not closed
    // under a client that polls.
    this.clearIdleTimer();
    try {
      return await this.readCurrent(timeoutMs);
    } finally {
      this.scheduleIdleClose();
    }
  }

  private async readCurrent(timeoutMs: number): Promise<ScaleReading> {
    this.ensureConnection();
    if (this.hasScaleState()) return this.reading();
    return new Promise<ScaleReading>((resolve, reject) => {
      const waiter = {
        resolve,
        reject,
        timeout: setTimeout(() => {
          this.initialStateWaiters.delete(waiter);
          reject(new Error('Timed out waiting for the Home Assistant scale.'));
        }, timeoutMs),
      };
      this.initialStateWaiters.add(waiter);
    });
  }

  subscribe(listener: Listener): () => void {
    this.clearIdleTimer();
    this.listeners.add(listener);
    this.ensureConnection();
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size === 0) this.scheduleIdleClose();
    };
  }

  private ensureConnection(): void {
    if (shutdownSignal.aborted || this.socket || this.reconnectTimer) return;
    const config = currentConfig();
    if (!config) return;
    this.config = config;
    const socket = new WebSocket(config.websocketUrl);
    this.socket = socket;
    socket.addEventListener('open', () => {
      if (this.socket !== socket) return;
      this.reconnectAttempt = 0;
    });
    socket.addEventListener('message', (event) => {
      if (this.socket === socket) this.handleMessage(String(event.data));
    });
    socket.addEventListener('error', () => {
      log('warn', '[HA scale] Home Assistant WebSocket reported an error.');
    });
    socket.addEventListener('close', () => {
      if (this.socket === socket) this.socket = null;
      else if (this.socket !== null) return;
      this.stateByEntity.clear();
      this.broadcast();
      if (
        !shutdownSignal.aborted &&
        (this.listeners.size > 0 || this.initialStateWaiters.size > 0)
      ) {
        this.scheduleReconnect();
      }
    });
  }

  private handleMessage(raw: string): void {
    let message: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
        return;
      message = parsed as Record<string, unknown>;
    } catch {
      log('warn', '[HA scale] Ignoring an invalid WebSocket message.');
      return;
    }

    if (message.type === 'auth_required') {
      this.send({
        type: 'auth',
        access_token: this.config?.token,
      });
      return;
    }
    if (message.type === 'auth_ok') {
      this.send({
        id: this.subscriptionRequestId,
        type: 'subscribe_entities',
        entity_ids: [
          this.config?.entityId,
          ...(this.config?.stableEntityId ? [this.config.stableEntityId] : []),
        ],
      });
      return;
    }
    if (message.type === 'auth_invalid') {
      log('error', '[HA scale] Home Assistant rejected its configured token.');
      this.closeSocket();
      return;
    }
    if (
      message.type === 'result' &&
      message.id === this.subscriptionRequestId
    ) {
      if (message.success !== true) {
        log('error', '[HA scale] Entity subscription was rejected.');
        this.closeSocket();
      }
      return;
    }
    if (message.type !== 'event') return;
    this.applyEntityEvent(message.event);
  }

  private applyEntityEvent(raw: unknown): void {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
    const event = raw as {
      a?: Record<string, HomeAssistantState>;
      c?: Record<string, Record<string, unknown>>;
      r?: string[];
    };
    for (const [entityId, state] of Object.entries(event.a ?? {})) {
      this.stateByEntity.set(entityId, state);
      if (entityId === this.config?.entityId) {
        this.lastScaleUpdateAt = changedAtIso(state?.lc);
        this.settledAmount = stateAmount(state);
      }
    }
    for (const [entityId, changes] of Object.entries(event.c ?? {})) {
      const previous = this.stateByEntity.get(entityId) ?? {};
      // Home Assistant sends a change as { "+": added, "-": removed }.
      const added = isRecord(changes['+']) ? changes['+'] : changes;
      const removed = isRecord(changes['-']) ? changes['-'] : {};
      const changedState = added.s;
      const attributes = {
        ...stateAttributes(previous),
        ...(isRecord(added.a) ? added.a : {}),
      };
      if (Array.isArray(removed.a)) {
        for (const name of removed.a) {
          if (typeof name === 'string') delete attributes[name];
        }
      }
      this.stateByEntity.set(entityId, {
        ...previous,
        ...(changedState !== undefined ? { s: changedState } : {}),
        a: attributes,
      });
      // A live change is stamped on arrival, so a clock that differs from
      // Home Assistant's cannot make it look old.
      if (entityId === this.config?.entityId && changedState !== undefined) {
        const amount = stateAmount(this.stateByEntity.get(entityId));
        // Compared with the amount it settled on, not with the last reading,
        // so a slow pour still counts as a change.
        if (
          amount === null ||
          this.settledAmount === null ||
          Math.abs(amount - this.settledAmount) > LIVE_SCALE_JITTER_GRAMS
        ) {
          this.lastScaleUpdateAt = new Date().toISOString();
          this.settledAmount = amount;
        }
      }
    }
    for (const entityId of event.r ?? []) {
      this.stateByEntity.delete(entityId);
      if (entityId === this.config?.entityId) {
        this.lastScaleUpdateAt = new Date().toISOString();
        this.settledAmount = null;
      }
    }
    if (
      this.hasScaleState() ||
      (event.r ?? []).includes(this.config?.entityId ?? '')
    ) {
      this.broadcast();
    }
  }

  private send(payload: Record<string, unknown>): void {
    if (this.socket?.readyState === WebSocket.OPEN) {
      this.socket.send(JSON.stringify(payload));
    }
  }

  private hasScaleState(): boolean {
    return Boolean(
      this.config?.entityId && this.stateByEntity.has(this.config.entityId)
    );
  }

  private reading(): ScaleReading {
    const config = this.config ?? currentConfig();
    if (!config) {
      return parseScaleReading('unavailable', null, null);
    }
    const scale = this.stateByEntity.get(config.entityId);
    const stable = config.stableEntityId
      ? this.stateByEntity.get(config.stableEntityId)
      : undefined;
    return parseScaleReading(
      stateValue(scale),
      stateAttributes(scale)?.unit_of_measurement,
      stateValue(stable),
      this.lastScaleUpdateAt ?? new Date(0).toISOString()
    );
  }

  private broadcast(): void {
    const now = Date.now();
    const interval = 1000 / MAX_EVENTS_PER_SECOND;
    if (now - this.lastBroadcastAt >= interval) {
      this.lastBroadcastAt = now;
      this.emitReading();
      return;
    }
    this.pendingBroadcast = true;
    if (this.throttleTimer) return;
    this.throttleTimer = setTimeout(
      () => {
        this.throttleTimer = null;
        if (!this.pendingBroadcast) return;
        this.pendingBroadcast = false;
        this.lastBroadcastAt = Date.now();
        this.emitReading();
      },
      interval - (now - this.lastBroadcastAt)
    );
  }

  private emitReading(): void {
    const reading = this.reading();
    for (const listener of this.listeners) listener(reading);
    for (const waiter of this.initialStateWaiters) {
      clearTimeout(waiter.timeout);
      waiter.resolve(reading);
    }
    this.initialStateWaiters.clear();
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer || shutdownSignal.aborted) return;
    this.reconnectAttempt += 1;
    const base = Math.min(30_000, 500 * 2 ** (this.reconnectAttempt - 1));
    const delay = base * (0.8 + Math.random() * 0.4);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.stateByEntity.clear();
      this.ensureConnection();
    }, delay);
  }

  private scheduleIdleClose(): void {
    if (this.listeners.size > 0 || this.initialStateWaiters.size > 0) return;
    this.clearIdleTimer();
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.listeners.size === 0) {
        this.clearTimers();
        this.closeSocket();
        this.stateByEntity.clear();
        this.lastScaleUpdateAt = null;
        this.settledAmount = null;
      }
    }, IDLE_CLOSE_MS);
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  private clearTimers(): void {
    this.clearIdleTimer();
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.throttleTimer) clearTimeout(this.throttleTimer);
    this.reconnectTimer = null;
    this.throttleTimer = null;
    this.pendingBroadcast = false;
  }

  private closeSocket(): void {
    const socket = this.socket;
    this.socket = null;
    if (socket && socket.readyState < WebSocket.CLOSING) socket.close();
  }
}

const haScaleService = new HaScaleService();

export const isHaScaleAvailable = (): boolean => haScaleService.isAvailable();
export const getCurrentScaleReading = (
  timeoutMs?: number
): Promise<ScaleReading> => haScaleService.current(timeoutMs);
export const subscribeToScale = (listener: Listener): (() => void) =>
  haScaleService.subscribe(listener);

export default {
  isAvailable: isHaScaleAvailable,
  current: getCurrentScaleReading,
  subscribe: subscribeToScale,
};
