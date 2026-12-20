import { router } from 'expo-router';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { useHideFloatingPass } from '@/components/floating-pass-button';
import { Icon, colors } from '@/design-system';
import { Action, palette, ui } from '@/features/profile/ui';
import { cartTotals, formatKes, maxCartQuantity } from './cart';
import { useCommerceCart } from './cart-provider';

export function CartQuantity({ name, quantity, onAdd, onRemove, disabled }: {
  name: string;
  quantity: number;
  onAdd: () => void;
  onRemove: () => void;
  disabled?: boolean;
}) {
  const addDisabled = disabled || quantity >= maxCartQuantity;
  return (
    <View style={styles.quantity}>
      {quantity > 0 ? (
        <>
          <Pressable accessibilityRole="button" accessibilityLabel={`Remove one ${name}`} disabled={disabled}
            accessibilityState={{ disabled }} onPress={onRemove} style={styles.step}>
            <Icon name="minus" size={16} color={palette.teal} />
          </Pressable>
          <Text accessibilityLabel={`Quantity ${quantity}`} style={ui.title}>{quantity}</Text>
        </>
      ) : null}
      <Pressable accessibilityRole="button" accessibilityLabel={`Add ${quantity ? 'one ' : ''}${name}`} disabled={addDisabled}
        accessibilityState={{ disabled: addDisabled }} onPress={onAdd}
        style={({ pressed }) => [styles.step, styles.add, (pressed || addDisabled) && styles.faded]}>
        <Icon name="plus" size={18} color="#fff" />
      </Pressable>
    </View>
  );
}

export function ShopCartBar() {
  const { cart, pending } = useCommerceCart();
  useHideFloatingPass(Boolean(cart));
  if (!cart) return null;
  const { quantity, subtotalMinor } = cartTotals(cart.lines);
  return (
    <View style={styles.bar}>
      <View style={styles.barContent}>
        <View style={ui.flex}>
          <Text style={ui.title}>{formatKes(subtotalMinor)}</Text>
          <Text style={ui.meta}>{quantity} {quantity === 1 ? 'item' : 'items'} · {cart.merchant.name}</Text>
        </View>
        <Action label={pending ? 'Pending order' : 'Review order'} primary icon="arrow-right"
          onPress={() => router.push('/merchants/order-review')} />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  quantity: { flexDirection: 'row', alignItems: 'center', justifyContent: 'flex-end', gap: 8 },
  step: { alignItems: 'center', backgroundColor: colors.white, borderColor: palette.line, borderRadius: 12, borderWidth: 1, height: 44, justifyContent: 'center', width: 44 },
  add: { backgroundColor: palette.teal, borderColor: palette.teal },
  faded: { opacity: 0.48 },
  bar: { backgroundColor: colors.white, borderTopColor: palette.line, borderTopWidth: 1, paddingHorizontal: 14, paddingVertical: 8 },
  barContent: { alignItems: 'center', alignSelf: 'center', flexDirection: 'row', gap: 10, maxWidth: 620, width: '100%' },
});
