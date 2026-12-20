import { describe, expect, it } from 'vitest';
import { orderMilestones, orderTrackingTitle } from '../features/order-tracking/order-progress';

const delivery = {
  method: 'delivery', timing: 'prepaid', confirmed: true, paymentConfirmed: false, handedOver: false, completed: false,
} as const;

describe('notification order progress', () => {
  it('keeps a prepaid order on Payment while review is outstanding', () => {
    expect(orderMilestones(delivery)).toEqual([
      { label: 'Merchant accepted', done: true, current: false },
      { label: 'Payment', done: false, current: true },
      { label: 'Delivery', done: false, current: false },
      { label: 'Complete', done: false, current: false },
    ]);
    expect(orderMilestones({ ...delivery, paymentConfirmed: true }).find(step => step.current)?.label).toBe('Delivery');
  });

  it('shows pickup before completion for orders paid on collection', () => {
    const pickup = { ...delivery, method: 'pickup', timing: 'at_handover' } as const;
    expect(orderMilestones({ ...pickup, confirmed: false }).find(step => step.current)?.label).toBe('Merchant accepted');
    expect(orderMilestones(pickup).map(step => step.label)).toEqual(['Merchant accepted', 'Pickup', 'Complete']);
    expect(orderMilestones({ ...pickup, handedOver: true }).find(step => step.current)?.label).toBe('Complete');
    expect(orderMilestones({ ...pickup, handedOver: true, paymentConfirmed: true, completed: true }).every(step => step.done && !step.current)).toBe(true);
  });

  it('checks merchant acceptance while reporting that dispatch is still pending', () => {
    const progress = { ...delivery, timing: 'at_handover' } as const;
    expect(orderMilestones(progress).filter(step => step.done).map(step => step.label)).toEqual(['Merchant accepted']);
    expect(orderTrackingTitle({ phase: 'preparing', title: 'Preparing', overdue: false, progress })).toBe('Awaiting dispatch');
    expect(orderTrackingTitle({ phase: 'preparing', title: 'Preparing', overdue: true, progress })).toBe('Dispatch delayed');
  });
});
