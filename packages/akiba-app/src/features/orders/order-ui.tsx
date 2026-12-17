import { useCallback, useState } from 'react';
import { router, useFocusEffect, type Href } from 'expo-router';
import { AppState, Pressable, Text, View } from 'react-native';
import { Icon } from '@/design-system';
import { palette, ui } from '@/features/profile/ui';
import { useProfileResource } from '@/features/profile/use-profile-resource';

const currency = new Intl.NumberFormat('en-KE', { style: 'currency', currency: 'KES' });
const dateTime = new Intl.DateTimeFormat('en-KE', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });

export function money(minor: number) { return currency.format(minor / 100); }
export function orderDate(instant: string) { return dateTime.format(new Date(instant)); }

export function OrderHeader({ title, backLabel, backTo }: { title: string; backLabel: string; backTo: Href }) {
  return <View style={ui.row}>
    <Pressable accessibilityRole="button" accessibilityLabel={backLabel} style={ui.action} onPress={() => router.dismissTo(backTo)}>
      <Icon name="arrow-left" size={22} color={palette.teal} />
    </Pressable>
    <Text accessibilityRole="header" style={[ui.heading, ui.flex]}>{title}</Text>
  </View>;
}

export function OrderFact({ label, value }: { label: string; value: string }) {
  return <View>
    <Text style={ui.meta}>{label}</Text>
    <Text style={ui.title}>{value}</Text>
  </View>;
}

export function useOrderResource<T>(fetcher: () => Promise<T>) {
  const resource = useProfileResource(fetcher);
  const { reload } = resource;
  const [now, setNow] = useState(Date.now);
  useFocusEffect(useCallback(() => {
    const updateClock = () => setNow(Date.now());
    updateClock();
    const tick = setInterval(updateClock, 5_000);
    const listener = AppState.addEventListener('change', (state) => {
      if (state === 'active') {
        updateClock();
        void reload();
      }
    });
    return () => { clearInterval(tick); listener.remove(); };
  }, [reload]));
  return { ...resource, now };
}
