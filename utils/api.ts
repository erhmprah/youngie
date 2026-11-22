import AsyncStorage from '@react-native-async-storage/async-storage';
import axios, { AxiosInstance } from 'axios';
import { router } from 'expo-router';
import { CustomAlert } from './alert';
import { classifyText, resolveCopy, serverText, toUserError } from './error-messages';

export const API_URL = process.env.EXPO_PUBLIC_API_URL;
if (!API_URL) {
  throw new Error('EXPO_PUBLIC_API_URL must be set to use the backend API.');
}

export const SOCKET_URL = API_URL.replace(/\/api\/?$/, '');

// Load Balancing Configuration
// Support multiple server endpoints for failover and load distribution
const SERVER_ENDPOINTS = process.env.EXPO_PUBLIC_SERVER_ENDPOINTS
  ? process.env.EXPO_PUBLIC_SERVER_ENDPOINTS.split(',').map(s => s.trim()).filter(Boolean)
  : [SOCKET_URL];

console.log('🌐 API Configured:', API_URL);
const BASE_URL = API_URL.replace('/api', '');

async function safeFetchWithRetry(
  url: string,
  options: RequestInit = {},
  retries = 2
): Promise<any> {
  let lastError: Error | null = null;

  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const token = await AsyncStorage.getItem('authToken');
      const headers = {
        ...options.headers,
        'x-auth-token': token || '',
      };

      const response = await fetch(url, { ...options, headers });
      if (!response.ok) {
        throw new Error(`HTTP error! status: ${response.status}`);
      }
      return await response.json();
    } catch (error: any) {
      lastError = error;
      const isNetworkError =
        error.message === 'Network request failed' ||
        error.message.includes('Network') ||
        error.name === 'TypeError';

      if (isNetworkError && attempt < retries) {
        await new Promise(resolve => setTimeout(resolve, 1000 * (attempt + 1)));
        continue;
      }
      throw lastError;
    }
  }

  throw lastError!;
}

// ============== LOAD BALANCING & FAILOVER ==============

/**
 * Load balancer configuration for multiple server endpoints
 */
export interface ServerEndpoint {
  url: string;
  healthy: boolean;
  lastChecked: number;
  failureCount: number;
}

/**
 * Initialize server endpoints with health tracking
 */
export function initializeLoadBalancer(): ServerEndpoint[] {
  return SERVER_ENDPOINTS.map(url => ({
    url: `${url}/api`,
    healthy: true,
    lastChecked: Date.now(),
    failureCount: 0,
  }));
}

// Global load balancer state
let serverEndpoints: ServerEndpoint[] = initializeLoadBalancer();
let currentEndpointIndex = 0;
const HEALTH_CHECK_INTERVAL = 30000; // 30 seconds
const MAX_FAILURES_BEFORE_MARK_UNHEALTHY = 3;

/**
 * Get the next healthy server endpoint (round-robin with health check)
 */
export function getNextEndpoint(): string {
  const now = Date.now();
  
  // Filter healthy endpoints
  const healthyEndpoints = serverEndpoints.filter(ep => ep.healthy);
  
  if (healthyEndpoints.length === 0) {
    // All servers unhealthy, reset all and use first one
    console.warn('⚠️ All servers unhealthy, resetting...');
    serverEndpoints.forEach(ep => {
      ep.healthy = true;
      ep.failureCount = 0;
    });
    return serverEndpoints[0].url;
  }
  
  // Round-robin through healthy servers
  const endpoint = healthyEndpoints[currentEndpointIndex % healthyEndpoints.length];
  currentEndpointIndex++;
  
  console.log(`🔄 Using server: ${endpoint.url}`);
  return endpoint.url;
}

/**
 * Mark endpoint as failed
 */
export function markEndpointFailed(url: string): void {
  const endpoint = serverEndpoints.find(ep => ep.url === url);
  if (endpoint) {
    if (endpoint.healthy) {
      endpoint.failureCount++;
      endpoint.lastChecked = Date.now();
      
      if (endpoint.failureCount >= MAX_FAILURES_BEFORE_MARK_UNHEALTHY) {
        endpoint.healthy = false;
        console.warn(`🔴 Server marked unhealthy: ${url} (${endpoint.failureCount} failures)`);
      }
    } else {
      endpoint.lastChecked = Date.now();
      if (endpoint.failureCount < MAX_FAILURES_BEFORE_MARK_UNHEALTHY) {
        endpoint.failureCount = MAX_FAILURES_BEFORE_MARK_UNHEALTHY;
      }
    }
  }
}

/**
 * Mark endpoint as successful
 */
export function markEndpointHealthy(url: string): void {
  const endpoint = serverEndpoints.find(ep => ep.url === url);
  if (endpoint) {
    endpoint.healthy = true;
    endpoint.failureCount = 0;
    endpoint.lastChecked = Date.now();
    console.log(`✅ Server marked healthy: ${url}`);
  }
}

