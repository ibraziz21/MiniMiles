import { Image } from 'expo-image';
import { useState } from 'react';
import { Modal, Pressable, StyleSheet, Text, View } from 'react-native';

import type { CommerceShopProduct } from '@/contracts';
import { ActivityIndicator, Icon, colors, fontFamily, radius } from '@/design-system';
import { Action, ui } from '@/features/profile/ui';
import { cartLineKey, formatKes, maxCartLines, type CartMerchant, type CartProduct } from './cart';
import { CartQuantity } from './cart-controls';
import { useCommerceCart } from './cart-provider';

const accent = colors.tealDark;
const pageSize = 12;
const filters = [
  { value: 'all', label: 'All products' },
  { value: 'delivery', label: 'Delivery' },
  { value: 'pickup', label: 'Pickup' },
] as const;

type Filter = (typeof filters)[number]['value'];

export function MerchantShop({
  merchant, products, loading, error, onRefresh, focusId,
}: {
  focusId?: string;
  merchant: CartMerchant;
  products: CommerceShopProduct[];
  loading: boolean;
  error: boolean;
  onRefresh: () => void;
}) {
  const [filter, setFilter] = useState<Filter>('all');
  const [visibleCount, setVisibleCount] = useState(pageSize);
  const [choices, setChoices] = useState<Record<string, string>>({});
  const [replacement, setReplacement] = useState<{ priorId: string; priorName: string; product: CartProduct } | null>(null);
  const { cart, pending, add, adjust } = useCommerceCart();
  const matches = filter === 'all' ? products : products.filter((product) => product[filter]);
  const focused = matches.findIndex(product => product.id === focusId);
  const firstCover = focused >= 0 ? focused : matches.findIndex((product) => product.photoUrl && product.available);
  const featured = firstCover < 0 ? null : matches[firstCover];
  const remaining = featured ? matches.filter((product) => product.id !== featured.id) : matches;
  const hasResults = !loading && !error && products.length > 0;

  function addProduct(product: CartProduct) {
    if (cart && cart.merchant.id !== merchant.id) setReplacement({ priorId: cart.merchant.id, priorName: cart.merchant.name, product });
    else add(merchant, product);
  }

  function card(product: CommerceShopProduct, featured = false) {
    const shopLines = cart?.merchant.id === merchant.id ? cart.lines : [];
    const choice = product.variants?.find(v => v.id === choices[product.id]);
    const selected: CartProduct | null = choice ? {
      ...product, variantId: choice.id, name: product.name + ' · ' + choice.label, priceMinor: choice.priceMinor,
    } : product.variants?.length ? null : product;
    const key = selected ? cartLineKey(selected) : '';
    const quantity = shopLines.find(line => cartLineKey(line) === key)?.quantity ?? 0;
    const available = product.available && (choice?.available ?? true);
    return <ProductCard key={product.id} product={product} featured={featured || Boolean(product.variants?.length || (product.photoUrls?.length ?? 0) > 1)}
      choice={choice} onChoose={id => setChoices(current => ({ ...current, [product.id]: id }))}>
      {selected && (available || quantity > 0) ? (
        <View style={styles.productControls}>
          {available ? (
            <CartQuantity name={selected.name} quantity={quantity} disabled={Boolean(pending || (!quantity && shopLines.length >= maxCartLines))}
              onAdd={() => addProduct(selected)} onRemove={() => adjust(merchant.id, key, -1)} />
          ) : (
            <Action label="Remove from cart" disabled={Boolean(pending)} onPress={() => adjust(merchant.id, key, -quantity)} />
          )}
        </View>
      ) : null}
    </ProductCard>;
  }

  return (
    <View style={styles.panel}>
      <View style={styles.headingRow}>
        <View style={styles.copy}>
          <Text accessibilityRole="header" style={styles.heading}>Shop</Text>
          {hasResults ? (
            <Text accessibilityLiveRegion="polite" style={styles.muted}>
              {matches.length} {matches.length === 1 ? 'product' : 'products'}
            </Text>
          ) : null}
        </View>
        {!loading && !error ? (
          <Pressable accessibilityRole="button" accessibilityLabel="Refresh shop" onPress={onRefresh} style={styles.iconButton}>
            <Icon name="refresh-cw" size={17} color={accent} />
          </Pressable>
        ) : null}
      </View>

      {focusId && !loading && !error && !products.some(item => item.id === focusId) ?
        <Text style={styles.muted}>That listing is no longer available.</Text> : null}
      {products.length > 0 && !error ? (
        <View style={styles.filters} accessibilityLabel="Fulfilment filters">
          {filters.map(({ value, label }) => {
            const selected = filter === value;
            return (
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ selected }}
                key={value}
                onPress={() => { setFilter(value); setVisibleCount(pageSize); }}
                style={({ pressed }) => [styles.filter, selected && styles.filterSelected, pressed && styles.pressed]}
              >
                <Text style={[styles.filterText, selected && styles.filterTextSelected]}>{label}</Text>
              </Pressable>
            );
          })}
        </View>
      ) : null}

      {loading ? (
        <View accessibilityLiveRegion="polite" style={styles.state}>
          <ActivityIndicator color={accent} />
          <Text style={styles.muted}>Loading products…</Text>
        </View>
      ) : error ? (
        <View accessibilityLiveRegion="polite" style={styles.state}>
          <Text style={styles.stateTitle}>Couldn’t load the shop</Text>
          <Pressable accessibilityRole="button" onPress={onRefresh} style={styles.textButton}>
            <Text style={styles.textButtonLabel}>Try again</Text>
          </Pressable>
        </View>
      ) : matches.length === 0 ? (
        <View accessibilityLiveRegion="polite" style={styles.state}>
          <Icon name="shopping-bag" size={24} color={accent} />
          <Text style={styles.stateTitle}>
            {products.length === 0 ? 'No products listed yet' : `No products for ${filter}`}
          </Text>
        </View>
      ) : (
        <View style={styles.products}>
          {featured ? card(featured, true) : null}
          {remaining.slice(0, featured ? visibleCount - 1 : visibleCount).map((product) => card(product))}
          {matches.length > visibleCount ? (
            <Pressable accessibilityRole="button" onPress={() => setVisibleCount((count) => count + pageSize)} style={styles.textButton}>
              <Text style={styles.textButtonLabel}>Show more products</Text>
              <Icon name="chevron-down" color={accent} />
            </Pressable>
          ) : null}
        </View>
      )}
      <Modal visible={replacement !== null} transparent animationType="fade" onRequestClose={() => setReplacement(null)}>
        {replacement ? (
          <View style={styles.modalBackdrop}>
            <View accessibilityViewIsModal style={styles.modalCard}>
              <Text accessibilityRole="header" style={ui.heading}>Start a new cart?</Text>
              <Text style={ui.body}>Your cart has items from {replacement.priorName}. Replace them with this item from {merchant.name}?</Text>
              <View style={styles.modalActions}>
                <Action label="Keep cart" onPress={() => setReplacement(null)} />
                <Action label="Replace cart" primary onPress={() => {
                  add(merchant, replacement.product, replacement.priorId);
                  setReplacement(null);
                }} />
              </View>
            </View>
          </View>
        ) : null}
      </Modal>
    </View>
  );
}

