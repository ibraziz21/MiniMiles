import { createContext, useCallback, useContext, useEffect, useRef, useState, type PropsWithChildren } from 'react';
import * as Notifications from 'expo-notifications';
import { AppState } from 'react-native';

import { createApiClient } from '@/api';
import { useAuth } from '@/auth';
import { useFeatureFlags } from '@/config';
import type { OrderTrackingFeed } from '@/contracts/order-tracking';
import { usePhoneOrderTracking } from './phone-tracking';

const TrackingContext = createContext<{ feed: OrderTrackingFeed | null; error: boolean; refresh: () => void }>({
  feed: null, error: false, refresh: () => undefined,
});

export function OrderTrackingProvider({ children }: PropsWithChildren) {
  const { session, accessToken } = useAuth();
  const owner = session?.user.id;
  const { onlineOrders } = useFeatureFlags();
  const [current, setCurrent] = useState<{ owner: string; feed: OrderTrackingFeed } | null>(null);
  const [failedOwner, setFailedOwner] = useState<string | null>(null);
  const refreshing = useRef<(() => void) | null>(null);
  const feed = onlineOrders && current?.owner === owner ? current?.feed ?? null : null;
  usePhoneOrderTracking(onlineOrders ? owner : undefined, accessToken ?? undefined, feed);

  useEffect(() => {
    if (!owner || !accessToken || !onlineOrders) return;
    let active = true;
    let inFlight = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const client = createApiClient({ accessToken });
    const load = () => {
      if (!active || inFlight || AppState.currentState !== 'active') return;
      clearTimeout(timer);
      inFlight = true;
      let nextDelay = 30_000;
      void client.getOrderTracking().then(data => {
        if (!active) return;
        setCurrent({ owner, feed: data });
        setFailedOwner(null);
        if (data.orders.some(order => !order.ended)) nextDelay = 12_000;
      }).catch(() => {
        if (active) setFailedOwner(owner);
      }).finally(() => {
        inFlight = false;
        if (active && AppState.currentState === 'active') timer = setTimeout(load, nextDelay);
      });
    };
    refreshing.current = load;
    const listener = AppState.addEventListener('change', state => {
      if (state === 'active') load();
      else clearTimeout(timer);
    });
    const pushListener = Notifications.addNotificationReceivedListener(notification => {
      const data = notification.request.content.data;
      if (data?.orderTracking || data?.category === 'orders') load();
    });
    load();
    return () => {
      active = false;
      refreshing.current = null;
      clearTimeout(timer);
      listener.remove();
      pushListener.remove();
    };
  }, [accessToken, onlineOrders, owner]);

  const refresh = useCallback(() => refreshing.current?.(), []);
  return <TrackingContext.Provider value={{ feed, error: !!owner && failedOwner === owner, refresh }}>{children}</TrackingContext.Provider>;
}

export function useOrderTracking() {
  return useContext(TrackingContext);
}