/**
 * Execute request with automatic failover
 * Tries each server in sequence until one succeeds
 */
export async function executeWithFailover<T>(
  requestFn: (baseURL: string) => Promise<T>,
  maxRetries: number = SERVER_ENDPOINTS.length
): Promise<T> {
  const errors: Error[] = [];
  
  for (let i = 0; i < maxRetries; i++) {
    const endpoint = getNextEndpoint();
    
    try {
      const result = await requestFn(endpoint);
      markEndpointHealthy(endpoint);
      return result;
    } catch (error) {
      errors.push(error as Error);
      markEndpointFailed(endpoint);
      console.warn(`⚠️ Request failed for ${endpoint}, trying next...`);
    }
  }
  
  // All endpoints failed
  throw new Error(`All ${maxRetries} servers failed. Last error: ${errors[errors.length - 1]?.message}`);
}

/**
 * Get load balancer status
 */
export function getLoadBalancerStatus(): { servers: ServerEndpoint[]; currentIndex: number } {
  return {
    servers: serverEndpoints,
    currentIndex: currentEndpointIndex,
  };
}

// Periodic health check (every 30 seconds)
setInterval(() => {
  const now = Date.now();
  
  serverEndpoints.forEach(async (endpoint) => {
    // Skip if recently checked
    if (now - endpoint.lastChecked < HEALTH_CHECK_INTERVAL) return;
    
    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 15000);
      let response: Response;
      try {
        response = await fetch(`${endpoint.url.replace('/api', '')}/health`, {
          method: 'GET',
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timeoutId);
      }
      
      if (response.ok) {
        markEndpointHealthy(endpoint.url);
      } else {
        markEndpointFailed(endpoint.url);
      }
    } catch (error) {
      markEndpointFailed(endpoint.url);
    }
  });
}, HEALTH_CHECK_INTERVAL);

console.log('⚖️ Load Balancer initialized with', SERVER_ENDPOINTS.length, 'endpoints');

// Track last alert time to prevent alert flooding
let lastAlertTime = 0;
const ALERT_COOLDOWN_MS = 3000;

/**
 * Get user-friendly error message based on status code
 */
function isSuspendedError(message?: string): boolean {
  if (!message) return false;
  return (
    /suspended|not authorized to use this app/i.test(message) ||
    classifyText(message) === 'suspended'
  );
}
function getApiErrorMessage(status: number, data?: any): { title: string; message: string; shouldRedirect?: boolean } {
  const resolved = toUserError({ response: { status, data } });
  const redirect = status === 401 || (status === 403 && isSuspendedError(serverText(data, '')));

  return {
    title: resolved.title,
    message: resolved.message,
    shouldRedirect: redirect,
  };
}

/**
 * Get network error message
 */
function getNetworkErrorMessage(error: any): { title: string; message: string } {
  const raw = [error?.message, error?.code, error?.name].filter(Boolean).join(' ');
  const resolved = resolveCopy(raw, 'Something went wrong connecting. Please try again.');

  if (resolved.kind === 'timeout') {
    return { title: 'Taking a While', message: resolved.message };
  }
  if (resolved.kind === 'offline') {
    return { title: 'No Connection', message: resolved.message };
  }
  return { title: 'Connection Problem', message: resolved.message };
}

/**
 * Store retry callback for network errors
 */
let retryCallback: (() => void) | null = null;

/**
 * Track offline state to suppress duplicate alerts
 */
export let isAppOffline = false;

/**
 * Queue of callbacks to run when network is restored
 */
const reconnectHandlers: (() => void)[] = [];

/**
 * Register a handler to run when network is restored
 */
export function registerReconnectHandler(handler: () => void): () => void {
  reconnectHandlers.push(handler);
  return () => {
    const index = reconnectHandlers.indexOf(handler);
    if (index > -1) reconnectHandlers.splice(index, 1);
  };
}

/**
 * Trigger all registered reconnect handlers
 */
export function triggerReconnectHandlers(): void {
  reconnectHandlers.forEach((handler) => {
    try {
      handler();
    } catch (error) {
      console.warn('Reconnect handler failed:', error);
    }
  });
}

/**
 * Set offline state and suppress alerts when offline
 */
export function setAppOfflineState(offline: boolean): void {
  isAppOffline = offline;
  if (!offline) {
    triggerReconnectHandlers();
  }
}

/**
 * Check if an API response indicates a network error
 * Use this to check responses from API calls that use the interceptor
 * @returns true if the response indicates a network error
 */
export function isNetworkErrorResponse(response: any): boolean {
  return response && (response.isNetworkError === true || response.status === 0);
}

/**
 * Show API error alert - always show for critical errors
 */
