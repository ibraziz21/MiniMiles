import { Image } from 'expo-image';
import { router } from 'expo-router';
import { useCallback, useEffect, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View, useWindowDimensions } from 'react-native';
import { createApiClient } from '@/api';
import { useAuth } from '@/auth';
import { MilesAmount } from '@/components/miles-amount';
import { useFeatureFlags } from '@/config';
import { ActivityIndicator, Icon, colors, fontFamily } from '@/design-system';
import { useProfileResource } from '@/features/profile/use-profile-resource';
import { formatKes } from './cart';

type Page = Awaited<ReturnType<ReturnType<typeof createApiClient>['discoverProducts']>>;
type Method = 'all' | 'delivery' | 'pickup';
const methods = [['all','All fulfilment'],['delivery','Delivery'],['pickup','Pickup']] as const;
const accent = colors.tealDark;

export function openProductSearch(q = '') {
  router.push({ pathname: '/merchants/products', params: { q: q.trim().slice(0, 80) } });
}

function Tile({ product, width }: { product: Page['products'][number]; width: number }) {
  const [failed, setFailed] = useState(false);
  const method = product.pickup && product.delivery ? 'Delivery · Pickup' : product.pickup ? 'Pickup' : 'Delivery';
  return <Pressable accessibilityRole="button" accessibilityHint="Opens the product in the merchant’s shop"
    style={({pressed}) => [styles.tile, {width}, pressed && {opacity: 0.75}]}
    onPress={() => router.push({ pathname: '/merchants/[slug]', params: { slug: product.merchantSlug, tab: 'shop', productId: product.id } })}>
    <View style={styles.cover}>
      {failed ? <Icon name="shopping-bag" color={colors.muted} size={30} /> :
        <Image source={{uri: product.photoUrl}} contentFit="cover" style={StyleSheet.absoluteFill} transition={150} onError={() => setFailed(true)} />}
      <Text style={styles.badge}>{method}</Text>
    </View>
    <View style={styles.details}>
      <Text style={styles.small} numberOfLines={1}>{product.merchantName}</Text>
      <Text style={styles.name} numberOfLines={2}>{product.name}</Text>
      <Text style={styles.price}>{product.hasVariants ? 'From ' : ''}{formatKes(product.priceMinor)}</Text>
      {product.estimatedMiles > 0 ? <View style={styles.reward}>
        <MilesAmount amount={product.estimatedMiles} color={accent} />
        <Text style={styles.estimate}>est.</Text>
      </View> : null}
    </View>
  </Pressable>;
}

export function ExploreProducts() {
  const { productDiscovery, onlineOrders } = useFeatureFlags();
  const { session, accessToken } = useAuth();
  if (!onlineOrders || !productDiscovery || !session || !accessToken) return null;
  return <ProductRow key={session.user.id} token={accessToken} />;
}

function ProductRow({ token }: { token: string }) {
  const { width } = useWindowDimensions();
  const load = useCallback(() => createApiClient({accessToken: token}).discoverProducts({limit: 6}), [token]);
  const { data, error, reload } = useProfileResource(load);
  if (error) return <Pressable accessibilityRole="button" style={styles.retry} onPress={() => void reload()}>
    <Text style={styles.action}>Couldn’t load Shop online. Try again</Text>
  </Pressable>;
  if (!data?.products.length) return null;
  return <View style={styles.section}>
    <View style={styles.between}>
      <Text accessibilityRole="header" style={styles.heading}>Shop online</Text>
      <Pressable accessibilityRole="button" accessibilityLabel="See all products" style={styles.button} onPress={() => openProductSearch()}>
        <Text style={styles.action}>See all</Text><Icon name="chevron-right" size={16} color={accent} />
      </Pressable>
    </View>
    <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.row}>
      {data.products.map(item => <Tile key={item.id} product={item} width={Math.min(218, Math.max(156, width * 0.45))} />)}
    </ScrollView>
  </View>;
}

