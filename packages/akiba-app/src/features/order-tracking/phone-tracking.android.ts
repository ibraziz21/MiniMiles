import { useEffect, useRef } from 'react';
import * as Notifications from 'expo-notifications';
import { createApiClient } from '@/api';
import type { OrderTrackingFeed } from '@/contracts/order-tracking';
import { getInstallationId } from '@/push/installation';
import { displayAndroidOrder, registerOrderTrackingTask, setTrackingOwner } from './android-notification.android';

export function usePhoneOrderTracking(owner?: string, accessToken?: string, feed?: OrderTrackingFeed | null) {
  const watched = useRef(new Set<string>());
  useEffect(() => {
    watched.current.clear();
    void setTrackingOwner(owner).catch(() => undefined);
    return () => { void setTrackingOwner(undefined).catch(() => undefined); };
  }, [owner]);

  useEffect(() => {
    if (!owner || !accessToken || !feed) return;
    let current = true;
    async function sync() {
      if (!owner || !accessToken || !feed) return;
      const permission = await Notifications.getPermissionsAsync();
      if (!current) return;
      if (!permission.granted || !feed.phoneEnabled) {
        await setTrackingOwner(undefined);
        return;
      }
      await setTrackingOwner(owner);
      if (!current) return;
      await Promise.all(feed.orders.map(order => displayAndroidOrder(owner, order, feed.observedAt)));
      await registerOrderTrackingTask();
      const installationId = await getInstallationId();
      if (!current) return;
      const client = createApiClient({ accessToken });
      await Promise.allSettled(feed.orders.filter(order => !order.ended && !watched.current.has(order.id)).map(async order => {
        const result = await client.watchOrder({ orderId: order.id, installationId, platform: 'android' });
        if (current && result.watching) watched.current.add(order.id);
      }));
    }
    void sync().catch(() => undefined);
    return () => { current = false; };
  }, [accessToken, feed, owner]);
}
