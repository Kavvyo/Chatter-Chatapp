import { create } from "zustand";
import {
  Room,
  RoomEvent,
  Track,
  VideoPresets,
  createLocalTracks,
} from "livekit-client";
import toast from "react-hot-toast";
import { useAuthStore } from "./useAuthStore";
import { usePrivacyStore } from "./usePrivacyStore";
import { axiosInstanace } from "../lib/axios";
import {
  playIncomingRingtone,
  playOutgoingRingback,
  playEndCallTone,
  stopCallSounds,
} from "../lib/callSounds";

// Tuned for ultra-low-latency 1-on-1 calling (single adaptive 360p stream + 32kbps Opus speech + RED)
function createOptimizedRoom() {
  return new Room({
    adaptiveStream: true, // Dynamically match receiver viewport & bandwidth
    dynacast: true,
    audioCaptureDefaults: {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
      channelCount: 1,
      sampleRate: 48000,
    },
    videoCaptureDefaults: {
      resolution: VideoPresets.h360.resolution,
      facingMode: "user",
      frameRate: 24,
    },
    publishDefaults: {
      simulcast: false, // Single adaptive stream avoids dual-encode jitter & audio starvation on mobile peers
      videoSimulcastLayers: [],
      dtx: false,
      red: true,
      audioPreset: {
        maxBitrate: 32_000,
        priority: "high",
      },
      videoCodec: "h264",
      backupCodec: true,
      degradationPreference: "balanced",
      videoEncoding: {
        maxBitrate: 550_000,
        maxFramerate: 24,
        priority: "low",
      },
    },
  });
}

