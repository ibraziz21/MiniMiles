import { useCallback, useState } from 'react';
import { router, useFocusEffect } from 'expo-router';
import { Modal, Pressable, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import type { TrackedOrder } from '@/contracts/order-tracking';
import { Icon, ListGroup, ListRow, colors, fontFamily, radius, spacing, typography } from '@/design-system';
import { orderDate } from '@/features/orders/order-ui';
import { Action, ui } from '@/features/profile/ui';
import { openExternalUrl, safeExternalUrl } from '@/lib/external-link';
import { orderTrackingTitle } from './order-progress';
import { OrderProgress } from './order-progress-view';
import { useOrderTracking } from './tracking-provider';

const attentionPhases = new Set(['quote', 'payment_code', 'support', 'refund']);
const deadlineLabels: Record<string, string> = {
  requested: 'Merchant reply due',
  quote: 'Respond by',
  payment_due: 'Pay by',
  payment_review: 'Review due',
  preparing: 'Expected by',
  pickup: 'Collect by',
};

export function TrackedOrders() {
  const { feed, error, refresh } = useOrderTracking();
  useFocusEffect(useCallback(() => { refresh(); }, [refresh]));
  const orders = feed?.orders.filter(order => !order.ended) ?? [];
  if (!orders.length && !error) return null;
  return <View style={styles.section}>
    <Text accessibilityRole="header" style={ui.title}>Active orders</Text>
    {error ? <Action label="Couldn’t refresh orders. Try again" onPress={refresh} /> : null}
    {orders.map(order => <TrackedOrderCard key={order.id} order={order} />)}
  </View>;
}

function TrackedOrderCard({ order }: { order: TrackedOrder }) {
  const [showContact, setShowContact] = useState(false);
  const contact = storeLinks(order.storeContacts);
  const attention = order.overdue || attentionPhases.has(order.phase);
  const deadline = order.deadline && Number.isFinite(Date.parse(order.deadline)) ? orderDate(order.deadline) : null;
  const status = orderTrackingTitle(order);

  return <View style={styles.card}>
    <View style={styles.heading}>
      <View style={styles.icon}><Icon name="shopping-bag" size={21} color={colors.tealDark} /></View>
      <View style={ui.flex}>
        <Text accessibilityRole="header" style={styles.merchant}>Order from {order.merchantName}</Text>
        <Text style={ui.meta}>{order.reference}</Text>
      </View>
    </View>

    {order.progress ? <OrderProgress progress={order.progress} attention={attention} /> : null}

    <View style={[styles.status, attention && styles.statusAttention]} accessibilityLiveRegion="polite">
      <Icon name={attention ? 'alert-circle' : 'clock'} size={18} color={attention ? colors.danger : colors.tealDark} />
      <View style={ui.flex}>
        <Text style={[styles.statusLabel, attention && styles.statusLabelAttention]}>{status}</Text>
        {deadline ? <Text style={ui.meta}>{order.overdue ? 'Deadline passed' : deadlineLabels[order.phase] ?? 'Due'} · {deadline}</Text> : null}
      </View>
    </View>

    <View style={styles.actions}>
      <Action primary label="View order" icon="arrow-right" accessibilityLabel={`View order ${order.reference}`}
        onPress={() => router.push({ pathname: '/profile/orders/[id]', params: { id: order.id } })} />
      {contact.length ? <Action label="Contact store" icon="message-circle" accessibilityLabel={`Contact store for ${order.reference}`}
        onPress={() => setShowContact(true)} /> : null}
    </View>
    {showContact && contact.length ? <StoreContact merchant={order.merchantName} links={contact} onClose={() => setShowContact(false)} /> : null}
  </View>;
}

function storeLinks(contacts: TrackedOrder['storeContacts']) {
  const whatsapp = contacts?.whatsapp?.replace(/[\s().+-]/g, '') ?? '';
  const options = [
    { label: 'Call store', icon: 'phone', url: contacts?.phone ? safeExternalUrl(`tel:${contacts.phone}`) : null },
    { label: 'WhatsApp', icon: 'message-circle', url: /^[1-9]\d{6,14}$/.test(whatsapp) ? `https://wa.me/${whatsapp}` : null },
    { label: 'Email store', icon: 'mail', url: contacts?.email ? safeExternalUrl(`mailto:${contacts.email}`) : null },
  ] as const;
  return options.flatMap(option => option.url ? [{ ...option, url: option.url }] : []);
}

function StoreContact({ merchant, links, onClose }: { merchant: string; links: ReturnType<typeof storeLinks>; onClose: () => void }) {
  const insets = useSafeAreaInsets();
  const [failed, setFailed] = useState(false);
  async function open(url: string) {
    if (await openExternalUrl(url)) onClose();
    else setFailed(true);
  }

  return <Modal transparent animationType="slide" onRequestClose={onClose}>
    <View style={styles.overlay}>
      <Pressable accessibilityRole="button" accessibilityLabel="Close store contact options" onPress={onClose} style={ui.flex} />
      <View accessibilityViewIsModal style={[styles.sheet, { paddingBottom: Math.max(insets.bottom, spacing.xl) }]}>
        <View style={styles.heading}>
          <Text accessibilityRole="header" style={[ui.heading, ui.flex]}>Contact {merchant}</Text>
          <Pressable accessibilityRole="button" accessibilityLabel="Close" onPress={onClose} style={styles.close}>
            <Icon name="x" size={22} color={colors.ink} />
          </Pressable>
        </View>
        <ListGroup>{links.map(({ label, icon, url }) => <ListRow key={label} label={label} icon={icon} onPress={() => void open(url)} />)}</ListGroup>
        {failed ? <Text accessibilityRole="alert" style={styles.statusLabelAttention}>Couldn’t open this contact option on your phone.</Text> : null}
      </View>
    </View>
  </Modal>;
}

const styles = StyleSheet.create({
  section: { gap: spacing.md },
  card: { gap: spacing.lg, padding: spacing.lg, backgroundColor: colors.white, borderRadius: radius.md, borderColor: colors.line, borderWidth: StyleSheet.hairlineWidth },
  heading: { flexDirection: 'row', alignItems: 'center', gap: spacing.md },
  merchant: { color: colors.ink, fontFamily: fontFamily.sansBold, fontSize: typography.subtitle },
  icon: { width: 40, height: 40, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.tint, borderRadius: radius.sm },
  status: { ...ui.row, alignItems: 'flex-start', backgroundColor: colors.tint, borderRadius: radius.sm, padding: spacing.md },
  statusAttention: { backgroundColor: colors.dangerTint },
  statusLabel: { color: colors.ink, fontFamily: fontFamily.sansSemiBold, fontSize: typography.small },
  statusLabelAttention: { color: colors.danger },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
  overlay: { flex: 1, justifyContent: 'flex-end', backgroundColor: colors.scrim },
  sheet: { backgroundColor: colors.white, borderTopLeftRadius: radius.lg, borderTopRightRadius: radius.lg, padding: spacing.xl, gap: spacing.md },
  close: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
});
