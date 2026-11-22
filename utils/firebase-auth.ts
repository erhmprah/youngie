// utils/firebase-auth.ts
//
// Firebase Authentication helpers for Youngie.
//
// Sign-in methods implemented here:
//   - Google   (via @react-native-google-signin/google-signin -> Firebase credential)
//   - Apple    (via expo-apple-authentication -> Firebase OAuth credential)
//   - Email link / magic link (sendSignInLinkToEmail + signInWithEmailLink)
//
// Every function returns the same `{ data, error }` shape the Supabase helpers
// return, so the existing login/signup screens can switch with minimal changes.
//
// The Supabase implementation (utils/supabase.ts, utils/google-signin.ts,
// utils/apple-signin.ts) is left untouched and still works as a fallback.

import { GoogleSignin } from '@react-native-google-signin/google-signin';
import * as AppleAuthentication from 'expo-apple-authentication';
import * as Crypto from 'expo-crypto';
import { Platform } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  GoogleAuthProvider,
  OAuthProvider,
  sendSignInLinkToEmail,
  signInWithCredential,
  signInWithEmailLink,
  signOut,
  onAuthStateChanged,
  type User as FirebaseUser,
} from 'firebase/auth';
import { auth } from './firebase';
import { authAPI } from './api';
import { getClientLocation, getDeviceName } from './deviceInfo';

// GoogleSignin is configured once here (the old google-signin.ts did this too;
// configuring again is harmless and keeps this module self-contained).
GoogleSignin.configure({
  webClientId:
    '274460413616-kbkoi007pd6op5cqgv8q65fj6f6gh2g0.apps.googleusercontent.com',
  iosClientId:
    '274460413616-7qlmlc0nu5r2a3ba8ksupq36qdeo9ne2.apps.googleusercontent.com',
  offlineAccess: true,
});

// Where we stash the email used for email-link sign-in so the callback screen
// can complete signInWithEmailLink(email, url).
const EMAIL_LINK_STORAGE_KEY = 'firebaseEmailLinkEmail';

const AUTH_CALLBACK_URL = 'youngie://auth/callback';

export type FirebaseSignInResult = {
  data: { session: { user: FirebaseUser } } | null;
  error: Error | null;
};

function isNetworkError(error: any): boolean {
  const message = (error?.message || '').toLowerCase();
  return (
    message === 'network request failed' ||
    message.includes('network') ||
    message.includes('fetch') ||
    error?.name === 'TypeError'
  );
}

function toError(error: any, fallback: string): Error {
  const err = new Error(error?.message || fallback);
  if (error?.code) (err as any).code = error.code;
  return err;
}

// ============================================
// GOOGLE
// ============================================

export const signInWithGoogleFirebase = async (): Promise<FirebaseSignInResult> => {
  try {
    if (Platform.OS === 'android') {
      await GoogleSignin.hasPlayServices({ showPlayServicesUpdateDialog: true });
    }

    const userInfo = await GoogleSignin.signIn();
    const idToken = (userInfo.data as any)?.idToken;

    if (!idToken) {
      const error = new Error('No ID token received from Google');
      return { data: null, error };
    }

    const credential = GoogleAuthProvider.credential(idToken);
    const userCredential = await signInWithCredential(auth, credential);

    return { data: { session: { user: userCredential.user } }, error: null };
  } catch (error: any) {
    if (error?.code === 'SIGN_IN_CANCELLED' || error?.code === 'ERR_REQUEST_CANCELED') {
      return { data: null, error: null };
    }

    if (isNetworkError(error)) {
      const networkError = new Error(
        'Unable to connect. Please check your internet connection and try again.'
      );
      (networkError as any).isNetworkError = true;
      return { data: null, error: networkError };
    }

    return {
      data: null,
      error: toError(error, 'We could not sign you in with Google. Please try again.'),
    };
  }
};

// ============================================
// APPLE (iOS)
// ============================================

export const signInWithAppleFirebase = async (): Promise<FirebaseSignInResult> => {
  try {
    if (Platform.OS !== 'ios') {
      return { data: null, error: new Error('Apple sign-in is only available on iOS.') };
    }

    if (!(await AppleAuthentication.isAvailableAsync())) {
      return { data: null, error: new Error('Apple sign-in is not available on this device.') };
    }

    const rawNonce = Crypto.randomUUID();
    const hashedNonce = await Crypto.digestStringAsync(
      Crypto.CryptoDigestAlgorithm.SHA256,
      rawNonce
    );

    let credential: AppleAuthentication.AppleAuthenticationCredential;
    try {
      credential = await AppleAuthentication.signInAsync({
        requestedScopes: [
          AppleAuthentication.AppleAuthenticationScope.FULL_NAME,
          AppleAuthentication.AppleAuthenticationScope.EMAIL,
        ],
        nonce: hashedNonce,
      });
    } catch (error: any) {
      if (error?.code === 'ERR_REQUEST_CANCELED') {
        return { data: null, error: null };
      }
      throw error;
    }

    if (!credential.identityToken) {
      return { data: null, error: new Error('Apple did not provide an identity token.') };
    }

    const provider = new OAuthProvider('apple.com');
    const oauthCredential = provider.credential({
      idToken: credential.identityToken,
      rawNonce,
    });

    const userCredential = await signInWithCredential(auth, oauthCredential);
    return { data: { session: { user: userCredential.user } }, error: null };
  } catch (error: any) {
    if (isNetworkError(error)) {
      const networkError = new Error(
        'Unable to connect. Please check your internet connection and try again.'
      );
      (networkError as any).isNetworkError = true;
      return { data: null, error: networkError };
    }
    return {
      data: null,
      error: toError(error, 'We could not sign you in with Apple. Please try again.'),
    };
  }
};

