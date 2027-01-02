import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getCurrentScaleReading,
  isHaScaleAvailable,
  parseScaleReading,
  subscribeToScale,
} from '../services/haScaleService.js';
import { readLiveScaleWeight } from '../services/liveScaleWeightService.js';

const HA_ENV_KEYS = [
  'SPARKY_FITNESS_HA_URL',
  'SPARKY_FITNESS_HA_TOKEN',
  'SPARKY_FITNESS_HA_SCALE_ENTITY_ID',
  'SPARKY_FITNESS_HA_SCALE_STABLE_ENTITY_ID',
] as const;

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('parseScaleReading', () => {
  it.each([
    ['-43.0', 'g', -43, null],
    ['0', 'g', 0, null],
    ['125.4', 'g', 125.4, null],
    ['2.5', 'oz', 70.87375, null],
    ['250', 'mL water', 250, 250],
    ['250', 'mL milk', 257.5, 250],
    ['1.5', 'lb:oz', null, null],
    ['250', 'fl oz water', null, null],
    ['250', 'fl oz milk', null, null],
  ])('parses %s %s', (value, unit, grams, volumeMl) => {
    const reading = parseScaleReading(
      value,
      unit,
      'on',
      '2026-12-27T12:00:00.000Z'
    );

    expect(reading).toMatchObject({
      grams,
      volumeMl,
      unit,
      stable: true,
      connected: true,
      updatedAt: '2026-12-27T12:00:00.000Z',
    });
  });

  it.each(['unavailable', 'unknown', 'not a number'])(
    'marks %s as disconnected',
    (value) => {
      expect(parseScaleReading(value, 'g', 'off')).toMatchObject({
        grams: null,
        connected: false,
        stable: false,
      });
    }
  );

  it('keeps unknown units and stability states without inventing a conversion', () => {
    expect(parseScaleReading('12', 'custom unit', 'unknown')).toMatchObject({
      grams: null,
      volumeMl: null,
      unit: 'custom unit',
      stable: null,
      connected: true,
    });
  });
});

describe('Home Assistant scale configuration', () => {
  it('is unavailable when no Home Assistant settings are configured', () => {
    for (const key of HA_ENV_KEYS) vi.stubEnv(key, '');

    expect(isHaScaleAvailable()).toBe(false);
  });

  it('requires the origin, token, and scale entity together', () => {
    vi.stubEnv('SPARKY_FITNESS_HA_URL', 'http://homeassistant.local:8123');
    vi.stubEnv('SPARKY_FITNESS_HA_TOKEN', '');
    vi.stubEnv('SPARKY_FITNESS_HA_SCALE_ENTITY_ID', '');
    vi.stubEnv('SPARKY_FITNESS_HA_SCALE_STABLE_ENTITY_ID', '');

    expect(() => isHaScaleAvailable()).toThrow(
      'SPARKY_FITNESS_HA_URL, SPARKY_FITNESS_HA_TOKEN, and SPARKY_FITNESS_HA_SCALE_ENTITY_ID must be configured together.'
    );
  });

  it('accepts a complete config and rejects a URL containing a path', () => {
    vi.stubEnv('SPARKY_FITNESS_HA_URL', 'https://homeassistant.example');
    vi.stubEnv('SPARKY_FITNESS_HA_TOKEN', 'test-token');
    vi.stubEnv('SPARKY_FITNESS_HA_SCALE_ENTITY_ID', 'sensor.kitchen_scale');
    vi.stubEnv('SPARKY_FITNESS_HA_SCALE_STABLE_ENTITY_ID', '');

    expect(isHaScaleAvailable()).toBe(true);

    vi.stubEnv(
      'SPARKY_FITNESS_HA_URL',
      'https://homeassistant.example/not-an-origin'
    );
    expect(() => isHaScaleAvailable()).toThrow(
      'SPARKY_FITNESS_HA_URL must be an origin using http(s) or ws(s), without credentials, a path, query, or fragment.'
    );
  });
});

