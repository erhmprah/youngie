import { DarkTheme, DefaultTheme, ThemeProvider, useNavigationState } from "expo-router/react-navigation";
import { Stack, useRouter } from 'expo-router';
import { StatusBar } from 'expo-status-bar';

import { useFonts, Inter_400Regular, Inter_500Medium, Inter_600SemiBold, Inter_700Bold } from '@expo-google-fonts/inter';
import { Feather, Ionicons } from '@expo/vector-icons';
import { useEffect, useMemo, useRef, useState } from 'react';
import 'react-native-reanimated';

import { AppState, Linking, Platform } from 'react-native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';

import AuthLoadingScreen from '@/components/auth-loading-screen';
import { FirebaseErrorBoundary } from '@/components/FirebaseErrorBoundary';
import { GlobalErrorBoundary } from '@/components/GlobalErrorBoundary';
import AlertContainer from '@/components/ui/AlertContainer';
import { AlertProvider } from '@/contexts/AlertContext';
import { IncognitoProvider } from '@/contexts/IncognitoContext';
import { AuthProvider, useAuth } from '@/contexts/AuthContext';
import { AdsProvider } from '@/contexts/AdsContext';
import { AppOpenAdProvider } from '@/components/AppOpenAdProvider';
import { CacheProvider } from '@/contexts/CacheContext';
import { NetworkProvider, useNetwork } from '@/contexts/NetworkContext';
import { ThemeProvider as AppThemeProvider, useTheme } from '@/contexts/ThemeContext';
import { useThemeColor } from '@/hooks/use-theme-color';
import { usePushNotifications } from '@/hooks/usePushNotifications';
import CallService, {
  ACCEPT_INCOMING_CALL_ACTION,
  DECLINE_INCOMING_CALL_ACTION,
  INCOMING_CALL_CHANNEL_ID,
} from '@/utils/call-service';
import { getErrorLog, setupGlobalErrorHandlers } from '@/utils/global-error-handler';
import { disconnectSocket, getSocket, initSocket, offVoiceCallEnd, offVoiceCallOffer, onVoiceCallEnd, onVoiceCallOffer } from '@/utils/socket';
import { supabase } from '@/utils/supabase';
import { checkAppVersion, useUpdateAlert, setUpdateAlertStateDirect } from '@/utils/app-version';
import { UpdateAvailableAlert } from '@/components/ui/UpdateAvailableAlert';
import ConnectionBanner from '@/components/ConnectionBanner';
import AsyncStorage from '@react-native-async-storage/async-storage';

type TimeoutHandle = ReturnType<typeof setTimeout>;

