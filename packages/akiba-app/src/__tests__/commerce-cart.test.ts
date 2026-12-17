import { describe, expect, it } from 'vitest';
import { addCartProduct, adjustCartLine, cartLineKey, cartTotals, commonFulfilment, maxCartLines, maxCartQuantity } from '@/features/orders/cart';

const studio = { id: 'studio', slug: 'studio', name: 'Studio' };
const roaster = { id: 'roaster', slug: 'roaster', name: 'Roaster' };
const tote = { id: 'tote', name: 'Tote', priceMinor: 160075, delivery: true, pickup: true, photoUrl: null };
const mug = { id: 'mug', name: 'Mug', priceMinor: 120050, delivery: true, pickup: false, photoUrl: null };
const beans = { ...mug, id: 'beans', name: 'Beans', delivery: false, pickup: true };

describe('single-merchant cart', () => {
  it('changes quantity up to the command limit, and removes the cart with its last line', () => {
    const cart = addCartProduct(null, studio, tote);
    const maxed = adjustCartLine(cart, tote.id, maxCartQuantity + 10);
    expect(maxed?.lines[0].quantity).toBe(maxCartQuantity);
    expect(adjustCartLine(maxed, tote.id, -maxCartQuantity)).toBeNull();
  });

  it('requires the observed merchant before replacing an existing cart', () => {
    const cart = addCartProduct(null, studio, tote);
    expect(addCartProduct(cart, roaster, beans)).toBe(cart);
    expect(addCartProduct(cart, roaster, beans, 'different')).toBe(cart);
    expect(addCartProduct(cart, roaster, beans, studio.id)).toEqual({
      merchant: roaster, lines: [{ ...beans, quantity: 1 }],
    });
  });

  it('totals exact minor units and requires a fulfilment option shared by every line', () => {
    const cart = addCartProduct(addCartProduct(addCartProduct(null, studio, tote), studio, tote), studio, mug)!;
    expect(cartTotals(cart.lines)).toEqual({ quantity: 3, subtotalMinor: 440200 });
    expect(commonFulfilment(cart.lines)).toEqual(['delivery']);
    expect(commonFulfilment(addCartProduct(cart, studio, beans)!.lines)).toEqual([]);
  });

  it('limits distinct items to the backend request size', () => {
    const fullCart = { merchant: studio, lines: Array.from({ length: maxCartLines }, (_, index) => ({
      ...mug, id: String(index), quantity: 1,
    })) };
    expect(addCartProduct(fullCart, studio, tote)).toBe(fullCart);
  });
});

it('merges only identical variants and adjusts each size independently', () => {
  const small = { ...tote, variantId: 'small', priceMinor: 10000 };
  const large = { ...tote, variantId: 'large', priceMinor: 15000 };
  const cart = addCartProduct(addCartProduct(addCartProduct(null, studio, small), studio, large), studio, small)!;
  expect(cartTotals(cart.lines)).toEqual({ quantity: 3, subtotalMinor: 35000 });
  expect(adjustCartLine(cart, cartLineKey(small), -2)?.lines).toEqual([{ ...large, quantity: 1 }]);
});
