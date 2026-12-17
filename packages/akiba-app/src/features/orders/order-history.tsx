import { useCallback, useState } from 'react';
import { router } from 'expo-router';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { ApiRequestError, createApiClient } from '@/api';
import { useFeatureFlags } from '@/config';
import { Icon, colors, spacing } from '@/design-system';
import { BuyerQuoteCode } from '@/features/orders/buyer-quote-code';
import { money, orderDate, useOrderResource } from '@/features/orders/order-ui';
import { getOrderStatus } from '@/features/orders/order-status';
import { Action, Loading, Notice, palette, ui } from '@/features/profile/ui';

export function OrderHistory({ buyerId, accessToken, refresh, onPageChange }: {
  buyerId: string; accessToken: string; refresh: number; onPageChange: () => void;
}) {
  const [cursors, setCursors] = useState<string[]>([]);
  const cursor = cursors.at(-1);
  return <OrderPage
    key={cursor ?? 'first'}
    buyerId={buyerId}
    accessToken={accessToken}
    refresh={refresh}
    cursor={cursor}
    onNewer={cursor ? () => { setCursors(previous => previous.slice(0, -1)); onPageChange(); } : undefined}
    onOlder={next => { setCursors(previous => [...previous, next]); onPageChange(); }}
  />;
}

function OrderPage({ buyerId, accessToken, refresh, cursor, onNewer, onOlder }: {
  buyerId: string; accessToken: string; refresh: number; cursor?: string; onNewer?: () => void; onOlder: (cursor: string) => void;
}) {
  const { onlineOrders } = useFeatureFlags();
  const { data, loading, error, reload, now } = useOrderResource(useCallback(async () => {
    void refresh;
    try {
      const page = await createApiClient({ accessToken }).getCommerceOrders(cursor);
      return { page: page.orders.every(order => order.buyerUserId === buyerId) ? page : null };
    } catch (error) {
      if (error instanceof ApiRequestError && [401, 403].includes(error.status)) return { page: null };
      throw error;
    }
  }, [accessToken, buyerId, cursor, refresh]));

  const page = data?.page;
  const nextCursor = page?.nextCursor;
  return <View style={ui.stack}>
    {loading && !data ? <Loading /> : null}
    {error ? <Notice error title="Couldn't refresh orders" body={page ? 'Showing your last loaded orders.' : 'Check your connection and try again.'} action="Retry" onAction={reload} /> : null}
    {data && !page ? <Notice title="Orders unavailable" body="Refresh to check your access." action="Refresh" onAction={reload} /> : null}
    {page?.orders.length === 0 ? <Notice title={cursor ? 'No older orders' : 'No online orders yet'} body={cursor ? undefined : 'Orders you place with Akiba merchants will appear here.'} /> : null}
    {page?.orders.length ? <View>{page.orders.map(order => {
      const status = getOrderStatus(order, now);
      const item = order.quote.items[0];
      return <Pressable key={order.id} accessibilityRole="button" accessibilityHint="Opens order details"
        onPress={() => router.push({ pathname: '/profile/orders/[id]', params: { id: order.id } })}
        style={({ pressed }) => [ui.row, styles.entry, pressed && styles.pressed]}>
        <View style={ui.icon}><Icon name={order.fulfilment === 'dispatched' ? 'truck' : 'shopping-bag'} size={20} color={palette.teal} /></View>
        <View style={ui.flex}>
          <Text style={ui.title}>{order.merchantName || 'Order'}</Text>
          {item ? <Text style={ui.body}>{item.name}</Text> : null}
          <Text style={[ui.meta, status.tone === 'attention' && styles.attention]}>{status.title} · {money(order.quote.totalMinor)}</Text>
          <Text style={ui.meta}>{order.completedAt ? `${order.reference} · ${orderDate(order.completedAt)}` : order.reference}</Text>
        </View>
        <Icon name="chevron-right" size={18} color={palette.teal} />
      </Pressable>;
    })}</View> : null}
    {onNewer || nextCursor ? <View style={ui.row}>
      {onNewer ? <Action label="Newer orders" onPress={onNewer} /> : null}
      {nextCursor ? <Action label="Older orders" onPress={() => onOlder(nextCursor)} /> : null}
    </View> : null}
    {!cursor && onlineOrders ? <BuyerQuoteCode accessToken={accessToken} now={now} /> : null}
  </View>;
}

const styles = StyleSheet.create({
  entry: { paddingVertical: spacing.md, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.line },
  pressed: { opacity: 0.65 },
  attention: { color: palette.danger },
});