function showApiErrorAlert(error: any, isNetworkError: boolean = false, onRetry?: () => void, showAlert: boolean = true): void {
  if (!showAlert || isAppOffline) {
    // Alert suppressed when offline - caller will handle showing error to user
    return;
  }

  const now = Date.now();

  // Store retry callback for network errors
  if (isNetworkError && onRetry) {
    retryCallback = onRetry;
  }

  // Rate limit alerts - only for non-critical errors (4xx)
  // Always show for network errors (backend offline)
  if (!isNetworkError && now - lastAlertTime < ALERT_COOLDOWN_MS) {
    return;
  }

  lastAlertTime = now;

  let errorInfo: { title: string; message: string; shouldRedirect?: boolean };

  if (isNetworkError || !error.response) {
    errorInfo = getNetworkErrorMessage(error);
  } else {
    errorInfo = getApiErrorMessage(error.response.status, error.response.data);

    // Clear tokens on 401 (unauthorized) errors before redirecting
    if (error.response.status === 401) {
      AsyncStorage.removeItem('authToken');
      AsyncStorage.removeItem('sessionId');
    } else if (error.response.status === 403 && isSuspendedError(error.response.data?.msg || error.response.data?.message || error.response.data?.error)) {
      // Clear tokens on suspension so a mid-session suspension fully logs the
      // user out instead of leaving them in a broken state.
      AsyncStorage.removeItem('authToken');
      AsyncStorage.removeItem('sessionId');
    }
  }

  // Build alert buttons
  const buttons: Array<{ text: string; onPress?: () => void; style?: 'default' | 'cancel' | 'destructive' }> = [];

  // Add retry button for network errors
  if (isNetworkError && onRetry) {
    buttons.push({ text: 'Retry', onPress: onRetry, style: 'default' });
  }

  // Add redirect or OK button
  if (errorInfo.shouldRedirect) {
    buttons.push({ text: 'OK', onPress: () => router.replace('/login'), style: 'cancel' });
  } else {
    buttons.push({ text: 'OK', style: 'cancel' });
  }

  // Show alert using CustomAlert
  CustomAlert.show({
    type: 'error',
    title: errorInfo.title,
    message: errorInfo.message,
    buttons,
    dismissable: !isNetworkError || !onRetry
  });
}

const api: AxiosInstance = axios.create({
  baseURL: API_URL,
  headers: {
    'Content-Type': 'application/json',
  },
  timeout: 10000, // 10 seconds timeout
});

// Retry configuration constants
const MAX_RETRIES = 3;
const RETRY_DELAY_MS = 1000;
const RATE_LIMIT_RETRY_DELAY_MS = 5000; // 5 seconds base delay for 429

// Retry logic for failed requests
api.interceptors.response.use(
  null,
  async (error) => {
    const config = error.config;
    
    // Check if it's a 429 (rate limit) error
    const isRateLimited = error.response?.status === 429;
    
    // Only retry on network errors, 5xx errors, or 429 rate limit
    const shouldRetry = 
      !error.response || 
      (error.response.status >= 500 && error.response.status <= 599) ||
      isRateLimited ||
      error.code === 'ECONNABORTED' ||
      error.message.includes('Network Error');
    
    if (shouldRetry && config && !config.__retryCount) {
      config.__retryCount = config.__retryCount || 0;
      
      if (config.__retryCount < MAX_RETRIES) {
        config.__retryCount += 1;
        
        console.warn(`🔄 Retrying request (attempt ${config.__retryCount})...`);
        
        // Add delay before retry - exponential backoff for 429
        const delay = isRateLimited 
          ? RATE_LIMIT_RETRY_DELAY_MS * Math.pow(2, config.__retryCount - 1) // Exponential backoff: 5s, 10s, 20s
          : config.__retryCount * RETRY_DELAY_MS;
        await new Promise(resolve => setTimeout(resolve, delay));
        
        return api(config);
      }
    }
    
    // Mark endpoint as failed for load balancing
    if (!error.response) {
      markEndpointFailed(config?.baseURL || API_URL);
    }
    
    return Promise.reject(error);
  }
);

// Create a separate instance for file uploads with longer timeout
const uploadAPI: AxiosInstance = axios.create({
  baseURL: API_URL,
  timeout: 30000, // 30 seconds for file uploads
});

// Retry logic for upload requests (including 429 handling)
uploadAPI.interceptors.response.use(
  null,
  async (error) => {
    const config = error.config;
    
    // Check if it's a 429 (rate limit) error
    const isRateLimited = error.response?.status === 429;
    
    // Only retry on network errors, 5xx errors, or 429 rate limit
    const shouldRetry = 
      !error.response || 
      (error.response.status >= 500 && error.response.status <= 599) ||
      isRateLimited ||
      error.code === 'ECONNABORTED' ||
      error.message.includes('Network Error');
    
    if (shouldRetry && config && !config.__retryCount) {
      config.__retryCount = config.__retryCount || 0;
      
      if (config.__retryCount < MAX_RETRIES) {
        config.__retryCount += 1;
        
        console.warn(`🔄 Retrying upload request (attempt ${config.__retryCount})...`);
        
        // Add delay before retry - exponential backoff for 429
        const delay = isRateLimited 
          ? RATE_LIMIT_RETRY_DELAY_MS * Math.pow(2, config.__retryCount - 1)
          : config.__retryCount * RETRY_DELAY_MS;
        await new Promise(resolve => setTimeout(resolve, delay));
        
        return uploadAPI(config);
      }
    }
    
    return Promise.reject(error);
  }
);