class FakeWebSocket {
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static instances: FakeWebSocket[] = [];

  readyState = 0;
  sent: string[] = [];
  private readonly listeners = new Map<string, Set<(event: Event) => void>>();

  constructor(readonly url: string) {
    FakeWebSocket.instances.push(this);
  }

  addEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject
  ): void {
    const callbacks = this.listeners.get(type) ?? new Set();
    callbacks.add(
      typeof listener === 'function'
        ? listener
        : (event) => listener.handleEvent(event)
    );
    this.listeners.set(type, callbacks);
  }

  dispatchEvent(event: Event): boolean {
    if (event.type === 'open') this.readyState = FakeWebSocket.OPEN;
    for (const listener of this.listeners.get(event.type) ?? []) {
      listener(event);
    }
    return true;
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = 3;
    this.dispatchEvent(new Event('close'));
  }

  receive(message: Record<string, unknown>): void {
    this.dispatchEvent(
      new MessageEvent('message', { data: JSON.stringify(message) })
    );
  }
}

describe('Home Assistant WebSocket lifecycle', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-27T12:00:00.000Z'));
    vi.stubGlobal('WebSocket', FakeWebSocket);
    FakeWebSocket.instances = [];
    vi.stubEnv('SPARKY_FITNESS_HA_URL', 'https://homeassistant.example');
    vi.stubEnv('SPARKY_FITNESS_HA_TOKEN', 'test-token');
    vi.stubEnv('SPARKY_FITNESS_HA_SCALE_ENTITY_ID', 'sensor.kitchen_scale');
    vi.stubEnv(
      'SPARKY_FITNESS_HA_SCALE_STABLE_ENTITY_ID',
      'binary_sensor.kitchen_scale_stable'
    );
  });

  it('authenticates, subscribes only to configured entities, and closes when idle', () => {
    const listener = vi.fn();
    const unsubscribe = subscribeToScale(listener);
    const socket = FakeWebSocket.instances[0]!;

    expect(socket.url).toBe('wss://homeassistant.example/api/websocket');
    socket.dispatchEvent(new Event('open'));
    socket.receive({ type: 'auth_required' });
    socket.receive({ type: 'auth_ok' });

    expect(socket.sent.map((message) => JSON.parse(message))).toEqual([
      { type: 'auth', access_token: 'test-token' },
      {
        id: 2,
        type: 'subscribe_entities',
        entity_ids: [
          'sensor.kitchen_scale',
          'binary_sensor.kitchen_scale_stable',
        ],
      },
    ]);

    socket.receive({
      type: 'event',
      event: {
        a: {
          'sensor.kitchen_scale': {
            s: '-43.0',
            a: { unit_of_measurement: 'g' },
          },
          'binary_sensor.kitchen_scale_stable': { s: 'on' },
        },
      },
    });

    expect(listener).toHaveBeenCalledWith({
      grams: -43,
      volumeMl: null,
      unit: 'g',
      stable: true,
      connected: true,
      updatedAt: '2026-12-27T12:00:00.000Z',
    });

    unsubscribe();
    vi.advanceTimersByTime(10_000);
    expect(socket.readyState).toBe(3);
  });

  it('dates the first state by when it changed and applies later changes', () => {
    // Later than the previous test's last reading, which the throttle remembers.
    vi.setSystemTime(new Date('2026-12-27T12:01:00.000Z'));
    const listener = vi.fn();
    const unsubscribe = subscribeToScale(listener);
    const socket = FakeWebSocket.instances[0]!;
    socket.dispatchEvent(new Event('open'));
    socket.receive({ type: 'auth_required' });
    socket.receive({ type: 'auth_ok' });

    // A weight left on the scale an hour ago must not look new on connecting.
    socket.receive({
      type: 'event',
      event: {
        a: {
          'sensor.kitchen_scale': {
            s: '250',
            a: { unit_of_measurement: 'g' },
            lc: Date.parse('2026-12-27T11:00:00.000Z') / 1000,
          },
          'binary_sensor.kitchen_scale_stable': { s: 'on' },
        },
      },
    });
    expect(listener).toHaveBeenLastCalledWith(
      expect.objectContaining({
        grams: 250,
        updatedAt: '2026-12-27T11:00:00.000Z',
      })
    );

    vi.advanceTimersByTime(1_000);
    socket.receive({
      type: 'event',
      event: {
        c: {
          'sensor.kitchen_scale': { '+': { s: '312.5', lc: 1 } },
          'binary_sensor.kitchen_scale_stable': { '+': { s: 'off' } },
        },
      },
    });
    expect(listener).toHaveBeenLastCalledWith({
      grams: 312.5,
      volumeMl: null,
      unit: 'g',
      stable: false,
      connected: true,
      updatedAt: '2026-12-27T12:01:01.000Z',
    });
    unsubscribe();
    vi.advanceTimersByTime(10_000);
  });

  /** Connects through a read, as a polling app does, with a weight on the scale. */
  async function connectWithWeight(grams: string, at: string) {
    vi.setSystemTime(new Date(at));
    const first = getCurrentScaleReading();
    const socket = FakeWebSocket.instances[0]!;
    socket.dispatchEvent(new Event('open'));
    socket.receive({ type: 'auth_required' });
    socket.receive({ type: 'auth_ok' });
    socket.receive({
      type: 'event',
      event: {
        a: {
          'sensor.kitchen_scale': {
            s: grams,
            a: { unit_of_measurement: 'g' },
            lc: Date.parse(at) / 1000,
          },
        },
      },
    });
    await first;
    const weigh = (value: string) =>
      socket.receive({
        type: 'event',
        event: { c: { 'sensor.kitchen_scale': { '+': { s: value } } } },
      });
    return { socket, weigh };
  }

  it('keeps the connection open while it is polled, and closes it after', async () => {
    const { socket } = await connectWithWeight(
      '351',
      '2026-12-27T12:02:00.000Z'
    );

    for (let second = 0; second < 25; second += 1) {
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(getCurrentScaleReading()).resolves.toMatchObject({
        grams: 351,
        connected: true,
      });
    }
    expect(FakeWebSocket.instances).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(10_000);
    expect(socket.readyState).toBe(3);
  });

  it('does not take a flicker for a new weight, but does take a slow pour', async () => {
    const start = '2026-12-27T12:03:00.000Z';
    const { weigh } = await connectWithWeight('351', start);

    await vi.advanceTimersByTimeAsync(5_000);
    weigh('352');
    weigh('351');
    weigh('352');
    await expect(getCurrentScaleReading()).resolves.toMatchObject({
      grams: 352,
      updatedAt: start,
    });

    weigh('353');
    weigh('354');
    await expect(getCurrentScaleReading()).resolves.toMatchObject({
      grams: 354,
      updatedAt: '2026-12-27T12:03:05.000Z',
    });
    await vi.advanceTimersByTimeAsync(10_000);
  });

  it('waits for a weight that was just put down, and gives up on one that keeps moving', async () => {
    const isAdmin = async () => true;
    const { weigh } = await connectWithWeight('0', '2026-12-27T12:04:00.000Z');
    weigh('352');

    const settled = readLiveScaleWeight(isAdmin);
    await vi.advanceTimersByTimeAsync(3_000);
    await expect(settled).resolves.toEqual({ status: 'used', grams: 352 });

    weigh('400');
    const moving = readLiveScaleWeight(isAdmin);
    for (let step = 1; step <= 6; step += 1) {
      await vi.advanceTimersByTimeAsync(500);
      weigh(String(400 + step * 20));
    }
    await expect(moving).resolves.toEqual({ status: 'settling' });
    await vi.advanceTimersByTimeAsync(10_000);
  });
});
