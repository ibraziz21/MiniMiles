import type { CheckoutMethod, CommerceShopProduct } from '@/contracts/commerce';

export const maxCartLines = 50;
export const maxCartQuantity = 99;
export type CartMerchant = { id: string; slug: string; name: string };
export type CartProduct = Pick<CommerceShopProduct, 'id' | 'name' | 'priceMinor' | 'delivery' | 'pickup' | 'photoUrl'> & { variantId?: string };

export function cartLineKey({ id, variantId }: Pick<CartProduct, 'id' | 'variantId'>) {
  return variantId ? id + '/' + variantId : id;
}

export type CartLine = CartProduct & { quantity: number };
export type CommerceCart = { merchant: CartMerchant; lines: CartLine[] };
const wholePrice = new Intl.NumberFormat('en-KE');
const fractionalPrice = new Intl.NumberFormat('en-KE', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export function formatKes(minor: number) {
  return `KES ${(minor % 100 ? fractionalPrice : wholePrice).format(minor / 100)}`;
}

export function adjustCartLine(cart: CommerceCart | null, lineKey: string, change: number): CommerceCart | null {
  if (!cart) return null;
  const lines = cart.lines.map((line) => cartLineKey(line) === lineKey
    ? { ...line, quantity: Math.min(maxCartQuantity, line.quantity + change) } : line).filter((line) => line.quantity > 0);
  return lines.length ? { ...cart, lines } : null;
}

export function addCartProduct(cart: CommerceCart | null, merchant: CartMerchant, product: CartProduct, replaceMerchantId?: string): CommerceCart | null {
  if (!cart || (cart.merchant.id !== merchant.id && cart.merchant.id === replaceMerchantId)) {
    return { merchant, lines: [{ ...product, quantity: 1 }] };
  }
  if (cart.merchant.id !== merchant.id) return cart;
  const existing = cart.lines.find((line) => cartLineKey(line) === cartLineKey(product));
  if (!existing) {
    return cart.lines.length < maxCartLines ? { ...cart, lines: [...cart.lines, { ...product, quantity: 1 }] } : cart;
  }
  return {
    ...cart,
    lines: cart.lines.map((line) => cartLineKey(line) === cartLineKey(product)
      ? { ...product, quantity: Math.min(maxCartQuantity, line.quantity + 1) } : line),
  };
}

export function cartTotals(lines: CartLine[]) {
  return lines.reduce(({ quantity, subtotalMinor }, line) => ({
    quantity: quantity + line.quantity,
    subtotalMinor: subtotalMinor + line.quantity * line.priceMinor,
  }), { quantity: 0, subtotalMinor: 0 });
}

export function commonFulfilment(lines: CartLine[]): CheckoutMethod[] {
  const methods: CheckoutMethod[] = ['delivery', 'pickup'];
  return lines.length ? methods.filter((method) => lines.every((line) => line[method])) : [];
}
