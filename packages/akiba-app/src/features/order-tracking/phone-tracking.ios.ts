import { useEffect, useRef } from 'react';
import * as Notifications from 'expo-notifications';
import * as SecureStore from 'expo-secure-store';
import { after } from 'expo-widgets';
import { createApiClient } from '@/api';
import type { OrderTrackingFeed } from '@/contracts/order-tracking';
import { getInstallationId } from '@/push/installation';
import { orderLiveActivity } from './order-live-activity';

const KEY = 'akiba.liveOrderActivity';
type Instances = Record<string, string>;

export function usePhoneOrderTracking(owner?: string, accessToken?: string, feed?: OrderTrackingFeed | null) {
  const queue = useRef(Promise.resolve());
  const registered = useRef(new Map<string, string>());
  const displayed = useRef(new Map<string, string>());
  const listeners = useRef(new Map<string, { remove: () => void }>());
  const apiToken = useRef(accessToken);
  useEffect(() => { apiToken.current = accessToken; }, [accessToken]);

  useEffect(() => {
    const registrations = registered.current;
    const titles = displayed.current;
    const subscriptions = listeners.current;
    return () => {
      registrations.clear();
      titles.clear();
      for (const listener of subscriptions.values()) listener.remove();
      subscriptions.clear();
      queue.current = queue.current.then(async () => {
        const activities = orderLiveActivity.getInstances();
        await Promise.allSettled(activities.map(activity => activity.end('immediate')));
        await SecureStore.deleteItemAsync(KEY);
      }).catch(() => undefined);
    };
  }, [owner]);

  useEffect(() => {
    if (!owner || !accessToken || !feed) return;
    let current = true;
    async function reconcile() {
      if (!current || !owner || !accessToken || !feed) return;
      const saved = await SecureStore.getItemAsync(KEY);
      const previous = saved ? JSON.parse(saved) as { owner: string; instances: Instances } : null;
      const instances = previous?.owner === owner ? previous.instances : {};
      const activities = new Map(orderLiveActivity.getInstances().map(activity => [activity.getId(), activity]));
      const allowedIds = new Set(Object.values(instances));
      await Promise.allSettled([...activities.values()].filter(activity => !allowedIds.has(activity.getId()) || !feed.phoneEnabled)
        .map(activity => activity.end('immediate')));
      const permission = await Notifications.getPermissionsAsync();
      const enabled = feed.phoneEnabled && (permission.granted || permission.ios?.status === Notifications.IosAuthorizationStatus.PROVISIONAL);
      if (!current || !enabled) return;
      const installationId = await getInstallationId();
      const observed = new Date(feed.observedAt);
      for (const order of feed.orders.slice(0, 6)) {
        if (!current) break;
        const orderUrl = `akiba://profile/orders/${order.id}`;
        const props = { title: order.title, phase: order.phase, overdue: order.overdue, merchantName: order.merchantName, progress: order.progress, orderUrl };
        const signature = JSON.stringify(props);
        const previousId = instances[order.id];
        let activity = previousId ? activities.get(previousId) : undefined;
        if (order.ended) {
          if (activity) await activity.end(order.phase === 'completed' ? after(new Date(Date.now() + 900_000)) : 'immediate', props, observed).catch(() => undefined);
          listeners.current.get(order.id)?.remove();
          listeners.current.delete(order.id);
          displayed.current.delete(order.id);
          delete instances[order.id];
          continue;
        }
        const startedNow = order.phase === 'requested' && !order.overdue;
        if (!activity && !previousId && (order.promoted || startedNow)) {
          try {
            activity = orderLiveActivity.start(props, orderUrl, new Date(Date.now() + 3_600_000));
            instances[order.id] = activity.getId();
            displayed.current.set(order.id, signature);
          } catch {
            continue;
          }
        } else if (activity && displayed.current.get(order.id) !== signature) {
          await activity.update(props, new Date(Date.now() + 3_600_000))
            .then(() => displayed.current.set(order.id, signature)).catch(() => undefined);
        }
        if (!activity) continue;
        const register = async (token: string) => {
          const bearer = apiToken.current;
          if (!bearer || registered.current.get(order.id) === token) return;
          const response = await createApiClient({ accessToken: bearer }).watchOrder({
            orderId: order.id, installationId, platform: 'ios', activityToken: token,
          });
          if (response.watching) registered.current.set(order.id, token);
        };
        if (!listeners.current.has(order.id)) {
          listeners.current.set(order.id, activity.addPushTokenListener(({ pushToken }) => {
            void register(pushToken).catch(() => undefined);
          }));
        }
        const token = await activity.getPushToken().catch(() => null);
        if (token) await register(token).catch(() => undefined);
      }
      await SecureStore.setItemAsync(KEY, JSON.stringify({ owner, instances }));
    }
    queue.current = queue.current.then(reconcile).catch(() => undefined);
    return () => { current = false; };
  }, [accessToken, feed, owner]);
}