// Add token to requests
api.interceptors.request.use(
  async (config: any) => {
    const token = await AsyncStorage.getItem('authToken');
    if (token) {
      config.headers['x-auth-token'] = token;
    }
    // For JSON requests, keep Content-Type as application/json.
    // FormData should be handled by uploadAPI.
    return config;
  },
  (error: any) => {
    return Promise.reject(error);
  }
);

// Add response interceptor to handle errors with user-friendly alerts
api.interceptors.response.use(
  (response) => response,
  (error) => {
    try {
      const isNetworkError = !error.response;
      
      if (isNetworkError) {
        console.warn('⚠️ Network Error: Could not reach backend.');
        console.warn(`   Attempted URL: ${error.config?.baseURL}${error.config?.url}`);
        console.warn('   Check your API_URL and ensure the server is running.');
      } else {
        console.log('⚠️ API Error:', error.response.status, error.response.data);
      }
      
      const showAlert = !(error.config as any)?._skipGlobalErrorAlert;
      showApiErrorAlert(error, isNetworkError, undefined, showAlert);
    } catch (err) {
      // Never let the error handler itself crash the app
      console.error('Error handler threw:', err);
    }
    
    return Promise.reject(error);
  }
);

// Add token to file upload requests
uploadAPI.interceptors.request.use(
  async (config: any) => {
    const token = await AsyncStorage.getItem('authToken');
    if (token) {
      config.headers['x-auth-token'] = token;
    }
    // Don't force Content-Type for FormData - let axios handle it
    if (config.data instanceof FormData) {
      delete config.headers['Content-Type'];
    }
    return config;
  },
  (error: any) => {
    return Promise.reject(error);
  }
);

// API Endpoints
export const authAPI = {
  register: (data: { username: string; email: string; password: string; birthYear: number }) =>
    api.post('/auth/register', data),
  login: (data: { email: string; password: string }) =>
    api.post('/auth/login', data),
  supabaseLogin: (accessToken: string, deviceName?: string, clientLocation?: string) =>
    api.post('/auth/supabase-login', { accessToken, deviceName, clientLocation }),
  // Firebase Auth: exchange a Firebase ID token for the backend MongoDB JWT
  firebaseLogin: (idToken: string, deviceName?: string, clientLocation?: string) =>
    api.post('/auth/firebase-login', { idToken, deviceName, clientLocation }),
  firebaseCompleteProfile: (data: { firebaseUid: string; email: string; username: string; birthYear: number; gender: string; location?: string }) =>
    api.post('/auth/firebase-complete-profile', data),
  getCurrentUser: () => api.get('/auth/me'),
  checkUsername: (username: string) => api.get(`/auth/check-username/${username}`),
  checkEmail: (email: string) => api.get(`/auth/check-email/${email}`),
  checkGoogleUser: (email: string) => api.get(`/auth/google-user/${email}`),
  checkConnection: () => axios.get(`${BASE_URL}/health`),
  // Password reset
  forgotPassword: (email: string) => api.post('/auth/forgot-password', { email }),
  resetPassword: (token: string, newPassword: string) => 
    api.post('/auth/reset-password', { token, newPassword }),
  setPassword: (email: string, newPassword: string) =>
    api.post('/auth/set-password', { email, newPassword }),
  // Complete profile (for Supabase users)
  completeProfile: (data: { supabaseUserId: string; email: string; username: string; birthYear: number; gender: string; location: string }) =>
    api.post('/auth/complete-profile', data),
};

export const appAPI = {
  // Get the current published app version for a platform (no auth required)
  getCurrentVersion: (platform: 'ios' | 'android') =>
    api.get(`/app-version/current`, { params: { platform }, _skipGlobalErrorAlert: true } as any),
};

