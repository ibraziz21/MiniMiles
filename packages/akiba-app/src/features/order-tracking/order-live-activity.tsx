import { HStack, Image, Link, ProgressView, Text, VStack } from '@expo/ui/swift-ui';
import { font, foregroundStyle, lineLimit, padding, tint } from '@expo/ui/swift-ui/modifiers';
import { createLiveActivity } from 'expo-widgets';
import type { OrderTrackingSnapshot } from '@/contracts/order-tracking';

export type OrderActivityProps = {
  title: string; phase?: string; overdue?: boolean; merchantName?: string; progress?: OrderTrackingSnapshot['progress']; orderUrl?: string;
};

export const orderLiveActivity = createLiveActivity<OrderActivityProps>('AkibaOrderTracking', (props) => {
  'widget';
  const progress = props.progress;
  const prepaid = progress?.timing === 'prepaid';
  const handover = progress?.method === 'pickup' ? 'Pickup' : 'Delivery';
  const total = prepaid ? 4 : 3;
  const complete = progress?.completed ? total : !progress?.confirmed ? 0 : prepaid && !progress.paymentConfirmed ? 1
    : progress.handedOver ? total - 1 : total - 2;
  const heading = props.merchantName ? `Order from ${props.merchantName}` : 'Akiba order';
  const status = props.phase === 'preparing' && progress && progress.method === 'delivery'
    ? (props.overdue ? 'Dispatch delayed' : 'Awaiting dispatch') : props.title;

  return {
    banner: <VStack alignment="leading" spacing={6} modifiers={[padding({ all: 12 })]}>
      <Text modifiers={[font({ size: 13, weight: 'semibold' }), lineLimit(1)]}>{heading}</Text>
      <Text modifiers={[font({ size: 20, weight: 'bold' })]}>{status}</Text>
      {progress ? <ProgressView value={Math.min(1, (complete + 0.5) / total)} modifiers={[tint('#238D9D')]} /> : null}
      {progress ? <HStack spacing={8}>
        <Text modifiers={[font({ size: 11 })]}>{progress.confirmed ? '✓ Accepted' : 'Merchant acceptance'}</Text>
        {prepaid ? <Text modifiers={[font({ size: 11 })]}>{progress.paymentConfirmed ? '✓ Payment' : 'Payment'}</Text> : null}
        <Text modifiers={[font({ size: 11 })]}>{progress.handedOver ? `✓ ${handover}` : handover}</Text>
        <Text modifiers={[font({ size: 11 })]}>{progress.completed ? '✓ Complete' : 'Complete'}</Text>
      </HStack> : null}
      {props.orderUrl ? <Link label="View order" destination={props.orderUrl} modifiers={[foregroundStyle('#1E7E8D'), font({ size: 14, weight: 'semibold' })]} /> : null}
    </VStack>,
    compactLeading: <Image systemName="bag.fill" modifiers={[foregroundStyle('#238D9D')]} />,
    compactTrailing: <Text>Akiba</Text>,
    minimal: <Image systemName="bag.fill" modifiers={[foregroundStyle('#238D9D')]} />,
    expandedCenter: <VStack spacing={3}>
      <Text modifiers={[font({ size: 12 }), lineLimit(1)]}>{heading}</Text>
      <Text>{status}</Text>
    </VStack>,
    expandedBottom: progress ? <ProgressView value={Math.min(1, (complete + 0.5) / total)} modifiers={[tint('#238D9D')]} /> : undefined,
  };
});
