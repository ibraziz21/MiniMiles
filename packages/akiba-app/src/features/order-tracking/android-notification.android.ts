import { requireOptionalNativeModule } from 'expo';
import * as Notifications from 'expo-notifications';
import * as TaskManager from 'expo-task-manager';
import { z } from 'zod';
import { orderTrackingSnapshotSchema, type OrderTrackingSnapshot } from '@/contracts/order-tracking';
import { orderMilestones, orderTrackingTitle } from './order-progress';

type ProgressDisplay = { title: string; merchant?: string; checked: string[]; completed: number; steps: number };

interface NativeTracking {
  setOwner(owner: string | null): Promise<void>;
  show(owner: string, id: string, version: number, observedAt: number, title: string,
    deadline: number | null, promoted: boolean, ended: boolean): Promise<void>;
  showWithProgress?(owner: string, id: string, version: number, observedAt: number, content: ProgressDisplay,
    deadline: number | null, promoted: boolean, ended: boolean): Promise<void>;
}

const native = requireOptionalNativeModule<NativeTracking>('AkibaOrderLiveNotification');
const BACKGROUND_TASK = 'akiba-order-tracking-update';
const backgroundSnapshot = z.object({ buyerId: z.string().uuid(), observedAt: z.string(), snapshot: orderTrackingSnapshotSchema });

export function setTrackingOwner(owner?: string) {
  return native?.setOwner(owner ?? null) ?? Promise.resolve();
}

export function displayAndroidOrder(owner: string, order: OrderTrackingSnapshot, observedAt: string) {
  const readAt = Date.parse(observedAt);
  const deadline = order.deadline ? Date.parse(order.deadline) : null;
  if (!Number.isFinite(readAt)) return Promise.resolve();
  const due = deadline !== null && Number.isFinite(deadline) ? deadline : null;
  const title = orderTrackingTitle(order);
  if (native?.showWithProgress) {
    const steps = order.progress ? orderMilestones(order.progress) : [];
    const current = steps.findIndex(step => step.current);
    return native.showWithProgress(owner, order.id, order.version, readAt, {
      title, merchant: order.merchantName,
      checked: steps.filter(step => step.done).map(step => step.label),
      completed: current < 0 ? steps.length : current, steps: steps.length,
    }, due, order.promoted, order.ended);
  }
  return native?.show(owner, order.id, order.version, readAt, title, due, order.promoted, order.ended) ?? Promise.resolve();
}

if (native && !TaskManager.isTaskDefined(BACKGROUND_TASK)) {
  TaskManager.defineTask<Notifications.NotificationTaskPayload>(BACKGROUND_TASK, async ({ data, error }) => {
    if (error || !data || 'actionIdentifier' in data) return Notifications.BackgroundNotificationTaskResult.NoData;
    // Expo's Android background payload carries FCM values in dataString.
    let raw: unknown = data.data;
    if (typeof data.data?.dataString === 'string') {
      try { raw = JSON.parse(data.data.dataString); } catch { return Notifications.BackgroundNotificationTaskResult.NoData; }
    }
    const item = backgroundSnapshot.safeParse((raw as { orderTracking?: unknown } | null)?.orderTracking);
    if (!item.success) return Notifications.BackgroundNotificationTaskResult.NoData;
    try {
      await displayAndroidOrder(item.data.buyerId, item.data.snapshot, item.data.observedAt);
      return Notifications.BackgroundNotificationTaskResult.NewData;
    } catch {
      return Notifications.BackgroundNotificationTaskResult.Failed;
    }
  });
}

export async function registerOrderTrackingTask() {
  if (native && !await TaskManager.isTaskRegisteredAsync(BACKGROUND_TASK)) {
    await Notifications.registerTaskAsync(BACKGROUND_TASK);
  }
}