export const userAPI = {
  getProfile: (userId: string) => api.get(`/users/${userId}`),
  getProfileSummary: (userId: string, skipGlobalErrorAlert: boolean = false) =>
    api.get(`/users/${userId}/profile-summary`, { _skipGlobalErrorAlert: skipGlobalErrorAlert } as any),
  updateProfile: (userId: string, data: any) => api.put(`/users/${userId}`, data),
  deleteAccount: () => api.post('/users/delete-account'),
  restoreAccount: () => api.post('/users/restore-account'),
  uploadProfilePhoto: async (userId: string, formData: FormData) => {
    const response = await uploadAPI.post(`/users/${userId}/upload-profile-photo`, formData);
    return { data: response.data };
  },
  uploadProfilePhotoBase64: async (userId: string, data: { imageData: string; filename: string }) => {
    return safeFetchWithRetry(`${API_URL}/users/${userId}/upload-profile-photo-base64`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    });
  },
  uploadCoverPhoto: async (userId: string, formData: FormData) => {
    const response = await uploadAPI.post(`/users/${userId}/upload-cover-photo`, formData);
    return { data: response.data };
  },
  uploadCoverPhotoBase64: async (userId: string, data: { imageData: string; filename: string }) => {
    return safeFetchWithRetry(`${API_URL}/users/${userId}/upload-cover-photo-base64`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    });
  },
  searchUsers: (query: string, page?: number, limit?: number) => api.get('/users/search/query', { params: { q: query, page, limit } }),
  getNearbyUsers: (filters?: any) => api.get('/users/nearby/all', { params: filters }),
  getRecommendedUsers: (filters?: any) => api.get('/users/nearby/recommended', { params: filters }),
  sendFriendRequest: (userId: string, targetUserId: string) =>
    api.post(`/users/${userId}/friend-request/${targetUserId}`),
  acceptFriendRequest: (userId: string, senderId: string) =>
    api.post(`/users/${userId}/accept-request/${senderId}`),
  ignoreFriendRequest: (userId: string, senderId: string) =>
    api.post(`/users/${userId}/ignore-request/${senderId}`),
  cancelFriendRequest: (userId: string, targetUserId: string) =>
    api.post(`/users/${userId}/cancel-request/${targetUserId}`),
  addFriend: (userId: string, friendId: string) =>
    api.post(`/users/${userId}/friends/${friendId}`),
  unfriend: (userId: string, friendId: string) =>
    api.delete(`/users/${userId}/friends/${friendId}`),
  getAlbum: (userId: string, page?: number, limit?: number, skipGlobalErrorAlert: boolean = false) =>
    api.get(`/posts/album/user/${userId}`, {
      params: { page, limit },
      _skipGlobalErrorAlert: skipGlobalErrorAlert,
    } as any),
  uploadAlbumPhoto: async (userId: string, data: { imageData: string; filename: string }) => {
    return safeFetchWithRetry(`${API_URL}/posts/album`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    });
  },
  deleteAlbumPhoto: (userId: string, photoId: string) =>
    api.delete(`/posts/album/${photoId}`),
  addMatch: (userId: string, matchId: string) =>
    api.post(`/users/${userId}/matches/${matchId}`),
  blockUser: (userId: string, targetUserId: string) =>
    api.post(`/users/${userId}/block/${targetUserId}`),
  unblockUser: (userId: string, targetUserId: string) =>
    api.post(`/users/${userId}/unblock/${targetUserId}`),
  getMutedUsers: () => api.get('/users/muted'),
  muteUser: (userId: string) => api.post(`/users/mute/${userId}`),
  unmuteUser: (userId: string) => api.post(`/users/unmute/${userId}`),
  getLoginActivity: () => api.get('/users/login-activity'),
  clearLoginActivity: () => api.delete('/users/login-activity'),
  getFriendsList: (page?: number, limit?: number) => api.get('/users/friends/list', { params: { page, limit } }),
  getIncomingFriendRequests: () => api.get('/users/friend-requests/incoming'),
  getSentFriendRequests: () => api.get('/users/friend-requests/sent'),
  reportUser: (userId: string, targetUserId: string, reason?: string) =>
    api.post(`/users/${userId}/report/${targetUserId}`, reason ? { reason } : {}),
};

export const notificationAPI = {
  getNotifications: (page?: number, limit?: number) => api.get('/notifications', { params: { page, limit } }),
  markAsRead: (notificationId: string) => api.put(`/notifications/${notificationId}/read`),
  markAllAsRead: () => api.put('/notifications/read-all'),
  clearAll: () => api.delete('/notifications'),
  getUnreadCount: () => api.get('/notifications/unread-count'),
  deleteNotification: (notificationId: string) => api.delete(`/notifications/${notificationId}`),
  // Push token registration
  registerPushToken: (token: string, device: string, platform: string) => 
    api.post('/notifications/register-token', { token, device, platform }),
  unregisterPushToken: (token: string) => 
    api.post('/notifications/unregister-token', { token }),
  getPushTokens: () => api.get('/notifications/device-tokens'),
};