export function ProductBrowser({ initialQuery }: { initialQuery: string }) {
  const { accessToken, session } = useAuth();
  const { productDiscovery, onlineOrders } = useFeatureFlags();
  const [value, setValue] = useState(initialQuery);
  const [query, setQuery] = useState(initialQuery);
  const [method, setMethod] = useState<Method>('all');
  const [category, setCategory] = useState('');
  useEffect(() => {
    const timer = setTimeout(() => setQuery(value.trim()), 300);
    return () => clearTimeout(timer);
  }, [value]);
  return <ScrollView contentInsetAdjustmentBehavior="automatic" keyboardShouldPersistTaps="handled" style={styles.screen} contentContainerStyle={styles.page}>
    <View style={styles.header}>
      <Pressable accessibilityRole="button" accessibilityLabel="Back to Explore" style={styles.button} onPress={() => router.canGoBack() ? router.back() : router.replace('/')}>
        <Icon name="arrow-left" size={24} color={colors.ink} />
      </Pressable>
      <Text accessibilityRole="header" style={styles.heading}>Shop online</Text>
    </View>
    {onlineOrders && productDiscovery && accessToken && session ? <>
      <View style={styles.search}>
        <Icon name="search" size={18} color={colors.muted} />
        <TextInput value={value} style={styles.input} onChangeText={v => { setValue(v); setCategory(''); }}
          onSubmitEditing={() => setQuery(value.trim())} maxLength={80} returnKeyType="search" placeholderTextColor={colors.muted}
          placeholder="Search products and merchants…" accessibilityLabel="Search products and merchants" />
        {value ? <Pressable accessibilityLabel="Clear product search" accessibilityRole="button" onPress={() => { setValue(''); setCategory(''); }} style={styles.button}>
          <Icon name="x" color={colors.ink} size={18} />
        </Pressable> : null}
      </View>
      <View style={styles.methods}>{methods.map(([id, text]) => <Chip key={id} label={text} active={method === id}
        onPress={() => {setMethod(id); setCategory('');}} />)}</View>
      {value.trim() !== query ? <ActivityIndicator color={accent} /> :
        <Results key={JSON.stringify([session.user.id, query, method, category])} token={accessToken}
          query={query} method={method} category={category} choose={setCategory} />}
    </> : <Text style={styles.small}>Product discovery is unavailable.</Text>}
  </ScrollView>;
}

function Chip({ label, active, onPress }: { label: string; active: boolean; onPress: () => void }) {
  return <Pressable accessibilityRole="button" accessibilityState={{selected: active}} onPress={onPress}
    style={[styles.chip, active && {backgroundColor: accent, borderColor: accent}]}>
    <Text style={[styles.chipText, active && {color: colors.white}]}>{label}</Text>
  </Pressable>;
}

function Results({ token, query, method, category, choose }: {
  token: string; query: string; method: Method; category: string; choose: (value: string) => void;
}) {
  const [cursors, setCursors] = useState<string[]>([]);
  const cursor = cursors.at(-1);
  const { width } = useWindowDimensions();
  const load = useCallback(() => createApiClient({accessToken: token}).discoverProducts({
    q: query, method, category, cursor, limit: 12,
  }), [token, query, method, category, cursor]);
  const { data, loading, error, reload } = useProfileResource(load);
  if (loading) return <ActivityIndicator color={accent} />;
  if (!data || error) return <Pressable accessibilityRole="button" style={styles.retry} onPress={() => void reload()}>
    <Text style={styles.action}>Couldn’t load products. Try again</Text>
  </Pressable>;
  const next = data.nextCursor;
  const categories = [...new Set(['', ...data.categories, category])];
  const count = width >= 700 ? 3 : 2;
  const tileWidth = Math.floor((Math.min(width, 840) - 32 - 12 * (count - 1)) / count);
  return <>
    {categories.length > 1 && <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.categories}>
      {categories.map(item => <Chip key={item} label={item || 'All items'} active={category === item} onPress={() => choose(item)} />)}
    </ScrollView>}
    <Text accessibilityLiveRegion="polite" style={styles.small}>{data.total} {data.total === 1 ? 'product' : 'products'} available</Text>
    {data.products.length ? <View style={styles.grid}>
      {data.products.map(item => <Tile key={item.id} product={item} width={tileWidth} />)}
    </View> : <Text style={styles.name}>No matching products. Try another search or filter.</Text>}
    {(next || cursor) && <View style={styles.pagination}>
      {cursor && <Pressable accessibilityRole="button" style={styles.button} onPress={() => setCursors(cursors.slice(0,-1))}>
        <Text style={styles.action}>Previous</Text></Pressable>}
      <Text style={styles.small}>Page {cursors.length+1}</Text>
      {next && <Pressable accessibilityRole="button" style={styles.button} onPress={() => setCursors([...cursors,next])}>
        <Text style={styles.action}>Next page</Text></Pressable>}
    </View>}
  </>;
}