export const useCallStore = create((set, get) => ({
  room: null,
  roomName: null,
  preparedCall: null, // { roomName, token, url, room }
  pendingTracks: [],
  localVideoTrack: null,
  remoteVideoTrack: null,
  remoteAudioTrack: null,
  remoteVideoMuted: false,
  remoteAudioMuted: false,
  audioBlocked: false,
  isReconnecting: false,
  remoteOnHold: false,
  localConnectionQuality: "unknown",

  receivingCall: false,
  caller: null,
  callerName: "",
  callerAvatar: "",
  callAccepted: false,
  callEnded: false,
  callActive: false,
  callType: "video", // "voice" | "video"
  targetUser: null,
  isCaller: false,
  isMicMuted: false,
  isCameraOff: false,
  facingMode: "user",
  callStatus: "idle", // "idle" | "calling" | "ringing" | "connecting" | "connected" | "ended"
  callDuration: 0,
  callConnectedAtMs: null,
  callTimeoutId: null,
  timerIntervalId: null,

  initializeSocketListeners: (socketInstance) => {
    const socket = socketInstance || useAuthStore.getState().socket;
    if (!socket) return;

    socket.off("incomingCall");
    socket.off("callRinging");
    socket.off("callAccepted");
    socket.off("callEnded");
    socket.off("callRejected");
    socket.off("userBusy");
    socket.off("callFailed");
    socket.off("callHandledElsewhere");
    socket.off("callHold");

    socket.on("incomingCall", (data) => {
      const { callActive, caller, roomName } = get();

      if (roomName && data.roomName && roomName === data.roomName) {
        return;
      }

      if (callActive && caller && caller.toString() !== data.from?.toString()) {
        socket.emit("userBusy", { to: data.from, roomName: data.roomName || "" });
        return;
      }

      if (!usePrivacyStore.getState().muteAllNotifications) {
        playIncomingRingtone();
      }

      if (data.from) {
        socket.emit("callRinging", { to: data.from, roomName: data.roomName || "" });
      }

      // Immediately pre-connect silently to LiveKit (DNS + TLS + WS + ICE + DTLS) while ringing!
      // Privacy safe: autoSubscribe: false (no audio plays) and no mic/camera opened until Accept.
      let preparedCall = null;
      if (data.token && data.url && data.roomName) {
        const preparedRoom = createOptimizedRoom();
        const preConnectPromise = preparedRoom
          .connect(data.url, data.token, {
            autoSubscribe: false,
            rtcConfig: { iceCandidatePoolSize: 6 },
          })
          .then(() => preparedRoom)
          .catch(() => null);
        preparedCall = {
          roomName: data.roomName,
          token: data.token,
          url: data.url,
          room: preparedRoom,
          preConnectPromise,
        };
      }

      if (typeof data.callerScreenshotPrivacy === "boolean" && data.from) {
        usePrivacyStore
          .getState()
          .setPeerScreenshotPrivacy(String(data.from), data.callerScreenshotPrivacy);
      }

      set({
        receivingCall: true,
        roomName: data.roomName,
        preparedCall,
        caller: data.from,
        callerName: data.name || "Unknown caller",
        callerAvatar: data.avatar || "/avatar.png",
        callType: data.callType || "video",
        targetUser: {
          _id: data.from,
          fullName: data.name || "Unknown caller",
          profilePic: data.avatar || "/avatar.png",
          ...(typeof data.callerScreenshotPrivacy === "boolean"
            ? { screenshotPrivacy: data.callerScreenshotPrivacy }
            : {}),
        },
        callStatus: "ringing",
      });

      // Fallback pre-fetch only if socket payload did not include token
      if (!preparedCall && data.roomName) {
        axiosInstanace
          .get("/livekit/token", { params: { roomName: data.roomName } })
          .then((res) => {
            if (get().roomName === data.roomName && get().receivingCall) {
              const preparedRoom = createOptimizedRoom();
              preparedRoom
                .prepareConnection(res.data.url, res.data.token)
                .catch(() => {});
              set({
                preparedCall: {
                  roomName: data.roomName,
                  token: res.data.token,
                  url: res.data.url,
                  room: preparedRoom,
                },
              });
            }
          })
          .catch(() => {});
      }
    });

    socket.on("callRinging", (data) => {
      const { callActive, isCaller, callAccepted, callStatus, roomName } = get();
      if (!callActive || !isCaller || callAccepted) return;
      if (data?.roomName && roomName && data.roomName !== roomName) return;
      if (callStatus === "calling") {
        set({ callStatus: "ringing" });
        playOutgoingRingback();
      }
    });

    socket.on("callAccepted", (data) => {
      const { callTimeoutId, callStatus, room, roomName, callConnectedAtMs } = get();
      if (data?.roomName && roomName && String(data.roomName) !== roomName) return;
      stopCallSounds();
      if (callTimeoutId) {
        clearTimeout(callTimeoutId);
      }
      const alreadyHasPeer = Boolean(room && room.remoteParticipants?.size > 0);
      const nextStatus =
        callStatus === "connected" || alreadyHasPeer ? "connected" : "connecting";
      set({
        callAccepted: true,
        callStatus: nextStatus,
        callConnectedAtMs: nextStatus === "connected" ? callConnectedAtMs || Date.now() : callConnectedAtMs,
        callTimeoutId: null,
      });
      if (nextStatus === "connected") {
        get().startDurationTimer();
      }
    });

    socket.on("callEnded", (data) => {
      const { callActive, receivingCall, roomName } = get();
      const endedRoom = data?.roomName ? String(data.roomName) : null;
      if (endedRoom && roomName && endedRoom !== roomName) return;
      if (!callActive && !receivingCall) return;
      stopCallSounds();
      get().leaveCall(false);
      toast("Call ended", { icon: "📞" });
    });

    socket.on("callRejected", (data) => {
      const { callActive, roomName } = get();
      if (data?.roomName && roomName && String(data.roomName) !== roomName) return;
      if (!callActive) return;
      stopCallSounds();
      get().leaveCall(false);
      toast.error("Call was declined");
    });

    socket.on("userBusy", (data) => {
      const { callActive, roomName } = get();
      if (data?.roomName && roomName && String(data.roomName) !== roomName) return;
      if (!callActive) return;
      stopCallSounds();
      get().leaveCall(false);
      toast.error("User is busy on another call");
    });

    socket.on("callFailed", (data) => {
      const { callActive, roomName } = get();
      if (data?.roomName && roomName && String(data.roomName) !== roomName) return;
      if (!callActive) return;
      stopCallSounds();
      get().leaveCall(false);
      toast.error(data?.message || "User is unavailable");
    });

    socket.on("callHandledElsewhere", (data) => {
      const { receivingCall, callActive, preparedCall, roomName } = get();
      if (data?.roomName && roomName && String(data.roomName) !== roomName) return;
      if (receivingCall && !callActive) {
        stopCallSounds();
        preparedCall?.room?.disconnect?.(true)?.catch?.(() => {});
        set({
          receivingCall: false,
          roomName: null,
          preparedCall: null,
          caller: null,
          callerName: "",
          callerAvatar: "",
          targetUser: null,
          callStatus: "idle",
        });
      }
    });
    socket.on("callHold", (data) => {
      const { callActive, roomName } = get();
      if (!callActive) return;
      if (data?.roomName && roomName && String(data.roomName) !== roomName) return;
      set({ remoteOnHold: Boolean(data?.onHold) });
    });
  },

  uninitializeSocketListeners: () => {
    const socket = useAuthStore.getState().socket;
    if (socket) {
      socket.off("incomingCall");
      socket.off("callRinging");
      socket.off("callAccepted");
      socket.off("callEnded");
      socket.off("callRejected");
      socket.off("userBusy");
      socket.off("callFailed");
      socket.off("callHandledElsewhere");
      socket.off("callHold");
    }
  },

  startDurationTimer: () => {
    const { timerIntervalId, callConnectedAtMs } = get();
    const startMs = callConnectedAtMs || Date.now();
    if (!callConnectedAtMs) {
      set({ callConnectedAtMs: startMs });
    }
    if (timerIntervalId) return;

    const tick = () => {
      const started = get().callConnectedAtMs;
      if (!started) return;
      const elapsed = Math.max(0, Math.floor((Date.now() - started) / 1000));
      if (elapsed !== get().callDuration) {
        set({ callDuration: elapsed });
      }
    };

    tick();
    const interval = setInterval(tick, 1000);

    set({ timerIntervalId: interval });
  },

  connectToLiveKitRoom: async (roomName, callType, authPromise = null) => {
    const isVideo = callType === "video";

    // Task A: Start local microphone IMMEDIATELY (hardware webcam won't block voice audio)
    const audioCapturePromise = (async () => {
      try {
        let audioTracks;
        try {
          audioTracks = await createLocalTracks({
            audio: {
              echoCancellation: true,
              noiseSuppression: true,
              autoGainControl: true,
              channelCount: 1,
            },
            video: false,
          });
        } catch {
          audioTracks = await createLocalTracks({ audio: true, video: false });
        }
        const micTrack = audioTracks.find((t) => t.kind === Track.Kind.Audio) || null;
        if (!get().callActive || get().roomName !== roomName) {
          audioTracks.forEach((t) => t.stop());
          return null;
        }
        if (micTrack) {
          const alreadyMuted = get().isMicMuted;
          if (alreadyMuted) {
            try {
              if (micTrack.mediaStreamTrack) micTrack.mediaStreamTrack.enabled = false;
              await micTrack.mute?.();
            } catch {
              // ignore
            }
          }
          set((s) => ({
            pendingTracks: [...s.pendingTracks, micTrack],
            isMicMuted: alreadyMuted,
          }));
        }
        return micTrack;
      } catch (err) {
        console.error("Audio capture failed:", err);
        set({ isMicMuted: true });
        toast.error("Could not access microphone");
        return null;
      }
    })();

    const videoCapturePromise = (async () => {
      if (!isVideo) {
        set({ isCameraOff: true });
        return null;
      }
      try {
        const videoTracks = await createLocalTracks({
          audio: false,
          video: {
            facingMode: "user",
            resolution: VideoPresets.h360.resolution,
            frameRate: 24,
          },
        });
        const camTrack = videoTracks.find((t) => t.kind === Track.Kind.Video) || null;
        if (!get().callActive || get().roomName !== roomName) {
          videoTracks.forEach((t) => t.stop());
          return null;
        }
        if (camTrack) {
          set((s) => ({
            pendingTracks: [...s.pendingTracks, camTrack],
            localVideoTrack: camTrack,
            isCameraOff: false,
          }));
        }
        return camTrack;
      } catch (err) {
        console.warn("Camera capture failed, continuing with audio only:", err);
        set({ isCameraOff: true });
        toast.error("Could not access camera — continuing with audio only");
        return null;
      }
    })();

    let remoteMediaReady = false;

    const markConnectedIfReady = (roomRef) => {
      const state = get();
      if (!state.callActive || state.roomName !== roomName) return;
      if (state.callStatus === "connected") return;
      // Caller must NOT mark connected while callee is only silently pre-connected (still ringing!)
      if (state.isCaller && !state.callAccepted) return;

      const finishConnect = () => {
        stopCallSounds();
        const { callTimeoutId } = get();
        if (callTimeoutId) clearTimeout(callTimeoutId);
        set({
          callStatus: "connected",
          callAccepted: true,
          callConnectedAtMs: get().callConnectedAtMs || Date.now(),
          callTimeoutId: null,
          isReconnecting: false,
        });
        get().startDurationTimer();
      };

      if (remoteMediaReady || roomRef?.remoteParticipants?.size > 0) {
        finishConnect();
      }
    };

    // Task B: Resolve token (from Socket ack / pre-connected cache / HTTP fallback) & connect SFU
    const connectRoomPromise = (async () => {
      let token;
      let url;
      let room;
      let preConnectPromise = null;

      const prepared = get().preparedCall;
      if (prepared && prepared.roomName === roomName) {
        token = prepared.token;
        url = prepared.url;
        room = prepared.room;
        preConnectPromise = prepared.preConnectPromise || null;
        set({ preparedCall: null });
      } else if (authPromise) {
        const ackAuth = await authPromise;
        if (ackAuth?.aborted) {
          return null;
        }
        if (ackAuth?.token && ackAuth?.url) {
          token = ackAuth.token;
          url = ackAuth.url;
        }
      }

      if (!token || !url) {
        const res = await axiosInstanace.get("/livekit/token", {
          params: { roomName },
        });
        token = res.data.token;
        url = res.data.url;
      }

      if (!get().callActive || get().roomName !== roomName) {
        return null;
      }

      if (!room) {
        room = createOptimizedRoom();
      }

      const handleTrackSubscribed = (track) => {
        stopCallSounds();
        const { callTimeoutId } = get();
        if (callTimeoutId) clearTimeout(callTimeoutId);

        if (track.kind === Track.Kind.Video) {
          set({
            remoteVideoTrack: track,
            remoteVideoMuted: track.isMuted,
            callType: "video",
            callTimeoutId: null,
          });
          remoteMediaReady = true;
          markConnectedIfReady(room);
        } else if (track.kind === Track.Kind.Audio) {
          set({
            remoteAudioTrack: track,
            remoteAudioMuted: track.isMuted,
            callTimeoutId: null,
          });
          remoteMediaReady = true;
          markConnectedIfReady(room);
        }
      };

      room.on(RoomEvent.TrackSubscribed, handleTrackSubscribed);

      room.on(RoomEvent.TrackUnsubscribed, (track) => {
        if (track.kind === Track.Kind.Video) {
          set({ remoteVideoTrack: null });
        } else if (track.kind === Track.Kind.Audio) {
          set({ remoteAudioTrack: null });
        }
      });

      room.on(RoomEvent.TrackMuted, (publication, participant) => {
        if (!participant.isLocal) {
          if (publication.kind === Track.Kind.Video) {
            set({ remoteVideoMuted: true });
          } else if (publication.kind === Track.Kind.Audio) {
            set({ remoteAudioMuted: true });
          }
        }
      });

      room.on(RoomEvent.TrackUnmuted, (publication, participant) => {
        if (!participant.isLocal) {
          if (publication.kind === Track.Kind.Video) {
            set({ remoteVideoMuted: false, callType: "video" });
          } else if (publication.kind === Track.Kind.Audio) {
            set({ remoteAudioMuted: false });
          }
        }
      });

      room.on(RoomEvent.LocalTrackPublished, (publication) => {
        if (publication.kind === Track.Kind.Video && publication.track) {
          set({ localVideoTrack: publication.track, isCameraOff: false });
        }
      });

      room.on(RoomEvent.LocalTrackUnpublished, (publication) => {
        if (publication.kind === Track.Kind.Video) {
          set({ localVideoTrack: null, isCameraOff: true });
        }
      });

      const subscribeAllRemoteTracks = () => {
        room.remoteParticipants.forEach((participant) => {
          participant.trackPublications.forEach((pub) => {
            if (!pub.isSubscribed && !pub.isDesired && typeof pub.setSubscribed === "function") {
              try {
                pub.setSubscribed(true);
              } catch {
                // ignore
              }
            }
          });
        });
      };

      room.on(RoomEvent.TrackPublished, (publication) => {
        if (
          get().callActive &&
          !publication.isSubscribed &&
          !publication.isDesired &&
          typeof publication.setSubscribed === "function"
        ) {
          try {
            publication.setSubscribed(true);
          } catch {
            // ignore
          }
        }
      });

      room.on(RoomEvent.ParticipantConnected, () => {
        subscribeAllRemoteTracks();
        markConnectedIfReady(room);
      });

      room.on(RoomEvent.ParticipantDisconnected, () => {
        const st = get();
        // If a pre-connected callee declines before accepting, let 'callRejected' handle clean toast
        if (st.isCaller && !st.callAccepted) return;
        if (room.remoteParticipants.size === 0 && st.callActive) {
          st.leaveCall(false);
          toast("Call ended", { icon: "📞" });
        }
      });

      room.on(RoomEvent.AudioPlaybackStatusChanged, () => {
        set({ audioBlocked: !room.canPlaybackAudio });
      });

      room.on(RoomEvent.ConnectionQualityChanged, (quality, participant) => {
        if (participant === room.localParticipant || participant?.isLocal) {
          set({ localConnectionQuality: String(quality || "unknown").toLowerCase() });
        }
      });

      room.on(RoomEvent.DataReceived, (payload, _participant, _kind, topic) => {
        if (get().room !== room || !get().callActive) return;
        if (topic === "chatter.call.end") {
          get().leaveCall(false);
          return;
        }
        if (topic !== "chatter.call.hold") return;
        try {
          const text = new TextDecoder().decode(payload);
          const parsed = JSON.parse(text);
          if (typeof parsed?.onHold === "boolean") {
            set({ remoteOnHold: parsed.onHold });
          }
        } catch {
          // ignore malformed hold payload
        }
      });

      room.on(RoomEvent.Reconnecting, () => {
        if (get().room === room && get().callActive) {
          set({ isReconnecting: true, localConnectionQuality: "poor" });
        }
      });

      room.on(RoomEvent.Reconnected, () => {
        if (get().room === room && get().callActive) {
          set({ isReconnecting: false });
          subscribeAllRemoteTracks();
          room.startAudio().catch(() => {});
        }
      });

      room.on(RoomEvent.Disconnected, () => {
        if (get().room === room && get().callActive) {
          get().leaveCall(false);
        }
      });

      room.startAudio().catch(() => {});
      if (preConnectPromise) {
        await preConnectPromise.catch(() => null);
      }
      if (room.state !== "connected") {
        const retryDelays = [0, 700, 1800];
        let lastConnectErr = null;
        for (let attempt = 0; attempt < retryDelays.length; attempt++) {
          if (!get().callActive || get().roomName !== roomName) return null;
          if (retryDelays[attempt] > 0) {
            await new Promise((r) => setTimeout(r, retryDelays[attempt]));
            if (!get().callActive || get().roomName !== roomName) return null;
          }
          try {
            await room.connect(url, token, {
              autoSubscribe: true,
              subscriberAllowPause: true,
              rtcConfig: {
                iceCandidatePoolSize: 6,
              },
            });
            lastConnectErr = null;
            break;
          } catch (err) {
            lastConnectErr = err;
          }
        }
        if (lastConnectErr) {
          throw lastConnectErr;
        }
      }

      if (!get().callActive || get().roomName !== roomName) {
        room.removeAllListeners();
        room.disconnect(true);
        return null;
      }

      room.startAudio().catch(() => {});
      set({ room, audioBlocked: !room.canPlaybackAudio });
      subscribeAllRemoteTracks();

      if (room.remoteParticipants.size > 0) {
        room.remoteParticipants.forEach((participant) => {
          participant.trackPublications.forEach((pub) => {
            if (pub.isSubscribed && pub.track) {
              handleTrackSubscribed(pub.track);
            }
          });
        });
        markConnectedIfReady(room);
      }

      return room;
    })();

    const [room, micTrack] = await Promise.all([
      connectRoomPromise,
      audioCapturePromise,
    ]);

    if (!room || !get().callActive || get().roomName !== roomName) {
      if (micTrack) micTrack.stop();
      return null;
    }

    if (micTrack) {
      await room.localParticipant
        .publishTrack(micTrack, {
          source: Track.Source.Microphone,
          simulcast: false,
          dtx: false,
          red: true,
          audioPreset: {
            maxBitrate: 48_000,
            priority: "high",
          },
        })
        .catch(() => {});
      if (get().isMicMuted) {
        try {
          await room.localParticipant.setMicrophoneEnabled(false);
          room.localParticipant.audioTrackPublications.forEach((pub) => {
            pub.mute?.().catch?.(() => {});
            if (pub.track?.mediaStreamTrack) {
              pub.track.mediaStreamTrack.enabled = false;
            }
          });
        } catch {
          // ignore
        }
      }
    }

    markConnectedIfReady(room);

    // Publish camera independently without delaying voice audio
    videoCapturePromise.then(async (camTrack) => {
      if (!camTrack || !get().callActive || get().roomName !== roomName) {
        if (camTrack) camTrack.stop();
        return;
      }
      await room.localParticipant
        .publishTrack(camTrack, {
          source: Track.Source.Camera,
          simulcast: true,
          videoSimulcastLayers: [VideoPresets.h180],
          videoCodec: "h264",
          backupCodec: true,
          degradationPreference: "maintain-framerate",
          videoEncoding: {
            maxBitrate: 450_000,
            maxFramerate: 24,
            priority: "low",
          },
        })
        .catch(() => {});
      set((s) => ({
        pendingTracks: s.pendingTracks.filter((t) => t !== micTrack && t !== camTrack),
      }));
    });

    if (!isVideo) {
      set((s) => ({
        pendingTracks: s.pendingTracks.filter((t) => t !== micTrack),
      }));
    }

    return room;
  },

  callUser: async (userToCall, type = "video") => {
    const authUser = useAuthStore.getState().authUser;
    const socket = useAuthStore.getState().socket;

    if (!authUser) {
      toast.error("Not connected to server");
      return;
    }

    if (socket && !socket.connected) {
      try {
        socket.connect();
      } catch {
        // ignore
      }
    }

    if (get().callActive || get().room) {
      get().leaveCall(false);
    }

    const roomName = `call_${authUser._id}_${userToCall._id}_${Date.now()}`;

    set({
      callActive: true,
      callAccepted: false,
      callEnded: false,
      roomName,
      caller: userToCall._id,
      targetUser: userToCall,
      callType: type,
      isCaller: true,
      callStatus: "calling",
      callDuration: 0,
      callConnectedAtMs: null,
      isReconnecting: false,
      isMicMuted: false,
      isCameraOff: type === "voice",
      remoteVideoTrack: null,
      remoteAudioTrack: null,
      remoteVideoMuted: false,
      remoteAudioMuted: false,
    });

    const callPayload = {
      userToCall: userToCall._id,
      roomName,
      from: authUser._id,
      name: authUser.fullName,
      avatar: authUser.profilePic,
      callType: type,
      receiverName: userToCall.fullName,
    };

    const applyPeerPrivacy = (peerPrivacy) => {
      if (typeof peerPrivacy !== "boolean") return;
      usePrivacyStore
        .getState()
        .setPeerScreenshotPrivacy(String(userToCall._id), peerPrivacy);
      if (get().callActive && get().roomName === roomName) {
        set((s) => ({
          targetUser: s.targetUser
            ? { ...s.targetUser, screenshotPrivacy: peerPrivacy }
            : s.targetUser,
        }));
      }
    };

    // Dual-path call initiation: try Socket.IO ACK (1.4s deadline), else fall back to idempotent POST /livekit/call
    const socketAuthPromise = (async () => {
      let ack = await new Promise((resolve) => {
        if (!socket?.connected) {
          resolve(null);
          return;
        }
        const fallbackTimer = setTimeout(() => resolve(null), 1400);
        socket.emit("callUser", callPayload, (resp) => {
          clearTimeout(fallbackTimer);
          resolve(resp || null);
        });
      });

      if (!ack && get().callActive && get().roomName === roomName) {
        try {
          const res = await axiosInstanace.post("/livekit/call", callPayload);
          ack = res?.data || null;
        } catch (err) {
          ack = {
            ok: false,
            reason: "network",
            message: err?.response?.data?.message || "Failed to reach server",
          };
        }
      }

      applyPeerPrivacy(ack?.peerScreenshotPrivacy);

      if (ack?.ok && ack?.token && ack?.url) {
        return { token: ack.token, url: ack.url };
      }
      if (ack && ack.ok === false) {
        if (get().callActive && get().roomName === roomName) {
          const msg =
            ack.reason === "busy"
              ? "User is busy on another call"
              : ack.message || "User is unavailable";
          toast.error(msg);
          get().leaveCall(false);
        }
        return { aborted: true };
      }
      return null;
    })();

    const timeoutId = setTimeout(() => {
      if (!get().callAccepted && get().callActive && get().roomName === roomName) {
        toast.error("No answer");
        get().leaveCall(true);
      }
    }, 45000);

    set({ callTimeoutId: timeoutId });

    try {
      await get().connectToLiveKitRoom(roomName, type, socketAuthPromise);
    } catch (error) {
      console.error("Failed to start LiveKit call:", error);
      if (get().callActive && get().roomName === roomName) {
        toast.error(error?.response?.data?.message || "Failed to connect call");
        get().leaveCall(true);
      }
    }
  },

  answerCall: async () => {
    stopCallSounds();
    const { roomName, caller, callType } = get();
    const socket = useAuthStore.getState().socket;

    if (!socket || !roomName) return;

    const prevTimeout = get().callTimeoutId;
    if (prevTimeout) clearTimeout(prevTimeout);

    const calleeConnectWatchdog = setTimeout(() => {
      const live = get();
      if (live.callActive && !live.isCaller && live.roomName === roomName && live.callStatus !== "connected") {
        toast("Call ended", { icon: "📞" });
        live.leaveCall(false);
      }
    }, 22000);

    set({
      callAccepted: true,
      callActive: true,
      receivingCall: false,
      callStatus: "connecting",
      callDuration: 0,
      callConnectedAtMs: null,
      callTimeoutId: calleeConnectWatchdog,
      isReconnecting: false,
      remoteOnHold: false,
      isCaller: false,
    });

    socket.emit("answerCall", { to: caller, roomName });

    try {
      await get().connectToLiveKitRoom(roomName, callType || "video");
    } catch (error) {
      console.error("Failed to join LiveKit room:", error);
      if (get().callActive && get().roomName === roomName) {
        toast.error("Failed to connect to call");
        get().leaveCall(true);
      }
    }
  },

  rejectCall: () => {
    stopCallSounds();
    const { caller, roomName, preparedCall } = get();
    const socket = useAuthStore.getState().socket;

    preparedCall?.room?.disconnect?.(true)?.catch?.(() => {});

    if (socket && caller) {
      socket.emit("rejectCall", { to: caller, ...(roomName ? { roomName } : {}) });
    }

    set({
      receivingCall: false,
      roomName: null,
      preparedCall: null,
      caller: null,
      callerName: "",
      callerAvatar: "",
      targetUser: null,
      callStatus: "idle",
    });
  },

  leaveCall: (emitEvent = true) => {
    stopCallSounds();
    const {
      room,
      roomName,
      callDuration,
      callConnectedAtMs,
      preparedCall,
      pendingTracks,
      localVideoTrack,
      caller,
      callActive,
      callTimeoutId,
      timerIntervalId,
    } = get();
    const socket = useAuthStore.getState().socket;

    preparedCall?.room?.disconnect?.(true)?.catch?.(() => {});

    if (callTimeoutId) {
      clearTimeout(callTimeoutId);
    }
    if (timerIntervalId) {
      clearInterval(timerIntervalId);
    }

    if (emitEvent && callActive && socket && caller) {
      const exactDurationSec = callConnectedAtMs
        ? Math.max(1, Math.round((Date.now() - callConnectedAtMs) / 1000))
        : callDuration;
      socket.emit("endCall", {
        to: caller,
        ...(roomName ? { roomName } : {}),
        ...(exactDurationSec > 0 ? { durationSec: exactDurationSec } : {}),
      });
    }

    set({
      room: null,
      roomName: null,
      preparedCall: null,
      pendingTracks: [],
      localVideoTrack: null,
      remoteVideoTrack: null,
      remoteAudioTrack: null,
      remoteVideoMuted: false,
      remoteAudioMuted: false,
      audioBlocked: false,
      isReconnecting: false,
      remoteOnHold: false,
      localConnectionQuality: "unknown",
      receivingCall: false,
      caller: null,
      callerName: "",
      callerAvatar: "",
      targetUser: null,
      callAccepted: false,
      callEnded: true,
      callActive: false,
      callStatus: "idle",
      isMicMuted: false,
      isCameraOff: false,
      facingMode: "user",
      callDuration: 0,
      callConnectedAtMs: null,
      callTimeoutId: null,
      timerIntervalId: null,
    });

    if (pendingTracks && pendingTracks.length > 0) {
      pendingTracks.forEach((track) => {
        try {
          track.stop();
        } catch {
          // ignore
        }
      });
    } else if (localVideoTrack && !room) {
      try {
        localVideoTrack.stop();
      } catch {
        // ignore
      }
    }

    if (room) {
      try {
        room.removeAllListeners();
        room.disconnect(true);
      } catch (e) {
        console.warn("LiveKit disconnect warning:", e);
      }
    }

    if (callActive) {
      playEndCallTone();
    }

    setTimeout(() => {
      set({ callEnded: false });
    }, 1500);
  },

  toggleMic: async () => {
    const { room, isMicMuted, pendingTracks } = get();
    const nextMuted = !isMicMuted;
    set({ isMicMuted: nextMuted });

    // Immediately mute/unmute any pre-publish captured audio tracks
    for (const track of pendingTracks || []) {
      if (track?.kind === Track.Kind.Audio) {
        try {
          if (track.mediaStreamTrack) {
            track.mediaStreamTrack.enabled = !nextMuted;
          }
          if (nextMuted) {
            await track.mute?.();
          } else {
            await track.unmute?.();
          }
        } catch {
          // ignore
        }
      }
    }

    if (!room) return;
    try {
      // Immediately toggle underlying WebRTC MediaStreamTrack for instant zero-latency silence/resume
      room.localParticipant.audioTrackPublications.forEach((pub) => {
        try {
          if (pub.track?.mediaStreamTrack) {
            pub.track.mediaStreamTrack.enabled = !nextMuted;
          }
        } catch {
          // ignore
        }
      });

      await room.localParticipant.setMicrophoneEnabled(!nextMuted);

      // Re-confirm publication mute state across all local audio publications
      room.localParticipant.audioTrackPublications.forEach((pub) => {
        try {
          if (nextMuted) {
            pub.mute?.().catch?.(() => {});
          } else {
            pub.unmute?.().catch?.(() => {});
          }
          if (pub.track?.mediaStreamTrack) {
            pub.track.mediaStreamTrack.enabled = !nextMuted;
          }
        } catch {
          // ignore
        }
      });
    } catch (err) {
      console.error("Error toggling microphone:", err);
      set({ isMicMuted: !nextMuted });
      toast.error("Could not toggle microphone");
    }
  },

  toggleCamera: async () => {
    const { room, isCameraOff } = get();
    if (!room) return;
    const nextCameraOff = !isCameraOff;
    try {
      await room.localParticipant.setCameraEnabled(!nextCameraOff);
      const camPub = room.localParticipant.getTrackPublication(Track.Source.Camera);
      set((state) => ({
        isCameraOff: nextCameraOff,
        localVideoTrack: nextCameraOff ? null : camPub?.track || null,
        callType: !nextCameraOff ? "video" : state.callType,
      }));
    } catch (err) {
      console.error("Error toggling camera:", err);
      toast.error("Could not access camera");
    }
  },

  switchCamera: async () => {
    const { localVideoTrack, isCameraOff, facingMode } = get();
    if (!localVideoTrack || isCameraOff) return;

    const newFacingMode = facingMode === "user" ? "environment" : "user";
    try {
      await localVideoTrack.restartTrack({
        facingMode: newFacingMode,
        resolution: VideoPresets.h360.resolution,
        frameRate: 24,
      });
      set({ facingMode: newFacingMode });
    } catch (err) {
      console.warn("Could not switch camera:", err);
      toast.error("No secondary camera available");
    }
  },

  unlockAudio: async () => {
    const { room } = get();
    if (!room) return;
    try {
      await room.startAudio();
      set({ audioBlocked: !room.canPlaybackAudio });
    } catch (err) {
      console.warn("Audio unlock failed:", err);
    }
  },
}));
