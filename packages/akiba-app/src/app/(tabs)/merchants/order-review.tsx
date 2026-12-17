import { router, useFocusEffect } from 'expo-router';
import { useCallback, useMemo, useRef, useState, type ReactNode } from 'react';
import { Keyboard, KeyboardAvoidingView, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { Image } from 'expo-image';
import { createApiClient, readApiErrorEnvelope } from '@/api';
import { useAuth } from '@/auth';
import { useHideFloatingPass } from '@/components/floating-pass-button';
import { MilesAmount } from '@/components/miles-amount';
import { useFeatureFlags } from '@/config';
import { useOrderTracking } from '@/features/order-tracking/tracking-provider';
import { DeliveryPinPicker, deliveryMapAvailable } from '@/features/orders/delivery-pin-picker';
import type { CheckoutMethod, CheckoutPreviewInput, CheckoutRequest, DeliveryPin } from '@/contracts/commerce';
import { Icon, colors, fontFamily } from '@/design-system';
import { cartLineKey, commonFulfilment, formatKes, type CommerceCart } from '@/features/orders/cart';
import { CartQuantity } from '@/features/orders/cart-controls';
import { useCommerceCart } from '@/features/orders/cart-provider';
import { Action, Card, Loading, Notice, palette, ui } from '@/features/profile/ui';
import { useProfileResource } from '@/features/profile/use-profile-resource';

const paymentChoices = [
  { id: 'mpesa-prepaid', title: 'M-Pesa after the merchant accepts', timing: 'prepaid', instrument: 'mpesa' },
  { id: 'cash-handover', title: 'Cash at handover', timing: 'at_handover', instrument: 'cash' },
  { id: 'mpesa-handover', title: 'M-Pesa at handover', timing: 'at_handover', instrument: 'mpesa' },
] as const;

export default function OrderReviewScreen() {
  const { accessToken } = useAuth();
  const { onlineOrders } = useFeatureFlags();
  const { cart } = useCommerceCart();
  if (!onlineOrders || !accessToken || !cart) {
    return <ScrollView style={ui.screen} contentContainerStyle={[ui.page, ui.stack]}>
      <ReviewHeader />
      <Notice title={onlineOrders && accessToken ? 'Your cart is empty' : 'Online ordering is unavailable'}
        action="Browse merchants" onAction={() => router.replace('/merchants')} />
    </ScrollView>;
  }
  return <CheckoutForm key={cart.merchant.id} cart={cart} accessToken={accessToken} />;
}

function CheckoutForm({ cart, accessToken }: { cart: CommerceCart; accessToken: string }) {
  useHideFloatingPass();
  const { refresh: refreshTracking } = useOrderTracking();
  const { pending, sending, adjust, send } = useCommerceCart();
  const [methodChoice, setMethodChoice] = useState<CheckoutMethod>();
  const [locationId, setLocationId] = useState<string>();
  const [address, setAddress] = useState('');
  const [deliveryPin, setDeliveryPin] = useState<DeliveryPin>();
  const [showDeliveryMap, setShowDeliveryMap] = useState(false);
  const [instructions, setInstructions] = useState('');
  const [voucherId, setVoucherId] = useState<string>();
  const [paymentChoice, setPaymentChoice] = useState<(typeof paymentChoices)[number]['id']>();
  const [sendError, setSendError] = useState('');
  const focused = useRef(false);
  useFocusEffect(useCallback(() => {
    focused.current = true;
    return () => { focused.current = false; };
  }, []));
  const methods = commonFulfilment(cart.lines);
  const method = methods.includes('pickup') && (methodChoice === 'pickup' || !methods.includes('delivery'))
    ? 'pickup' : methods.includes('delivery') ? 'delivery' : undefined;
  const { id: merchantId, slug, name } = cart.merchant;
  const client = useMemo(() => createApiClient({ accessToken }), [accessToken]);

  const input = useMemo<CheckoutPreviewInput | null>(() => method ? {
    merchantId, method, items: cart.lines.map((line) => ({ productId: line.id, variantId: line.variantId, quantity: line.quantity })),
  } : null, [cart.lines, merchantId, method]);
  const loadReview = useCallback(async () => {
    if (!input) return null;
    try {
      return { input, preview: await client.previewCheckout(input), error: '' } as const;
    } catch (error) {
      return { input, preview: null, error: checkoutError(error, 'Couldn’t load current prices and availability.') } as const;
    }
  }, [client, input]);
  const review = useProfileResource(loadReview);
  const currentReview = review.data?.input === input ? review.data : null;
  const preview = review.loading ? null : currentReview?.preview;

  const getLocations = useCallback(async () => {
    if (method !== 'pickup') return null;
    const { merchant } = await client.getMerchantDetail(slug);
    return merchant.id === merchantId ? { merchantId, locations: merchant.locations } : null;
  }, [client, merchantId, method, slug]);
  const pickup = useProfileResource(getLocations);
  const locations = pickup.data?.merchantId === merchantId ? pickup.data.locations : [];
  const location = locations.find((point) => point.id === locationId) ?? locations.find((point) => point.isPrimary) ?? locations[0];

  const voucher = preview?.vouchers.find((option) => option.id === voucherId);
  const voucherUnavailable = Boolean(preview && voucherId && !voucher);
  const choices = paymentChoices.filter((choice) => preview?.paymentInstruments.includes(choice.instrument));
  const payment = paymentChoice ? choices.find((option) => option.id === paymentChoice) : choices[0];
  const canSend = Boolean(preview && input && payment && !voucherUnavailable &&
    (method === 'delivery' ? address.trim() : location && !pickup.loading && !pickup.error));

  async function submit(request?: CheckoutRequest) {
    setSendError('');
    try {
      const order = await send(accessToken, request);
      if (order) {
        refreshTracking();
        if (focused.current) router.replace({ pathname: '/profile/orders/[id]', params: { id: order.id } });
      }
    } catch (error) {
      if (!focused.current) return;
      setSendError(checkoutError(error, 'We couldn’t confirm that your order was sent. Try sending again to check the same request.'));
      void review.reload();
    }
  }

  function sendReviewedOrder() {
    if (!canSend || !preview || !input || !payment) return;
    void submit({
      merchantId,
      ...(method === 'pickup' && location ? { locationId: location.id } : {}),
      items: input.items,
      fulfilment: {
        method: input.method,
        ...(method === 'delivery' ? { address: address.trim() } : {}),
        ...(method === 'delivery' && deliveryPin ? { deliveryPin } : {}),
        ...(instructions.trim() ? { instructions: instructions.trim() } : {}),
      },
      payment: { timing: payment.timing, instrument: payment.instrument },
      voucherId: voucher?.id,
      quoteFingerprint: voucher?.quoteFingerprint ?? preview.quoteFingerprint,
    });
  }

  if (pending) {
    return <ScrollView style={ui.screen} contentContainerStyle={[ui.page, ui.stack]}>
      <ReviewHeader />
      {sending ? <><Loading /><Text style={[ui.body, styles.center]}>Sending your order to {name}…</Text></> : (
        <>
          <Notice title="Order send is pending" body={sendError || 'Retry to check the status of this order request.'}
            action="Retry send" onAction={() => void submit()} />
          <Action label="View online orders" onPress={() => router.push('/profile/orders')} />
        </>
      )}
    </ScrollView>;
  }

  return (
    <KeyboardAvoidingView style={ui.screen} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
      <ScrollView contentContainerStyle={[ui.page, styles.page]} keyboardShouldPersistTaps="handled">
        <ReviewHeader />
        <Card>
          <View style={ui.row}>
            <View style={[ui.icon, styles.tint]}><Icon name="shopping-bag" size={21} color={palette.teal} /></View>
            <Text style={[ui.heading, ui.flex]}>{name}</Text>
          </View>
        </Card>

        <Section title="Order items">
          <Card>
            {cart.lines.map((line) => {
              const priced = preview?.items.find((item) => item.productId === line.id && item.variantId === line.variantId);
              return <View key={cartLineKey(line)} style={styles.line}>
                <View style={styles.itemImage}>
                  <Icon name="shopping-bag" color={palette.teal} />
                  {line.photoUrl ? <Image accessible={false} source={line.photoUrl} style={StyleSheet.absoluteFill} contentFit="cover" cachePolicy="none" /> : null}
                </View>
                <View style={styles.itemInfo}>
                  <Text style={ui.title}>{priced?.name ?? line.name}</Text>
                  <Text style={styles.amount}>{formatKes((priced?.priceMinor ?? line.priceMinor) * line.quantity)}</Text>
                  {priced && priced.priceMinor !== line.priceMinor ? <Text style={ui.meta}>Updated Shop price</Text> : null}
                  <CartQuantity name={line.name} quantity={line.quantity} onAdd={() => adjust(merchantId, cartLineKey(line), 1)}
                    onRemove={() => adjust(merchantId, cartLineKey(line), -1)} />
                </View>
              </View>;
            })}
          </Card>
        </Section>

        <Section title="Fulfilment option">
          {methods.length === 0 ? (
            <Notice title="Choose items with a shared fulfilment option" body="Adjust your cart so every item supports delivery or every item supports pickup." />
          ) : null}
          {methods.includes('delivery') ? (
            <Option title="Delivery" selected={method === 'delivery'} onPress={() => setMethodChoice('delivery')}
              detail="The merchant confirms the fee and timing." />
          ) : null}
          {methods.includes('pickup') ? (
            <Option title="Pickup" selected={method === 'pickup'} onPress={() => setMethodChoice('pickup')} />
          ) : null}
          {method === 'delivery' ? <>
            <Field label="Delivery address" value={address} onChange={setAddress} placeholder="Building, street and neighbourhood" />
            {deliveryMapAvailable ? <View style={[ui.row, styles.pinActions]}>
              <Action label={deliveryPin ? 'Edit delivery pin' : 'Set delivery pin (optional)'} icon="map-pin"
                onPress={() => { Keyboard.dismiss(); setShowDeliveryMap(true); }} />
              {deliveryPin ? <Action label="Remove pin" onPress={() => setDeliveryPin(undefined)} /> : null}
            </View> : null}
            {showDeliveryMap ? <DeliveryPinPicker pin={deliveryPin} onClose={() => setShowDeliveryMap(false)}
              onConfirm={pin => { setDeliveryPin(pin); setShowDeliveryMap(false); }} /> : null}
          </> : null}
          {method === 'pickup' ? (
            pickup.loading ? <Loading /> : pickup.error ? (
              <Notice error title="Couldn’t load pickup locations" action="Retry" onAction={() => void pickup.reload()} />
            ) : locations.length === 0 ? <Notice title="No pickup locations are available" /> : (
              <View style={styles.locations}>
                <Text style={ui.title}>Pickup location</Text>
                {locations.map((point) => (
                  <Option key={point.id} title={point.name} selected={point.id === location?.id}
                    detail={[point.addressLine1, point.locality, point.city].filter(Boolean).join(', ')}
                    onPress={() => setLocationId(point.id)} />
                ))}
              </View>
            )
          ) : null}
          {method ? <Field label="Instructions (optional)" value={instructions} onChange={setInstructions} placeholder="Add a note for the merchant" /> : null}
        </Section>

        {input && !preview && !currentReview?.error ? <Loading /> : null}
        {input && !review.loading && currentReview?.error ? (
          <Notice error title={currentReview.error} action="Refresh order review" onAction={() => void review.reload()} />
        ) : null}

        {preview ? (
          <>
            <Section title="Vouchers">
              {voucherUnavailable ? (
                <Notice title="Your selected voucher is no longer available" action="Continue without a voucher"
                  onAction={() => setVoucherId(undefined)} />
              ) : null}
              {preview.vouchers.length > 0 ? (
                <>
                  <Option title="No voucher" selected={!voucher} onPress={() => setVoucherId(undefined)} />
                  {preview.vouchers.map((offer) => (
                    <Option key={offer.id} title={offer.title} detail={`Save ${formatKes(offer.discountMinor)}`}
                      selected={voucher?.id === offer.id} onPress={() => setVoucherId(offer.id)} />
                  ))}
                </>
              ) : <Text style={ui.body}>No eligible vouchers for these items.</Text>}
            </Section>

            <View style={styles.miles}>
              <View style={styles.line}>
                <Text style={[ui.title, ui.flex]}>Estimated reward</Text>
                <MilesAmount amount={voucher?.estimatedMiles ?? preview.estimatedMiles} color={palette.teal} />
              </View>
              <Text style={ui.meta}>Earned after the order completes</Text>
            </View>

            <Section title="Payment method">
              {choices.map((choice) => (
                <Option key={choice.id} selected={payment?.id === choice.id} title={choice.title.replace('handover', method === 'pickup' ? 'pickup' : 'delivery')}
                  onPress={() => setPaymentChoice(choice.id)} />
              ))}
              {!choices.length ? <Notice title="No payment method is available" /> : null}
            </Section>

            <Card>
              <Text accessibilityRole="header" style={ui.title}>Cost breakdown</Text>
              <Amount label="Item subtotal" minor={preview.subtotalMinor} />
              {method === 'delivery' ? <Amount label="Proposed delivery fee" minor={preview.deliveryMinor} /> : null}
              {voucher ? <Amount label="Voucher" minor={voucher.discountMinor} discount /> : null}
              <Amount label="Estimated total" minor={preview.subtotalMinor + preview.deliveryMinor - (voucher?.discountMinor ?? 0)} total />
            </Card>
          </>
        ) : null}
        {sendError ? <Notice error title={sendError} /> : null}
      </ScrollView>
      <View style={styles.footer}>
        <View style={styles.footerContent}>
          <Action label="Send order request" primary icon="arrow-right" disabled={!canSend} onPress={sendReviewedOrder} />
          <Text style={[ui.meta, styles.center]}>The merchant has up to 30 minutes to respond.</Text>
        </View>
      </View>
    </KeyboardAvoidingView>
  );
}

function ReviewHeader() {
  return <View style={ui.row}>
    <Pressable accessibilityRole="button" accessibilityLabel="Back to Shop" style={ui.action}
      onPress={() => router.canGoBack() ? router.back() : router.replace('/merchants')}>
      <Icon name="arrow-left" size={22} color={palette.teal} />
    </Pressable>
    <Text accessibilityRole="header" style={[ui.heading, ui.flex]}>Review order</Text>
  </View>;
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return <View style={styles.section}><Text accessibilityRole="header" style={ui.title}>{title}</Text>{children}</View>;
}

function Option({ title, detail, selected, onPress }: { title: string; detail?: string; selected: boolean; onPress: () => void }) {
  return <Pressable accessibilityRole="radio" accessibilityState={{ checked: selected }} onPress={onPress}
    style={({ pressed }) => [styles.option, selected && styles.selected, pressed && styles.pressed]}>
    <View style={[styles.radio, selected && styles.radioSelected]} />
    <View style={ui.flex}>
      <Text style={ui.title}>{title}</Text>
      {detail ? <Text style={ui.meta}>{detail}</Text> : null}
    </View>
  </Pressable>;
}

function Field({ label, value, onChange, placeholder }: { label: string; value: string; onChange: (value: string) => void; placeholder: string }) {
  return <View style={styles.field}>
    <Text style={ui.meta}>{label}</Text>
    <TextInput accessibilityLabel={label} multiline maxLength={1000} onChangeText={onChange}
      value={value} placeholder={placeholder} placeholderTextColor={palette.muted} style={styles.input} />
  </View>;
}

function Amount({ label, minor, discount = false, total = false }: { label: string; minor: number; discount?: boolean; total?: boolean }) {
  return <View style={[ui.row, total && styles.total]}>
    <Text style={[total ? ui.title : ui.body, ui.flex]}>{label}</Text>
    <Text style={[total ? ui.title : styles.amount, discount && styles.discount]}>{discount ? '−' : ''}{formatKes(minor)}</Text>
  </View>;
}

function checkoutError(error: unknown, fallback: string) {
  switch (readApiErrorEnvelope(error)?.code) {
    case 'CHECKOUT_CHANGED': return 'Prices changed. Review the updated total before sending.';
    case 'PRODUCT_NOT_AVAILABLE': return 'An item is unavailable for this option. Adjust your cart or choose another fulfilment option.';
    case 'VOUCHER_INELIGIBLE': return 'That voucher is no longer eligible. Choose a voucher from the updated list.';
    case 'ORDERING_UNAVAILABLE': return 'This merchant is temporarily unable to accept orders.';
    case 'ORDERING_RESTRICTED': return 'Ordering is restricted for this account or merchant.';
    case 'PAYMENT_DESTINATION_UNAVAILABLE': return 'The merchant’s M-Pesa details are unavailable. Review the available payment methods.';
    case 'INVALID_PAYLOAD': return 'The merchant’s options may have changed. Review your delivery, pickup and payment choices.';
    default: return fallback;
  }
}

const styles = StyleSheet.create({
  page: { gap: 18 },
  tint: { backgroundColor: palette.tint },
  section: { gap: 8 },
  line: { flexDirection: 'row', alignItems: 'flex-start', gap: 12 },
  itemImage: { alignItems: 'center', backgroundColor: palette.tint, borderRadius: 12, height: 60, justifyContent: 'center', overflow: 'hidden', width: 60 },
  itemInfo: { flex: 1, gap: 3, minWidth: 0 },
  amount: { color: palette.ink, fontFamily: fontFamily.sansSemiBold, fontSize: 14 },
  option: { backgroundColor: palette.card, borderColor: palette.line, borderRadius: 14, borderWidth: 1, flexDirection: 'row', alignItems: 'center', gap: 12, minHeight: 52, padding: 12 },
  selected: { backgroundColor: colors.white, borderColor: palette.teal },
  pressed: { opacity: 0.72 },
  radio: { borderRadius: 10, backgroundColor: colors.white, borderColor: colors.muted, borderWidth: 1, height: 18, width: 18 },
  radioSelected: { borderColor: palette.teal, borderWidth: 5 },
  locations: { gap: 8, paddingLeft: 10 },
  pinActions: { flexWrap: 'wrap' },
  field: { gap: 3 },
  input: { backgroundColor: colors.white, borderColor: colors.line, borderRadius: 12, borderWidth: 1, color: palette.ink,
    fontFamily: fontFamily.sans, fontSize: 16, minHeight: 52, paddingHorizontal: 12, paddingVertical: 10, textAlignVertical: 'top' },
  miles: { backgroundColor: palette.tint, borderRadius: 14, gap: 4, padding: 14 },
  discount: { color: palette.teal },
  total: { borderTopColor: colors.line, borderTopWidth: 1, paddingTop: 10 },
  footer: { backgroundColor: colors.white, borderTopColor: palette.line, borderTopWidth: 1, paddingHorizontal: 16, paddingVertical: 8 },
  footerContent: { alignSelf: 'center', gap: 5, maxWidth: 620, width: '100%' },
  center: { textAlign: 'center' },
});
