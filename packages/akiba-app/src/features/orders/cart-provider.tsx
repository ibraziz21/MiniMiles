import { createContext, useContext, useRef, useState, type ReactNode } from 'react';
import { createApiClient, readApiErrorEnvelope } from '@/api';
import { createRequestId } from '@/api/client';
import type { CheckoutRequest, CommerceOrderView } from '@/contracts/commerce';
import { addCartProduct, adjustCartLine, type CartMerchant, type CartProduct, type CommerceCart } from './cart';

type Attempt = { key: string; request: CheckoutRequest };
const knownRejections = new Set([
  'CHECKOUT_CHANGED', 'INVALID_PAYLOAD', 'ORDERING_UNAVAILABLE', 'ORDERING_RESTRICTED',
  'PRODUCT_NOT_AVAILABLE', 'VOUCHER_INELIGIBLE',
  'PAYMENT_DESTINATION_UNAVAILABLE',
]);

type CartContextValue = {
  cart: CommerceCart | null;
  pending: Attempt | null;
  sending: boolean;
  add: (merchant: CartMerchant, product: CartProduct, replaceMerchantId?: string) => void;
  adjust: (merchantId: string, lineKey: string, change: number) => void;
  send: (accessToken: string, request?: CheckoutRequest) => Promise<CommerceOrderView | null>;
};

const CartContext = createContext<CartContextValue | null>(null);

export function CommerceCartProvider({ buyerId, children }: { buyerId: string; children: ReactNode }) {
  const [cart, setCart] = useState<CommerceCart | null>(null);
  const [pending, setPending] = useState<Attempt | null>(null);
  const [sending, setSending] = useState(false);
  const sendingRef = useRef(false);

  async function send(accessToken: string, request?: CheckoutRequest) {
    if (sendingRef.current) return null;
    const attempt = pending ?? (request ? { key: createRequestId(), request } : null);
    if (!attempt) return null;
    sendingRef.current = true;
    setSending(true);
    setPending(attempt);
    try {
      const { order } = await createApiClient({ accessToken }).sendOrderRequest(attempt.request, attempt.key);
      if (order.buyerUserId !== buyerId || order.merchantId !== attempt.request.merchantId) {
        throw new Error('The order response did not match your account.');
      }
      setCart(null);
      setPending(null);
      return order;
    } catch (error) {
      const code = readApiErrorEnvelope(error)?.code;
      if (code && knownRejections.has(code)) setPending(null);
      throw error;
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  }

  function add(merchant: CartMerchant, product: CartProduct, replaceMerchantId?: string) {
    if (!pending && !sendingRef.current) setCart((current) => addCartProduct(current, merchant, product, replaceMerchantId));
  }

  function adjust(merchantId: string, lineKey: string, change: number) {
    if (!pending && !sendingRef.current) {
      setCart((current) => current?.merchant.id === merchantId ? adjustCartLine(current, lineKey, change) : current);
    }
  }

  return <CartContext.Provider value={{ cart, pending, sending, add, adjust, send }}>{children}</CartContext.Provider>;
}

export function useCommerceCart() {
  const context = useContext(CartContext);
  if (!context) throw new Error('CommerceCartProvider is required');
  return context;
}
