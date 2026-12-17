import { useCallback, useState } from 'react';
import { router } from 'expo-router';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { createApiClient } from '@/api';
import { useAuth } from '@/auth';
import { useFeatureFlags } from '@/config';
import type { CommerceOrderView } from '@/contracts/commerce';
import { Icon, colors, radius, spacing } from '@/design-system';
import { OrderProgress } from '@/features/order-tracking/order-progress-view';
import { useOrderTracking } from '@/features/order-tracking/tracking-provider';
import { Action, palette, ui } from '@/features/profile/ui';
import { getOrderStatus } from './order-status';
import { orderDate, useOrderResource } from './order-ui';

export function ActiveOrderCard() {
  const { onlineOrders } = useFeatureFlags();
  const { session, accessToken } = useAuth();
  if (!onlineOrders || !session || !accessToken) return null;
  return <ActiveOrder key={session.user.id} buyerId={session.user.id} accessToken={accessToken} />;
}

function ActiveOrder({ buyerId, accessToken }: { buyerId: string; accessToken: string }) {
  const { feed } = useOrderTracking();
  const trackingRevision = feed?.orders.map(({ id, version, ended, overdue }) => `${id}:${version}:${ended}:${overdue}`).join(',');
  const { data, now } = useOrderResource(useCallback(async () => {
    // Ask the server for the highest-priority active order when the live feed changes.
    void trackingRevision;
    const { order } = await createApiClient({ accessToken }).getActiveCommerceOrder();
    return order?.buyerUserId === buyerId ? order : null;
  }, [accessToken, buyerId, trackingRevision]));
  if (!data) return null;
  return <OrderDisclosure key={data.id} order={data} now={now} />;
}

function OrderDisclosure({ order, now }: { order: CommerceOrderView; now: number }) {
  const [expanded, setExpanded] = useState(false);
  const status = getOrderStatus(order, now);
  const name = order.merchantName || order.quote.items[0]?.name || order.reference;
  const attention = status.tone === 'attention';
  const progress = {
    method: order.quote.fulfilment.method,
    timing: order.quote.payment.timing,
    confirmed: order.acceptedQuoteRevision !== null,
    paymentConfirmed: order.payment === 'acknowledged',
    handedOver: order.fulfilment === 'handed_over',
    completed: order.completedAt !== null,
  };

  return <View style={styles.card}>
    <Pressable accessibilityRole="button" accessibilityLabel={`Active order from ${name}. ${status.title}`}
      accessibilityState={{ expanded }} accessibilityHint={expanded ? 'Hide order details' : 'Show order details'}
      onPress={() => setExpanded(open => !open)} style={({ pressed }) => [styles.toggle, pressed && styles.pressed]}>
      <View style={ui.row}>
        <View style={styles.icon}><Icon name="shopping-bag" color={palette.teal} size={18} /></View>
        <View style={styles.info}>
          <Text style={ui.title}>{name}</Text>
          <Text style={[ui.meta, attention && styles.attention]}>{status.title}</Text>
        </View>
        <Icon name={expanded ? 'chevron-up' : 'chevron-down'} color={colors.muted} size={20} />
      </View>
      {!expanded ? <OrderProgress progress={progress} attention={attention} compact /> : null}
    </Pressable>
    {expanded ? <View style={styles.details}>
      <OrderProgress progress={progress} attention={attention} />
      <View style={styles.footer}>
        <View style={styles.info}>
          <Text style={ui.meta}>{order.reference}</Text>
          {status.deadline ? <Text style={ui.meta}>{status.deadlineLabel ?? 'Deadline'} {orderDate(status.deadline)}</Text> : null}
        </View>
        <Action primary label="View order" icon="arrow-right"
          onPress={() => router.push({ pathname: '/profile/orders/[id]', params: { id: order.id } })} />
      </View>
    </View> : null}
  </View>;
}

const styles = StyleSheet.create({
  card: { marginHorizontal: spacing.lg, marginBottom: spacing.lg, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.line, borderRadius: radius.md, backgroundColor: colors.white },
  toggle: { padding: spacing.md, gap: spacing.md },
  pressed: { opacity: 0.7 },
  icon: { backgroundColor: palette.tint, width: 36, height: 36, borderRadius: radius.sm, alignItems: 'center', justifyContent: 'center' },
  info: { flex: 1, minWidth: 0 },
  attention: { color: colors.danger },
  details: { padding: spacing.md, paddingTop: spacing.xs, gap: spacing.md },
  footer: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: spacing.md, paddingTop: spacing.md, borderTopWidth: StyleSheet.hairlineWidth, borderColor: colors.line },
});
