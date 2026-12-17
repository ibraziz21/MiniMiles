import type { CommerceOrderView } from '../../contracts/commerce';

type Status = { title: string; description: string; tone: 'normal' | 'attention' | 'complete'; deadline?: string | null; deadlineLabel?: string };

export function canAddReportedPaymentCode(order: CommerceOrderView) {
  return order.payment === 'issue_review' && order.allowedActions.includes('submit_reference');
}

export function getOrderStatus(order: CommerceOrderView, now: number): Status {
  const { agreement, payment, fulfilment, refund, issueState, deadlines } = order;
  if (refund === 'confirmed') return { title: 'Refund confirmed', description: 'The merchandise refund has been confirmed. Delivery fees are excluded.', tone: 'complete' };
  if (issueState === 'closed_unresolved') return { title: 'Case closed without resolution', description: 'See the case history for Akiba’s decision.', tone: 'attention' };
  if (refund === 'reported_sent') return { title: 'Refund reported', description: 'The merchant reported sending your merchandise refund. Receipt is still unconfirmed.', tone: 'attention' };
  if (refund === 'agreed') return { title: 'Refund pending', description: 'The merchandise refund has been agreed. A transfer is still pending.', tone: 'attention' };
  if (refund === 'contested') return { title: 'Refund disputed', description: 'The refund is in dispute. See the support case below.', tone: 'attention' };
  if (issueState === 'open' && (order.cancellationReason || order.issue?.kind === 'cancellation')) return {
    title: 'Cancellation under review', description: 'Akiba is following up on the request. Check this order for updates.', tone: 'attention',
  };

  if (canAddReportedPaymentCode(order)) return {
    title: 'M-Pesa code needed', description: 'Submit the transaction code from the payment you already made so the merchant can verify it.', tone: 'attention',
  };
  if (payment === 'issue_review' && !deadlines.review) return {
    title: 'Payment issue escalated', description: 'Akiba is following up on this payment. Wait for an update before taking any further payment action.', tone: 'attention',
  };
  if (payment === 'submitted' || payment === 'issue_review') {
    const delayed = deadlines.review !== null && Date.parse(deadlines.review) <= now;
    return {
      title: delayed ? 'Payment review delayed' : fulfilment === 'handed_over' ? 'Received · Payment under review' : 'Payment under review',
      description: delayed
        ? 'The merchant has passed the 30-minute review window. Please wait for an update before taking any further payment action.'
        : 'The merchant is reviewing your payment. Please wait for an update before taking any further payment action.',
      tone: delayed ? 'attention' : 'normal', deadline: deadlines.review,
    };
  }
  if (issueState === 'open') return { title: 'Order needs attention', description: 'See the current support case status below.', tone: 'attention' };
  if (agreement === 'expired') {
    if (order.timeline.some(({ type }) => type === 'commerce.pickup_collection_overdue')) return {
      title: 'Pickup window ended', description: 'The unpaid order expired after the collection deadline.', tone: 'normal',
    };
    return { title: 'Order expired', description: 'An order deadline passed before the next step was completed.', tone: 'normal' };
  }
  if (agreement === 'rejected') return { title: 'Order declined', description: 'The order did not go ahead.', tone: 'normal' };
  if (agreement === 'cancelled') return { title: 'Order cancelled', description: 'This order has been cancelled.', tone: 'normal' };
  if (order.completedAt) return { title: 'Order completed', description: 'Check the Miles status below.', tone: 'complete' };

  if (agreement === 'requested') {
    const delayed = deadlines.merchantResponse !== null && Date.parse(deadlines.merchantResponse) <= now;
    return {
      title: delayed ? 'Merchant response overdue' : 'Waiting for the merchant',
      description: delayed ? 'The 30-minute response window has passed. Refresh to see the latest order status.' : 'The merchant has up to 30 minutes to respond.',
      tone: delayed ? 'attention' : 'normal', deadline: deadlines.merchantResponse,
    };
  }
  if (agreement === 'awaiting_buyer') {
    if (deadlines.quote && Date.parse(deadlines.quote) <= now) {
      return { title: 'Review window ended', description: 'The deadline to respond to these terms has passed.', tone: 'attention', deadline: deadlines.quote };
    }
    return { title: order.merchantRevisionCount ? 'Review updated terms' : order.source === 'merchant_quote' ? 'Merchant quote ready' : 'Terms ready for review',
      description: 'Review the order terms before responding to the merchant.', tone: 'attention', deadline: deadlines.quote };
  }
  if (payment === 'needs_correction') return {
    title: 'Payment needs attention', description: 'The merchant rejected the code. Check your confirmation message or report a payment problem.', tone: 'attention',
  };
  const awaitingPayment = order.quote.payment.timing === 'at_handover' && payment === 'not_submitted';
  if (fulfilment === 'ready_for_pickup' && deadlines.collection && Date.parse(deadlines.collection) <= now) return {
    title: 'Pickup deadline passed', description: 'Check with the merchant before travelling to collect this order.',
    tone: 'attention', deadline: deadlines.collection, deadlineLabel: 'Collection deadline',
  };
  if (fulfilment === 'ready_for_pickup') return { title: 'Ready for pickup',
    description: awaitingPayment ? 'Payment is due when you collect the order.' : 'The merchant has marked your order ready to collect.',
    tone: 'normal', deadline: deadlines.collection, deadlineLabel: 'Collect by' };
  if (fulfilment === 'dispatched') return { title: 'Your order is on its way',
    description: awaitingPayment ? 'The merchant has reported dispatch. Payment is due at delivery.' : 'The merchant has reported dispatch.', tone: 'normal' };
  if (fulfilment === 'handed_over') return { title: 'Handover recorded',
    description: payment === 'acknowledged' ? 'Check the Miles status below.' : 'Your order has been handed over. Completion and Miles are waiting for payment confirmation.', tone: 'normal' };
  if (order.quote.payment.timing === 'prepaid' && payment === 'not_submitted') {
    if (deadlines.payment && Date.parse(deadlines.payment) <= now) return {
      title: 'Payment window ended', description: 'If you already paid the merchant, report the payment for follow-up.', tone: 'attention',
    };
    return { title: 'Ready to pay', description: 'The merchant has accepted the order.', tone: 'normal', deadline: deadlines.payment };
  }
  if (agreement === 'agreed' && fulfilment === 'preparing' && deadlines.fulfilment && Date.parse(deadlines.fulfilment) <= now) return {
    title: order.quote.fulfilment.method === 'delivery' ? 'Dispatch delayed' : 'Pickup preparation delayed',
    description: 'The merchant missed the agreed fulfilment time. You can report a problem from this order.',
    tone: 'attention', deadline: deadlines.fulfilment,
  };
  if (fulfilment === 'preparing') return {
    title: order.quote.fulfilment.method === 'delivery' ? 'Awaiting dispatch' : 'Preparing for pickup',
    description: 'The merchant has confirmed the order terms.',
    tone: 'normal', deadline: deadlines.fulfilment,
  };
  return { title: 'Order accepted', description: 'The merchant has confirmed the order terms.', tone: 'normal', deadline: deadlines.fulfilment };
}

export const paymentLabels: Record<CommerceOrderView['payment'], string> = {
  not_submitted: 'Not recorded', submitted: 'Under review', needs_correction: 'Correction requested',
  acknowledged: 'Merchant acknowledged', issue_review: 'Under review',
};

export const issueLabels: Record<CommerceOrderView['issueState'], string> = {
  none: 'None', open: 'Open', resolved: 'Resolved', closed_unresolved: 'Closed without resolution',
};

export function getOrderReward(order: CommerceOrderView): { label: string; amount?: number } {
  if (order.reward === 'estimated' && (order.agreement === 'requested' || order.agreement === 'awaiting_buyer')) {
    return { label: 'Estimate available when terms are agreed' };
  }
  switch (order.reward) {
    case 'estimated':
    case 'committed': return { label: 'Estimated', amount: order.estimatedMiles };
    case 'pending_credit': return { label: 'Credit pending' };
    case 'held': return { label: 'On hold' };
    case 'credited': return { label: 'Credited', amount: order.rewardMiles };
    case 'reversed': return { label: 'Reversed' };
    case 'ineligible': return { label: 'No reward awarded' };
  }
}