function ProductCard({ product, featured, choice, onChoose, children }: {
  product: CommerceShopProduct;
  featured: boolean;
  choice?: NonNullable<CommerceShopProduct['variants']>[number];
  onChoose: (id: string) => void;
  children: React.ReactNode;
}) {
  const [photo, setPhoto] = useState<string | null>(null);
  const { availability, leadTimeMinutes, delivery, pickup, priceMinor, name, description, photoUrls, variants } = product;
  const available = product.available && (choice?.available ?? true);
  const photoUrl = photo && photoUrls?.includes(photo) ? photo : photoUrls?.[0] ?? product.photoUrl;
  let availabilityText = available ? 'In stock' : 'Out of stock';
  if (available && availability === 'made_to_order') {
    availabilityText = leadTimeMinutes ? `Made to order · ${formatLeadTime(leadTimeMinutes)}` : 'Made to order';
  }
  const fulfilment = delivery && pickup ? 'Delivery · Pickup' : delivery ? 'Delivery' : pickup ? 'Pickup' : null;

  return (
    <View style={[styles.product, featured && styles.featured]}>
      <ProductPhoto key={photoUrl ?? 'no-photo'} uri={photoUrl} featured={featured} />
      {photoUrls && photoUrls.length > 1 ? <View style={styles.filters}>
        {photoUrls.map((uri, index) => <Pressable key={uri} accessibilityRole="button"
          accessibilityLabel={name + ', photo ' + (index + 1) + ' of ' + photoUrls.length}
          accessibilityState={{ selected: uri === photoUrl }} onPress={() => setPhoto(uri)}
          style={[styles.preview, uri === photoUrl && styles.current]}>
          <Image source={uri} style={StyleSheet.absoluteFill} contentFit="cover" cachePolicy="none" />
        </Pressable>)}
      </View> : null}
      <View style={[styles.productBody, featured && styles.featuredBody]}>
        <Text style={[styles.name, featured && styles.featuredName]}>{name}</Text>
        <Text accessibilityLiveRegion="polite" style={styles.price}>{variants?.length && !choice ? 'From ' : ''}{formatKes(choice?.priceMinor ?? priceMinor)}</Text>
        {description ? <Text style={styles.description}>{description}</Text> : null}
        <View style={styles.productFacts}>
          {fulfilment ? <Text style={styles.fulfilment}>{fulfilment}</Text> : null}
          <Text style={[styles.stock, available && styles.stockAvailable]}>{availabilityText}</Text>
        </View>
        {variants?.length ? <>
          <Text style={styles.optionLabel}>Choose an option</Text>
          <View style={styles.filters}>
            {variants.map(option => {
              const selected = choice?.id === option.id;
              return <Pressable key={option.id} accessibilityRole="radio"
                accessibilityState={{ checked: selected, disabled: !option.available }}
                disabled={!option.available} onPress={() => onChoose(option.id)}
                style={[styles.filter, selected && styles.filterSelected]}>
                <Text style={[styles.filterText, !option.available && styles.muted, selected && styles.filterTextSelected]}>
                  {option.label} · {option.available ? formatKes(option.priceMinor) : 'Sold out'}
                </Text>
              </Pressable>;
            })}
          </View>
        </> : null}
        {children}
      </View>
    </View>
  );
}

