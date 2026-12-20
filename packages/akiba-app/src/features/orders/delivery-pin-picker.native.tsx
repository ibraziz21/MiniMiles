import { useRef, useState } from 'react';
import { Camera, Map, type CameraRef, type MapRef } from '@maplibre/maplibre-react-native';
import * as Location from 'expo-location';
import { Modal, Pressable, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { deliveryPinSchema } from '@/contracts/commerce';
import { Icon, colors, spacing } from '@/design-system';
import { Action, Loading, Notice, ui } from '@/features/profile/ui';
import type { DeliveryPinPickerProps } from './delivery-pin-picker';

const mapStyle = process.env.EXPO_PUBLIC_DELIVERY_MAP_STYLE_URL;
export const deliveryMapAvailable = typeof mapStyle === 'string' && mapStyle.startsWith('https://');

export function DeliveryPinPicker({ pin, onConfirm, onClose }: DeliveryPinPickerProps) {
  const map = useRef<MapRef>(null);
  const camera = useRef<CameraRef>(null);
  const [initialView] = useState(() => ({
    center: pin ? [pin.longitude, pin.latitude] as [number, number] : [36.8219, -1.2921] as [number, number],
    zoom: pin ? 17 : 13,
  }));
  const [mapState, setMapState] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [locating, setLocating] = useState(false);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState('');

  async function locateBuyer() {
    setLocating(true);
    setMessage('');
    try {
      const permission = await Location.requestForegroundPermissionsAsync();
      if (!permission.granted) {
        setMessage('Move the map to set your pin, or enable location in your phone settings.');
        return;
      }
      const { coords } = await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.High });
      camera.current?.jumpTo({ center: [coords.longitude, coords.latitude], zoom: 17 });
    } catch {
      setMessage('Couldn’t find your location. You can still move the map to set your pin.');
    } finally {
      setLocating(false);
    }
  }

  async function confirm() {
    if (!map.current) return;
    setSaving(true);
    try {
      const [longitude, latitude] = await map.current.getCenter();
      const result = deliveryPinSchema.safeParse({ latitude: Number(latitude.toFixed(6)), longitude: Number(longitude.toFixed(6)) });
      if (result.success) {
        onConfirm(result.data);
        return;
      }
    } catch {
      // Allow the buyer to retry or return to their typed address.
    }
    setSaving(false);
    setMessage('Couldn’t set this pin. Move the map and try again.');
  }

  if (!deliveryMapAvailable || !mapStyle) return null;
  return <Modal animationType="slide" onRequestClose={() => { if (!saving) onClose(); }}>
    <SafeAreaView style={styles.screen}>
      <View style={styles.header}>
        <View style={ui.flex}>
          <Text accessibilityRole="header" style={ui.heading}>Set delivery pin</Text>
          <Text style={ui.body}>Move the map until the pin is on your delivery spot.</Text>
        </View>
        <Pressable accessibilityRole="button" accessibilityLabel="Close delivery map" disabled={saving} onPress={onClose} style={ui.action}>
          <Icon name="x" size={23} color={colors.ink} />
        </Pressable>
      </View>
      <View style={styles.mapArea}>
        <Map ref={map} mapStyle={mapStyle} style={StyleSheet.absoluteFill} androidView="texture"
          touchPitch={false} touchRotate={false} scaleBar={false}
          onDidFinishLoadingMap={() => setMapState('ready')} onDidFailLoadingMap={() => setMapState('failed')}>
          <Camera ref={camera} initialViewState={initialView} />
        </Map>
        <View pointerEvents="none" accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={styles.pin}>
          <Icon name="map-pin" size={34} color={colors.tealDark} />
        </View>
        {mapState === 'loading' ? <View pointerEvents="none" style={styles.loading}><Loading /></View> : null}
        {mapState === 'failed' ? <View style={styles.loading}>
          <Notice error title="Couldn’t load the map" action="Return to checkout" onAction={onClose} />
        </View> : null}
      </View>
      <View style={styles.footer}>
        {message ? <Text accessibilityLiveRegion="polite" style={ui.body}>{message}</Text> : null}
        <Action label={locating ? 'Finding your location…' : 'Use my location'} icon="crosshair"
          disabled={mapState !== 'ready' || locating || saving} onPress={() => void locateBuyer()} />
        <Action primary label={saving ? 'Setting pin…' : 'Confirm delivery pin'}
          disabled={mapState !== 'ready' || saving} onPress={() => void confirm()} />
      </View>
    </SafeAreaView>
  </Modal>;
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.white },
  header: { ...ui.row, alignItems: 'flex-start', padding: spacing.lg },
  mapArea: { flex: 1, backgroundColor: colors.card },
  pin: { position: 'absolute', top: '50%', left: 0, right: 0, alignItems: 'center', transform: [{ translateY: -34 }] },
  loading: { ...StyleSheet.absoluteFill, justifyContent: 'center', alignItems: 'center', padding: spacing.lg },
  footer: { gap: spacing.sm, padding: spacing.lg },
});
