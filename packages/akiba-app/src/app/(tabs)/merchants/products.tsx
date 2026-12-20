import { useLocalSearchParams } from 'expo-router';
import { ProductBrowser } from '@/features/orders/product-discovery';

export default function ProductsScreen() {
  const { q } = useLocalSearchParams<{ q?: string }>();
  const query = typeof q === 'string' ? q.slice(0, 80) : '';
  return <ProductBrowser key={query} initialQuery={query} />;
}
