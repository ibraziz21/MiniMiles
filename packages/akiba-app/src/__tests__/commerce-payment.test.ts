import { describe, expect, it } from 'vitest';
import { commerceMpesaDestinationSchema, commercePaymentReferenceSchema } from '@/contracts/commerce';

describe('commerce M-Pesa fields', () => {
  it('normalizes the code and rejects other receipt text', () => {
    expect(commercePaymentReferenceSchema.parse('  shkc9281xq  ')).toBe('SHKC9281XQ');
    expect(commercePaymentReferenceSchema.safeParse('Paid SHKC9281XQ with M-Pesa').success).toBe(false);
    expect(commercePaymentReferenceSchema.safeParse('SHKC9281X-').success).toBe(false);
  });

  it('accepts an exact destination and preserves leading zeros', () => {
    expect(commerceMpesaDestinationSchema.parse({ till: '012345' })).toEqual({ till: '012345' });
    expect(commerceMpesaDestinationSchema.parse({ paybill: '005001', account: 'SHOP 01' }))
      .toEqual({ paybill: '005001', account: 'SHOP 01' });
    expect(commerceMpesaDestinationSchema.safeParse({ till: '012345', paybill: '005001', account: 'SHOP 01' }).success).toBe(false);
    expect(commerceMpesaDestinationSchema.safeParse({ paybill: '005001' }).success).toBe(false);
  });
});