export const chatAPI = {
  getUserChats: (userId: string, page?: number, limit?: number) => api.get(`/chats/user/${userId}`, { params: { page, limit } }),
  getUnreadCount: () => api.get('/chats/unread-count'),
  getChat: (chatId: string, page?: number, limit?: number) => api.get(`/chats/${chatId}`, { params: { page, limit } }),
  createChat: (data: any) => api.post('/chats', data),
  sendMessage: (chatId: string, data: { content?: string; isAnonymous?: boolean; replyTo?: string; attachment?: any; pollOptions?: { text: string }[] }) =>
    api.post(`/chats/${chatId}/messages`, data),
  deleteMessage: (chatId: string, messageId: string, type: 'me' | 'everyone' = 'me') =>
    api.delete(`/chats/${chatId}/messages/${messageId}`, { params: { type } }),
  markAsRead: (chatId: string) => api.put(`/chats/${chatId}/read`),
  delete: (chatId: string) => api.delete(`/chats/${chatId}`),
  restore: (chatId: string) => api.post(`/chats/${chatId}/restore`),
  leave: (chatId: string) => api.post(`/chats/${chatId}/leave`),
  addMember: (chatId: string, userId: string) => api.post(`/chats/${chatId}/members`, { userId }),
  removeMember: (chatId: string, userId: string) => api.delete(`/chats/${chatId}/members/${userId}`),
  cancelPendingInvitation: (chatId: string, userId: string) => api.delete(`/chats/${chatId}/pending/${userId}`),
  clearChat: (chatId: string) => api.post(`/chats/${chatId}/clear`),
  acceptInvitation: (chatId: string) => api.post(`/chats/${chatId}/accept`),
  rejectInvitation: (chatId: string) => api.post(`/chats/${chatId}/reject`),
  updateGroupName: (chatId: string, name: string) => api.put(`/chats/${chatId}/name`, { name }),
  updateGroupPhoto: (chatId: string, groupPhoto: string) => api.put(`/chats/${chatId}/photo`, { groupPhoto }),
  uploadAttachment: async (formData: FormData, options?: any) => {
    const response = await uploadAPI.post('/chats/upload-attachment', formData, options);
    return { data: response.data };
  },
  uploadAttachmentBase64: async (imageData: string, filename: string) => {
    return safeFetchWithRetry(`${API_URL}/chats/upload-attachment-base64`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ imageData, filename }),
    });
  },
  getTurnCredentials: () => api.get('/chats/turn-credentials'),
  votePoll: (chatId: string, messageId: string, optionIndex: number) => api.post(`/chats/${chatId}/messages/${messageId}/vote`, { optionIndex }),
};

export const postAPI = {
  getPosts: (isAnonymous?: boolean, page?: number, limit?: number) => api.get('/posts', { params: { isAnonymous, page, limit } }),
  getUserPosts: (userId: string, page?: number, limit?: number, compact?: boolean, skipGlobalErrorAlert: boolean = false) =>
    api.get(`/posts/user/${userId}`, {
      params: { page, limit, compact },
      _skipGlobalErrorAlert: skipGlobalErrorAlert,
    } as any),
  getPost: (postId: string) => api.get(`/posts/${postId}`),
  createPost: (data: { content?: string; images?: string[]; video?: string; videoWidth?: number; videoHeight?: number; isPublic?: boolean; isAnonymous?: boolean; commentsDisabled?: boolean; tags?: string[]; category?: string; pollOptions?: { text: string; votes: string[] }[] }) =>
    api.post('/posts', data),
  updatePost: (postId: string, data: { content?: string; images?: string[]; video?: string; videoWidth?: number; videoHeight?: number }) =>
    api.put(`/posts/${postId}`, data),
  deletePost: (postId: string) =>
    api.delete(`/posts/${postId}`),
  reportPost: (postId: string, reason?: string) =>
    api.post(`/posts/${postId}/report`, reason ? { reason } : {}),
  likePost: (postId: string) =>
    api.post(`/posts/${postId}/like`, {}),
  unlikePost: (postId: string) =>
    api.post(`/posts/${postId}/like`, {}),
  addComment: (postId: string, data: { content?: string; parent?: string; isAnonymous?: boolean; tags?: string[] }) =>
    api.post(`/posts/${postId}/comment`, data),
  likeComment: (postId: string, commentId: string) =>
    api.post(`/posts/${postId}/comment/${commentId}/like`, {}),
  deleteComment: (postId: string, commentId: string) =>
    api.delete(`/posts/${postId}/comment/${commentId}`),
  getTrendingPosts: (page?: number, limit?: number) => api.get('/posts/trending/hot', { params: { page, limit } }),
  getCandidateFeed: (page?: number, limit?: number, isAnonymous?: boolean) => api.get('/posts/feed/candidate', { params: { page, limit, isAnonymous } }),
  getSuggestedRandomPosts: (page?: number, limit?: number) => api.get('/posts/suggested/random', { params: { page, limit } }),
  favoritePost: (postId: string) => api.post(`/posts/${postId}/favorite`, {}),
  unfavoritePost: (postId: string) => api.delete(`/posts/${postId}/favorite`),
  getFavoritePosts: (page?: number, limit?: number) => api.get('/posts/favorites', { params: { page, limit } }),
  sharePost: (postId: string) => api.post(`/posts/${postId}/share`, {}),
  uploadPostImage: async (formData: FormData) => {
    const response = await uploadAPI.post('/posts/upload-image', formData);
    return { data: response.data };
  },
  uploadPostImageBase64: async (data: { imageData: string; filename: string }) => {
    return safeFetchWithRetry(`${API_URL}/posts/upload-image-base64`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    });
  },
  uploadPostVideo: async (formData: FormData) => {
    const response = await uploadAPI.post('/posts/upload-video', formData);
    return { data: response.data };
  },
  uploadPostVideoBase64: async (data: { videoData: string; filename: string }) => {
    return safeFetchWithRetry(`${API_URL}/posts/upload-video-base64`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    });
  },

  searchPosts: (query: string, page?: number, limit?: number) => api.get('/posts/search', { params: { q: query, page, limit } }),
  votePoll: (postId: string, optionIndex: number) => api.post(`/posts/${postId}/vote-poll`, { optionIndex }),
};

