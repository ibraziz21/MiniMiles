import { useRef, useState } from 'react';
import * as Clipboard from 'expo-clipboard';
import { StyleSheet, Text, TextInput, View } from 'react-native';
import { ApiRequestError, createApiClient, readApiErrorEnvelope } from '@/api';
import { createRequestId } from '@/api/client';
import { commerceMpesaDestinationSchema, commercePaymentReferenceSchema,
  type BuyerPaymentAction, type CommerceOrderView } from '@/contracts/commerce';
import { fontFamily, colors } from '@/design-system';
import { Action, Card, palette, ui } from '@/features/profile/ui';
import { formatKes } from './cart';
import { canAddReportedPaymentCode } from './order-status';
import { orderDate } from './order-ui';

type Attempt = { payment: BuyerPaymentAction; key: string; version: number };
const retryMessages: Record<string, string> = {
  STALE_VERSION: 'This order changed. Refresh before sending payment details again.',
  STALE_QUOTE: 'The agreed terms changed. Refresh before sending payment details.',
  REFERENCE_ALREADY_USED: 'This code has already been used. Check your M-Pesa confirmation message or report the payment.',
  PAYMENT_REFERENCE_UNCHANGED: 'Enter a different code from your M-Pesa confirmation, or report a problem with this payment.',
  PAYMENT_REVIEW_REQUIRED: 'The payment window ended. If you already paid, report the payment for follow-up.',
  SUBMISSION_LIMIT_REACHED: 'Both codes have been submitted. Check the latest order status for follow-up.',
  ACTION_NOT_ALLOWED: 'This payment action is no longer available. Check the latest order status.',
  INVALID_PAYLOAD: 'Check the payment details and try again.',
};

