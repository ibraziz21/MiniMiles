import { beforeEach, describe, expect, it, vi } from 'vitest';
import { registerOrderTrackingTask } from '../features/order-tracking/android-notification.android';

const fixture = vi.hoisted(() => ({ define: vi.fn(), show: vi.fn(), setOwner: vi.fn(), register: vi.fn(), native: {} as { showWithProgress?: ReturnType<typeof vi.fn> } }));
vi.mock('expo', () => ({ requireOptionalNativeModule: () => Object.assign(fixture.native, { show: fixture.show, setOwner: fixture.setOwner }) }));
vi.mock('expo-task-manager', () => ({ defineTask: fixture.define, isTaskDefined: () => false, isTaskRegisteredAsync: async () => false }));
vi.mock('expo-notifications', () => ({
  BackgroundNotificationTaskResult: { NewData: 0, NoData: 1, Failed: 2 }, registerTaskAsync: fixture.register,
}));

const handler = () => fixture.define.mock.calls[0]?.[1];
const buyerId = '724e6ee4-36a7-49d8-987e-567e69f99f87';
const orderId = 'ecff9d30-b318-4208-a95c-c8d513517c29';
const observedAt = '2026-12-15T09:00:00Z';

describe('Android order tracking background task', () => {
  beforeEach(() => { fixture.show.mockReset(); delete fixture.native.showWithProgress; });

  it('handles a data-only FCM payload and forwards the version to the native order card', async () => {
    await registerOrderTrackingTask();
    expect(fixture.register).toHaveBeenCalledWith('akiba-order-tracking-update');
    const snapshot = { id: orderId, version: 4, phase: 'dispatched', title: 'On the way', deadline: null,
      ended: false, overdue: false, promoted: true, creditedMiles: null };
    expect(await handler()({ data: { data: { dataString: JSON.stringify({ orderTracking: { buyerId, observedAt, snapshot } }) } } })).toBe(0);
    expect(fixture.show).toHaveBeenCalledWith(buyerId, orderId, 4, Date.parse(observedAt), 'On the way', null, true, false);
  });

  it('ignores unrelated notifications, malformed payloads and notification responses', async () => {
    expect(await handler()({ data: { data: { dataString: '{ invalid' } } })).toBe(1);
    expect(await handler()({ data: { data: { offer: 1 } } })).toBe(1);
    expect(await handler()({ data: { actionIdentifier: 'tap' } })).toBe(1);
    expect(fixture.show).not.toHaveBeenCalled();
  });

  it('forwards the merchant and current milestone to the new native notification', async () => {
    fixture.native.showWithProgress = vi.fn();
    const snapshot = { id: orderId, version: 4, phase: 'dispatched', title: 'On the way', deadline: null,
      ended: false, overdue: false, promoted: true, creditedMiles: null, merchantName: 'Demo shop',
      progress: { method: 'delivery', timing: 'prepaid', confirmed: true, paymentConfirmed: true, handedOver: false, completed: false } };
    expect(await handler()({ data: { data: { orderTracking: { buyerId, observedAt, snapshot } } } })).toBe(0);
    expect(fixture.native.showWithProgress).toHaveBeenCalledWith(buyerId, orderId, 4, Date.parse(observedAt), {
      title: 'On the way', merchant: 'Demo shop', checked: ['Merchant accepted', 'Payment'], completed: 2, steps: 4,
    }, null, true, false);
  });
});