function safeJsonStringify(value: unknown): string | undefined {
  try {
    return JSON.stringify(value);
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function getString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function getNumber(value: unknown): number | undefined {
  return typeof value === 'number' ? value : undefined;
}

// Conditionally import expo-notifications
let Notifications: any = null;
let useLastNotificationResponse: (() => any) | null = null;
try {
  const ExpoNotifications = require('expo-notifications');
  Notifications = ExpoNotifications;
  useLastNotificationResponse =
    typeof ExpoNotifications.useLastNotificationResponse === 'function'
      ? ExpoNotifications.useLastNotificationResponse
      : null;
} catch (e) {
  console.warn('expo-notifications not available, notifications will be disabled');
}

function RootLayoutNav() {
  const { isSignedIn, isLoading, user } = useAuth();
  const { theme } = useTheme();
  const router = useRouter();
  const primaryColor = useThemeColor('primary');
  const [hasSupabaseSession, setHasSupabaseSession] = useState(false);
  const [isCheckingSupabase, setIsCheckingSupabase] = useState(true);
  const [fontsLoaded] = useFonts({
    ...Feather.font,
    ...Ionicons.font,
    'Inter-Regular': Inter_400Regular,
    'Inter-Medium': Inter_500Medium,
    'Inter-SemiBold': Inter_600SemiBold,
    'Inter-Bold': Inter_700Bold,
  });
  const isAppReadyRef = useRef(false);
  const currentRouteName = useNavigationState((state) => state.routes[state.index]?.name);
  const normalizedCurrentRouteName = currentRouteName?.replace(/^\/+/, '');
  const updateAlert = useUpdateAlert();

  // Initialize push notifications
  const { 
    hasPermission, 
    token: pushToken, 
    error: pushError, 
    registerPushToken, 
    reRegisterOnLogin,
    setupNotificationChannels,
    registerBackgroundTask,
  } = usePushNotifications();
  
  // Track previous sign-in state for detecting login
  const prevSignedInRef = useRef<boolean | null>(null);

  const navigationTheme = useMemo(() => {
    const baseTheme = theme === 'dark' ? DarkTheme : DefaultTheme;
    return {
      ...baseTheme,
      colors: {
        ...baseTheme.colors,
        primary: primaryColor,
      },
    };
  }, [theme, primaryColor]);

  type NotificationData = {
    type?: string;
    callId?: string;
    chatId?: string;
    userId?: string;
    senderId?: string;
    postId?: string;
    caller?: {
      username?: string;
      profilePhoto?: string;
      [key: string]: unknown;
    };
    offer?: unknown;
  };

  // Shared handler so the same navigation logic runs whether the app was
  // foregrounded (notification response listener) or launched cold from a
  // killed state (useLastNotificationResponse).
  const handleNotificationNavigation = (
    data: NotificationData | undefined,
    actionIdentifier?: string,
    notificationIdentifier?: string
  ) => {
    if (!data) return;

    const notificationType = data.type;

          switch (notificationType) {
            case 'incoming-call':
              if (!data.chatId) break;
              CallService.cancelIncomingCall();
              if (notificationIdentifier && Notifications?.dismissNotificationAsync) {
                Notifications.dismissNotificationAsync(notificationIdentifier).catch(() => {});
              }
              if (actionIdentifier === DECLINE_INCOMING_CALL_ACTION) {
                const socket = getSocket() || (user?._id ? initSocket(user._id) : null);
                socket?.emit('reject-incoming-call', { chatId: data.chatId, callId: data.callId });
                break;
              }

              const caller = data.caller || {};
              const offer = typeof data.offer === 'string'
                ? data.offer
                : data.offer
                  ? JSON.stringify(data.offer)
                  : undefined;
              const shouldAcceptCall =
                actionIdentifier === ACCEPT_INCOMING_CALL_ACTION ||
                CallService.isCallActive(data.callId);

              if (shouldAcceptCall && offer) {
                router.push({
                  pathname: '/chat/voice-call',
                  params: {
                    chatId: data.chatId,
                    name: caller.username || 'User',
                    image: caller.profilePhoto,
                    offer,
                    callId: data.callId,
                  }
                });
              } else if (offer) {
                router.push({
                  pathname: '/chat/incoming-call',
                  params: {
                    chatId: data.chatId,
                    caller: JSON.stringify(caller),
                    offer,
                    callId: data.callId,
                  }
                });
              } else {
                router.push({
                  pathname: '/chat/[id]',
                  params: { id: data.chatId }
                });
              }
              break;
            case 'message':
            case 'new-message':
              if (data.chatId) {
                router.push({
                  pathname: '/chat/[id]',
                  params: { id: data.chatId as string }
                });
              }
              break;
            case 'friend-request':
            case 'friend-request-accepted':
              if (data.senderId) {
                router.push({
                  pathname: '/user/[id]',
                  params: { id: data.senderId as string }
                });
              } else if (data.userId) {
                router.push({
                  pathname: '/user/[id]',
                  params: { id: data.userId as string }
                });
              }
              break;
            case 'like':
            case 'post-like':
            case 'share':
              if (data.postId) {
                router.push({
                  pathname: '/post/[id]',
                  params: { id: data.postId as string }
                });
              }
              break;
            case 'comment':
            case 'post-comment':
              if (data.postId) {
                router.push({
                  pathname: '/post/[id]',
                  params: { id: data.postId as string }
                });
              }
              break;
            case 'mention':
              if (data.postId) {
                router.push({
                  pathname: '/post/[id]',
                  params: { id: data.postId as string }
                });
              } else if (data.chatId) {
                router.push({
                  pathname: '/chat/[id]',
                  params: { id: data.chatId as string }
                });
              }
              break;
            case 'match':
              // The match helper sends the other user as `senderId`;
              // older payloads used `userId`.
              if (data.senderId || data.userId) {
                router.push({
                  pathname: '/user/[id]',
                  params: { id: (data.senderId || data.userId) as string }
                });
              }
              break;
            case 'notification':
            default:
              router.push('/notifications');
              break;
          }
  };

  // Cold-start: if the app was killed and launched by tapping a push
  // notification, route the user to the right screen using the last
  // response captured by expo-notifications. Only act once, after auth is
  // resolved, so we don't navigate before the navigator exists.
  const noopLastNotificationResponse = () => null;
  const lastNotificationResponse = (useLastNotificationResponse || noopLastNotificationResponse)();
  const coldStartHandledRef = useRef(false);
  useEffect(() => {
    if (!lastNotificationResponse || coldStartHandledRef.current) return;
    if (!isSignedIn) return;
    coldStartHandledRef.current = true;
    const data = lastNotificationResponse?.notification?.request?.content?.data as NotificationData | undefined;
    handleNotificationNavigation(
      data,
      lastNotificationResponse.actionIdentifier,
      lastNotificationResponse.notification?.request?.identifier
    );
  }, [lastNotificationResponse, isSignedIn]);

  useEffect(() => {
    let notificationResponseSubscription: any = null;
    let notificationReceivedSubscription: any = null;
    let timer: TimeoutHandle;

    timer = setTimeout(() => {
      if (Notifications) {
        notificationReceivedSubscription = Notifications.addNotificationReceivedListener((notification: any) => {
          const data = notification?.request?.content?.data as NotificationData | undefined;
          if (data) {
            Notifications.setNotificationBadgeAsync?.(0).catch(() => {});
          }
        });

        notificationResponseSubscription = Notifications.addNotificationResponseReceivedListener((response: any) => {
          const data = response?.notification?.request?.content?.data as NotificationData | undefined;
          handleNotificationNavigation(
            data,
            response?.actionIdentifier,
            response?.notification?.request?.identifier
          );
          Notifications.setNotificationBadgeAsync?.(0).catch(() => {});
        });
      }
    }, 1000);

    if (isSignedIn && user?._id) {
      const socket = initSocket(user._id);

      onVoiceCallEnd((data) => {
        const currentCallId = (CallService as any).currentCallId as string | null;
        if (data?.callId && currentCallId && data.callId !== currentCallId) return;
        CallService.onEndCall({ callUUID: currentCallId });
      });

      onVoiceCallOffer(({ offer, caller, chatId, callId }) => {
        const uuid = callId || 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function(c) {
          let r = Math.random() * 16 | 0, v = c == 'x' ? r : (r & 0x3 | 0x8);
          return v.toString(16);
        });

        CallService.displayIncomingCall(uuid, caller.username, caller.username, chatId, caller, offer);

        if (AppState.currentState === 'active') {
          router.push({
            pathname: '/chat/incoming-call',
            params: {
              offer: JSON.stringify(offer),
              caller: JSON.stringify(caller),
              chatId: chatId,
              callId: uuid,
            },
          });
        }
      });

    } else {
      disconnectSocket();
    }

    return () => {
      if (notificationResponseSubscription) {
        notificationResponseSubscription.remove();
      }
      if (notificationReceivedSubscription) {
        notificationReceivedSubscription.remove();
      }
      if (timer) clearTimeout(timer);
      offVoiceCallOffer();
      offVoiceCallEnd();
      disconnectSocket();
    };
  }, [isSignedIn, user?._id]);


  useEffect(() => {
    // Check Supabase session on app start
    const checkSupabaseSession = async () => {
      try {
        const sessionPromise = supabase.auth.getSession();
        const timeoutPromise = new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('Session check timeout')), 5000)
        );

        const { data: { session } } = await Promise.race([sessionPromise, timeoutPromise]);
        setHasSupabaseSession(!!session);

        // If there's a Supabase session but no MongoDB token, check if profile is complete
        if (session) {
          const mongoToken = await AsyncStorage.getItem('authToken');
          if (!mongoToken) {
            // User has Supabase session but no MongoDB - needs to complete profile
            setHasSupabaseSession(true);
          }
        }
      } catch (error) {
        console.warn('Error checking Supabase session:', error);
      } finally {
        setIsCheckingSupabase(false);
      }
    };

    checkSupabaseSession();
  }, [router]);

  useEffect(() => {
    let isActive = true;
    const authFlowRoutes = ['auth/callback', 'complete-profile', 'reset-password'];

    if (isLoading || isCheckingSupabase) {
      return () => {
        isActive = false;
      };
    }

    // Mark app as ready after initial navigation
    isAppReadyRef.current = true;

    // Check for app updates once the app is ready (non-blocking; never
    // prevents the user from reaching the app on failure).
    checkAppVersion();

    // Force signed-in users to tabs regardless of notification state
    if (isSignedIn) {
      router.replace('/(tabs)');
      return () => {
        isActive = false;
      };
    }

    // These screens must be allowed to finish processing a deep link even if
    // the Supabase session has not been restored yet.
    if (authFlowRoutes.includes(normalizedCurrentRouteName || '')) {
      return () => {
        isActive = false;
      };
    }

    // Let valid Supabase sessions finish authentication instead of sending
    // them back to login before the backend user/profile check completes.
    if (hasSupabaseSession) {
      console.log('Supabase session present outside auth flow - resuming callback');
      router.replace('/auth/callback');
      return () => {
        isActive = false;
      };
    }

    // Handle auth and reset-password links before redirecting to /login.
    const handleDeepLink = async (url: string | null | undefined): Promise<boolean> => {
      if (!url) return false;

      try {
        const parsedUrl = new URL(url);
        const isResetPassword = parsedUrl.pathname.includes('reset-password');

        // Stash the URL so the destination screen can read it.
        await AsyncStorage.setItem('pendingDeepLinkUrl', url);
        if (!isActive) return true;

        if (isResetPassword) {
          if (normalizedCurrentRouteName !== 'reset-password') {
            router.replace('/reset-password');
          }
        } else {
          if (normalizedCurrentRouteName !== 'auth/callback') {
            router.replace('/auth/callback');
          }
        }
        return true;
      } catch (e) {
        console.warn('Deep link handling error:', e);
        return false;
      }
    };

    (async () => {
      const initialUrl = await Linking.getInitialURL();
      if (!isActive) return;
      const deepLinkHandled = await handleDeepLink(initialUrl);
      if (!isActive || deepLinkHandled) return;

      // Not signed in - go to login
      router.replace('/login');
    })();

    return () => {
      isActive = false;
    };
  }, [isLoading, isCheckingSupabase, isSignedIn, hasSupabaseSession, router, normalizedCurrentRouteName]);

  // Warm start: URL delivered while app is running
  useEffect(() => {
    if (isLoading || isCheckingSupabase || !fontsLoaded) return;

    const subscription = Linking.addEventListener('url', async (event) => {
      try {
        const parsedUrl = new URL(event.url);
        const isResetPassword = parsedUrl.pathname.includes('reset-password');

        await AsyncStorage.setItem('pendingDeepLinkUrl', event.url);

        if (isResetPassword) {
          if (normalizedCurrentRouteName !== 'reset-password') {
            router.replace('/reset-password');
          }
        } else {
          if (normalizedCurrentRouteName !== 'auth/callback') {
            router.replace('/auth/callback');
          }
        }
      } catch (e) {
        console.warn('Deep link handling error:', e);
      }
    });

    return () => {
      subscription.remove();
    };
  }, [isLoading, isCheckingSupabase, fontsLoaded, router, normalizedCurrentRouteName]);

  // Ensure the Android notification channels used by server-pushed
  // notifications exist as early as possible. The backend sends pushes with
  // channelId 'default'; if that channel is missing, Android silently drops
  // those notifications (chats, tags, likes, follows). Calls use a separate
  // 'incoming-calls-v2' channel created by CallService, which is why they still
  // appeared — so a missing 'default' channel perfectly explains "calls work
  // but other notifications don't". Creating it here (ungated by login) makes
  // sure it's present before any push arrives.
  useEffect(() => {
    if (Platform.OS !== 'android' || !Notifications?.setNotificationChannelAsync) return;
    Notifications.setNotificationChannelAsync('default', {
      name: 'Notifications',
      importance: Notifications.AndroidImportance.MAX,
      vibrationPattern: [0, 250, 250, 250],
      lightColor: '#FF231F7C',
      sound: null,
      showBadge: true,
    }).catch((e: any) => console.warn('Failed to create default channel:', e));
    Notifications.setNotificationChannelAsync(INCOMING_CALL_CHANNEL_ID, {
      name: 'Incoming Calls',
      importance: Notifications.AndroidImportance.MAX,
      vibrationPattern: [0, 250, 250, 250],
      lightColor: '#FF231F7C',
      sound: 'ringtone.mp3',
      showBadge: true,
      lockscreenVisibility: Notifications.AndroidNotificationVisibility.PUBLIC,
    }).catch((e: any) => console.warn('Failed to create incoming-calls-v2 channel:', e));
  }, []);

  // Handle push notification registration on login
  useEffect(() => {
    const wasSignedIn = prevSignedInRef.current;

    // Update the ref for next comparison (BEFORE deciding what to do, so the
    // "initial registration" branch below isn't short-circuited).
    prevSignedInRef.current = isSignedIn;

    // Detect when user transitions from not signed in to signed in.
    if (wasSignedIn === false && isSignedIn) {
      console.log('🔔 User logged in, registering push notifications...');
      setupNotificationChannels();
      registerBackgroundTask();
      reRegisterOnLogin();
      return;
    }

    // Initial registration on app launch for an already signed-in user.
    // prevSignedInRef starts as null, so this runs exactly once on mount
    // when the user is already authenticated (e.g. token persisted in storage).
    if (isSignedIn && wasSignedIn === null) {
      console.log('🔔 Initial push notification registration...');
      setupNotificationChannels();
      registerBackgroundTask();
      registerPushToken();
    }
  }, [isSignedIn, registerPushToken, reRegisterOnLogin, registerBackgroundTask]);

  // Log push notification errors for debugging
  useEffect(() => {
    if (pushError) {
      console.warn('⚠️ Push notification error:', pushError);
    }
    if (pushToken) {
      console.log('✅ Push token registered:', pushToken.substring(0, 20) + '...');
    }
  }, [pushError, pushToken]);

  if (isLoading || isCheckingSupabase || !fontsLoaded) {
    return <AuthLoadingScreen />;
  }

  return (
    <ThemeProvider value={navigationTheme}>
      <Stack screenOptions={{ headerShown: false }}>
        <Stack.Screen name="(tabs)" options={{ headerShown: false }} />
        <Stack.Screen name="login" options={{ headerShown: false }} />
        <Stack.Screen name="signup" options={{ headerShown: false }} />
        <Stack.Screen name="complete-profile" options={{ headerShown: false }} />
        <Stack.Screen name="reset-password" options={{ headerShown: false }} />
        <Stack.Screen name="verify-email" options={{ headerShown: false }} />
        <Stack.Screen name="modal" options={{ presentation: 'modal', title: 'Modal' }} />
        <Stack.Screen name="muted-users" options={{ title: 'Muted Users' }} />
        <Stack.Screen name="privacy-settings" options={{ title: 'Privacy' }} />
        <Stack.Screen name="blocked-users" options={{ title: 'Blocked Users' }} />
        <Stack.Screen name="notifications" options={{ headerShown: false }} />
        <Stack.Screen name="settings" options={{ headerShown: false }} />
        <Stack.Screen name="help" options={{ title: 'Help & Support' }} />
        <Stack.Screen name="chat/[id]" options={{ headerShown: false }} />
        <Stack.Screen name="chat/favorites" options={{ headerShown: false }} />
        <Stack.Screen name="community/[id]" options={{ headerShown: false }} />
        <Stack.Screen name="chat/incoming-call" options={{ headerShown: false }} />
        <Stack.Screen name="chat/voice-call" options={{ headerShown: false }} />
        <Stack.Screen name="auth/callback" options={{ headerShown: false }} />
      </Stack>
      <StatusBar style={theme === 'dark' ? 'light' : 'dark'} />
      <ConnectionBanner />
      <UpdateAvailableAlert
        visible={updateAlert.visible}
        forceUpdate={updateAlert.forceUpdate}
        currentVersion={updateAlert.currentVersion}
        newVersion={updateAlert.newVersion}
        releaseNotes={updateAlert.releaseNotes}
        storeUrl={updateAlert.storeUrl}
        onDismiss={() => setUpdateAlertStateDirect({ ...updateAlert, visible: false })}
      />
    </ThemeProvider>
  );
}