export function OrderPayment({ order, now, accessToken, unavailable, onChange, onRefresh }: {
  order: CommerceOrderView;
  now: number;
  accessToken: string;
  unavailable: boolean;
  onChange: (order: CommerceOrderView) => void;
  onRefresh: () => void;
}) {
  const [reference, setReference] = useState('');
  const [reportOpen, setReportOpen] = useState(false);
  const [reason, setReason] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [clipboardStatus, setClipboardStatus] = useState('');
  const [retry, setRetry] = useState<Attempt | null>(null);
  const working = useRef(false);

  const { quote, payment, agreement, allowedActions } = order;
  const isMpesa = quote.payment.instrument === 'mpesa';
  const history = order.paymentHistory ?? [];
  const reportedPaymentCanSubmit = canAddReportedPaymentCode(order);
  const correction = payment === 'needs_correction' || (reportedPaymentCanSubmit && history.some(({ state }) => state === 'rejected'));
  const atHandover = quote.payment.timing === 'at_handover';
  const handoverReady = ['dispatched', 'ready_for_pickup', 'handed_over'].includes(order.fulfilment);
  const onTime = atHandover || Boolean(order.deadlines.payment && Date.parse(order.deadlines.payment) > now);
  const checkoutReady = isMpesa && agreement === 'agreed' && order.acceptedQuoteRevision !== null &&
    quote.totalMinor > 0 && (!atHandover || handoverReady);
  const canSubmit = checkoutReady && allowedActions.includes('submit_reference') && (onTime || correction || reportedPaymentCanSubmit);
  const canReport = isMpesa && allowedActions.includes('report_payment_sent');
  const cancellationPending = order.issueState === 'open' && (order.cancellationReason || order.issue?.kind === 'cancellation');
  const canShowDestination = checkoutReady && payment === 'not_submitted' && onTime && !unavailable && !cancellationPending;
  const parsedDestination = commerceMpesaDestinationSchema.safeParse(quote.paymentInstructions);
  const validReference = commercePaymentReferenceSchema.safeParse(reference);
  const inReview = payment === 'submitted' || payment === 'issue_review';

  async function send(attempt: Attempt) {
    if (working.current) return;
    working.current = true;
    setSaving(true);
    setRetry(attempt);
    setError('');
    try {
      const { order: result } = await createApiClient({ accessToken })
        .submitCommercePayment(order.id, attempt.version, attempt.payment, attempt.key);
      if (result.id !== order.id || result.buyerUserId !== order.buyerUserId || result.merchantId !== order.merchantId) {
        throw new Error('This response does not match your order.');
      }
      setRetry(null);
      setReference('');
      setReason('');
      setReportOpen(false);
      onChange(result);
    } catch (problem) {
      const code = readApiErrorEnvelope(problem)?.code ?? '';
      const known = problem instanceof ApiRequestError && retryMessages[code];
      if (known) {
        setRetry(null);
        setError(known);
        if (['STALE_VERSION', 'STALE_QUOTE', 'ACTION_NOT_ALLOWED', 'PAYMENT_REVIEW_REQUIRED', 'SUBMISSION_LIMIT_REACHED'].includes(code)) onRefresh();
      } else {
        setError('We couldn’t confirm that your details were sent. Retry the same submission to check its status.');
      }
    } finally {
      working.current = false;
      setSaving(false);
    }
  }

  function start(action: BuyerPaymentAction) {
    if (unavailable || retry) return;
    void send({ payment: action, key: createRequestId(), version: order.aggregateVersion });
  }

  async function copy(value: string, name: string) {
    try {
      const copied = await Clipboard.setStringAsync(value);
      setClipboardStatus(copied ? `${name} copied.` : 'Couldn’t copy. You can select the value to copy it.');
    } catch {
      setClipboardStatus('Couldn’t copy. You can select the value to copy it.');
    }
  }

  async function paste() {
    try {
      const value = commercePaymentReferenceSchema.safeParse(await Clipboard.getStringAsync());
      if (value.success) { setReference(value.data); setClipboardStatus('Transaction code pasted.'); }
      else setClipboardStatus('Copy just the ten-character transaction code from your M-Pesa confirmation.');
    } catch {
      setClipboardStatus('Couldn’t read the clipboard. Enter the code from your M-Pesa confirmation.');
    }
  }

  if (!isMpesa || (!canSubmit && !canReport && !inReview && !history.length && !order.paymentReport && !retry && !canShowDestination &&
      !(agreement === 'agreed' && atHandover && payment === 'not_submitted'))) return null;

  return <>
    {canShowDestination && !retry && !reportOpen ? (
      <Card>
        <Text accessibilityRole="header" style={ui.title}>Pay the merchant in M-Pesa</Text>
        {parsedDestination.success ? <>
          <View style={[ui.row, styles.amountRow]}>
            <View style={ui.flex}>
              <Text style={ui.meta}>Agreed amount due</Text>
              <Text selectable style={styles.amount}>{formatKes(quote.totalMinor)}</Text>
            </View>
            <Action label="Copy" accessibilityLabel="Copy amount" onPress={() => void copy((quote.totalMinor / 100).toFixed(2), 'Amount')} />
          </View>
          <View style={styles.destination}>
            {'till' in parsedDestination.data ? (
              <CopyValue label="Buy Goods Till" value={parsedDestination.data.till} onCopy={copy} />
            ) : (
              <>
                <CopyValue label="PayBill business number" value={parsedDestination.data.paybill} onCopy={copy} />
                <CopyValue label="PayBill account" value={parsedDestination.data.account} onCopy={copy} />
              </>
            )}
            {parsedDestination.data.recipientName ? <Text style={ui.body}>Recipient {parsedDestination.data.recipientName}</Text> : null}
          </View>
          <Text style={ui.body}>Enter these details in M-Pesa and confirm the recipient there. Return here with the transaction code from your confirmation.</Text>
        </> : <Text style={ui.body}>The merchant’s payment details are unavailable. Contact the merchant before sending any money.</Text>}
      </Card>
    ) : null}

    {agreement === 'agreed' && atHandover && !handoverReady && payment === 'not_submitted' ? (
      <Card><Text style={ui.body}>M-Pesa payment is due at handover.</Text></Card>
    ) : null}

    {history.length > 0 || order.paymentReport ? (
      <Card>
        <Text accessibilityRole="header" style={ui.title}>Payment activity</Text>
        {order.paymentReport ? <View style={styles.activity}>
          <Text style={ui.title}>Payment reported</Text>
          <Text style={ui.meta}>{orderDate(order.paymentReport.reportedAt)}</Text>
          {order.paymentReport.reason ? <Text style={ui.body}>{order.paymentReport.reason}</Text> : null}
        </View> : null}
        {history.map((entry) => <View key={entry.sequence} style={styles.activity}>
          <Text style={ui.title}>{entry.sequence === 2 ? 'Corrected code' : 'Transaction code'} · ••••{entry.lastFour}</Text>
          <Text style={ui.meta}>{entry.state === 'acknowledged' ? 'Merchant acknowledged' : entry.state === 'rejected' ? 'Merchant rejected' : 'Sent to the merchant'} · {orderDate(entry.reviewedAt ?? entry.submittedAt)}</Text>
          {entry.reason ? <Text style={ui.body}>{entry.reason}</Text> : null}
        </View>)}
        {inReview ? <Action label="Refresh payment status" onPress={onRefresh} disabled={unavailable} /> : null}
      </Card>
    ) : inReview ? <Action label="Refresh payment status" onPress={onRefresh} disabled={unavailable} /> : null}

    {retry ? <Card>
      <Text accessibilityRole="header" style={ui.title}>Payment details pending</Text>
      <Action label={saving ? 'Sending…' : 'Retry sending payment details'} primary disabled={saving} onPress={() => void send(retry)} />
    </Card> : null}

    {!retry && canSubmit && !reportOpen ? <Card>
      <Text accessibilityRole="header" style={ui.title}>{correction ? 'Submit a corrected code' : 'M-Pesa transaction code'}</Text>
      <Text style={ui.body}>{correction ? 'You can correct the code once. A second rejection opens a support case.' :
        reportedPaymentCanSubmit ? 'Enter the ten-character code for the payment you already made.' : 'Enter the ten-character code from your M-Pesa confirmation.'}</Text>
      <View style={[ui.row, styles.amountRow]}>
        <TextInput
          accessibilityLabel={correction ? 'Corrected transaction code' : 'M-Pesa transaction code'}
          autoCapitalize="characters" autoCorrect={false} maxLength={32} value={reference} editable={!unavailable}
          onChangeText={(value) => { setReference(value.toUpperCase()); setError(''); }}
          placeholder="10-character code" placeholderTextColor={palette.muted} style={[styles.input, ui.flex]} />
        <Action label="Paste code" onPress={() => void paste()} disabled={unavailable} />
      </View>
      <Action label={correction ? 'Send corrected code' : 'Submit transaction code'} primary disabled={!validReference.success || unavailable}
        onPress={() => {
          if (validReference.success && order.acceptedQuoteRevision !== null) {
            start({ action: 'submit_reference', quoteRevision: order.acceptedQuoteRevision, reference: validReference.data });
          }
        }} />
    </Card> : null}

    {!retry && canReport ? (
      reportOpen ? <Card>
        <Text accessibilityRole="header" style={ui.title}>Report a sent payment</Text>
        <Text style={ui.body}>Tell us what happened so the merchant and Akiba can follow up.</Text>
        <TextInput accessibilityLabel="What happened?" editable={!unavailable}
          placeholder="What happened?" placeholderTextColor={palette.muted} multiline maxLength={1000}
          value={reason} onChangeText={(value) => { setReason(value); setError(''); }} style={[styles.input, styles.note]} />
        <Action label="Send payment report" primary disabled={!reason.trim() || unavailable}
          onPress={() => start({ action: 'report_payment_sent', reason: reason.trim() })} />
        <Action label="Back to payment details" onPress={() => { setReportOpen(false); setError(''); }} />
      </Card> : <Action label={correction ? 'Report a payment problem' : 'I already paid and need help'} disabled={unavailable}
        onPress={() => { setReportOpen(true); setError(''); }} />
    ) : null}

    {clipboardStatus ? <Text accessibilityLiveRegion="polite" style={ui.meta}>{clipboardStatus}</Text> : null}
    {error ? <Text accessibilityRole="alert" style={styles.error}>{error}</Text> : null}
  </>;
}

