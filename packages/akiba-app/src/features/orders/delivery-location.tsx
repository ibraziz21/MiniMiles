import type { DeliveryPin } from '@/contracts/commerce';
import { Action } from '@/features/profile/ui';
import { openExternalUrl } from '@/lib/external-link';

export function DeliveryPinDirections({ pin }: { pin: DeliveryPin }) {
  const destination = encodeURIComponent(`${pin.latitude},${pin.longitude}`);
  return <Action label="Open delivery pin" icon="map-pin"
    onPress={() => void openExternalUrl(`https://www.google.com/maps/dir/?api=1&destination=${destination}`)} />;
}
