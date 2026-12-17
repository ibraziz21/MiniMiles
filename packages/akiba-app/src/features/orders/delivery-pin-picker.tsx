import type { DeliveryPin } from '@/contracts/commerce';

export type DeliveryPinPickerProps = {
  pin?: DeliveryPin;
  onConfirm: (pin: DeliveryPin) => void;
  onClose: () => void;
};

// Checkout's typed address is also available on web and older native builds.
export const deliveryMapAvailable = false;
export function DeliveryPinPicker(_props: DeliveryPinPickerProps) { return null; }