function CopyValue({ label, value, onCopy }: { label: string; value: string; onCopy: (value: string, name: string) => void }) {
  return <View style={[ui.row, styles.amountRow]}>
    <View style={ui.flex}>
      <Text style={ui.meta}>{label}</Text>
      <Text selectable style={styles.destinationValue}>{value}</Text>
    </View>
    <Action label="Copy" accessibilityLabel={`Copy ${label}`} onPress={() => onCopy(value, label)} />
  </View>;
}

const styles = StyleSheet.create({
  amountRow: { flexWrap: 'wrap' },
  amount: { color: palette.ink, fontSize: 29, fontFamily: fontFamily.sansBold },
  destination: { backgroundColor: palette.tint, borderRadius: 12, padding: 12, gap: 8 },
  destinationValue: { color: palette.teal, fontSize: 20, fontFamily: fontFamily.sansBold },
  activity: { borderTopColor: colors.line, borderTopWidth: 1, gap: 3, paddingTop: 8 },
  input: { minHeight: 48, minWidth: 130, borderColor: colors.line, borderWidth: 1, borderRadius: 10, backgroundColor: colors.white,
    color: palette.ink, fontSize: 16, fontFamily: fontFamily.sans, paddingHorizontal: 12, paddingVertical: 10 },
  note: { minHeight: 90, textAlignVertical: 'top' },
  error: { ...ui.body, color: palette.danger },
});
