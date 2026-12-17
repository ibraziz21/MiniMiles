import { useCallback, useRef, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { colors } from '@/design-system';
import { ApiRequestError, createApiClient, readApiErrorEnvelope } from '@/api';
import { createRequestId } from '@/api/client';
import type { CommerceOrderView } from '@/contracts/commerce';
import { Action, Card, palette, ui } from '@/features/profile/ui';
import { useProfileResource } from '@/features/profile/use-profile-resource';
import { formatKes } from './cart';
import { DeliveryPinDirections } from './delivery-location';
import { orderDate } from './order-ui';

type Decision = 'accept_quote' | 'decline_quote';
const terminalFailures = new Set(['STALE_VERSION', 'STALE_QUOTE', 'QUOTE_EXPIRED', 'ACTION_NOT_ALLOWED', 'INVALID_PAYLOAD']);

export function ReviewOrderTerms({ order, now, accessToken, unavailable, onChange, onRefresh }: {
  order: CommerceOrderView;
  now: number;
  accessToken: string;
  unavailable: boolean;
  onChange: (order: CommerceOrderView) => void;
  onRefresh: () => void;
}) {
  const [confirmation, setConfirmation] = useState<Decision | null>(null);
  const [pending, setPending] = useState<Decision | null>(null);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState('');
  const [voucherId, setVoucherId] = useState<string | null>(null);
  const attempt = useRef<{ decision: Decision; key: string; aggregateVersion: number; quoteRevision: number;
    voucherId?: string; expectedVoucherDiscountMinor?: number } | null>(null);
  const inFlight = useRef(false);
  const due = order.deadlines.quote;
  const deadlinePassed = !due || Date.parse(due) <= now;
  const { quote, previousQuote } = order;
  const merchantQuote = order.source === 'merchant_quote';
  const voucherRead = useProfileResource(useCallback(() => merchantQuote
    ? createApiClient({ accessToken }).getCommerceQuoteVouchers(order.id) : Promise.resolve(null), [accessToken, merchantQuote, order.id]));
  const vouchers = voucherRead.data?.quoteRevision === order.quoteRevision ? voucherRead.data.vouchers : [];
  const selectedVoucher = vouchers.find(item => item.id === voucherId);
  const total = quote.totalMinor - (selectedVoucher?.discountMinor ?? 0);
  const canAccept = !deadlinePassed && !unavailable && (!voucherId || !!selectedVoucher) && order.allowedActions.includes('accept_quote');
  const canDecline = !deadlinePassed && !unavailable && order.allowedActions.includes('decline_quote');

  async function respond(decision: Decision) {
    const request = attempt.current;
    if (inFlight.current || (request && request.decision !== decision)) return;
    if (!request && (decision === 'accept_quote' ? !canAccept : !canDecline)) return;
    const submitted = request ?? { decision, key: createRequestId(), aggregateVersion: order.aggregateVersion, quoteRevision: order.quoteRevision,
      ...(decision === 'accept_quote' && selectedVoucher ? { voucherId: selectedVoucher.id, expectedVoucherDiscountMinor: selectedVoucher.discountMinor } : {}),
    };
    attempt.current = submitted;
    inFlight.current = true;
    setSaving(true);
    setConfirmation(null);
    setPending(decision);
    setMessage('');
    try {
      const result = await createApiClient({ accessToken }).respondToCommerceQuote(order.id, decision, submitted, submitted.key);
      if (result.order.id !== order.id || result.order.buyerUserId !== order.buyerUserId || result.order.merchantId !== order.merchantId) {
        throw new Error('This response does not match your order.');
      }
      attempt.current = null;
      setPending(null);
      onChange(result.order);
    } catch (error) {
      const code = readApiErrorEnvelope(error)?.code;
      if (code === 'VOUCHER_INELIGIBLE' || code === 'CHECKOUT_CHANGED') {
        attempt.current = null;
        setPending(null);
        setVoucherId(null);
        setMessage('The voucher changed or is unavailable. Review the total before accepting.');
        void voucherRead.reload();
      } else if (error instanceof ApiRequestError && (terminalFailures.has(code ?? '') || error.status === 404)) {
        attempt.current = null;
        setPending(null);
        setMessage('These terms have changed or expired. Refresh to see the latest order.');
        onRefresh();
      } else {
        setMessage('We couldn’t confirm your response. Retry to check the same decision.');
      }
    } finally {
      inFlight.current = false;
      setSaving(false);
    }
  }

  return <>
    {quote.revisionReason ? <Card>
      <Text accessibilityRole="header" style={ui.title}>Why the merchant updated your order</Text>
      <Text style={ui.body}>{quote.revisionReason}</Text>
    </Card> : null}
    <Card>
      <Text accessibilityRole="header" style={ui.title}>{previousQuote ? 'Order summary comparison' : 'Order terms'}</Text>
      <View style={styles.columns}>
        {previousQuote ? <QuoteColumn label="Previous terms" quote={previousQuote} /> : null}
        <QuoteColumn label={previousQuote ? 'Revised terms' : 'Offered terms'}
          quote={{ ...quote, fulfilmentDueAt: quote.fulfilmentDueAt ?? order.deadlines.fulfilment }} current />
      </View>
      {quote.fulfilment.address ? <Text style={ui.body}>Deliver to {quote.fulfilment.address}</Text> : null}
      {quote.fulfilment.method === 'delivery' && quote.fulfilment.deliveryPin ? <DeliveryPinDirections pin={quote.fulfilment.deliveryPin} /> : null}
      {order.pickupLocation ? <Text style={ui.body}>Collect at {order.pickupLocation.name}{order.pickupLocation.address ? ` · ${order.pickupLocation.address}` : ''}</Text> : null}
      {quote.fulfilment.instructions ? <Text style={ui.body}>{quote.fulfilment.instructions}</Text> : null}
    </Card>
    {!confirmation && !pending && (vouchers.length > 0 || voucherId) ? <Card>
      <Text accessibilityRole="header" style={ui.title}>Apply an eligible voucher</Text>
      {[{ id: null, title: 'No voucher', discountMinor: 0 }, ...vouchers].map(option => <Pressable key={option.id ?? 'none'}
        accessibilityRole="radio" accessibilityState={{ selected: option.id === voucherId }}
        onPress={() => { setVoucherId(option.id); setMessage(''); }} style={[styles.voucher, option.id === voucherId && styles.current]}>
        <Text style={[ui.body, ui.flex]}>{option.title}</Text>
        {option.discountMinor > 0 ? <Text style={ui.title}>−{formatKes(option.discountMinor)}</Text> : null}
      </Pressable>)}
    </Card> : null}
    <Card>
      {confirmation ? (
        <>
          <Text accessibilityRole="header" style={ui.title}>{confirmation === 'accept_quote' ? 'Accept these terms?' : 'Decline this order?'}</Text>
          <Text style={ui.body}>{confirmation === 'accept_quote'
            ? (total > 0 ? `Your agreed total will be ${formatKes(total)}. You pay the merchant directly.` : 'Your voucher covers the full order.')
            : 'Declining closes this order and releases any voucher held for it.'}</Text>
          <Action label={confirmation === 'accept_quote' ? 'Confirm acceptance' : 'Confirm decline'} primary
            disabled={confirmation === 'accept_quote' ? !canAccept : !canDecline} onPress={() => void respond(confirmation)} />
          <Action label="Keep reviewing" onPress={() => setConfirmation(null)} />
        </>
      ) : pending ? (
        <Action label={saving ? 'Sending response…' : 'Retry response'} primary disabled={saving} onPress={() => void respond(pending)} />
      ) : (
        <>
          <Action label={`Accept ${formatKes(total)}`} primary icon="check" disabled={!canAccept}
            onPress={() => { setMessage(''); setConfirmation('accept_quote'); }} />
          <Action label="Decline order" disabled={!canDecline} onPress={() => { setMessage(''); setConfirmation('decline_quote'); }} />
        </>
      )}
      {message ? <Text accessibilityLiveRegion="polite" style={styles.error}>{message}</Text> : null}
      {deadlinePassed ? <Text style={ui.meta}>The response deadline has passed.</Text> : null}
    </Card>
  </>;
}

function QuoteColumn({ label, quote, current }: { label: string; quote: CommerceOrderView['quote']; current?: boolean }) {
  return <View style={[styles.column, current && styles.current]}>
    <Text style={ui.meta}>{label}</Text>
    <Text style={ui.heading}>{formatKes(quote.totalMinor)}</Text>
    {quote.items.map((item) => <View key={item.variantId ?? item.productId} style={styles.line}>
      <Text style={ui.body}>{item.quantity} × {item.name}</Text>
      <Text style={ui.meta}>{formatKes(item.quantity * item.priceMinor)}</Text>
    </View>)}
    {quote.fulfilment.method === 'delivery' ? <Text style={ui.body}>Delivery {formatKes(quote.deliveryMinor)}</Text> : <Text style={ui.body}>Pickup</Text>}
    {quote.discountMinor > 0 ? <Text style={ui.body}>Voucher −{formatKes(quote.discountMinor)}</Text> : null}
    <Text style={ui.meta}>{quote.fulfilmentDueAt
      ? `${quote.fulfilment.method === 'pickup' ? 'Ready' : 'Dispatch'} by ${orderDate(quote.fulfilmentDueAt)}` : 'Timing to be confirmed'}</Text>
  </View>;
}

const styles = StyleSheet.create({
  columns: { flexDirection: 'row', flexWrap: 'wrap', gap: 10 },
  column: { flexGrow: 1, flexBasis: 135, minWidth: 0, backgroundColor: colors.white, borderRadius: 12, padding: 10, gap: 5 },
  current: { backgroundColor: palette.tint },
  line: { paddingBottom: 4 },
  voucher: { flexDirection: 'row', alignItems: 'center', gap: 8, minHeight: 44, padding: 10, borderRadius: 10 },
  error: { ...ui.body, color: palette.danger },
});