export const storyAPI = {
  getStories: (page?: number, limit?: number) => api.get('/stories', { params: { page, limit } }),
  getUserStories: (userId: string) => api.get(`/stories/user/${userId}`),
  getStory: (storyId: string) => api.get(`/stories/${storyId}`),
  createStory: (data: { content?: string; image?: string; video?: string; tags?: string[]; pollOptions?: { text: string }[] }) =>
    api.post('/stories', data),
  viewStory: (storyId: string) =>
    api.post(`/stories/${storyId}/view`, {}),
  deleteStory: (storyId: string) =>
    api.delete(`/stories/${storyId}`),
  reactStory: (storyId: string, data: { reactionType: string }) => api.post(`/stories/${storyId}/react`, data),
  muteUser: (userId: string) =>
    api.post(`/stories/mute/${userId}`, {}),
  unmuteUser: (userId: string) =>
    api.post(`/stories/unmute/${userId}`, {}),
  getMutedUsers: () => api.get('/stories/muted/list'),
  uploadStoryImageBase64: async (data: { imageData: string; filename: string }) => {
    return safeFetchWithRetry(`${API_URL}/stories/upload-image-base64`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    });
  },
  uploadStoryVideoBase64: async (data: { videoData: string; filename: string }) => {
    return safeFetchWithRetry(`${API_URL}/stories/upload-video-base64`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    });
  },
  votePoll: (storyId: string, optionIndex: number) => api.post(`/stories/${storyId}/vote-poll`, { optionIndex }),
};

export const communityAPI = {
  getAll: (page?: number, limit?: number) => api.get('/communities', { params: { page, limit } }),
  getJoinedFeed: (page?: number, limit?: number) =>
    api.get('/communities/feed/joined', { params: { page, limit } }),
  search: (query: string, page?: number, limit?: number) => api.get('/communities/search', { params: { q: query, page, limit } }),
  getCommunity: (communityId: string) => api.get(`/communities/${communityId}`),
  create: (data: { name: string; description: string; image?: string; requiresApproval?: boolean; isAnonymous?: boolean }) =>
    api.post('/communities', data),
  join: (communityId: string) => api.post(`/communities/${communityId}/join`),
  leave: (communityId: string) => api.post(`/communities/${communityId}/leave`),
  approveMember: (communityId: string, userId: string) =>
    api.post(`/communities/${communityId}/approve/${userId}`),
  rejectMember: (communityId: string, userId: string) =>
    api.post(`/communities/${communityId}/reject/${userId}`),
  delete: (communityId: string) => api.delete(`/communities/${communityId}`),
  generateInvite: (communityId: string, data?: { maxUses?: number; expiresIn?: number }) =>
    api.post(`/communities/${communityId}/invite`, data || {}),
  getInviteInfo: (inviteToken: string) => api.get(`/communities/invite/${inviteToken}`),
  joinViaInvite: (inviteToken: string) => api.post(`/communities/join/${inviteToken}`),
  uploadImageBase64: async (data: { imageData: string; filename: string }) => {
    return safeFetchWithRetry(`${API_URL}/communities/upload-image-base64`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    });
  },
  uploadVideoBase64: async (data: { videoData: string; filename: string }) => {
    return safeFetchWithRetry(`${API_URL}/communities/upload-video-base64`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    });
  },
  getFeed: (communityId: string, page?: number, limit?: number) =>
    api.get(`/communities/${communityId}/feed`, { params: { page, limit } }),
  createFeed: (communityId: string, data: { content?: string; images?: string[]; video?: string; videoWidth?: number; videoHeight?: number; pollOptions?: { text: string; votes: string[] }[] }) =>
    api.post(`/communities/${communityId}/feed`, data),
  deleteFeed: (communityId: string, feedId: string) =>
    api.delete(`/communities/${communityId}/feed/${feedId}`),
  likeFeed: (communityId: string, feedId: string) =>
    api.post(`/communities/${communityId}/feed/${feedId}/like`, {}),
  commentFeed: (communityId: string, feedId: string, data: { content?: string; parent?: string; isAnonymous?: boolean; tags?: string[] }) =>
    api.post(`/communities/${communityId}/feed/${feedId}/comment`, data),
  deleteCommentFeed: (communityId: string, feedId: string, commentId: string) =>
    api.delete(`/communities/${communityId}/feed/${feedId}/comment/${commentId}`),
  favoriteFeed: (communityId: string, feedId: string) =>
    api.post(`/communities/${communityId}/feed/${feedId}/favorite`, {}),
  unfavoriteFeed: (communityId: string, feedId: string) =>
    api.delete(`/communities/${communityId}/feed/${feedId}/favorite`),
  updateFeed: (communityId: string, feedId: string, data: { content?: string; images?: string[]; video?: string; videoWidth?: number; videoHeight?: number; pollOptions?: { text: string; votes: string[] }[] }) =>
    api.put(`/communities/${communityId}/feed/${feedId}`, data),
  voteFeedPoll: (communityId: string, feedId: string, optionIndex: number) =>
    api.post(`/communities/${communityId}/feed/${feedId}/vote-poll`, { optionIndex }),
  reportFeed: (communityId: string, feedId: string, reason?: string) =>
    api.post(`/communities/${communityId}/feed/${feedId}/report`, { reason }),
  getEvents: (communityId: string) => api.get(`/communities/${communityId}/events`),
  createEvent: (communityId: string, data: { title: string; description: string; date: string; type: string }) =>
    api.post(`/communities/${communityId}/events`, data),
};

