import { Redirect } from 'expo-router';

export default function ActivityScreen() {
  return <Redirect href="/profile?tab=activity&section=miles" />;
}
