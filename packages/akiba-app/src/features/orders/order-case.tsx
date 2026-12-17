import { useRef, useState } from 'react';
import { StyleSheet, Text, TextInput, View } from 'react-native';
import { ApiRequestError, createApiClient } from '@/api';
import { createRequestId } from '@/api/client';
import type { BuyerCaseAction, CommerceOrderView } from '@/contracts/commerce';
import { fontFamily, colors } from '@/design-system';
import { Action, Card, palette, ui } from '@/features/profile/ui';
import { money, orderDate, OrderFact } from './order-ui';

type Attempt = { key: string; version: number; input: BuyerCaseAction };
const labels = { buyer: 'You', merchant: 'Merchant', admin: 'Akiba' };
const statusMessages = { confirm_refund: 'Refund confirmed.', contest_refund: 'Refund dispute sent to Akiba.', respond_issue: 'Message sent.' };

export function OrderCase({ order, unavailable, accessToken, onChange, onRefresh }: {
  order: CommerceOrderView; unavailable: boolean; accessToken: string;
  onChange: (order: CommerceOrderView) => void; onRefresh: () => void;
}) {
  const [form, setForm] = useState<BuyerCaseAction['action'] | null>(null);
  const [text, setText] = useState('');
  const [pending, setPending] = useState<Attempt | null>(null);
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState('');
  const [error, setError] = useState('');
  const busy = useRef(false);
  const issue = order.issue;

  if (!issue) return null;
  const report = issue.refundReport;
  const canConfirm = Boolean(report && order.allowedActions.includes('confirm_refund'));
  const canDispute = Boolean(report && order.allowedActions.includes('contest_refund'));
  const canMessage = order.allowedActions.includes('respond_issue');
  const showForm = !pending && (form === 'confirm_refund' && canConfirm || form === 'contest_refund' && canDispute || form === 'respond_issue' && canMessage);
  const disabled = unavailable || saving;
  const amount = report?.amountMinor ?? order.quote.refundableMinor;

  function choose(action: BuyerCaseAction['action'] | null) {
    setForm(action);
    setError('');
    setText('');
  }

  async function send(attempt: Attempt) {
    if (busy.current) return;
    busy.current = true;
    setPending(attempt);
    setSaving(true);
    setError('');
    setFeedback('');
    try {
      const result = await createApiClient({ accessToken }).resolveCommerceOrder(order.id, attempt.version, attempt.input, attempt.key);
      if (result.order.id !== order.id || result.order.buyerUserId !== order.buyerUserId) throw new Error('Order response mismatch');
      setPending(null);
      choose(null);
      setFeedback(statusMessages[attempt.input.action]);
      onChange(result.order);
    } catch (failure) {
      if (failure instanceof ApiRequestError && [400, 403, 404, 409].includes(failure.status)) {
        setPending(null);
        setError('This case may have changed. Check the latest status before trying again.');
        onRefresh();
      } else setError('Couldn’t confirm the update. Retry to check the same submission.');
    } finally {
      busy.current = false;
      setSaving(false);
    }
  }

  function submit() {
    if (!issue || disabled || !showForm) return;
    const issueId = issue.id;
    let input: BuyerCaseAction;
    if (form === 'respond_issue' && text.trim()) input = { action: form, issueId, message: text.trim() };
    else if (form === 'confirm_refund' && report) input = { action: form, issueId, refundReportId: report.id };
    else if (form === 'contest_refund' && report && text.trim()) input = { action: form, issueId, refundReportId: report.id, reason: text.trim() };
    else return;
    void send({ input, version: order.aggregateVersion, key: createRequestId() });
  }

  return <Card>
    <Text accessibilityRole="header" style={ui.title}>{order.refund === 'none' ? 'Order case' : 'Merchandise refund'}</Text>
    {order.refund !== 'none' ? <View style={styles.refund}>
      <OrderFact label={order.refund === 'agreed' ? 'Agreed refund amount' : 'Reported refund amount'} value={money(amount)} />
      {order.quote.deliveryMinor > 0 ? <Text style={ui.body}>The delivery fee of {money(order.quote.deliveryMinor)} is excluded.</Text> : null}
      {amount === 0 ? <Text style={ui.body}>This refund contains no cash transfer.</Text> : null}
      {report?.sentAt ? <OrderFact label="Merchant-reported refund time" value={orderDate(report.sentAt)} /> : null}
      {report?.referenceLastFour ? <OrderFact label="Refund reference ends in" value={report.referenceLastFour} /> : null}
      {report?.confirmedAt ? <OrderFact label="Confirmed" value={orderDate(report.confirmedAt)} /> : null}
    </View> : null}
    {canConfirm && amount > 0 ? <Text style={ui.body}>Check that you received the exact amount from the merchant before confirming.</Text> : null}
    {!showForm && !pending ? <>
      {canConfirm ? <Action primary label={amount > 0 ? 'Confirm refund received' : 'Confirm refund outcome'} disabled={disabled} onPress={() => choose('confirm_refund')} /> : null}
      {canDispute ? <Action label={amount > 0 ? 'I haven’t received it' : 'Dispute refund outcome'} disabled={disabled} onPress={() => choose('contest_refund')} /> : null}
      {canMessage ? <Action label="Send a case message" disabled={disabled} onPress={() => choose('respond_issue')} /> : null}
    </> : null}
    {showForm ? <View style={ui.stack}>
      <Text style={ui.body}>{form === 'confirm_refund' ? (amount > 0 ? `Confirm you received ${money(amount)} from the merchant.` : 'Confirm this refund outcome to close the case.') :
        form === 'contest_refund' ? 'Tell Akiba what is missing or incorrect. The case stays open for review.' : 'Akiba and the merchant can see this message.'}</Text>
      {form !== 'confirm_refund' ? <TextInput accessibilityLabel={form === 'contest_refund' ? 'Reason for disputing the refund' : 'Case message'}
        placeholder="Describe what happened" placeholderTextColor={palette.muted} value={text} onChangeText={setText}
        multiline maxLength={1000} editable={!disabled} style={styles.note} /> : null}
      <Action primary label={form === 'confirm_refund' ? 'Confirm refund' : form === 'contest_refund' ? 'Send dispute' : 'Send message'}
        disabled={disabled || (form !== 'confirm_refund' && !text.trim())} onPress={submit} />
      <Action label="Back" onPress={() => choose(null)} />
    </View> : null}
    {pending ? <Action label={saving ? 'Saving case update…' : 'Retry case update'} disabled={saving} onPress={() => void send(pending)} /> : null}
    {feedback ? <Text accessibilityLiveRegion="polite" style={ui.body}>{feedback}</Text> : null}
    {error ? <Text accessibilityRole="alert" style={[ui.body, { color: palette.danger }]}>{error}</Text> : null}
    {issue.openedReason && issue.openedReason !== order.cancellationReason ? <OrderFact label="Original report" value={issue.openedReason} /> : null}
    {issue.messages?.map(entry => <View key={entry.id} style={styles.entry}>
      <Text style={ui.meta}>{labels[entry.author]} · {orderDate(entry.createdAt)}</Text>
      <Text style={ui.body}>{entry.message}</Text>
    </View>)}
  </Card>;
}

const styles = StyleSheet.create({
  refund: { backgroundColor: palette.tint, borderRadius: 12, padding: 12, gap: 10 },
  entry: { borderTopColor: colors.line, borderTopWidth: 1, paddingTop: 8, gap: 3 },
  note: { minHeight: 90, padding: 12, borderWidth: 1, borderColor: colors.line, borderRadius: 10,
    color: palette.ink, fontFamily: fontFamily.sans, fontSize: 16, textAlignVertical: 'top' },
});
