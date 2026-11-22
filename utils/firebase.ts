// utils/firebase.ts
//
// Firebase app/auth/storage initialization for the Youngie client.
//
// This lives alongside the existing Supabase client (utils/supabase.ts). Supabase
// is intentionally NOT removed: Firebase is the primary auth/storage path now,
// while the Supabase code stays available as a fallback / future option.
//
// The Firebase web config values below come from the project's
// google-services.json / GoogleService-Info.plist (project `youngie-332f6`).
// They can be overridden with EXPO_PUBLIC_FIREBASE_* env vars.

import { initializeApp, getApps, getApp, type FirebaseOptions } from 'firebase/app';
import {
  getAuth,
  initializeAuth,
  getReactNativePersistence,
  type Auth,
} from 'firebase/auth';
import { getStorage, type FirebaseStorage } from 'firebase/storage';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { Platform } from 'react-native';

const isIos = Platform.OS === 'ios';

const FIREBASE_CONFIG: FirebaseOptions = {
  apiKey:
    process.env.EXPO_PUBLIC_FIREBASE_API_KEY ||
    (isIos
      ? 'AIzaSyBsehuYTeN2uBi1Tmc7W2OUQHprevclENY'
      : 'AIzaSyA7WA1ETnPQciNwcGNI60a3Jr2Iab5P0Uc'),
  authDomain:
    process.env.EXPO_PUBLIC_FIREBASE_AUTH_DOMAIN || 'youngie-332f6.firebaseapp.com',
  projectId: process.env.EXPO_PUBLIC_FIREBASE_PROJECT_ID || 'youngie-332f6',
  storageBucket:
    process.env.EXPO_PUBLIC_FIREBASE_STORAGE_BUCKET ||
    'youngie-332f6.firebasestorage.app',
  messagingSenderId:
    process.env.EXPO_PUBLIC_FIREBASE_MESSAGING_SENDER_ID || '274460413616',
  appId:
    process.env.EXPO_PUBLIC_FIREBASE_APP_ID ||
    (isIos
      ? '1:274460413616:ios:12a61c84807897c3163575'
      : '1:274460413616:android:5517c4a592041a23163575'),
};

// Reuse an already-initialized app (Fast Refresh / hot reload safe).
const app = getApps().length ? getApp() : initializeApp(FIREBASE_CONFIG);

// Persist the Firebase auth session in AsyncStorage on native. On web the SDK
// falls back to its default persistence.
let auth: Auth;
try {
  if (Platform.OS === 'web') {
    auth = getAuth(app);
  } else {
    auth = initializeAuth(app, {
      persistence: getReactNativePersistence(AsyncStorage),
    });
  }
} catch {
  // initializeAuth throws if called twice for the same app; fall back.
  auth = getAuth(app);
}

const storage: FirebaseStorage = getStorage(app);

export { app, auth, storage, FIREBASE_CONFIG };