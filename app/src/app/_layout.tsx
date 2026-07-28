/**
 * Root navigation.
 *
 * Routes live under `src/app` rather than the project root, which expo-router 3
 * supports and which keeps every source file the typechecker and vitest see
 * under one directory.
 */

import { Stack } from 'expo-router';
import { StatusBar } from 'expo-status-bar';

export default function RootLayout() {
  return (
    <>
      <StatusBar style="dark" />
      <Stack
        screenOptions={{
          headerStyle: { backgroundColor: '#fff' },
          headerTitleStyle: { fontSize: 17, fontWeight: '600' },
          headerTintColor: '#1f6b3a',
          contentStyle: { backgroundColor: '#f6f7f5' },
        }}
      >
        <Stack.Screen name="index" options={{ title: 'Orchid Leaf Metrics' }} />
        <Stack.Screen name="settings" options={{ title: 'Scale settings' }} />
        <Stack.Screen name="plants" options={{ title: 'Select plant' }} />
        {/*
          The camera fills the screen and carries its own overlay, so a header
          here would only cover the frame the grower is composing. The plant code
          is drawn into the preview instead, which is also where it needs to be
          read from at arm's length.
        */}
        <Stack.Screen name="capture" options={{ headerShown: false }} />
        <Stack.Screen name="measure" options={{ title: 'Measure', headerBackVisible: false }} />
      </Stack>
    </>
  );
}
