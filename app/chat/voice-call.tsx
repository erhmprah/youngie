import React, { useState, useEffect, useRef } from 'react';
import { View, Text, TouchableOpacity, StyleSheet, Alert, NativeModules, Platform, PermissionsAndroid } from 'react-native';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';
import { MediaStream, MediaStreamTrack, RTCPeerConnection, RTCIceCandidate, RTCSessionDescription, mediaDevices } from 'react-native-webrtc';
import { setAudioModeAsync, requestRecordingPermissionsAsync } from 'expo-audio';
import { joinChat, sendVoiceCallOffer, sendVoiceCallAnswer, sendVoiceCallIceCandidate, sendVoiceCallEnd, sendCallLog, onVoiceCallAnswer, onVoiceCallIceCandidate, onVoiceCallEnd, offVoiceCallAnswer, offVoiceCallIceCandidate, offVoiceCallEnd } from '@/utils/socket';
import InCallManager from 'react-native-incall-manager';
import { useAuth } from '@/contexts/AuthContext';
import { IconSymbol } from '@/components/ui/icon-symbol';
import { ThemedView } from '@/components/themed-view';
import { ThemedText } from '@/components/themed-text';
import { useThemeColor } from '@/hooks/use-theme-color';
import { chatAPI } from '@/utils/api';
import { spacing, typography } from '@/constants/design-tokens';
import CallService from '@/utils/call-service';
import { OptimizedStorageImage } from '@/components/optimized-storage-image';

async function waitForIceGathering(peerConnection: RTCPeerConnection): Promise<boolean> {
  if (peerConnection.iceGatheringState === 'complete') return true;

  return new Promise<boolean>((resolve) => {
    let timeout: ReturnType<typeof setTimeout>;
    const cleanup = () => {
      clearTimeout(timeout);
      peerConnection.onicegatheringstatechange = null;
    };
    const onStateChange = () => {
      if (peerConnection.iceGatheringState !== 'complete') return;
      cleanup();
      resolve(true);
    };

    peerConnection.onicegatheringstatechange = onStateChange;
    timeout = setTimeout(() => {
      peerConnection.onicegatheringstatechange = null;
      resolve(false);
    }, 15000);

    onStateChange();
  });
}

