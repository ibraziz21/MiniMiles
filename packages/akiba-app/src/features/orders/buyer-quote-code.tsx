import { useRef, useState } from 'react';
import * as Clipboard from 'expo-clipboard';
import { Text, View } from 'react-native';
import { createApiClient, readApiErrorEnvelope } from '@/api';
import { Action, Card, ui } from '@/features/profile/ui';
import { orderDate } from './order-ui';

export function BuyerQuoteCode({ accessToken, now }: { accessToken: string; now: number }) {
  const [quote, setQuote] = useState<{ code: string; expiresAt: string } | null>(null);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState('');
  const busy = useRef(false);
  const current = quote && Date.parse(quote.expiresAt) > now ? quote : null;

  async function generate() {
    if (busy.current) return;
    busy.current = true;
    setPending(true);
    setQuote(null);
    setMessage('');
    try { setQuote(await createApiClient({ accessToken }).createCommerceQuoteCode()); }
    catch (error) { setMessage(readApiErrorEnvelope(error)?.code === 'ORDERING_RESTRICTED'
      ? 'Ordering access is restricted for this account.' : 'Couldn’t generate a quote code. Try again.'); }
    finally { busy.current = false; setPending(false); }
  }

  async function copy() {
    if (!current) return;
    try { setMessage(await Clipboard.setStringAsync(current.code) ? 'Code copied.' : 'Select the code to copy it.'); }
    catch { setMessage('Select the code to copy it.'); }
  }

  return <Card>
    <Text accessibilityRole="header" style={ui.title}>Get a quote from a merchant</Text>
    <Text style={ui.body}>Share this one-time code with the merchant creating your quote. It expires after 30 minutes.</Text>
    {current ? <>
      <Text selectable style={ui.heading}>{current.code.match(/.{4}/g)?.join(' ')}</Text>
      <Text style={ui.meta}>Expires {orderDate(current.expiresAt)}</Text>
    </> : null}
    <View style={[ui.row, { flexWrap: 'wrap' }]}>
      {current ? <Action label="Copy quote code" onPress={() => void copy()} /> : null}
      <Action label={pending ? 'Generating code…' : current ? 'Replace code' : 'Generate quote code'} disabled={pending} onPress={() => void generate()} />
    </View>
    {message ? <Text accessibilityLiveRegion="polite" style={ui.meta}>{message}</Text> : null}
  </Card>;
}
