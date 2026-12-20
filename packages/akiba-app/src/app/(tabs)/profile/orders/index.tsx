import { Redirect } from 'expo-router';

export default function OnlineOrdersScreen() {
  return <Redirect href="/profile?tab=activity&section=orders" />;
}
