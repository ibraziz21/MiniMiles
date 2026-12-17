import { profileActivitySchema, profileSharesSchema, savedPlacesSchema } from '@/contracts/profile-library';
import { voucherPresentationSchema, voucherPresentationStatusSchema } from '@/contracts/owned-vouchers';
import { welcomeOfferResponseSchema, type WelcomeOffer } from '@/contracts/welcome-offer';
import { orderTrackingFeedSchema, orderWatchResultSchema, type OrderWatch } from '@/contracts/order-tracking';
import {
  contributionRequestSchema,
  contributionSubmitResultSchema,
  merchantContributionStatusSchema,
  type ContributionAnswers,
  type ContributionRequest,
  type MerchantContributionStatus,
} from '@/contracts/contribution';
import {
  checkoutPreviewInputSchema, checkoutPreviewSchema, checkoutRequestSchema, commerceCommandResultSchema,
  commerceActiveOrderSchema, commerceBuyerQuoteCodeSchema, commerceQuoteVouchersSchema,
  commerceOrderListSchema, commerceOrderResultSchema, commercePaymentReferenceSchema, commercePinSchema, commerceShopSchema, commerceProductSchema, discoveryPageSchema,
  type BuyerCaseAction, type BuyerHandoverAction, type BuyerPaymentAction, type BuyerResolutionAction, type CheckoutPreviewInput, type CheckoutRequest,
} from '@/contracts/commerce';
import Constants from 'expo-constants';
import { Platform } from 'react-native';
import type { z } from 'zod';

import {
  mobileBootstrapSchema,
  mobileConfigSchema,
  mobileHomeSchema,
  mobilePassSchema,
  passPresentationSchema,
  mobileSettingsSchema,
  settingsUpdateSchema,
  deviceRegistrationSchema,
  testPushResultSchema,
  notificationPreferencesSchema,
  merchantDirectoryResponseSchema,
  voucherCatalogueSchema,
  voucherStateSchema,
  mobileOverviewSchema,
  merchantStateSchema,
  saveMerchantResponseSchema,
  merchantDetailSchema,
  merchantStateDetailSchema,
  verifiedVisitHelpfulResponseSchema,
  verifiedVisitReportResponseSchema,
  verifiedVisitPhotoUploadIntentSchema,
  verifiedVisitPhotoCompletionSchema,
  verifiedVisitPhotoWithdrawalSchema,
  offerReminderStateSchema,
  merchantOfferFeedSchema,
  ownedVouchersListSchema,
  voucherDetailSchema,
  voucherQuoteSchema,
  voucherRedemptionSchema,
  fundedEligibilitySchema,
  fundedClaimResultSchema,
  loyaltyClaimResultSchema,
  onboardingCompletionSchema,
  accountDeletionSummarySchema,
  accountDeletionChallengeSchema,
  accountDeletionReceiptSchema,
  type MobileBootstrap,
  type MobileConfig,
  type MobileHome,
  type MobilePass,
  type PassPresentation,
  type MobileSettings,
  type SettingsUpdate,
  type DeviceRegistration,
  type TestPushResult,
  type NotificationPreferences,
  type NotificationCategory,
  type MerchantDirectoryResponse,
  type VoucherCatalogue,
  type VoucherState,
  type MobileOverview,
  type MerchantState,
  type SaveMerchantResponse,
  type MerchantDetail,
  type MerchantStateDetail,
  type VerifiedVisitHelpfulResponse,
  type VerifiedVisitReportResponse,
  type VerifiedVisitPhotoUploadIntent,
  type VerifiedVisitPhotoCompletion,
  type VerifiedVisitPhotoWithdrawal,
  type OfferReminderState,
  type MerchantOfferFeed,
  type OwnedVouchersList,
  type VoucherDetail,
  type VoucherQuote,
  type VoucherRedemption,
  type FundedEligibility,
  type FundedClaimResult,
  type LoyaltyClaimResult,
  type VoucherUsePlan,
  type OnboardingCompletion,
  type AccountDeletionSummary,
  type AccountDeletionChallenge,
  type AccountDeletionReceipt,
} from '@/contracts';

