import { act, renderHook, waitFor } from '@testing-library/react-native';
import { useLiveScale } from '../../src/hooks/useLiveScale';
import { createQueryWrapper, createTestQueryClient } from './queryTestUtils';

jest.mock('../../src/services/api/scaleApi', () => ({
  fetchScaleStatus: jest.fn(),
  fetchScaleReading: jest.fn(),
}));

it('reassesses an unchanged reading when another poll arrives', async () => {
  const client = createTestQueryClient();
  const now = Date.now();
  const reading = {
    grams: 125,
    volumeMl: null,
    unit: 'g',
    connected: true,
    stable: null,
    updatedAt: new Date(now).toISOString(),
  };
  client.setQueryData(['scale', 'status'], { available: true });
  client.setQueryData(['scale', 'current'], reading, { updatedAt: now });
  const { result, unmount } = renderHook(() => useLiveScale(false), {
    wrapper: createQueryWrapper(client),
  });
  expect(result.current.state).toBe('settling');

  act(() => {
    client.setQueryData(['scale', 'current'], reading, {
      updatedAt: now + 2_000,
    });
  });
  await waitFor(() => expect(result.current.state).toBe('ready'));
  unmount();
  client.clear();
});
