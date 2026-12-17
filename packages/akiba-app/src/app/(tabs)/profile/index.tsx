import { useCallback, useRef, useState } from 'react';
import { Image } from 'expo-image';
import { router, useLocalSearchParams } from 'expo-router';
import { Pressable, RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native';

import { createApiClient } from '@/api';
import { useAuth } from '@/auth';
import { Icon, colors, fontFamily, spacing, typography } from '@/design-system';
import { MyShares } from '@/features/profile/my-shares';
import { ProfileActivity, type ActivitySection } from '@/features/profile/profile-activity';
import { SavedItems } from '@/features/profile/saved-items';
import { Notice, palette, ui } from '@/features/profile/ui';
import { useProfileResource } from '@/features/profile/use-profile-resource';

const tabs = [
  { value: 'activity', label: 'Activity' },
  { value: 'saved', label: 'Saved' },
  { value: 'shares', label: 'Shares' },
] as const;

export default function ProfileScreen() {
  const { session, accessToken } = useAuth();
  if (!session || !accessToken) return null;
  return <Profile key={session.user.id} buyerId={session.user.id} accessToken={accessToken} />;
}

function Profile({ buyerId, accessToken }: { buyerId: string; accessToken: string }) {
  const params = useLocalSearchParams<{ tab?: string; section?: string }>();
  const tab = params.tab === 'saved' || params.tab === 'shares' ? params.tab : 'activity';
  const section: ActivitySection = params.section === 'orders' || params.section === 'vouchers' ? params.section : 'miles';
  const [refresh, setRefresh] = useState(0);
  const scroll = useRef<ScrollView>(null);
  const { data, loading, error, reload } = useProfileResource(useCallback(() => createApiClient({ accessToken }).getOverview(), [accessToken]));
  const profile = data?.profile;
  const username = profile?.username?.replace(/^@/, '').trim();
  const initials = username?.split(/[\s._-]+/).filter(Boolean).slice(0, 2).map(part => part[0]).join('').toUpperCase();

  function refreshProfile() {
    void reload();
    setRefresh(value => value + 1);
  }

  return <ScrollView ref={scroll} style={ui.screen} contentContainerStyle={[ui.page, styles.page]}
    refreshControl={<RefreshControl refreshing={loading && !!data} onRefresh={refreshProfile} tintColor={palette.teal} />}>
    <View style={styles.identity}>
      <View style={styles.avatar} accessible={false}>
        {profile?.avatarUrl ? <Image source={profile.avatarUrl} style={StyleSheet.absoluteFill} contentFit="cover" />
          : initials ? <Text style={styles.initials}>{initials}</Text> : <Icon name="user" size={26} color={colors.tealDark} />}
      </View>
      <Text accessibilityRole="header" style={styles.username}>{username ? `@${username}` : 'Your profile'}</Text>
      <Pressable accessibilityRole="button" accessibilityLabel="Notifications" onPress={() => router.push('/profile/notifications')}
        style={({ pressed }) => [styles.iconButton, pressed && styles.pressed]}>
        <Icon name="bell" size={21} color={colors.ink} />
      </Pressable>
      <Pressable accessibilityRole="button" accessibilityLabel="Settings" onPress={() => router.push('/profile/settings')}
        style={({ pressed }) => [styles.iconButton, pressed && styles.pressed]}>
        <Icon name="settings" size={21} color={colors.ink} />
      </Pressable>
    </View>

    <View accessibilityRole="tablist" style={styles.tabs}>
      {tabs.map(({ value, label }) => <Pressable key={value} accessibilityRole="tab" accessibilityState={{ selected: tab === value }}
        onPress={() => router.setParams({ tab: value })}
        style={({ pressed }) => [styles.tab, tab === value && styles.selected, pressed && styles.pressed]}>
        <Text style={[styles.tabLabel, tab === value && styles.selectedLabel]}>{label}</Text>
      </Pressable>)}
    </View>

    {error ? <Notice error title="Couldn't refresh your profile" action="Retry" onAction={reload} /> : null}
    {tab === 'activity' ? <ProfileActivity buyerId={buyerId} accessToken={accessToken} balance={data?.balance.hasBalance ? data.balance.balance : undefined}
      section={section} onSectionChange={value => router.setParams({ section: value })}
      onOrderPageChange={() => scroll.current?.scrollTo({ y: 0 })} refresh={refresh} /> : null}
    {tab === 'saved' ? <SavedItems refresh={refresh} /> : null}
    {tab === 'shares' ? <MyShares refresh={refresh} /> : null}
  </ScrollView>;
}

const styles = StyleSheet.create({
  page: { gap: spacing.lg, paddingBottom: 88 },
  identity: { flexDirection: 'row', alignItems: 'center', paddingTop: spacing.sm, gap: spacing.xs },
  avatar: { width: 56, height: 56, borderRadius: 28, backgroundColor: colors.tint, alignItems: 'center', justifyContent: 'center', overflow: 'hidden' },
  initials: { color: colors.tealDark, fontFamily: fontFamily.sansBold, fontSize: typography.section },
  username: { flex: 1, marginHorizontal: spacing.sm, color: colors.ink, fontFamily: fontFamily.sansBold, fontSize: typography.section },
  iconButton: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  pressed: { opacity: 0.65 },
  tabs: { flexDirection: 'row', borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.line },
  tab: { flex: 1, minHeight: 48, paddingVertical: spacing.md, justifyContent: 'center', borderBottomWidth: 2, borderBottomColor: 'transparent' },
  selected: { borderBottomColor: colors.tealDark },
  tabLabel: { color: colors.muted, fontFamily: fontFamily.sansSemiBold, fontSize: typography.body, textAlign: 'center' },
  selectedLabel: { color: colors.tealDark },
});