import { ApiRequestError } from './errors';
import { fetchWithTimeout } from './timeout';
import {
  getScreenshotMerchantOffers,
  getScreenshotMerchantDetail,
  getScreenshotMerchantStateDetail,
  getScreenshotOwnedVouchers,
  getScreenshotVoucherDetail,
  getScreenshotVoucherCatalogue,
  getScreenshotVoucherState,
  isScreenshotModeEnabled,
  isScreenshotOfferId,
  withScreenshotHomeFixtures,
} from '@/fixtures/screenshot-commerce';

type ApiClientOptions = {
  accessToken?: string | null;
};

function getApiBaseUrl() {
  const value = process.env.EXPO_PUBLIC_API_BASE_URL?.trim();
  if (!value) {
    throw new Error('EXPO_PUBLIC_API_BASE_URL is not configured');
  }
  return value.replace(/\/$/, '');
}

function getNativePlatform(): 'ios' | 'android' {
  if (Platform.OS === 'ios' || Platform.OS === 'android') {
    return Platform.OS;
  }
  throw new Error('The Akiba API client is only available on iOS and Android');
}

export function createRequestId() {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (character) => {
    const random = Math.floor(Math.random() * 16);
    const value = character === 'x' ? random : (random & 0x3) | 0x8;
    return value.toString(16);
  });
}

function toQueryString(params: Record<string, string | number | undefined>): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) query.set(key, String(value));
  }
  const serialized = query.toString();
  return serialized ? `?${serialized}` : '';
}

function getBuildNumber() {
  const expoConfig = Constants.expoConfig;
  if (Platform.OS === 'ios') {
    return expoConfig?.ios?.buildNumber ?? '1';
  }
  return String(expoConfig?.android?.versionCode ?? 1);
}

