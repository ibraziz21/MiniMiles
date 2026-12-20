import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApiClient } from '@/api/client';

vi.mock('expo-constants', () => ({ default: { expoConfig: { version: '1.0.0', android: { versionCode: 1 } } } }));
vi.mock('react-native', () => ({ Platform: { OS: 'android' } }));

const hub = 'https://hub.example.test';
const merchantId = '19be6dd7-4023-4712-a327-25b0f1d33fc1';
const productId = '29f281f4-8485-4bb3-b8dd-e14cb73a5452';
const photoPath = `/api/v1/commerce/products/${productId}/photo`;
const product = {
  id: productId,
  merchant_id: merchantId,
  name: 'Canvas tote',
  description: null,
  price_minor: 160075,
  delivery: true,
  pickup: false,
  availability: 'tracked',
  available: true,
  lead_time_minutes: null,
  photo_url: photoPath,
};

function respond(payload: unknown) {
  const fetcher = vi.fn(async () => Response.json(payload));
  vi.stubGlobal('fetch', fetcher);
  return fetcher;
}

describe('buyer Shop API client', () => {
  beforeEach(() => vi.stubEnv('EXPO_PUBLIC_API_BASE_URL', `${hub}/`));
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

  it('requests the merchant catalogue with the member token and resolves cover photos through the Hub', async () => {
    const fetcher = respond({ schemaVersion: 1, merchantId, products: [product] });
    const result = await createApiClient({ accessToken: 'fixture-token' }).getCommerceShop(merchantId);
    expect(fetcher).toHaveBeenCalledWith(`${hub}/api/v1/commerce/shops/${merchantId}`, expect.objectContaining({
      headers: expect.objectContaining({ Authorization: 'Bearer fixture-token', 'X-Akiba-Platform': 'android' }),
    }));
    expect(result).toEqual([{
      id: productId, merchantId, name: 'Canvas tote', description: null, priceMinor: 160075, delivery: true, pickup: false,
      availability: 'tracked', available: true, leadTimeMinutes: null,
      photoUrl: expect.stringMatching(/^https:\/\/hub\.example\.test\/api\/v1\/commerce\/products\/[\da-f-]+\/photo\?v=\d+$/),
    }]);
    expect(new URL(result[0].photoUrl!).pathname).toBe(photoPath);
  });

  it('preserves photo order and option pricing without accepting arbitrary URLs', async () => {
    const client = createApiClient({ accessToken: 'fixture-token' });
    const variants = [{ id: productId, label: 'Small', priceMinor: 42000, available: true }];
    respond({ schemaVersion: 1, merchantId, products: [{ ...product, variants, photo_ids: [merchantId, productId] }] });
    const [item] = await client.getCommerceShop(merchantId);
    expect(item.variants).toEqual(variants);
    expect(item.photoUrls?.map(url => new URL(url).searchParams.get('photoId'))).toEqual([merchantId, productId]);
    expect(item.photoUrls?.every(url => url.startsWith(hub + photoPath + '?'))).toBe(true);
    respond({ schemaVersion: 1, merchantId, products: [{ ...product, photo_ids: ['https://example.org/image'] }] });
    await expect(client.getCommerceShop(merchantId)).rejects.toThrow();
  });

  it('supports published products without a photo and an empty catalogue', async () => {
    const client = createApiClient({ accessToken: 'fixture-token' });
    respond({ schemaVersion: 1, merchantId, products: [{ ...product, photo_url: undefined, available: false }] });
    expect(await client.getCommerceShop(merchantId)).toMatchObject([{ available: false, photoUrl: null }]);
    respond({ schemaVersion: 1, merchantId, products: [] });
    expect(await client.getCommerceShop(merchantId)).toEqual([]);
  });

  it.each([
    { name: 'external cover', payload: { merchantId, products: [{ ...product, photo_url: 'https://example.test/cover' }] } },
    { name: 'cover for a different product', payload: { merchantId, products: [{ ...product, photo_url: `/api/v1/commerce/products/${merchantId}/photo` }] } },
    { name: 'product from another merchant', payload: { merchantId, products: [{ ...product, merchant_id: productId }] } },
    { name: 'catalogue for another merchant', payload: { merchantId: productId, products: [] } },
  ])('rejects a $name', async ({ payload }) => {
    respond({ schemaVersion: 1, ...payload });
    await expect(createApiClient({ accessToken: 'fixture-token' }).getCommerceShop(merchantId)).rejects.toThrow();
  });

  it('requires a member session before requesting a catalogue', async () => {
    const fetcher = respond(null);
    await expect(createApiClient().getCommerceShop(merchantId)).rejects.toMatchObject({ status: 401 });
    expect(fetcher).not.toHaveBeenCalled();
  });
});

describe('Explore product links', () => {
  beforeEach(() => vi.stubEnv('EXPO_PUBLIC_API_BASE_URL', hub));
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
  it('encodes filters and builds the photo URL from the product ID and version', async () => {
    const fetcher = respond({ schemaVersion: 1, products: [{
      id: productId, merchantId, merchantSlug: 'studio', merchantName: 'Studio', name: 'Canvas tote',
      priceMinor: 160075, delivery: true, pickup: false, estimatedMiles: 16, category: 'Art & craft', version: 3,
    }], total: 1, nextCursor: null, categories: ['Art & craft'] });
    const result = await createApiClient({accessToken:'token'}).discoverProducts({q:'tote',method:'delivery',category:'Art & craft'});
    expect(fetcher).toHaveBeenCalledWith(hub + '/api/v1/commerce/products?q=tote&method=delivery&category=Art+%26+craft',expect.anything());
    expect(result.products[0].photoUrl).toBe(hub + photoPath + '?v=3');
  });
  it('looks up a focused product beyond the page and checks its shop', async () => {
    const client = createApiClient({accessToken:'token'});
    for (const owner of [merchantId,productId]) {
      vi.stubGlobal('fetch',vi.fn().mockResolvedValueOnce(Response.json({schemaVersion:1,merchantId,products:[]}))
        .mockResolvedValueOnce(Response.json({schemaVersion:1,product:{...product,merchant_id:owner}})));
      expect(await client.getCommerceShop(merchantId,productId)).toHaveLength(owner === merchantId ? 1 : 0);
    }
  });
});