export interface StorageImageTransform {
  width: number;
  quality?: number;
  height?: number;
  resize?: 'cover' | 'contain' | 'fill';
}

// Helper function to resolve a stored image URL and optionally request a transformed variant.
export const getImageUrl = (imagePath?: string, transform?: StorageImageTransform): string | undefined => {
  if (!imagePath) return undefined;
  
  if (imagePath.startsWith('http')) {
    if (transform) {
      try {
        const url = new URL(imagePath);
        const publicObjectPath = '/storage/v1/object/public/';
        if (url.pathname.includes(publicObjectPath)) {
          url.pathname = url.pathname.replace(publicObjectPath, '/storage/v1/render/image/public/');
          url.searchParams.set('width', String(Math.round(transform.width)));
          if (transform.height) url.searchParams.set('height', String(Math.round(transform.height)));
          url.searchParams.set('quality', String(transform.quality ?? 75));
          if (transform.resize) url.searchParams.set('resize', transform.resize);
          return url.toString();
        }
      } catch {
        return imagePath;
      }
    }
    return imagePath;
  }
  if (imagePath.startsWith('/uploads/')) {
    return `${BASE_URL}${imagePath}`;
  }
  return imagePath;
};

export { BASE_URL };

// ============================================
// Retry Helper Functions
// ============================================

/**
 * Make an API call with automatic retry on network failure
 * @param apiCall - The API call function that returns a promise
 * @param options - Options for retry behavior
 * @returns The result of the API call
 */
export async function apiCallWithRetry<T>(
  apiCall: () => Promise<T>,
  options: {
    maxRetries?: number;
    retryDelay?: number;
    onRetry?: (attempt: number, maxRetries: number) => void;
    onSuccess?: () => void;
    onError?: (error: any, finalError: any) => void;
  } = {}
): Promise<T> {
  const {
    maxRetries = 3,
    retryDelay = 2000,
    onRetry,
    onSuccess,
    onError
  } = options;

  let lastError: any;

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      const result = await apiCall();
      if (onSuccess) onSuccess();
      return result;
    } catch (error: any) {
      lastError = error;
      const isNetworkError = !error.response;
      
      // Only retry on network errors
      if (isNetworkError && attempt < maxRetries) {
        if (onRetry) onRetry(attempt, maxRetries);
        // Wait before retrying
        await new Promise(resolve => setTimeout(resolve, retryDelay));
      } else {
        // Non-network error or max retries reached
        break;
      }
    }
  }

  if (onError) onError(lastError, lastError);
  throw lastError;
}

/**
 * Show a network error alert with retry option
 * This can be used in components to show user-friendly errors
 */
export function showNetworkErrorWithRetry(
  message: string = 'Unable to connect. Please check your internet connection and try again.',
  onRetry: () => void
): void {
  const now = Date.now();

  // Rate limit alerts
  if (now - lastAlertTime < ALERT_COOLDOWN_MS) {
    return;
  }

  lastAlertTime = now;

  CustomAlert.show({
    type: 'error',
    title: 'Connection Error',
    message,
    buttons: [
      { text: 'Retry', onPress: onRetry, style: 'default' },
      { text: 'OK', style: 'cancel' }
    ],
    dismissable: true
  });
}

export default api;
