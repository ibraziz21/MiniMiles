import { useRef, useState } from 'react';
import { StyleSheet, Text, TextInput, View } from 'react-native';
import { ApiRequestError, createApiClient, readApiErrorEnvelope } from '@/api';
import { createRequestId } from '@/api/client';
import type { BuyerResolutionAction, CommerceOrderView } from '@/contracts/commerce';
import { fontFamily, colors } from '@/design-system';
import { Action, Card, palette, ui } from '@/features/profile/ui';
import { orderDate, OrderFact } from './order-ui';

type Attempt = { input: BuyerResolutionAction; version: number; key: string };
const outcomes = {
  accept_extension: 'New deadline accepted.',
  cancel: 'Order cancelled.',
  request_cancellation: 'Cancellation request sent to Akiba.',
};

export function OrderResolution({ order, now, accessToken, unavailable, onChange, onRefresh }: {
  order: CommerceOrderView; now: number; accessToken: string; unavailable: boolean;
  onChange: (order: CommerceOrderView) => void; onRefresh: () => void;
}) {
  const [form, setForm] = useState<'cancel' | 'request_cancellation' | null>(null);
  const [reason, setReason] = useState('');
  const [pending, setPending] = useState<Attempt | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const busy = useRef(false);
  const extension = order.deadlineExtension;
  const canAccept = extension && !extension.acceptedAt && Date.parse(extension.proposedDueAt) > now &&
    order.allowedActions.includes('accept_extension');
  const canCancel = order.allowedActions.includes('cancel');
  const canRequest = order.allowedActions.includes('request_cancellation');
  const showForm = !pending && ((form === 'cancel' && canCancel) || (form === 'request_cancellation' && canRequest));
  const disabled = unavailable || saving || Boolean(pending);
  const currentLabel = extension?.deadlineType === 'collection' ? 'Current collection deadline' :
    order.quote.fulfilment.method === 'delivery' ? 'Current dispatch deadline' : 'Current pickup-ready deadline';

  async function send(attempt: Attempt) {
    if (busy.current) return;
    busy.current = true;
    setSaving(true);
    setPending(attempt);
    setError('');
    setMessage('');
    try {
      const result = await createApiClient({ accessToken }).resolveCommerceOrder(order.id, attempt.version, attempt.input, attempt.key);
      if (result.order.id !== order.id || result.order.buyerUserId !== order.buyerUserId) throw new Error('Order response mismatch');
      setPending(null);
      setForm(null);
      setReason('');
      setMessage(outcomes[attempt.input.action]);
      onChange(result.order);
    } catch (failure) {
      if (failure instanceof ApiRequestError && [400, 403, 404, 409].includes(failure.status)) {
        setPending(null);
        const code = readApiErrorEnvelope(failure)?.code;
        setError(code === 'EXTENSION_EXPIRED' ? 'This proposed deadline is no longer available.' :
          code === 'PAYMENT_REVIEW_REQUIRED' ? 'The order now needs a cancellation review. Check the latest status.' :
            'The order may have changed. Check its latest status before trying again.');
        onRefresh();
      } else {
        setError('Couldn’t confirm the update. Retry to check the same submission.');
      }
    } finally {
      busy.current = false;
      setSaving(false);
    }
  }

  function submit(input: BuyerResolutionAction) {
    if (!disabled) void send({ input, version: order.aggregateVersion, key: createRequestId() });
  }

  return <>
    {extension && (canAccept || extension.acceptedAt) ? <Card>
      <Text accessibilityRole="header" style={ui.title}>{extension.acceptedAt ? 'Deadline updated' : 'The merchant proposed a new deadline'}</Text>
      <View style={styles.deadlines}>
        <OrderFact label={extension.acceptedAt ? 'Previous deadline' : currentLabel} value={orderDate(extension.previousDueAt)} />
        <OrderFact label={extension.acceptedAt ? 'Accepted deadline' : 'Proposed deadline'} value={orderDate(extension.proposedDueAt)} />
      </View>
      <OrderFact label="Merchant’s reason" value={extension.reason} />
      {canAccept && !pending ? <>
        <Text style={ui.body}>Your current deadline stays in effect until you accept the new time.</Text>
        <Action primary label="Accept new deadline" disabled={disabled} onPress={() => submit({ action: 'accept_extension', extensionId: extension.id })} />
      </> : null}
    </Card> : null}
    {order.issueState === 'open' && order.cancellationReason ? <Card>
      <OrderFact label="Cancellation reason" value={order.cancellationReason} />
    </Card> : null}
    {showForm ? <Card>
      <Text accessibilityRole="header" style={ui.title}>{form === 'cancel' ? 'Cancel this order?' : 'Request cancellation'}</Text>
      <Text style={ui.body}>{form === 'cancel' ? 'This closes the order and releases any stock or voucher held for it.' :
        'Akiba will review the request with the merchant. Check this order for updates.'}</Text>
      {form === 'cancel' && order.agreement === 'agreed' && order.quote.payment.instrument === 'mpesa' ?
        <Text style={ui.body}>If you already paid, report the payment from this order before cancelling.</Text> : null}
      {form === 'request_cancellation' ? <TextInput accessibilityLabel="Reason for cancellation"
        placeholder="Why do you need to cancel?" placeholderTextColor={palette.muted} value={reason} onChangeText={setReason}
        multiline maxLength={1000} style={styles.note} editable={!disabled} /> : null}
      <Action primary label={form === 'cancel' ? 'Confirm cancellation' : 'Send cancellation request'}
        disabled={disabled || (form === 'request_cancellation' && !reason.trim())}
        onPress={() => form === 'cancel' ? submit({ action: 'cancel' }) : submit({ action: 'request_cancellation', reason: reason.trim() })} />
      <Action label="Back" onPress={() => { setForm(null); setError(''); }} />
    </Card> : null}
    {!showForm && !pending && (canCancel || canRequest) ? <Action label={canCancel ? 'Cancel order' : 'Request cancellation'}
      disabled={disabled} onPress={() => { setForm(canCancel ? 'cancel' : 'request_cancellation'); setError(''); }} /> : null}
    {pending ? <Action label={saving ? 'Saving order update…' : 'Retry order update'} disabled={saving} onPress={() => void send(pending)} /> : null}
    {message ? <Text accessibilityLiveRegion="polite" style={ui.body}>{message}</Text> : null}
    {error ? <Text accessibilityRole="alert" style={[ui.body, { color: palette.danger }]}>{error}</Text> : null}
  </>;
}

const styles = StyleSheet.create({
  deadlines: { backgroundColor: palette.tint, borderRadius: 12, padding: 12, gap: 12 },
  note: { minHeight: 90, padding: 12, borderWidth: 1, borderColor: colors.line, borderRadius: 10,
    color: palette.ink, fontFamily: fontFamily.sans, fontSize: 16, textAlignVertical: 'top' },
});
