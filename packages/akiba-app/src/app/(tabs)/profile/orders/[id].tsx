import { useCallback, type ReactNode } from 'react';
import { router, useLocalSearchParams } from 'expo-router';
import { RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native';
import { ApiRequestError, createApiClient } from '@/api';
import { useAuth } from '@/auth';
import { MilesAmount } from '@/components/miles-amount';
import { commerceOrderIdPattern, type CommerceOrderView } from '@/contracts/commerce';
import { Icon, colors } from '@/design-system';
import { DeliveryPinDirections } from '@/features/orders/delivery-location';
import { OrderHandover } from '@/features/orders/order-handover';
import { OrderCase } from '@/features/orders/order-case';
import { OrderResolution } from '@/features/orders/order-resolution';
import { canAddReportedPaymentCode, getOrderReward, getOrderStatus, issueLabels, paymentLabels } from '@/features/orders/order-status';
import { money, orderDate, OrderFact, OrderHeader, useOrderResource } from '@/features/orders/order-ui';
import { OrderPayment } from '@/features/orders/order-payment';
import { ReviewOrderTerms } from '@/features/orders/review-terms';
import { Action, Card, Loading, Notice, palette, ui } from '@/features/profile/ui';

const orderHistory = '/profile?tab=activity&section=orders';

export default function OrderDetailScreen() {
  const { session, accessToken } = useAuth();
  const { id } = useLocalSearchParams<{ id: string }>();
  if (!session || !accessToken) return null;
  return <OrderDetail key={`${session.user.id}:${id}`} buyerId={session.user.id} accessToken={accessToken} id={id} />;
}

function OrderDetail({ buyerId, accessToken, id }: { buyerId: string; accessToken: string; id: string }) {
  const { data, setData, loading, error, reload, now } = useOrderResource(useCallback(async () => {
    if (typeof id !== 'string' || !commerceOrderIdPattern.test(id)) return { order: null };
    try {
      const { order } = await createApiClient({ accessToken }).getCommerceOrder(id);
      return { order: order.buyerUserId === buyerId && order.id === id.toLowerCase() ? order : null };
    } catch (error) {
      if (error instanceof ApiRequestError && [401, 403, 404].includes(error.status)) return { order: null };
      throw error;
    }
  }, [accessToken, buyerId, id]));

  return <ScrollView style={ui.screen} contentContainerStyle={[ui.page, ui.stack]} keyboardShouldPersistTaps="handled"
    refreshControl={<RefreshControl refreshing={loading && !!data} onRefresh={reload} tintColor={palette.teal} />}>
    <OrderHeader title="Order details" backLabel="Back to order history" backTo={orderHistory} />
    {loading && !data ? <Loading /> : null}
    {error ? <Notice error title="Couldn't refresh this order" body={data?.order ? 'Showing the last loaded status.' : 'Check your connection and try again.'} action="Retry" onAction={reload} /> : null}
    {data?.order === null ? <Notice title="Order unavailable" body="Open your order history to find an order on this account." action="Order history" onAction={() => router.dismissTo(orderHistory)} /> : null}
    {data?.order ? <OrderSummary order={data.order} now={now} showQuote={data.order.agreement !== 'awaiting_buyer'}>
      <OrderCase key={data.order.issue?.id ?? data.order.id} order={data.order} accessToken={accessToken} unavailable={loading || error}
        onChange={(order) => { setData({ order }); void reload(); }} onRefresh={() => void reload()} />
      <OrderResolution order={data.order} now={now} accessToken={accessToken} unavailable={loading || error}
        onChange={(order) => { setData({ order }); void reload(); }} onRefresh={() => void reload()} />
      <OrderPayment key={data.order.id} order={data.order} now={now} accessToken={accessToken}
        unavailable={loading || error} onChange={(order) => { setData({ order }); void reload(); }}
        onRefresh={() => void reload()} />
      <OrderHandover order={data.order} accessToken={accessToken} unavailable={loading || error}
        onChange={(order) => { setData({ order }); void reload(); }} onRefresh={() => void reload()} />
    </OrderSummary> : null}
    {data?.order?.agreement === 'awaiting_buyer' ? (
      <ReviewOrderTerms key={`${data.order.id}:${data.order.quoteRevision}`} order={data.order} now={now}
        accessToken={accessToken} unavailable={loading || error} onChange={(order) => { setData({ order }); void reload(); }}
        onRefresh={() => void reload()} />
    ) : null}
  </ScrollView>;
}

function OrderSummary({ order, now, showQuote, children }: { order: CommerceOrderView; now: number; showQuote: boolean; children: ReactNode }) {
  const status = getOrderStatus(order, now);
  const reward = getOrderReward(order);
  const { quote, issue } = order;
  const attention = status.tone === 'attention';
  const statusColor = attention ? colors.danger : palette.teal;
  return <>
    <View accessibilityLiveRegion="polite" style={[styles.status, attention && styles.attention]}>
      <View style={ui.row}>
        <Icon name={attention ? 'alert-circle' : status.tone === 'complete' ? 'check-circle' : 'clock'} size={22} color={statusColor} />
        <Text accessibilityRole="header" style={[ui.heading, ui.flex, { color: statusColor }]}>{status.title}</Text>
      </View>
      <Text style={ui.body}>{status.description}</Text>
      {order.agreement === 'rejected' && order.rejectionReason ? <Text style={ui.body}>{order.rejectionReason}</Text> : null}
      {status.deadline ? <Text style={ui.meta}>{status.deadlineLabel ?? 'Deadline'} {orderDate(status.deadline)}</Text> : null}
    </View>
    {children}
    {showQuote ? <Card>
      <Text accessibilityRole="header" style={ui.title}>Order {order.reference}</Text>
      {quote.items.map(item => <View key={item.variantId ?? item.productId} style={ui.row}>
        <Text style={[ui.body, ui.flex]}>{item.quantity} × {item.name}</Text>
        <Text style={ui.body}>{money(item.quantity * item.priceMinor)}</Text>
      </View>)}
      {quote.discountMinor > 0 ? <View style={ui.row}><Text style={[ui.body, ui.flex]}>Voucher</Text><Text style={ui.body}>−{money(quote.discountMinor)}</Text></View> : null}
      {quote.fulfilment.method === 'delivery' ? <View style={ui.row}><Text style={[ui.body, ui.flex]}>Delivery</Text><Text style={ui.body}>{money(quote.deliveryMinor)}</Text></View> : null}
      <View style={[ui.row, styles.total]}><Text style={[ui.title, ui.flex]}>Total</Text><Text style={ui.title}>{money(quote.totalMinor)}</Text></View>
    </Card> : null}
    {showQuote ? <Card>
      {quote.fulfilment.method === 'pickup' ? <>
        <OrderFact label="Pickup location" value={order.pickupLocation?.name ?? 'Pickup'} />
        {order.pickupLocation?.address ? <Text style={ui.body}>{order.pickupLocation.address}</Text> : null}
      </> : <>
        <OrderFact label="Delivery address" value={quote.fulfilment.address ?? 'Delivery'} />
        {quote.fulfilment.deliveryPin ? <DeliveryPinDirections pin={quote.fulfilment.deliveryPin} /> : null}
      </>}
      {quote.fulfilment.instructions ? <OrderFact label="Handover instructions" value={quote.fulfilment.instructions} /> : null}
      <OrderFact label={quote.payment.instrument === 'cash' ? 'Cash payment' : 'M-Pesa payment'}
        value={order.agreement === 'agreed' && quote.totalMinor === 0 ? 'No payment due' :
          canAddReportedPaymentCode(order) ? 'Transaction code needed' : paymentLabels[order.payment]} />
      {reward.amount === undefined ? <OrderFact label="Reward" value={reward.label} /> : <View>
        <Text style={ui.meta}>Reward</Text>
        <View style={ui.row}>
          <MilesAmount amount={reward.amount} color={palette.teal} />
          <Text style={ui.body}>{reward.label}</Text>
        </View>
      </View>}
      {issue ? <OrderFact label="Support case" value={issueLabels[order.issueState]} /> : null}
    </Card> : null}
    {order.agreement === 'expired' ? <Action label="Browse merchants" onPress={() => router.push('/merchants')} /> : null}
    {attention || issue ? <Action label="Get help" onPress={() => router.push('/profile/settings')} /> : null}
  </>;
}

const styles = StyleSheet.create({
  status: { backgroundColor: palette.tint, borderRadius: 16, padding: 16, gap: 10 },
  attention: { backgroundColor: colors.dangerTint },
  total: { paddingTop: 10, borderTopWidth: 1, borderTopColor: colors.line },
});