export function createApiClient({ accessToken }: ApiClientOptions = {}) {
  async function get<T>(path: string, schema: z.ZodType<T, z.ZodTypeDef, unknown>): Promise<T> {
    const headers: Record<string, string> = {
      Accept: 'application/json',
      'X-Akiba-Platform': getNativePlatform(),
      'X-Akiba-App-Version': Constants.expoConfig?.version ?? '0.0.0',
      'X-Akiba-Build': getBuildNumber(),
      'X-Request-Id': createRequestId(),
    };

    if (accessToken) {
      headers.Authorization = `Bearer ${accessToken}`;
    }

    const response = await fetchWithTimeout(`${getApiBaseUrl()}${path}`, { headers });
    const body: unknown = await response.json().catch(() => null);

    if (!response.ok) {
      const serverMessage =
        body && typeof body === 'object' && 'error' in body
          ? (body as { error?: { message?: unknown } }).error?.message
          : null;
      throw new ApiRequestError(
        typeof serverMessage === 'string' ? serverMessage : `Akiba API request failed with ${response.status}`,
        response.status,
        body,
      );
    }

    // Phase 1 may apply the plan's standard { data, meta } envelope. Accept
    // that envelope while keeping the two domain contracts exact and local.
    const payload =
      body && typeof body === 'object' && 'data' in body
        ? (body as { data: unknown }).data
        : body;

    return schema.parse(payload);
  }

  // Mutations are always bearer-authenticated; Content-Type: application/json
  // is sent regardless of whether a body is present (the mutation guard's
  // contract on the hub-page side requires it either way).
  async function mutate<T>(
    method: 'POST' | 'PUT' | 'DELETE' | 'PATCH',
    path: string,
    schema: z.ZodType<T, z.ZodTypeDef, unknown>,
    requestBody?: unknown,
    idempotencyKey?: string,
  ): Promise<T> {
    if (!accessToken) {
      return Promise.reject(new Error(`${method} ${path} requires an authenticated access token`));
    }

    const headers: Record<string, string> = {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'X-Akiba-Platform': getNativePlatform(),
      'X-Akiba-App-Version': Constants.expoConfig?.version ?? '0.0.0',
      'X-Akiba-Build': getBuildNumber(),
      'X-Request-Id': createRequestId(),
      Authorization: `Bearer ${accessToken}`,
    };
    if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;

    const response = await fetchWithTimeout(`${getApiBaseUrl()}${path}`, {
      method,
      headers,
      body: requestBody !== undefined ? JSON.stringify(requestBody) : undefined,
    });
    const body: unknown = await response.json().catch(() => null);

    if (!response.ok) {
      throw new ApiRequestError(`Akiba API request failed with ${response.status}`, response.status, body);
    }

    const payload =
      body && typeof body === 'object' && 'data' in body ? (body as { data: unknown }).data : body;

    return schema.parse(payload);
  }

  return {
    getConfig(): Promise<MobileConfig> {
      return get('/api/v1/config', mobileConfigSchema);
    },
    async discoverProducts(filters: { q?: string; method?: 'all' | 'delivery' | 'pickup'; category?: string; cursor?: string; limit?: number }) {
      if (!accessToken) throw new ApiRequestError('Sign in to discover products.', 401, null);
      const page = await get(`/api/v1/commerce/products${toQueryString(filters)}`, discoveryPageSchema);
      return { ...page, products: page.products.map(product => ({
        ...product, photoUrl: `${getApiBaseUrl()}/api/v1/commerce/products/${product.id}/photo?v=${product.version}`,
      })) };
    },
    async getCommerceShop(merchantId: string, focusId?: string) {
      if (!accessToken) throw new ApiRequestError('Sign in to view this shop.', 401, null);
      const shop = await get(`/api/v1/commerce/shops/${encodeURIComponent(merchantId)}`, commerceShopSchema);
      if (shop.merchantId !== merchantId) throw new Error('The Shop response belongs to a different merchant.');
      // Covers retain their public path when replaced. A fresh URL avoids
      // reusing the previous decoded image after a catalogue refresh.
      // Discovery can link to an item beyond the shop's first 100 products.
      if (focusId && !shop.products.some(item => item.id === focusId)) {
        try {
          const { product } = await get(`/api/v1/commerce/products/${encodeURIComponent(focusId)}`, commerceProductSchema);
          if (product.id === focusId && product.merchantId === merchantId) shop.products.unshift(product);
        } catch (error) {
          if (!(error instanceof ApiRequestError && error.status === 404)) throw error;
        }
      }
      const coverVersion = Date.now();
      return shop.products.map(({ photoPath, photoIds, ...product }) => ({
        ...product,
        ...(photoPath && photoIds?.length ? {
          photoUrls: photoIds.map(id => `${getApiBaseUrl()}${photoPath}?photoId=${id}&v=${coverVersion}`),
        } : {}),
        photoUrl: photoPath ? `${getApiBaseUrl()}${photoPath}?v=${coverVersion}` : null,
      }));
    },
    getCommerceOrders(cursor?: string) {
      if (!accessToken) return Promise.reject(new ApiRequestError('Sign in to view orders.', 401, null));
      return get(`/api/v1/commerce/orders${toQueryString({ cursor })}`, commerceOrderListSchema);
    },
    getOrderTracking() {
      return get('/api/v1/me/order-tracking', orderTrackingFeedSchema);
    },
    watchOrder(input: OrderWatch) {
      return mutate('POST', '/api/v1/me/order-tracking', orderWatchResultSchema, input);
    },
    clearOrderWatches(installationId: string) {
      return mutate('DELETE', '/api/v1/me/order-tracking', orderWatchResultSchema, { installationId });
    },
    getActiveCommerceOrder() {
      if (!accessToken) return Promise.reject(new ApiRequestError('Sign in to view orders.', 401, null));
      return get('/api/v1/commerce/orders/active', commerceActiveOrderSchema);
    },
    createCommerceQuoteCode() {
      return mutate('POST', '/api/v1/commerce/quote-code', commerceBuyerQuoteCodeSchema, {}, createRequestId());
    },
    getCommerceQuoteVouchers(id: string) {
      if (!accessToken) return Promise.reject(new ApiRequestError('Sign in to view vouchers.', 401, null));
      return get(`/api/v1/commerce/orders/${encodeURIComponent(id)}/quote-vouchers`, commerceQuoteVouchersSchema);
    },
    getCommerceOrder(id: string) {
      if (!accessToken) return Promise.reject(new ApiRequestError('Sign in to view this order.', 401, null));
      return get(`/api/v1/commerce/orders/${encodeURIComponent(id)}`, commerceOrderResultSchema);
    },
    getCommerceHandoverPin(id: string) {
      if (!accessToken) return Promise.reject(new ApiRequestError('Sign in to view the handover PIN.', 401, null));
      return get(`/api/v1/commerce/orders/${encodeURIComponent(id)}/handover-pin`, commercePinSchema);
    },
    recordCommerceHandover(id: string, expectedVersion: number, input: BuyerHandoverAction, idempotencyKey: string) {
      const { action, ...details } = input;
      return mutate('POST', `/api/v1/commerce/orders/${encodeURIComponent(id)}/commands/${action}`,
        commerceCommandResultSchema, { schemaVersion: 1, expectedVersion, ...details }, idempotencyKey);
    },
    resolveCommerceOrder(id: string, expectedVersion: number, input: BuyerResolutionAction | BuyerCaseAction, idempotencyKey: string) {
      const { action, ...details } = input;
      return mutate('POST', `/api/v1/commerce/orders/${encodeURIComponent(id)}/commands/${action}`,
        commerceCommandResultSchema, { schemaVersion: 1, expectedVersion, ...details }, idempotencyKey);
    },
    respondToCommerceQuote(id: string, action: 'accept_quote' | 'decline_quote',
      order: { aggregateVersion: number; quoteRevision: number; voucherId?: string; expectedVoucherDiscountMinor?: number }, idempotencyKey: string) {
      return mutate('POST', `/api/v1/commerce/orders/${encodeURIComponent(id)}/commands/${action}`,
        commerceCommandResultSchema, { schemaVersion: 1, expectedVersion: order.aggregateVersion, quoteRevision: order.quoteRevision,
          ...(action === 'accept_quote' && order.voucherId ? { voucherId: order.voucherId, expectedVoucherDiscountMinor: order.expectedVoucherDiscountMinor } : {}),
        }, idempotencyKey);
    },
    submitCommercePayment(id: string, expectedVersion: number, payment: BuyerPaymentAction, idempotencyKey: string) {
      const payload = payment.action === 'submit_reference'
        ? { quoteRevision: payment.quoteRevision, reference: commercePaymentReferenceSchema.parse(payment.reference) }
        : { reason: payment.reason.trim() };
      return mutate('POST', `/api/v1/commerce/orders/${encodeURIComponent(id)}/commands/${payment.action}`,
        commerceCommandResultSchema, { schemaVersion: 1, expectedVersion, ...payload }, idempotencyKey);
    },
    async previewCheckout(input: CheckoutPreviewInput) {
      const payload = checkoutPreviewInputSchema.parse(input);
      const preview = await mutate('POST', '/api/v1/commerce/orders/preview', checkoutPreviewSchema, { schemaVersion: 1, ...payload });
      if (preview.merchantId !== input.merchantId || preview.method !== input.method ||
        preview.items.length !== input.items.length || input.items.some((item) =>
          !preview.items.some((priced) => priced.productId === item.productId && priced.quantity === item.quantity))) {
        throw new Error('The order review did not match your cart.');
      }
      return preview;
    },
    sendOrderRequest(request: CheckoutRequest, idempotencyKey: string) {
      const payload = checkoutRequestSchema.parse(request);
      return mutate('POST', '/api/v1/commerce/orders', commerceCommandResultSchema,
        { schemaVersion: 1, expectedVersion: 0, ...payload }, idempotencyKey);
    },
    getBootstrap(): Promise<MobileBootstrap> {
      if (!accessToken) {
        return Promise.reject(new Error('getBootstrap requires an authenticated access token'));
      }
      return get('/api/v1/me/bootstrap', mobileBootstrapSchema);
    },
    // Idempotent on the server: a repeat call returns the first
    // completion's timestamp rather than recording a new one, so a retry
    // after a dropped response is always safe.
    completeOnboarding(): Promise<OnboardingCompletion> {
      return mutate('POST', '/api/v1/me/onboarding/complete', onboardingCompletionSchema);
    },
    // ── Recommendations (verified visits) ────────────────────────────
    // Which visit, if any, this member can recommend this place from.
    getMerchantContribution(slug: string): Promise<MerchantContributionStatus> {
      return get(
        `/api/v1/me/discovery-contributions/merchant/${encodeURIComponent(slug)}`,
        merchantContributionStatusSchema,
      );
    },
    async getContributionRequest(requestId: string): Promise<ContributionRequest> {
      return (await get(`/api/v1/me/discovery-contributions/${encodeURIComponent(requestId)}`, contributionRequestSchema)).request;
    },
    async submitContribution(requestId: string, answers: ContributionAnswers): Promise<string | null> {
      return (
        await mutate(
          'PUT',
          `/api/v1/me/discovery-contributions/${encodeURIComponent(requestId)}`,
          contributionSubmitResultSchema,
          answers,
        )
      ).contributionId;
    },
    // Issues the new-member welcome offer if the member qualifies, or returns
    // the one they already have (BDR-008). Safe to repeat.
    async enrolWelcomeOffer(): Promise<WelcomeOffer> {
      return (await mutate('POST', '/api/v1/me/welcome-offer', welcomeOfferResponseSchema, {})).welcomeOffer;
    },
    // ── Account deletion (AKIBA-MOB-002 §7) ──────────────────────────
    getAccountDeletionSummary(): Promise<AccountDeletionSummary> {
      if (!accessToken) {
        return Promise.reject(new Error('getAccountDeletionSummary requires an authenticated access token'));
      }
      return get('/api/v1/me/account-deletion-summary', accountDeletionSummarySchema);
    },
    requestAccountDeletionChallenge(): Promise<AccountDeletionChallenge> {
      return mutate('POST', '/api/v1/me/account-deletion/challenge', accountDeletionChallengeSchema, {});
    },
    // Idempotent and first-request-wins on the server: a retry after a
    // dropped response returns the original receipt rather than creating a
    // second request or needing a second code.
    submitAccountDeletionRequest(input: {
      challengeId: string;
      otp: string;
      policyVersion: string;
    }): Promise<AccountDeletionReceipt> {
      return mutate('POST', '/api/v1/me/account-deletion-request', accountDeletionReceiptSchema, {
        challengeId: input.challengeId,
        otp: input.otp,
        acknowledgement: true,
        policyVersion: input.policyVersion,
      });
    },
    async getHome(params: { lat?: number; lng?: number; intent?: string } = {}): Promise<MobileHome> {
      const home = await get(`/api/v1/home${toQueryString({ ...params, percentFundedOffers: 1 })}`, mobileHomeSchema);
      return isScreenshotModeEnabled() ? withScreenshotHomeFixtures(home) : home;
    },
    getMerchantOffers(): Promise<MerchantOfferFeed> {
      if (isScreenshotModeEnabled()) return Promise.resolve(getScreenshotMerchantOffers());
      return get('/api/v1/merchant-offers', merchantOfferFeedSchema);
    },
    getMerchants(
      params: {
        q?: string;
        category?: string;
        city?: string;
        mode?: 'physical' | 'online' | 'all';
        lat?: number;
        lng?: number;
        radius_km?: number;
        cursor?: string;
      } = {},
    ): Promise<MerchantDirectoryResponse> {
      return get(`/api/v1/merchants${toQueryString(params)}`, merchantDirectoryResponseSchema);
    },
    getPass(): Promise<MobilePass> {
      if (!accessToken) {
        return Promise.reject(new Error('getPass requires an authenticated access token'));
      }
      return get('/api/v1/me/pass', mobilePassSchema);
    },
    getPassPresentation(): Promise<PassPresentation> {
      return mutate('POST', '/api/v1/me/pass/token', passPresentationSchema);
    },
    // ── Native push (migration plan P1 "Native push") ────────────────
    // Registration is idempotent on the server: the same installation
    // re-registering after a token rotation updates its row rather than
    // adding one, so retrying after a dropped response is always safe.
    registerDevice(input: {
      installationId: string;
      platform: 'ios' | 'android';
      expoPushToken: string;
      appVersion?: string | null;
      buildNumber?: string | null;
      locale?: string | null;
      timezone?: string | null;
    }): Promise<DeviceRegistration> {
      return mutate('POST', '/api/v1/me/devices', deviceRegistrationSchema, input);
    },
    // Also idempotent: unregistering an installation that is already revoked
    // (or was never registered) succeeds rather than erroring.
    unregisterDevice(installationId: string): Promise<DeviceRegistration> {
      return mutate('DELETE', '/api/v1/me/devices', deviceRegistrationSchema, { installationId });
    },
    // A real push to this member's own registered devices, answered with
    // what happened (server switch off, no device, Expo refused, sent).
    sendTestPush(): Promise<TestPushResult> {
      return mutate('POST', '/api/v1/me/devices/test-push', testPushResultSchema, {});
    },
    getNotificationPreferences(): Promise<NotificationPreferences> {
      if (!accessToken) {
        return Promise.reject(new Error('getNotificationPreferences requires an authenticated access token'));
      }
      return get('/api/v1/me/notification-preferences', notificationPreferencesSchema);
    },
    updateNotificationPreferences(patch: Partial<Record<NotificationCategory, boolean>>): Promise<NotificationPreferences> {
      return mutate('PATCH', '/api/v1/me/notification-preferences', notificationPreferencesSchema, patch);
    },
    getSettings(): Promise<MobileSettings> {
      if (!accessToken) {
        return Promise.reject(new Error('getSettings requires an authenticated access token'));
      }
      return get('/api/v1/me/settings', mobileSettingsSchema);
    },
    updateSettings(input: { username?: string; phone?: string; country?: string; city?: string }): Promise<SettingsUpdate> {
      return mutate('PATCH', '/api/v1/me/settings', settingsUpdateSchema, input);
    },
    getVouchers(): Promise<VoucherCatalogue> {
      if (isScreenshotModeEnabled()) return Promise.resolve(getScreenshotVoucherCatalogue());
      return get('/api/v1/vouchers?percentFundedOffers=1', voucherCatalogueSchema);
    },
    getVoucherState(): Promise<VoucherState> {
      if (!accessToken) {
        return Promise.reject(new Error('getVoucherState requires an authenticated access token'));
      }
      if (isScreenshotModeEnabled()) return Promise.resolve(getScreenshotVoucherState());
      return get('/api/v1/me/voucher-state', voucherStateSchema);
    },
    getSavedPlaces(offset = 0) { return get(`/api/v1/me/saved-places?offset=${offset}`, savedPlacesSchema); },
    getProfileActivity() { return get('/api/v1/me/activity', profileActivitySchema); },
    getProfileShares(offset = 0) { return get(`/api/v1/me/community-shares?offset=${offset}`, profileSharesSchema); },
    getOverview(): Promise<MobileOverview> {
      if (!accessToken) {
        return Promise.reject(new Error('getOverview requires an authenticated access token'));
      }
      return get('/api/v1/me/overview', mobileOverviewSchema);
    },
    getMerchantState(ids: string[]): Promise<MerchantState> {
      if (!accessToken) {
        return Promise.reject(new Error('getMerchantState requires an authenticated access token'));
      }
      return get(`/api/v1/me/merchant-state${toQueryString({ ids: ids.join(',') })}`, merchantStateSchema);
    },
    saveMerchant(slug: string): Promise<SaveMerchantResponse> {
      return mutate('POST', `/api/v1/merchants/${slug}/save`, saveMerchantResponseSchema);
    },
    unsaveMerchant(slug: string): Promise<SaveMerchantResponse> {
      return mutate('DELETE', `/api/v1/merchants/${slug}/save`, saveMerchantResponseSchema);
    },
    getMerchantDetail(slug: string, options: { freshPhotos?: boolean; sharedVisitId?: string } = {}): Promise<MerchantDetail> {
      if (isScreenshotModeEnabled() && slug === 'akiba-store') return Promise.resolve(getScreenshotMerchantDetail());
      // Customer photos use short-lived signed storage URLs. A unique query
      // key bypasses any browser/CDN response that can outlive those URLs.
      return get(
        `/api/v1/merchants/${slug}${toQueryString({ percentFundedOffers: 1, visit: options.sharedVisitId, photo_refresh: options.freshPhotos ? Date.now() : undefined })}`,
        merchantDetailSchema,
      );
    },
    getMerchantStateDetail(slug: string): Promise<MerchantStateDetail> {
      if (isScreenshotModeEnabled() && slug === 'akiba-store') return Promise.resolve(getScreenshotMerchantStateDetail());
      if (!accessToken) {
        return Promise.reject(new Error('getMerchantStateDetail requires an authenticated access token'));
      }
      return get(`/api/v1/me/merchant-state/${slug}?percentFundedOffers=1`, merchantStateDetailSchema);
    },
    markVerifiedVisitHelpful(slug: string, visitId: string): Promise<VerifiedVisitHelpfulResponse> {
      return mutate(
        'POST',
        `/api/v1/merchants/${encodeURIComponent(slug)}/verified-visits/${encodeURIComponent(visitId)}/helpful`,
        verifiedVisitHelpfulResponseSchema,
        {},
      );
    },
    unmarkVerifiedVisitHelpful(slug: string, visitId: string): Promise<VerifiedVisitHelpfulResponse> {
      return mutate(
        'DELETE',
        `/api/v1/merchants/${encodeURIComponent(slug)}/verified-visits/${encodeURIComponent(visitId)}/helpful`,
        verifiedVisitHelpfulResponseSchema,
      );
    },
    createVerifiedVisitPhotoUploadIntent(
      contributionId: string,
      contentType: string,
    ): Promise<VerifiedVisitPhotoUploadIntent> {
      return mutate(
        'POST',
        `/api/v1/me/discovery-contributions/${encodeURIComponent(contributionId)}/photos/upload-intent`,
        verifiedVisitPhotoUploadIntentSchema,
        { contentType, consentVersion: 'v1' },
      );
    },
    completeVerifiedVisitPhotoUpload(
      contributionId: string,
      photoId: string,
    ): Promise<VerifiedVisitPhotoCompletion> {
      return mutate(
        'POST',
        `/api/v1/me/discovery-contributions/${encodeURIComponent(contributionId)}/photos/${encodeURIComponent(photoId)}/complete`,
        verifiedVisitPhotoCompletionSchema,
        {},
      );
    },
    withdrawVerifiedVisitPhoto(
      contributionId: string,
      photoId: string,
    ): Promise<VerifiedVisitPhotoWithdrawal> {
      return mutate(
        'DELETE',
        `/api/v1/me/discovery-contributions/${encodeURIComponent(contributionId)}/photos/${encodeURIComponent(photoId)}`,
        verifiedVisitPhotoWithdrawalSchema,
      );
    },
    // Idempotent on the server: a repeat report by the same member returns
    // alreadyReported rather than erroring, so a retry after a dropped
    // response is safe.
    reportVerifiedVisit(
      slug: string,
      visitId: string,
      input: { reason: string; photoId?: string | null },
    ): Promise<VerifiedVisitReportResponse> {
      return mutate(
        'POST',
        `/api/v1/merchants/${encodeURIComponent(slug)}/verified-visits/${encodeURIComponent(visitId)}/report`,
        verifiedVisitReportResponseSchema,
        { reason: input.reason, photoId: input.photoId ?? null },
      );
    },
    getOfferReminder(offerId: string): Promise<OfferReminderState> {
      if (!accessToken) {
        return Promise.reject(new Error('getOfferReminder requires an authenticated access token'));
      }
      if (isScreenshotModeEnabled() && isScreenshotOfferId(offerId)) {
        return Promise.resolve({ reminder: null });
      }
      return get(`/api/v1/merchant-offers/${offerId}/reminder`, offerReminderStateSchema);
    },
    setOfferReminder(offerId: string, leadMinutes: 30 | 60 | 1440): Promise<OfferReminderState> {
      if (isScreenshotModeEnabled() && isScreenshotOfferId(offerId)) {
        if (!accessToken) return Promise.reject(new Error('setOfferReminder requires an authenticated access token'));
        return Promise.resolve({ reminder: { leadMinutes } });
      }
      return mutate('PUT', `/api/v1/merchant-offers/${offerId}/reminder`, offerReminderStateSchema, { leadMinutes });
    },
    removeOfferReminder(offerId: string): Promise<OfferReminderState> {
      if (isScreenshotModeEnabled() && isScreenshotOfferId(offerId)) {
        if (!accessToken) return Promise.reject(new Error('removeOfferReminder requires an authenticated access token'));
        return Promise.resolve({ reminder: null });
      }
      return mutate('DELETE', `/api/v1/merchant-offers/${offerId}/reminder`, offerReminderStateSchema);
    },
    getOwnedVouchers(
      params: { status?: 'active' | 'redeemed' | 'expired'; cursor?: string; limit?: number } = {},
    ): Promise<OwnedVouchersList> {
      if (!accessToken) {
        return Promise.reject(new Error('getOwnedVouchers requires an authenticated access token'));
      }
      if (isScreenshotModeEnabled()) {
        const result = getScreenshotOwnedVouchers();
        const vouchers = params.status
          ? result.vouchers.filter((voucher) => params.status === 'active' ? ['issued', 'pending', 'claiming'].includes(voucher.status) : voucher.status === params.status)
          : result.vouchers;
        return Promise.resolve({ vouchers, next_cursor: null });
      }
      return get(`/api/v1/me/vouchers${toQueryString(params)}`, ownedVouchersListSchema);
    },
    getVoucherDetail(id: string): Promise<VoucherDetail> {
      if (!accessToken) {
        return Promise.reject(new Error('getVoucherDetail requires an authenticated access token'));
      }
      // Screenshot-only wallet entries have no corresponding live backend row.
      if (isScreenshotModeEnabled() && id.startsWith('screenshot-voucher-')) {
        return Promise.resolve(getScreenshotVoucherDetail(id));
      }
      return get(`/api/v1/me/vouchers/${id}`, voucherDetailSchema);
    },
    async getVoucherPresentation(id: string) {
      if (id.startsWith('screenshot-')) {
        if (!isScreenshotModeEnabled()) throw new Error('Sample vouchers are unavailable');
        const detail = getScreenshotVoucherDetail(id);
        if (detail.status !== 'issued') throw new Error('Voucher is not ready to use');
        return voucherPresentationSchema.parse({ token: 'AKIBA-SCREENSHOT-NOT-VALID-FOR-REDEMPTION',
          expires_at: new Date(Date.now() + 115_000).toISOString(), entitlement: detail.entitlement });
      }
      return mutate('POST', `/api/shop/vouchers/${encodeURIComponent(id)}/presentation`, voucherPresentationSchema);
    },
    async revokeVoucherPresentation(id: string) {
      if (id.startsWith('screenshot-')) return;
      await mutate('DELETE', `/api/shop/vouchers/${encodeURIComponent(id)}/presentation`, voucherPresentationStatusSchema.pick({}).passthrough());
    },
    async getVoucherPresentationStatus(id: string) {
      if (id.startsWith('screenshot-')) {
        if (!isScreenshotModeEnabled()) throw new Error('Sample vouchers are unavailable');
        return { voucher_status: getScreenshotVoucherDetail(id).status };
      }
      return get(`/api/shop/vouchers/${encodeURIComponent(id)}/status`, voucherPresentationStatusSchema);
    },
    getVoucherQuote(templateId: string): Promise<VoucherQuote> {
      return mutate('POST', '/api/v1/vouchers/quote', voucherQuoteSchema, { template_id: templateId });
    },
    redeemVoucher(input: {
      templateId: string;
      quoteId: string;
      intentConfirmed: boolean;
      usePlan?: VoucherUsePlan;
    }): Promise<VoucherRedemption> {
      return mutate('POST', '/api/v1/vouchers/redeem', voucherRedemptionSchema, {
        template_id: input.templateId,
        quote_id: input.quoteId,
        confirmed: true,
        intent_confirmed: input.intentConfirmed,
        use_plan: input.usePlan,
      });
    },
    getFundedEligibility(allocationId: string): Promise<FundedEligibility> {
      if (!accessToken) {
        return Promise.reject(new Error('getFundedEligibility requires an authenticated access token'));
      }
      return get(`/api/v1/vouchers/funded/${allocationId}/eligibility?percentFundedOffers=1`, fundedEligibilitySchema);
    },
    claimFundedOffer(
      allocationId: string,
      input: { intentConfirmed: boolean; usePlan?: VoucherUsePlan },
    ): Promise<FundedClaimResult> {
      return mutate('POST', `/api/v1/vouchers/funded/${allocationId}/claim?percentFundedOffers=1`, fundedClaimResultSchema, {
        intent_confirmed: input.intentConfirmed,
        use_plan: input.usePlan,
      });
    },
    claimLoyaltyOffer(
      templateId: string,
      input: { intentConfirmed: boolean; usePlan?: VoucherUsePlan },
    ): Promise<LoyaltyClaimResult> {
      return mutate('POST', `/api/v1/vouchers/loyalty/${templateId}/claim`, loyaltyClaimResultSchema, {
        intent_confirmed: input.intentConfirmed,
        use_plan: input.usePlan,
      });
    },
  };
}
