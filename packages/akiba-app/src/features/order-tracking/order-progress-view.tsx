import { StyleSheet, Text, View } from 'react-native';

import type { OrderTrackingSnapshot } from '@/contracts/order-tracking';
import { Icon, colors, fontFamily, radius, spacing, typography } from '@/design-system';
import { orderMilestones } from './order-progress';

export function OrderProgress({ progress, attention, compact = false }: {
  progress: NonNullable<OrderTrackingSnapshot['progress']>;
  attention: boolean;
  compact?: boolean;
}) {
  const steps = orderMilestones(progress);
  const description = steps.map(step => `${step.label}: ${step.done ? 'completed' : step.current ? 'current step' : 'upcoming'}`).join(', ');

  return <View accessible accessibilityRole="progressbar" accessibilityLabel="Order progress"
    accessibilityValue={{ text: description }} style={compact ? styles.segments : styles.progress}>
    {steps.map(({ label, done, current }, index) => compact ? (
      <View key={label} style={[styles.segment, done && styles.railDone]}>
        {current ? <View style={[styles.segmentFill, attention && styles.dotAttention]} /> : null}
      </View>
    ) : (
      <View key={label} style={styles.step}>
        <View style={styles.track}>
          <View style={[styles.rail, index === 0 && styles.railHidden, steps[index - 1]?.done && styles.railDone]} />
          <View style={[styles.marker, done && styles.markerDone, current && styles.markerCurrent, current && attention && styles.markerAttention]}>
            {done ? <Icon name="check" size={16} color={colors.white} /> : current ? <View style={[styles.dot, attention && styles.dotAttention]} /> : null}
          </View>
          <View style={[styles.rail, index === steps.length - 1 && styles.railHidden, done && styles.railDone]} />
        </View>
        <Text style={[styles.stepText, (done || current) && styles.stepTextActive]}>{label}</Text>
      </View>
    ))}
  </View>;
}

const styles = StyleSheet.create({
  progress: { flexDirection: 'row', alignItems: 'flex-start' },
  segments: { flexDirection: 'row', gap: spacing.xs },
  segment: { flex: 1, height: 5, borderRadius: radius.full, backgroundColor: colors.line, overflow: 'hidden' },
  segmentFill: { width: '50%', height: '100%', borderRadius: radius.full, backgroundColor: colors.tealDark },
  step: { flex: 1, minWidth: 0, gap: spacing.xs },
  track: { flexDirection: 'row', alignItems: 'center' },
  rail: { flex: 1, height: 3, backgroundColor: colors.line },
  railDone: { backgroundColor: colors.tealDark },
  railHidden: { opacity: 0 },
  marker: { width: 24, height: 24, borderRadius: 12, borderWidth: 2, borderColor: colors.line, backgroundColor: colors.white, alignItems: 'center', justifyContent: 'center' },
  markerDone: { backgroundColor: colors.tealDark, borderColor: colors.tealDark },
  markerCurrent: { borderColor: colors.tealDark },
  markerAttention: { borderColor: colors.danger },
  dot: { width: 8, height: 8, borderRadius: 4, backgroundColor: colors.tealDark },
  dotAttention: { backgroundColor: colors.danger },
  stepText: { paddingHorizontal: 2, textAlign: 'center', color: colors.muted, fontFamily: fontFamily.sansMedium, fontSize: typography.caption },
  stepTextActive: { color: colors.ink, fontFamily: fontFamily.sansBold },
});
