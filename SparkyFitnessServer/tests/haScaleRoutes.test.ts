import { EventEmitter } from 'node:events';
import type { NextFunction, Request, Response } from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { authenticate } from '../middleware/authMiddleware.js';
import { demoGuard } from '../middleware/demoGuardMiddleware.js';
import { requireSelfActor } from '../middleware/requireSelfMiddleware.js';
import scaleRoutes from '../routes/v2/scaleRoutes.js';
import {
  getCurrentScaleReading,
  isHaScaleAvailable,
  subscribeToScale,
} from '../services/haScaleService.js';

const { isAdmin } = vi.hoisted(() => ({ isAdmin: vi.fn() }));

vi.mock('../utils/adminCheck.js', () => ({
  resolveIsAdmin: isAdmin,
}));
vi.mock('../services/haScaleService.js', () => ({
  getCurrentScaleReading: vi.fn(),
  isHaScaleAvailable: vi.fn(),
  subscribeToScale: vi.fn(),
}));

interface TestRoute {
  path: string;
  stack: Array<{
    handle: (req: Request, res: Response, next: NextFunction) => unknown;
  }>;
}

interface TestLayer {
  route?: TestRoute;
}

class TestResponse extends EventEmitter {
  statusCode = 200;
  writableEnded = false;
  headers: Record<string, string> = {};
  chunks: string[] = [];

  status(statusCode: number): this {
    this.statusCode = statusCode;
    return this;
  }

  set(headers: Record<string, string>): this {
    this.headers = headers;
    return this;
  }

  flushHeaders(): void {}

  write(chunk: string): boolean {
    this.chunks.push(chunk);
    return true;
  }

  end(): this {
    this.writableEnded = true;
    return this;
  }
}

function requestFor(userId = 'user-123'): Request {
  return Object.assign(new EventEmitter(), {
    authenticatedUserId: userId,
    originalUserId: undefined,
    userId,
  }) as unknown as Request;
}

function responseFor(): TestResponse {
  return new TestResponse();
}

function routeHandler(path: string) {
  const handler = routeDefinition(path).stack.at(-1)?.handle;
  if (!handler) throw new Error(`Route handler ${path} was not found.`);
  return handler;
}

function routeDefinition(path: string): TestRoute {
  const layers = (scaleRoutes as unknown as { stack: TestLayer[] }).stack;
  const route = layers.find((layer) => layer.route?.path === path)?.route;
  if (!route) throw new Error(`Route ${path} was not found.`);
  return route;
}

describe('Home Assistant scale routes', () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
    vi.useFakeTimers();
    vi.mocked(isHaScaleAvailable).mockReturnValue(true);
    vi.mocked(getCurrentScaleReading).mockResolvedValue({
      grams: 125,
      volumeMl: null,
      unit: 'g',
      stable: true,
      connected: true,
      updatedAt: '2026-12-27T12:00:00.000Z',
    });
    vi.mocked(subscribeToScale).mockReturnValue(vi.fn());
    isAdmin.mockResolvedValue(false);
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it('guards every endpoint with authentication, self-only access, and the demo restriction', () => {
    for (const path of ['/status', '/current', '/stream']) {
      expect(
        routeDefinition(path)
          .stack.slice(0, 3)
          .map(({ handle }) => handle)
      ).toEqual([authenticate, requireSelfActor, demoGuard]);
    }
  });

  it('returns availability and the current reading', async () => {
    const status = responseFor();
    await routeHandler('/status')(
      requestFor(),
      status as unknown as Response,
      vi.fn()
    );
    expect(status.statusCode).toBe(200);

    const current = responseFor();
    await routeHandler('/current')(
      requestFor(),
      current as unknown as Response,
      vi.fn()
    );
    expect(current.statusCode).toBe(200);
    expect(getCurrentScaleReading).toHaveBeenCalledTimes(1);
  });

  it('returns 404 for current and stream when the scale is not configured', async () => {
    vi.mocked(isHaScaleAvailable).mockReturnValue(false);

    for (const path of ['/current', '/stream']) {
      const response = responseFor();
      await routeHandler(path)(
        requestFor(),
        response as unknown as Response,
        vi.fn()
      );
      expect(response.statusCode).toBe(404);
    }
    expect(subscribeToScale).not.toHaveBeenCalled();
  });

  it('keeps an SSE stream alive until the response closes and releases its slot', async () => {
    const request = requestFor();
    const response = responseFor();
    const unsubscribe = vi.fn();
    vi.mocked(subscribeToScale).mockReturnValue(unsubscribe);
    const next: NextFunction = vi.fn();

    await routeHandler('/stream')(
      request,
      response as unknown as Response,
      next
    );

    request.emit('close');
    expect(response.writableEnded).toBe(false);
    expect(response.headers['Content-Type']).toBe('text/event-stream');
    vi.advanceTimersByTime(25_000);
    expect(response.chunks).toContain(': ping\n\n');

    response.emit('close');
    expect(response.writableEnded).toBe(false);
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('limits concurrent streams per user', async () => {
    const openResponses: TestResponse[] = [];
    for (let index = 0; index < 3; index += 1) {
      const response = responseFor();
      openResponses.push(response);
      await routeHandler('/stream')(
        requestFor(),
        response as unknown as Response,
        vi.fn()
      );
      expect(response.statusCode).toBe(200);
    }

    const rejected = responseFor();
    await routeHandler('/stream')(
      requestFor(),
      rejected as unknown as Response,
      vi.fn()
    );
    expect(rejected.statusCode).toBe(429);

    for (const response of openResponses) response.emit('close');

    const reopened = responseFor();
    await routeHandler('/stream')(
      requestFor(),
      reopened as unknown as Response,
      vi.fn()
    );
    expect(reopened.statusCode).toBe(200);
    reopened.emit('close');
  });

  it('denies non-admin users when the admin-only setting is enabled', async () => {
    vi.stubEnv('SPARKY_FITNESS_HA_SCALE_ADMIN_ONLY', 'true');
    const response = responseFor();
    await routeHandler('/status')(
      requestFor(),
      response as unknown as Response,
      vi.fn()
    );

    expect(response.statusCode).toBe(403);
    expect(isHaScaleAvailable).not.toHaveBeenCalled();
  });
});