// ============================================
// EMAIL LINK (MAGIC LINK)
// ============================================

export const sendSignInLinkFirebase = async (
  email: string
): Promise<{ data: { user: any }; error: Error | null }> => {
  try {
    await AsyncStorage.setItem(EMAIL_LINK_STORAGE_KEY, email);

    await sendSignInLinkToEmail(auth, email, {
      urlScheme: 'youngie',
      handleCodeInApp: true,
      iOSBundleId: 'com.erhmprah.youngie',
      androidPackageName: 'com.erhmprah.youngie',
      androidInstallApp: true,
    });

    return { data: { user: { email } }, error: null };
  } catch (error: any) {
    if (isNetworkError(error)) {
      const networkError = new Error(
        'Unable to connect. Please check your internet connection and try again.'
      );
      (networkError as any).isNetworkError = true;
      return { data: { user: null }, error: networkError };
    }
    return {
      data: { user: null },
      error: toError(error, 'We could not send the sign-in link. Please try again.'),
    };
  }
};

// Completes an email-link sign-in on the callback screen. Returns the signed-in
// Firebase user (or null if the link is invalid / already used).
export const completeSignInWithEmailLinkFirebase = async (
  url: string
): Promise<{ data: { user: FirebaseUser } | null; error: Error | null }> => {
  try {
    const email = await AsyncStorage.getItem(EMAIL_LINK_STORAGE_KEY);
    if (!email) {
      return {
        data: null,
        error: new Error('We could not find the email for this sign-in link. Please request a new link.'),
      };
    }

    const userCredential = await signInWithEmailLink(auth, email, url);
    await AsyncStorage.removeItem(EMAIL_LINK_STORAGE_KEY);
    return { data: { user: userCredential.user }, error: null };
  } catch (error: any) {
    return {
      data: null,
      error: toError(error, 'This sign-in link is invalid or has expired. Please request a new one.'),
    };
  }
};

// ============================================
// SESSION HELPERS
// ============================================

export const getCurrentFirebaseUser = (): FirebaseUser | null => auth.currentUser;

export const getFirebaseIdToken = async (forceRefresh = false): Promise<string | null> => {
  const user = auth.currentUser;
  if (!user) return null;
  try {
    return await user.getIdToken(forceRefresh);
  } catch {
    return null;
  }
};

export const signOutFirebase = async (): Promise<void> => {
  try {
    await signOut(auth);
  } catch (error) {
    console.warn('Firebase sign out failed:', error);
  }
};

export const onFirebaseAuthStateChanged = (
  callback: (user: FirebaseUser | null) => void
): (() => void) => onAuthStateChanged(auth, callback);

// Resolves with the current Firebase user, waiting briefly for the SDK to
// restore a persisted session on cold start.
export const waitForFirebaseUser = (timeoutMs = 4000): Promise<FirebaseUser | null> => {
  if (auth.currentUser) return Promise.resolve(auth.currentUser);

  return new Promise((resolve) => {
    let settled = false;
    const finish = (user: FirebaseUser | null) => {
      if (settled) return;
      settled = true;
      unsubscribe();
      clearTimeout(timer);
      resolve(user);
    };

    const unsubscribe = onAuthStateChanged(auth, (user: FirebaseUser | null) => {
      if (user) finish(user);
    });
    const timer = setTimeout(() => finish(auth.currentUser), timeoutMs);
  });
};

// ============================================
// BACKEND SYNC
// ============================================

// Exchanges a Firebase ID token for the app's MongoDB JWT via the backend,
// then persists the tokens exactly like the Supabase path does.
export async function completeFirebaseSignIn(idToken: string): Promise<{
  needsProfileCompletion: boolean;
  suspended?: boolean;
  user?: any;
}> {
  const [deviceName, clientLocation] = await Promise.all([
    getDeviceName(),
    getClientLocation(),
  ]);

  let response;
  try {
    response = await authAPI.firebaseLogin(idToken, deviceName, clientLocation);
  } catch (error: any) {
    // axios rejects on non-2xx; a 403 means the account is suspended.
    if (error?.response?.status === 403) {
      await signOutFirebase();
      return { needsProfileCompletion: false, suspended: true };
    }
    throw error;
  }

  const data = response.data;

  if (data?.needsProfileCompletion === false && data?.token) {
    await AsyncStorage.setItem('authToken', data.token);
    if (data.sessionId) {
      await AsyncStorage.setItem('sessionId', data.sessionId);
    }
    await AsyncStorage.setItem('profileCompleted', 'true');
    return { needsProfileCompletion: false, user: data.user };
  }

  if (data?.needsProfileCompletion === true) {
    await AsyncStorage.setItem('firebaseUid', data.firebaseUid);
    await AsyncStorage.setItem('userEmail', data.email);
    await AsyncStorage.setItem('pendingProfileCompletion', 'true');
    return { needsProfileCompletion: true };
  }

  return { needsProfileCompletion: false };
}

export { EMAIL_LINK_STORAGE_KEY, AUTH_CALLBACK_URL };