import React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import { useLiveScale } from '@/hooks/Foods/useLiveScale';

const mockApiCall = jest.fn();
let mockUser: { id: string; activeUserId: string } | null = {
  id: 'user-1',
  activeUserId: 'user-1',
};

jest.mock('@/api/api', () => ({
  apiCall: (...args: unknown[]) => mockApiCall(...args),
}));
jest.mock('@/hooks/useAuth', () => ({
  useAuth: () => ({ user: mockUser }),
}));

class TestEventSource {
  static instances: TestEventSource[] = [];
  onmessage: ((event: MessageEvent<string>) => void) | null = null;
  onerror: (() => void) | null = null;
  closed = false;

  constructor(
    readonly url: string,
    readonly options?: EventSourceInit
  ) {
    TestEventSource.instances.push(this);
  }

  close(): void {
    this.closed = true;
  }

  send(data: unknown): void {
    this.onmessage?.({
      data: JSON.stringify(data),
    } as MessageEvent<string>);
  }
}

function createWrapper() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
}

describe('useLiveScale', () => {
  const originalEventSource = globalThis.EventSource;

  beforeEach(() => {
    jest.clearAllMocks();
    TestEventSource.instances = [];
    mockUser = { id: 'user-1', activeUserId: 'user-1' };
    globalThis.EventSource = TestEventSource as unknown as typeof EventSource;
    mockApiCall.mockResolvedValue({ available: true });
  });

  afterEach(() => {
    globalThis.EventSource = originalEventSource;
  });

  it('opens the stream only for an enabled, available, self-owned dialog', async () => {
    const { result, rerender, unmount } = renderHook(
      ({ enabled }) => useLiveScale(enabled, 'g'),
      { initialProps: { enabled: false }, wrapper: createWrapper() }
    );

    expect(mockApiCall).not.toHaveBeenCalled();
    expect(TestEventSource.instances).toHaveLength(0);

    rerender({ enabled: true });
    await waitFor(() => expect(TestEventSource.instances).toHaveLength(1));
    const source = TestEventSource.instances[0]!;
    expect(source.url).toBe('/api/v2/scale/stream');
    expect(source.options).toEqual({ withCredentials: true });

    act(() => {
      source.send({
        grams: 150,
        volumeMl: null,
        unit: 'g',
        stable: true,
        connected: true,
        updatedAt: '2026-12-27T12:00:00.000Z',
      });
    });
    expect(result.current.quantity).toBe(150);
    expect(result.current.stable).toBe(true);

    unmount();
    expect(source.closed).toBe(true);
  });

  it('does not open a stream when the server says no scale is available', async () => {
    mockApiCall.mockResolvedValue({ available: false });
    renderHook(() => useLiveScale(true, 'g'), {
      wrapper: createWrapper(),
    });

    await waitFor(() => expect(mockApiCall).toHaveBeenCalledTimes(1));
    expect(TestEventSource.instances).toHaveLength(0);
  });

  it('does not query or open a stream while acting on another account', () => {
    mockUser = { id: 'delegate-1', activeUserId: 'owner-1' };
    renderHook(() => useLiveScale(true, 'g'), {
      wrapper: createWrapper(),
    });

    expect(mockApiCall).not.toHaveBeenCalled();
    expect(TestEventSource.instances).toHaveLength(0);
  });

  it('keeps a zero reading available without changing its sign', async () => {
    const { result } = renderHook(() => useLiveScale(true, 'g'), {
      wrapper: createWrapper(),
    });
    await waitFor(() => expect(TestEventSource.instances).toHaveLength(1));

    act(() => {
      TestEventSource.instances[0]!.send({
        grams: 0,
        volumeMl: null,
        unit: 'g',
        stable: true,
        connected: true,
        updatedAt: '2026-12-27T12:00:00.000Z',
      });
    });
    expect(result.current.quantity).toBe(0);
  });
});
