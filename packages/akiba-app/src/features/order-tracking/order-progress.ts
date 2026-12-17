import type { OrderTrackingSnapshot } from '../../contracts/order-tracking';

type Milestone = { label: string; done: boolean };

export function orderMilestones(progress: NonNullable<OrderTrackingSnapshot['progress']>) {
  const { method, timing, confirmed, paymentConfirmed, handedOver, completed } = progress;
  const steps: Milestone[] = [{ label: 'Merchant accepted', done: confirmed }];
  if (timing === 'prepaid') steps.push({ label: 'Payment', done: paymentConfirmed });
  steps.push({ label: method === 'pickup' ? 'Pickup' : 'Delivery', done: handedOver });
  steps.push({ label: 'Complete', done: completed });
  const current = steps.findIndex(step => !step.done);
  return steps.map((step, index) => ({ ...step, current: index === current }));
}

export function orderTrackingTitle(order: Pick<OrderTrackingSnapshot, 'phase' | 'overdue' | 'progress' | 'title'>) {
  if (order.overdue && order.phase === 'pickup') return 'Pickup deadline passed';
  if (order.phase !== 'preparing' || !order.progress) return order.title;
  if (order.progress.method === 'delivery') return order.overdue ? 'Dispatch delayed' : 'Awaiting dispatch';
  return order.overdue ? 'Pickup preparation delayed' : 'Preparing for pickup';
}
