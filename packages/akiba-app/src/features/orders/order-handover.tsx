import { useCallback, useRef, useState } from 'react';
import { useFocusEffect } from 'expo-router';
import { StyleSheet, Text, TextInput, View } from 'react-native';
import { ApiRequestError, createApiClient, readApiErrorEnvelope } from '@/api';
import { createRequestId } from '@/api/client';
import type { BuyerHandoverAction, CommerceOrderView } from '@/contracts/commerce';
import { fontFamily, colors } from '@/design-system';
import { Action, Card, palette, Pills, ui } from '@/features/profile/ui';
import { money, orderDate, OrderFact } from './order-ui';

type Attempt = { input: BuyerHandoverAction; version: number; key: string };
type ProblemType = Extract<BuyerHandoverAction, { action: 'open_issue' }>['type'];
const problemTypes: { value: ProblemType; label: string }[] = [
  { value: 'non_delivery', label: 'Order missing' }, { value: 'item_problem', label: 'Item problem' }, { value: 'other', label: 'Something else' },
];

export function OrderHandover({ order, unavailable, accessToken, onChange, onRefresh }: {
  order: CommerceOrderView; unavailable: boolean; accessToken: string;
  onChange: (order: CommerceOrderView) => void; onRefresh: () => void;
}) {
  const [pin, setPin] = useState('');
  const [loadingPin, setLoadingPin] = useState(false);
  const [pinError, setPinError] = useState('');
  const [form, setForm] = useState<'confirm_receipt' | 'open_issue' | null>(null);
  const [problemType, setProblemType] = useState<ProblemType>('other');
  const [reason, setReason] = useState('');
  const [attempt, setAttempt] = useState<Attempt | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const pinRequest = useRef(0);
  const busy = useRef(false);
  const { quote, fulfilment, deadlines } = order;
  const pickup = quote.fulfilment.method === 'pickup';
  const active = order.agreement === 'agreed' && !order.completedAt && ['ready_for_pickup', 'dispatched'].includes(fulfilment);
  const canConfirm = active && order.allowedActions.includes('confirm_receipt');
  const canReport = order.agreement === 'agreed' && order.allowedActions.includes('open_issue');
  const cashDue = active && quote.payment.instrument === 'cash' && order.payment !== 'acknowledged';
  const completionNotice = active && !pickup && order.issueState !== 'open' && order.issueState !== 'closed_unresolved' &&
    order.timeline.some(({ type }) => type === 'commerce.completion_due') ? deadlines.completion : null;

  useFocusEffect(useCallback(() => () => {
    pinRequest.current += 1;
    setPin('');
    setLoadingPin(false);
    setPinError('');
  }, []));

  async function revealPin() {
    const request = ++pinRequest.current;
    setLoadingPin(true);
    setPinError('');
    try {
      const result = await createApiClient({ accessToken }).getCommerceHandoverPin(order.id);
      if (request === pinRequest.current) setPin(result.pin);
    } catch (failure) {
      if (request !== pinRequest.current) return;
      setPinError(failure instanceof ApiRequestError && failure.status === 404
        ? 'The PIN is unavailable. You can confirm receipt here once you have the order.' : 'Couldn’t load the PIN. Try again.');
    } finally {
      if (request === pinRequest.current) setLoadingPin(false);
    }
  }

  async function send(next: Attempt) {
    if (busy.current) return;
    busy.current = true;
    setSaving(true);
    setAttempt(next);
    setError('');
    setMessage('');
    try {
      const result = await createApiClient({ accessToken }).recordCommerceHandover(order.id, next.version, next.input, next.key);
      setAttempt(null);
      setForm(null);
      setReason('');
      setPin('');
      pinRequest.current += 1;
      setLoadingPin(false);
      setMessage(next.input.action === 'confirm_receipt' ? 'Receipt confirmed.' : 'Problem reported to Akiba.');
      onChange(result.order);
    } catch (failure) {
      if (failure instanceof ApiRequestError && [400, 403, 404, 409].includes(failure.status)) {
        setAttempt(null);
        setError(readApiErrorEnvelope(failure)?.code === 'REFUND_WINDOW_CLOSED'
          ? 'The window for reporting this problem through Akiba has closed.' : 'The order may have changed. Check its latest status before trying again.');
        onRefresh();
      } else {
        setError('Couldn’t confirm the update. Retry to check the same submission.');
      }
    } finally {
      busy.current = false;
      setSaving(false);
    }
  }

  function begin(input: BuyerHandoverAction) {
    if (!unavailable && !attempt) void send({ input, version: order.aggregateVersion, key: createRequestId() });
  }

  const disabled = unavailable || saving || Boolean(attempt);
  const showReceiptForm = form === 'confirm_receipt' && canConfirm;
  const showProblemForm = form === 'open_issue' && canReport;
  return <>
    {cashDue ? <Card>
      <OrderFact label="Cash due at handover" value={money(quote.totalMinor)} />
      <Text style={ui.body}>Pay the merchant directly. The merchant records the cash received.</Text>
    </Card> : null}
    {canConfirm ? <Card>
      <Text accessibilityRole="header" style={ui.title}>{pickup ? 'Pickup PIN' : 'Delivery PIN'}</Text>
      <Text style={ui.body}>Share the PIN with the merchant only after you receive and check your order.</Text>
      {pin && !unavailable ? <>
        <View accessible accessibilityLabel={`Handover PIN ${pin.split('').join(' ')}`} style={styles.digits}>
          {pin.split('').map((digit, index) => <Text key={index} importantForAccessibility="no" style={styles.digit}>{digit}</Text>)}
        </View>
        <Action label="Hide handover PIN" onPress={() => setPin('')} />
      </> : <Action label={loadingPin ? 'Loading PIN…' : 'Show handover PIN'} disabled={disabled || loadingPin} onPress={() => void revealPin()} />}
      {pinError ? <Text accessibilityRole="alert" style={ui.body}>{pinError}</Text> : null}
    </Card> : null}
    {completionNotice ? <Card>
      <Text style={ui.title}>Delivery confirmation reminder</Text>
      <Text style={ui.body}>This order is due to complete automatically on {orderDate(completionNotice)}. Report a problem if you haven’t received it.</Text>
    </Card> : null}
    {showReceiptForm && !attempt ? <Card>
      <Text accessibilityRole="header" style={ui.title}>{pickup ? 'Confirm collection' : 'Confirm receipt'}</Text>
      <Text style={ui.body}>Confirm once you have received and checked the order.{order.payment !== 'acknowledged' ? ' The merchant still needs to confirm your payment.' : ''}</Text>
      <Action primary label={pickup ? 'Confirm collection' : 'Confirm receipt'} disabled={disabled} onPress={() => begin({ action: 'confirm_receipt' })} />
      <Action label="Back" onPress={() => setForm(null)} />
    </Card> : null}
    {showProblemForm && !attempt ? <Card>
      <Text accessibilityRole="header" style={ui.title}>Report an order problem</Text>
      <Pills options={problemTypes} value={problemType} onChange={setProblemType} />
      <TextInput accessibilityLabel="Describe the order problem" placeholder="Describe what happened" placeholderTextColor={palette.muted}
        multiline maxLength={1000} style={styles.note} value={reason} onChangeText={setReason} editable={!disabled} />
      <Action primary label="Send problem report" disabled={disabled || !reason.trim()} onPress={() => begin({ action: 'open_issue', type: problemType, reason: reason.trim() })} />
      <Action label="Back" onPress={() => setForm(null)} />
    </Card> : null}
    {!showReceiptForm && !showProblemForm && !attempt ? <>
      {canConfirm ? <Action primary label={pickup ? 'I collected it' : 'I received it'} disabled={disabled} onPress={() => { setError(''); setForm('confirm_receipt'); }} /> : null}
      {canReport ? <Action label="Report a problem" disabled={disabled} onPress={() => {
        setProblemType(order.receiptConfirmedAt ? 'item_problem' : pickup ? 'other' : 'non_delivery');
        setError(''); setForm('open_issue');
      }} /> : null}
    </> : null}
    {attempt ? <Action label={saving ? 'Saving order update…' : 'Retry order update'} disabled={saving} onPress={() => void send(attempt)} /> : null}
    {message ? <Text accessibilityLiveRegion="polite" style={ui.body}>{message}</Text> : null}
    {error ? <Text accessibilityRole="alert" style={[ui.body, { color: palette.danger }]}>{error}</Text> : null}
  </>;
}

const styles = StyleSheet.create({
  digits: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, justifyContent: 'center' },
  digit: { minWidth: 45, paddingHorizontal: 8, paddingVertical: 10, textAlign: 'center', backgroundColor: palette.tint,
    borderRadius: 10, color: palette.teal, fontFamily: fontFamily.sansBold, fontSize: 25 },
  note: { minHeight: 90, padding: 12, borderWidth: 1, borderColor: colors.line, borderRadius: 10,
    color: palette.ink, fontFamily: fontFamily.sans, fontSize: 16, textAlignVertical: 'top' },
});
