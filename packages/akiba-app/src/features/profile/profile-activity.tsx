import { useCallback, useState } from 'react';
import { Modal, Pressable, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { createApiClient } from '@/api';
import { MilesAmount } from '@/components/miles-amount';
import type { ActivityItem } from '@/contracts';
import { Icon, colors, fontFamily, radius, spacing, typography } from '@/design-system';
import { OrderHistory } from '@/features/orders/order-history';
import { MyRewards } from './my-rewards';
import { Action, Loading, Notice, Pills, palette, ui } from './ui';
import { useProfileResource } from './use-profile-resource';

const sections = [
  { value: 'miles', label: 'Miles' },
  { value: 'orders', label: 'Orders' },
  { value: 'vouchers', label: 'Vouchers' },
] as const;

export type ActivitySection = (typeof sections)[number]['value'];

export function ProfileActivity({ accessToken, buyerId, balance, section, onSectionChange, onOrderPageChange, refresh }: {
  accessToken: string;
  buyerId: string;
  balance?: number;
  section: ActivitySection;
  onSectionChange: (section: ActivitySection) => void;
  onOrderPageChange: () => void;
  refresh: number;
}) {
  return <View style={styles.activity}>
    <View accessibilityRole="tablist" accessibilityLabel="Activity categories" style={styles.sections}>
      {sections.map(({ value, label }) => <Pressable key={value} accessibilityRole="tab" accessibilityState={{ selected: section === value }}
        onPress={() => onSectionChange(value)}
        style={({ pressed }) => [styles.section, section === value && styles.selectedSection, pressed && styles.pressed]}>
        <Text style={[styles.sectionLabel, section === value && styles.selectedLabel]}>{label}</Text>
      </Pressable>)}
    </View>
    {section === 'miles' ? <MilesActivity accessToken={accessToken} balance={balance} refresh={refresh} /> : null}
    {section === 'orders' ? <OrderHistory buyerId={buyerId} accessToken={accessToken} refresh={refresh} onPageChange={onOrderPageChange} /> : null}
    {section === 'vouchers' ? <MyRewards refresh={refresh} /> : null}
  </View>;
}

const filters = [{ value: 'all', label: 'All' }, { value: 'earned', label: 'Earned' }, { value: 'spent', label: 'Spent' }] as const;
type Filter = (typeof filters)[number]['value'];

function MilesActivity({ accessToken, balance, refresh }: { accessToken: string; balance?: number; refresh: number }) {
  const insets = useSafeAreaInsets();
  const [filter, setFilter] = useState<Filter>('all');
  const [selected, setSelected] = useState<ActivityItem | null>(null);
  const { data, loading, error, reload } = useProfileResource(useCallback(() => {
    void refresh;
    return createApiClient({ accessToken }).getProfileActivity();
  }, [accessToken, refresh]));
  const items = data?.items.filter(({ miles }) => filter === 'all' || (filter === 'earned' ? (miles ?? 0) > 0 : (miles ?? 0) < 0)) ?? [];
  const groups = new Map<string, ActivityItem[]>();
  for (const item of items) {
    const day = new Date(item.ts).toLocaleDateString('en-KE', { day: 'numeric', month: 'short', year: 'numeric' });
    const rows = groups.get(day);
    if (rows) rows.push(item);
    else groups.set(day, [item]);
  }

  return <View style={ui.stack}>
    <View style={styles.balance}>
      <Text style={ui.title}>Available balance</Text>
      {balance === undefined ? <Text accessibilityLabel="Balance unavailable" style={ui.meta}>—</Text>
        : <MilesAmount amount={balance} size="lg" color={colors.tealDark} />}
    </View>
    <Pills value={filter} onChange={setFilter} options={filters} />
    {loading && !data ? <Loading /> : null}
    {error ? <Notice error title="Couldn't load your activity" action="Retry" onAction={reload} /> : null}
    {!loading && !error && !items.length ? <Notice title={filter === 'all' ? 'No activity yet' : `No ${filter} Miles in your recent activity`} /> : null}
    {[...groups].map(([date, rows]) => <View key={date}>
      <Text accessibilityRole="header" style={styles.date}>{date}</Text>
      {rows.map(item => <Pressable accessibilityRole="button" key={item.id} onPress={() => setSelected(item)}
        style={({ pressed }) => [ui.row, styles.entry, pressed && styles.pressed]}>
        <View style={ui.flex}>
          <Text style={ui.title}>{item.title}</Text>
          {item.detail ? <Text style={ui.meta}>{item.detail}</Text> : null}
        </View>
        <ActivityAmount miles={item.miles} />
        <Icon name="chevron-right" size={16} color={palette.muted} />
      </Pressable>)}
    </View>)}
    {data && !error && items.length > 0 && data.items.length >= data.limit ? <Text style={ui.meta}>Showing your {data.limit} most recent activities</Text> : null}

    <Modal visible={!!selected} transparent animationType="slide" onRequestClose={() => setSelected(null)}>
      <View style={styles.overlay}>
        <Pressable accessibilityRole="button" accessibilityLabel="Close activity details" style={ui.flex} onPress={() => setSelected(null)} />
        <View accessibilityViewIsModal style={[styles.sheet, { paddingBottom: Math.max(spacing.xl, insets.bottom) }]}>
          {selected ? <>
            <Text style={ui.heading}>{selected.title}</Text>
            <ActivityAmount miles={selected.miles} large />
            {selected.detail ? <Text style={ui.body}>{selected.detail}</Text> : null}
            <Text style={ui.body}>{new Date(selected.ts).toLocaleString('en-KE')}</Text>
            <Text selectable style={ui.meta}>Activity reference: {selected.id}</Text>
          </> : null}
          <Action primary label="Done" onPress={() => setSelected(null)} />
        </View>
      </View>
    </Modal>
  </View>;
}

function ActivityAmount({ miles, large }: { miles: ActivityItem['miles']; large?: boolean }) {
  if (!miles) return null;
  return <MilesAmount amount={Math.abs(miles)} prefix={miles < 0 ? '−' : '+'}
    color={miles < 0 ? colors.danger : colors.tealDark} size={large ? 'lg' : 'sm'} />;
}

const styles = StyleSheet.create({
  activity: { gap: spacing.lg },
  sections: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
  section: { minHeight: 44, paddingHorizontal: spacing.lg, paddingVertical: spacing.sm, justifyContent: 'center', borderRadius: radius.full, backgroundColor: colors.card },
  selectedSection: { backgroundColor: colors.tint },
  sectionLabel: { color: colors.muted, fontFamily: fontFamily.sansSemiBold, fontSize: typography.small },
  selectedLabel: { color: colors.tealDark },
  pressed: { opacity: 0.65 },
  balance: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: spacing.sm, paddingVertical: spacing.sm },
  date: { marginTop: spacing.xs, color: colors.muted, fontFamily: fontFamily.sansSemiBold, fontSize: typography.caption },
  entry: { paddingVertical: spacing.md, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.line },
  overlay: { flex: 1, justifyContent: 'flex-end', backgroundColor: colors.scrim },
  sheet: { backgroundColor: colors.white, borderTopLeftRadius: radius.lg, borderTopRightRadius: radius.lg, padding: spacing.xl, gap: spacing.lg },
});