function ProductPhoto({ uri, featured }: { uri: string | null; featured: boolean }) {
  const [failed, setFailed] = useState(false);
  return (
    <View accessible={false} style={[styles.photo, featured ? styles.featuredPhoto : styles.thumbnailPhoto]}>
      {!uri || failed ? <Icon name="shopping-bag" size={24} color={accent} /> : (
        <Image
          accessible={false}
          source={uri}
          style={StyleSheet.absoluteFill}
          contentFit="cover"
          priority={featured ? 'high' : 'normal'}
          cachePolicy="none"
          transition={120}
          onError={() => setFailed(true)}
        />
      )}
    </View>
  );
}

function formatLeadTime(minutes: number) {
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const remainder = minutes % 60;
  return [days && `${days} d`, hours && `${hours} hr`, remainder && `${remainder} min`].filter(Boolean).join(' ');
}

const styles = StyleSheet.create({
  panel: { alignSelf: 'center', gap: 16, maxWidth: 680, padding: 16, width: '100%' },
  headingRow: { alignItems: 'center', flexDirection: 'row', gap: 12 },
  copy: { flex: 1 },
  heading: { color: colors.ink, fontFamily: fontFamily.sansBold, fontSize: 25, lineHeight: 31 },
  muted: { color: colors.muted, fontFamily: fontFamily.sans, fontSize: 14 },
  iconButton: { alignItems: 'center', backgroundColor: colors.white, borderColor: colors.line, borderRadius: radius.full, borderWidth: 1, height: 44, justifyContent: 'center', width: 44 },
  filters: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  filter: { alignItems: 'center', backgroundColor: colors.white, borderColor: colors.line, borderRadius: radius.full, borderWidth: 1, justifyContent: 'center', minHeight: 44, paddingHorizontal: 14, paddingVertical: 7 },
  filterSelected: { backgroundColor: accent, borderColor: accent },
  filterText: { color: colors.ink, fontFamily: fontFamily.sansSemiBold, fontSize: 14 },
  filterTextSelected: { color: colors.white },
  pressed: { opacity: 0.78 },
  products: { gap: 12 },
  product: { alignItems: 'flex-start', backgroundColor: colors.white, borderColor: colors.line, borderRadius: radius.md, borderWidth: 1, flexDirection: 'row', gap: 12, padding: 10 },
  featured: { flexDirection: 'column', padding: 12 },
  photo: { alignItems: 'center', backgroundColor: colors.tint, borderRadius: radius.sm, justifyContent: 'center', overflow: 'hidden' },
  preview: { height: 50, width: 50, overflow: 'hidden', borderRadius: radius.sm, borderWidth: 2, borderColor: colors.line },
  current: { borderColor: accent },
  optionLabel: { marginVertical: 6, color: colors.ink, fontFamily: fontFamily.sansSemiBold, fontSize: 14 },
  thumbnailPhoto: { height: 84, width: 84 },
  featuredPhoto: { aspectRatio: 1.8, width: '100%' },
  productBody: { flex: 1, gap: 4, minWidth: 0 },
  featuredBody: { flex: 0, width: '100%', paddingBottom: 3 },
  name: { color: colors.ink, fontFamily: fontFamily.sansBold, fontSize: 16, lineHeight: 22 },
  featuredName: { fontSize: 20, lineHeight: 26 },
  price: { color: colors.ink, fontFamily: fontFamily.sansBold, fontSize: 16 },
  description: { color: colors.muted, fontFamily: fontFamily.sans, fontSize: 14, lineHeight: 19 },
  productFacts: { alignItems: 'flex-start', flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: 3 },
  fulfilment: { backgroundColor: colors.tint, borderRadius: radius.sm, color: accent, fontFamily: fontFamily.sansSemiBold, fontSize: 12, overflow: 'hidden', paddingHorizontal: 8, paddingVertical: 3 },
  stock: { color: colors.muted, fontFamily: fontFamily.sansMedium, fontSize: 12, paddingVertical: 3 },
  stockAvailable: { color: accent },
  productControls: { alignItems: 'flex-end', marginTop: 3 },
  modalBackdrop: { alignItems: 'center', backgroundColor: colors.scrim, flex: 1, justifyContent: 'center', padding: 20 },
  modalCard: { backgroundColor: colors.white, borderRadius: radius.lg, gap: 14, maxWidth: 420, padding: 20, width: '100%' },
  modalActions: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, justifyContent: 'flex-end' },
  state: { alignItems: 'center', backgroundColor: colors.white, borderColor: colors.line, borderRadius: radius.md, borderWidth: 1, gap: 12, minHeight: 126, justifyContent: 'center', padding: 16 },
  stateTitle: { color: colors.ink, fontFamily: fontFamily.sansSemiBold, fontSize: 16, textAlign: 'center' },
  textButton: { alignItems: 'center', alignSelf: 'center', flexDirection: 'row', gap: 8, justifyContent: 'center', minHeight: 44, paddingHorizontal: 12 },
  textButtonLabel: { color: accent, fontFamily: fontFamily.sansBold, fontSize: 14 },
});
