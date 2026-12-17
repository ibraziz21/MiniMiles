import { Redirect, Tabs } from 'expo-router';
import { StyleSheet } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { useAuth } from '@/auth';
import { ConnectionErrorScreen, LaunchLoadingScreen } from '@/components/launch-screens';
import { FloatingPassProvider } from '@/components/floating-pass-button';
import { PassTabBar } from '@/components/pass-tab-bar';
import { useFeatureFlags } from '@/config';
import { CommerceCartProvider } from '@/features/orders/cart-provider';
import { OrderTrackingProvider } from '@/features/order-tracking/tracking-provider';
import { useMember } from '@/member';
import { PushRegistrar } from '@/push';
import { colors } from '@/design-system';

export default function TabsLayout() {
  const { session, loading } = useAuth();
  const { state, reload } = useMember();
  const { gifts } = useFeatureFlags();

  if (loading) return null;
  if (!session || state.status === 'anonymous') return <Redirect href="/sign-in" />;
  if (state.status === 'loading') return <LaunchLoadingScreen message="Loading your account…" />;
  if (state.status === 'error') {
    return (
      <ConnectionErrorScreen
        message="We couldn’t load your account. Check your connection and try again."
        onRetry={reload}
      />
    );
  }
  // Onboarding is gated here rather than inside each tab so no tab can ever
  // render first and then be yanked away (AKIBA-MOB-001 §4). /onboarding
  // resolves which step to resume at.
  if (!state.bootstrap.onboarding.complete) return <Redirect href="/onboarding" />;

  return (
    <SafeAreaView edges={['top']} style={styles.shell}>
      {/* Renders nothing. It sits here rather than in the root layout so the
          notification-permission prompt happens below every guard above —
          signed in, bootstrap loaded, onboarding finished — and never on a
          cold start (migration plan Phase 5). */}
      <PushRegistrar />
      <OrderTrackingProvider key={session.user.id}>
        <FloatingPassProvider>
          <CommerceCartProvider key={session.user.id} buyerId={session.user.id}>
            <Tabs screenOptions={{ headerShown: false }} tabBar={() => <PassTabBar showGifts={gifts} />}>
              <Tabs.Screen name="index" options={{ title: 'Explore' }} />
              <Tabs.Screen name="merchants" options={{ title: 'Places' }} />
              <Tabs.Screen name="vouchers" options={{ title: 'Rewards' }} />
              <Tabs.Screen name="pass" options={{ title: 'Pass' }} />
              <Tabs.Screen name="offers" options={{ href: gifts ? null : undefined, title: 'Offers' }} />
              <Tabs.Screen name="gifts" options={{ href: gifts ? undefined : null, title: 'Gifts' }} />
              <Tabs.Screen name="profile" options={{ title: 'Profile' }} />
            </Tabs>
          </CommerceCartProvider>
        </FloatingPassProvider>
      </OrderTrackingProvider>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  shell: {
    backgroundColor: colors.paper,
    flex: 1,
  },
});