const styles = StyleSheet.create({
  screen: {backgroundColor: colors.paper, flex: 1},
  page: {alignSelf: 'center', maxWidth: 840, width: '100%', padding: 16, gap: 14, paddingBottom: 96},
  section: {marginBottom: 28},
  header: {flexDirection: 'row', alignItems: 'center', gap: 8},
  between: {flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 16, marginBottom: 6},
  heading: {fontFamily: fontFamily.sansBold, fontSize: 21, color: colors.ink, letterSpacing: -0.5},
  action: {fontFamily: fontFamily.sansBold, fontSize: 14, color: accent},
  button: {minWidth: 44, minHeight: 44, flexDirection: 'row', alignItems: 'center', justifyContent: 'center'},
  retry: {padding: 16, minHeight: 48},
  row: {paddingHorizontal: 16, gap: 12},
  tile: {backgroundColor: colors.white, borderRadius: 16, borderWidth: 1, borderColor: colors.line, overflow: 'hidden'},
  cover: {width: '100%', aspectRatio: 1, backgroundColor: colors.tint, alignItems: 'center', justifyContent: 'center'},
  badge: {position: 'absolute', top: 9, left: 8, color: colors.ink, fontSize: 11, fontFamily: fontFamily.sansSemiBold,
    backgroundColor: colors.white, borderRadius: 12, paddingHorizontal: 8, paddingVertical: 4},
  details: {padding: 11, gap: 4, flex: 1},
  small: {fontSize: 13, color: colors.muted, fontFamily: fontFamily.sansMedium},
  name: {fontFamily: fontFamily.sansSemiBold, fontSize: 16, color: colors.ink, lineHeight: 21, marginBottom: 6},
  price: {fontSize: 16, fontFamily: fontFamily.sansBold, color: accent, marginTop: 'auto'},
  reward: {alignItems: 'center', flexDirection: 'row', gap: 4, backgroundColor: colors.tint,
    borderRadius: 8, alignSelf: 'flex-start', paddingHorizontal: 7, paddingVertical: 3},
  estimate: {fontSize: 12, fontFamily: fontFamily.sansMedium, color: colors.muted},
  search: {flexDirection: 'row', alignItems: 'center', backgroundColor: colors.white, borderRadius: 14,
    borderColor: colors.line, borderWidth: 1, paddingLeft: 12, gap: 8},
  input: {minHeight: 48, flex: 1, minWidth: 0, color: colors.ink, fontSize: 15, fontFamily: fontFamily.sans},
  methods: {flexDirection: 'row', gap: 6, flexWrap: 'wrap'},
  chip: {minHeight: 44, justifyContent: 'center', borderRadius: 24, paddingHorizontal: 13, borderWidth: 1,
    backgroundColor: colors.white, borderColor: colors.line},
  chipText: {fontSize: 13, fontFamily: fontFamily.sansSemiBold, color: colors.ink},
  categories: {gap: 6},
  grid: {flexDirection: 'row', flexWrap: 'wrap', gap: 12},
  pagination: {flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between'},
});