export default function RootLayout() {
  // Set up global error handlers once on app start
  const [errorHandlersReady, setErrorHandlersReady] = useState(false);
  
  useEffect(() => {
    // Initialize global error handlers
    setupGlobalErrorHandlers();
    setErrorHandlersReady(true);
    
    // Log any previous errors on startup
    const previousErrors = getErrorLog();
    if (previousErrors.length > 0) {
      console.log('Previous errors found:', previousErrors.length);
    }
  }, []);
  
  return (
    <GlobalErrorBoundary>
      <FirebaseErrorBoundary>
        <AdsProvider>
          <AppOpenAdProvider>
            <NetworkProvider>
              <AuthProvider>
                <IncognitoProvider>
                  <CacheProvider>
                    <AppThemeProvider>
                      <GestureHandlerRootView style={{ flex: 1 }}>
                        <AlertProvider>
                          <RootLayoutNav />
                          <AlertContainer />
                        </AlertProvider>
                      </GestureHandlerRootView>
                    </AppThemeProvider>
                  </CacheProvider>
                </IncognitoProvider>
              </AuthProvider>
            </NetworkProvider>
          </AppOpenAdProvider>
        </AdsProvider>
      </FirebaseErrorBoundary>
    </GlobalErrorBoundary>
  );
}