export default function VoiceCallScreen() {
  const { chatId, name, image, offer: offerString, callId: callIdParam } = useLocalSearchParams();
  const { user } = useAuth();
  const router = useRouter();
  const [localStream, setLocalStream] = useState<any>(null);
  const [remoteStream, setRemoteStream] = useState<any>(null);
  const pcRef = useRef<RTCPeerConnection | null>(null);
  const localStreamRef = useRef<any>(null);
  const [callStatus, setCallStatus] = useState('Initializing...');
  const [callDuration, setCallDuration] = useState(0);
  const [isMuted, setIsMuted] = useState(false);
  const [isSpeaker, setIsSpeaker] = useState(false);
  const answerProcessedRef = useRef(false);
  const callTimeoutRef = useRef<number | null>(null);
  const inCallManagerStarted = useRef(false);
  const callConnectedRef = useRef(false);
  const callDurationRef = useRef(0);
  const callLogSentRef = useRef(false);
  const pendingIceCandidatesRef = useRef<any[]>([]);
  const hasHungUpRef = useRef(false);
  const callIdRef = useRef<string>(
    (callIdParam as string) || `call-${Date.now()}-${Math.random().toString(36).slice(2)}`
  );

  const primaryColor = useThemeColor('primary');
  const backgroundColor = useThemeColor('background');
  const textColor = useThemeColor('text');
  const errorColor = useThemeColor('error');

  useEffect(() => {
    let durationInterval: ReturnType<typeof setInterval> | null = null;
    if (callStatus === 'In call') {
      durationInterval = setInterval(() => {
        setCallDuration(prevDuration => {
          const next = prevDuration + 1;
          callDurationRef.current = next;
          return next;
        });
      }, 1000);
    }
    return () => {
      if (durationInterval) {
        clearInterval(durationInterval);
      }
    };
  }, [callStatus]);

  useEffect(() => {
    localStreamRef.current = localStream;
  }, [localStream]);

  const requestAudioPermission = async (): Promise<boolean> => {
    if (Platform.OS === 'android') {
      try {
        const granted = await PermissionsAndroid.request(
          PermissionsAndroid.PERMISSIONS.RECORD_AUDIO,
          {
            title: 'Microphone Permission',
            message: 'This app needs access to your microphone for voice calls.',
            buttonPositive: 'OK',
            buttonNegative: 'Cancel',
          }
        );
        return granted === PermissionsAndroid.RESULTS.GRANTED;
      } catch (error) {
        console.error('Failed to request audio permission:', error);
        return false;
      }
    }
    if (Platform.OS === 'ios') {
      try {
        const { status } = await requestRecordingPermissionsAsync();
        return status === 'granted';
      } catch (error) {
        console.error('Failed to request iOS microphone permission:', error);
        return false;
      }
    }
    return true;
  };

  useEffect(() => {
    const handleCallStart = async () => {
          let setupStage = 'loading call configuration';
          try {
            // Fetch TURN credentials dynamically
            let iceServers = [
                { urls: 'stun:stun.l.google.com:19302' },
                { urls: 'stun:stun1.l.google.com:19302' },
            ];

            try {
                const response = await chatAPI.getTurnCredentials();
                if (response.data) iceServers = response.data;
            } catch (error) {
                console.warn('Failed to fetch TURN credentials, using defaults:', error);
            }

            if (!RTCPeerConnection || !mediaDevices) {
                Alert.alert("Feature Unavailable", "Voice calls require a Development Build and cannot run in Expo Go.");
                return;
            }

            const hasPermission = await requestAudioPermission();
            if (!hasPermission) {
              Alert.alert('Permission Denied', 'Microphone permission is required for voice calls.');
              hangUp('failed');
              return;
            }

            setupStage = 'configuring call audio';
            await setAudioModeAsync({
              allowsRecording: true,
              playsInSilentMode: true,
              interruptionMode: 'mixWithOthers',
              shouldPlayInBackground: true,
            });

            if (NativeModules.InCallManager && typeof InCallManager?.start === 'function') {
                InCallManager.start({ media: 'audio' });
                InCallManager.setKeepScreenOn(true);
                InCallManager.setForceSpeakerphoneOn(false);
                inCallManagerStarted.current = true;
            }

            const pc = new RTCPeerConnection({ iceServers });
            pcRef.current = pc;

            pc.onicecandidate = (event: { candidate: RTCIceCandidate | null }) => {
                if (event.candidate) {
                    sendVoiceCallIceCandidate(chatId as string, event.candidate.toJSON(), callIdRef.current);
                }
            };

            pc.oniceconnectionstatechange = () => {
                const state = pc.iceConnectionState;
                console.log('[VoiceCall] ICE connection state:', state);
                if (state === 'connected' || state === 'completed') {
                    callConnectedRef.current = true;
                    setCallStatus('In call');
                } else if (state === 'failed') {
                    setCallStatus('Connection failed');
                    hangUp('failed');
                }
            };
            setupStage = 'accessing microphone';
            const stream = await mediaDevices.getUserMedia({ audio: true, video: false });
            localStreamRef.current = stream;
            setLocalStream(stream);
            stream.getAudioTracks().forEach(track => {
                if (!track.enabled) track.enabled = true;
                pc.addTrack(track, stream);
            });

            pc.ontrack = (event: { streams: MediaStream[]; track: MediaStreamTrack | null }) => {
                const remote = event.streams?.[0] || new MediaStream(event.track ? [event.track] : []);
                remote.getAudioTracks().forEach((track: MediaStreamTrack) => {
                    if (!track.enabled) track.enabled = true;
                });
                setRemoteStream(remote);
                console.log('[VoiceCall] Remote audio track received:', remote.getAudioTracks().length);
            };

            joinChat(chatId as string);

            if (offerString) { // Receiver of the call
                setCallStatus('Connecting...');
                setupStage = 'applying incoming call offer';
                const offer = JSON.parse(offerString as string);
                await pc.setRemoteDescription(new RTCSessionDescription(offer));
                while (pendingIceCandidatesRef.current.length > 0) {
                  const candidate = pendingIceCandidatesRef.current.shift();
                  try {
                    await pc.addIceCandidate(new RTCIceCandidate(candidate));
                  } catch (error) {
                    console.error('Failed to add buffered voice call ICE candidate:', error);
                  }
                }
                
                setupStage = 'creating call answer';
                const answer = await pc.createAnswer();
                await pc.setLocalDescription(answer);
                setupStage = 'gathering connection candidates for answer';
                const gatheringCompleted = await waitForIceGathering(pc);
                const gatheredAnswer = pc.localDescription?.toJSON();
                if (!gatheredAnswer) throw new Error('Could not create the call answer.');
                if (!gatheringCompleted) {
                  console.warn('[VoiceCall] ICE gathering timed out; sending the answer with currently available candidates.');
                }
                setupStage = 'sending call answer';
                sendVoiceCallAnswer(chatId as string, gatheredAnswer, callIdRef.current);
                setCallStatus('Connecting...');

            } else { // Caller
                setCallStatus('Preparing call...');
                setupStage = 'creating call offer';
                const offer = await pc.createOffer();
                await pc.setLocalDescription(offer);
                setupStage = 'gathering connection candidates for offer';
                const gatheringCompleted = await waitForIceGathering(pc);
                const gatheredOffer = pc.localDescription?.toJSON();
                if (!gatheredOffer) throw new Error('Could not create the call offer.');
                if (!gatheringCompleted) {
                  console.warn('[VoiceCall] ICE gathering timed out; sending the offer with currently available candidates.');
                }

                setupStage = 'sending call offer';
                sendVoiceCallOffer(chatId as string, gatheredOffer, {
                    _id: user?._id,
                    username: user?.username,
                    profilePhoto: user?.profilePhoto
                }, callIdRef.current);
                setCallStatus('Ringing...');
                CallService.startOutgoingRingback();

                // End unanswered calls and their ringback after one minute.
                callTimeoutRef.current = setTimeout(() => {
                    if (!callConnectedRef.current) {
                        hangUp('missed');
                    }
                }, 60000) as unknown as number;
            }
        } catch (error) {
            const details = error instanceof Error ? error.message : String(error);
            console.error(`Failed to start call while ${setupStage}:`, error);
            Alert.alert('Call setup failed', `Could not proceed while ${setupStage}.\n\n${details}`);
            hangUp('failed');
        }
    };
    
    handleCallStart();

    const onEnd = (data?: { callId?: string }) => {
      if (data?.callId && data.callId !== callIdRef.current) return;
      hangUp('ended');
    };

    onVoiceCallEnd(onEnd);

    if (!offerString) { // Only caller listens for answers
        const onAnswer = async ({ answer, callId }: { answer: any; callId?: string }) => {
            if (callId && callId !== callIdRef.current) return;
            if (pcRef.current && pcRef.current.signalingState === 'have-local-offer' && !answerProcessedRef.current) {
                answerProcessedRef.current = true;
                if (callTimeoutRef.current) {
                    clearTimeout(callTimeoutRef.current);
                    callTimeoutRef.current = null;
                }
                CallService.stopRinging();
                try {
                 await pcRef.current.setRemoteDescription(new RTCSessionDescription(answer));
                 while (pendingIceCandidatesRef.current.length > 0) {
                   const candidate = pendingIceCandidatesRef.current.shift();
                   try {
                     await pcRef.current.addIceCandidate(new RTCIceCandidate(candidate));
                   } catch (error) {
                     console.error('Failed to add buffered voice call ICE candidate:', error);
                   }
                 }
                 setCallStatus('Connecting...');
                 if (pcRef.current.iceConnectionState === 'connected' || pcRef.current.iceConnectionState === 'completed') {
                   callConnectedRef.current = true;
                   setCallStatus('In call');
                 }
                } catch (error) {
                 console.error('Failed to connect voice call:', error);
                 hangUp('failed');
                }
            }
        };
        onVoiceCallAnswer(onAnswer);
    }

    const onIceCandidate = async ({ candidate, callId }: { candidate: any; callId?: string }) => {
      if (callId && callId !== callIdRef.current) return;
      const pc = pcRef.current;
      if (!pc || !candidate) return;

      if (!pc.remoteDescription) {
        pendingIceCandidatesRef.current.push(candidate);
        return;
      }

      try {
        await pc.addIceCandidate(new RTCIceCandidate(candidate));
      } catch (error) {
        console.error('Failed to add voice call ICE candidate:', error);
      }
    };
    onVoiceCallIceCandidate(onIceCandidate);

    return () => {
      CallService.stopRinging();
      offVoiceCallAnswer();
      offVoiceCallIceCandidate();
      offVoiceCallEnd(onEnd);

      try {
        if (InCallManager && inCallManagerStarted.current) {
          InCallManager.stop();
          inCallManagerStarted.current = false;
        }
      } catch (error) {
          console.error("InCallManager error on stop:", error);
      }

      if (pcRef.current) {
        pcRef.current.close();
        pcRef.current = null;
      }
      if (localStreamRef.current) {
        localStreamRef.current.getTracks().forEach((track: any) => track.stop());
        localStreamRef.current = null;
      }
    };
  }, []);

  function hangUp(status = 'ended') {
    CallService.stopRinging();
    if (hasHungUpRef.current) return;
    hasHungUpRef.current = true;
    setCallStatus(`Call ${status}`);

    if (callTimeoutRef.current) {
        clearTimeout(callTimeoutRef.current);
        callTimeoutRef.current = null;
    }

    // Log the call in the chat thread (only the caller is the source of truth,
    // and only once). Skip on a real connection failure.
    if (!offerString && !callLogSentRef.current && status !== 'failed') {
      callLogSentRef.current = true;
      let callStatusValue: 'missed' | 'declined' | 'completed' | 'cancelled';
      if (callConnectedRef.current) {
        callStatusValue = 'completed';
      } else if (status === 'missed') {
        callStatusValue = 'missed';
      } else if (status === 'cancelled') {
        callStatusValue = 'cancelled';
      } else {
        callStatusValue = 'declined';
      }
      sendCallLog(chatId as string, {
        callerId: user?._id || '',
        callType: 'voice',
        callStatus: callStatusValue,
        callDuration: callDurationRef.current,
      });
    }

    if (localStreamRef.current) {
        localStreamRef.current.getAudioTracks().forEach((track: any) => track.stop());
    }

    if (pcRef.current) {
        pcRef.current.close();
        pcRef.current = null;
    }

    if (localStreamRef.current) {
        localStreamRef.current.getTracks().forEach((track: any) => track.stop());
        localStreamRef.current = null;
    }
    setLocalStream(null);
    setRemoteStream(null);

    if (status !== 'ended') { // Avoid sending end event if call was ended by other party
        sendVoiceCallEnd(chatId as string, callIdRef.current);
    }

    CallService.onEndCall({ callUUID: (CallService as any).currentCallId });

    if(router.canGoBack()) {
        router.back();
    }
  }

  const toggleMute = () => {
    if (localStream) {
      localStream.getAudioTracks().forEach((track: any) => {
        track.enabled = !track.enabled;
        setIsMuted(!track.enabled);
      });
    }
  };

  const toggleSpeaker = () => {
    const newSpeakerState = !isSpeaker;
    setIsSpeaker(newSpeakerState);
    try {
      if (NativeModules.InCallManager && InCallManager && typeof InCallManager.setSpeakerphoneOn === 'function') {
        InCallManager.setSpeakerphoneOn(newSpeakerState);
        InCallManager.setForceSpeakerphoneOn(newSpeakerState);
      }
    } catch (error) {
        console.error("InCallManager error on speaker toggle:", error);
    }
  };

  const formatDuration = (seconds: number) => {
    const minutes = Math.floor(seconds / 60);
    const remainingSeconds = seconds % 60;
    return `${minutes.toString().padStart(2, '0')}:${remainingSeconds.toString().padStart(2, '0')}`;
  };

  return (
    <SafeAreaView style={[styles.container, { backgroundColor: primaryColor }]}>
      <ThemedView style={styles.callInfoContainer}>
        {image && (
          <OptimizedStorageImage
            imagePath={image as string}
            transform={{ width: 256, height: 256, quality: 70, resize: 'cover' }}
            style={styles.avatar}
            cachePolicy="memory-disk"
            contentFit="cover"
          />
        )}
        <ThemedText type="title" style={styles.name}>{name}</ThemedText>
        <ThemedText style={styles.status}>
          {callStatus === 'In call' ? formatDuration(callDuration) : callStatus}
        </ThemedText>
      </ThemedView>

      <View style={styles.controlsContainer}>
        <TouchableOpacity onPress={toggleMute} style={[styles.controlButton, { backgroundColor: isMuted ? errorColor : '#ffffff44' }]}>
          <IconSymbol name={isMuted ? "mic.slash.fill" : "mic.fill"} size={32} color={textColor} />
        </TouchableOpacity>
        <TouchableOpacity onPress={() => hangUp('cancelled')} style={[styles.controlButton, { backgroundColor: errorColor }]}>
          <IconSymbol name="phone.down.fill" size={32} color="white" />
        </TouchableOpacity>
        <TouchableOpacity onPress={toggleSpeaker} style={[styles.controlButton, { backgroundColor: '#ffffff44' }]}>
          <IconSymbol name={isSpeaker ? "speaker.wave.2.fill" : "speaker.fill"} size={32} color={textColor} />
        </TouchableOpacity>
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    justifyContent: 'space-between',
    alignItems: 'center',
    padding: spacing.xl,
  },
  callInfoContainer: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    backgroundColor: 'transparent',
  },
  avatar: {
    width: 120,
    height: 120,
    borderRadius: 60,
    marginBottom: spacing.lg,
  },
  name: {
    fontSize: typography.sizes.heading2,
    fontFamily: typography.families.bold,
    color: 'white',
    marginBottom: spacing.md,
  },
  status: {
    fontSize: typography.sizes.body1,
    color: 'white',
    opacity: 0.8,
  },
  controlsContainer: {
    flexDirection: 'row',
    justifyContent: 'space-around',
    width: '100%',
    paddingBottom: spacing.lg,
  },
  controlButton: {
    width: 70,
    height: 70,
    borderRadius: 35,
    justifyContent: 'center',
    alignItems: 'center',
  },
});