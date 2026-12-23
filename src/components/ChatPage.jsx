"use client";
import React, { useState, useEffect, useRef, lazy, Suspense, useCallback } from 'react';
import { motion } from 'framer-motion';
import { io } from 'socket.io-client';
import { useUser, useSupabase } from '@/components/SupabaseProvider';
import MessageBubble from '../MessageBubble';
import AnimatedBackground from '../AnimatedBackground';
import { fetchMessagesApi, sendMessageApi, classifyMessageApiError } from '../api/messagesApi';
import { clearOfflineMessages, getOfflineMessages, queueOfflineMessage, saveOfflineMessages } from '../utils/offlineSync';
import { clearRoomScopedStorage, resetRoomUiState, performSignOut } from '../utils/roomSession';
import { requestAuthorizedSocketJoin } from '../utils/requestAuthorizedSocketJoin';
import '../App.css';

import { useChatStore } from '../store/chatStore';
import { useTaskStore } from '../store/taskStore';
import ChatInput from './chat/ChatInput';

const AITaskWorkspace = lazy(() =>
  import('./tasks/AITaskWorkspace.jsx').then((module) => ({
    default: module.AITaskWorkspace,
  }))
);
import { SOCKET_URL, API_BASE_URL } from '../apiConfig';

const generateUUID = () => {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function(c) {
    const r = Math.random() * 16 | 0;
    const v = c === 'x' ? r : (r & 0x3 | 0x8);
    return v.toString(16);
  });
};

function mergeMessages(serverMsgs, localMsgs) {
  const map = new Map();

  serverMsgs.forEach(msg => map.set(msg.id, msg));
  localMsgs.forEach(msg => {
    if (!map.has(msg.id)) map.set(msg.id, msg);
  });

  return Array.from(map.values()).sort(
    (a, b) => new Date(a.created_at || a.timestamp) - new Date(b.created_at || b.timestamp)
  );
}

const addMessageIfMissing = (currentMessages, incomingMessage) => {
  const duplicateById = incomingMessage.id
    ? currentMessages.some((msg) => msg.id === incomingMessage.id)
    : false;

  const duplicateByPayload = currentMessages.some(
    (msg) =>
      msg.text === incomingMessage.text &&
      msg.sender_id === incomingMessage.sender_id &&
      (msg.timestamp || msg.created_at) === (incomingMessage.timestamp || incomingMessage.created_at)
  );

  if (duplicateById || duplicateByPayload) {
    return currentMessages;
  }

  return [...currentMessages, incomingMessage];
};

const markMessageStatus = (currentMessages, clientId, status) =>
  currentMessages.map((msg) => (msg.clientId === clientId ? { ...msg, status } : msg));

const StatusBadge = ({ mode }) => {
  const badge = {
    server: { text: 'Online Mode', color: 'green' },
    offline: { text: 'Offline Mode', color: 'red' },
  }[mode] || { text: 'Connecting...', color: 'yellow' };

  return (
    <div className={`status-badge ${badge.color}`}>
      <span className="status-dot"></span>
      {badge.text}
    </div>
  );
};

export default function ChatPage() {
  console.count("[RENDER] ChatPage");
  const { user } = useSupabase();
  const { supabase } = useSupabase();
  
  
  const streamingMessages = useChatStore(state => state.streamingMessages);
  const addStreamStart = useChatStore(state => state.addStreamStart);
  const appendStreamChunk = useChatStore(state => state.appendStreamChunk);
  const finalizeStream = useChatStore(state => state.finalizeStream);
  const wsTotalCount = useTaskStore(state => state.totalCount());
  const wsPendingCount = useTaskStore(state => state.pendingCount());
  
  const currentUserId = user?.id;
  const currentUserIdRef = useRef(currentUserId);
  const currentUserNameRef = useRef('Anonymous');
  const currentUserEmailRef = useRef(null);
  const [roomJoinFeedback, setRoomJoinFeedback] = useState(null);
  const [roomRole, setRoomRole] = useState(null);
  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteFeedback, setInviteFeedback] = useState(null);

  useEffect(() => {
    if (user) {
      currentUserIdRef.current = user.id;
      currentUserNameRef.current = 
        user.user_metadata?.full_name || 
        user.user_metadata?.name || 
        user.email || 
        'Anonymous';
      currentUserEmailRef.current = user.email || null;
      const avatarUrl = user.user_metadata?.avatar_url || user.user_metadata?.picture || null;

      const syncUserToDB = async () => {
        try {
          const { data: { session } } = await supabase.auth.getSession();
          const token = session?.access_token ?? null;
          await fetch(`${API_BASE_URL}/api/users/sync`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Authorization': `Bearer ${token}`
            },
            body: JSON.stringify({
              id: user.id,
              name: currentUserNameRef.current,
              email: currentUserEmailRef.current,
              avatarUrl
            })
          });
        } catch (error) {
          if (error instanceof TypeError && error.message === 'Failed to fetch') {
            console.warn('Backend server not reachable — user sync skipped. Start the server on port 5000.');
          } else {
            console.error('Failed to sync user to database:', error);
          }
        }
      };
       syncUserToDB();
     }
  }, [user, supabase]);

     const [messages, setMessages] = useState([]);

     const [loadingMessages, setLoadingMessages] = useState(false);
     const [messageError, setMessageError] = useState('');
     const [isOnline, setIsOnline] = useState(true);
     const [mode, setMode] = useState('server');
     const [queuedCount, setQueuedCount] = useState(0);
     const [roomInput, setRoomInput] = useState('');
     const [activeRoom, setActiveRoom] = useState('');
     const [isThinking, setIsThinking] = useState(false);
     const [socketInstance, setSocketInstance] = useState(null); // live socket for child components
     const [joinedSocketRoom, setJoinedSocketRoom] = useState(null);
     const [showMemoryDebug, setShowMemoryDebug] = useState(false);
     const [memoryDebugInfo, setMemoryDebugInfo] = useState(null);
     const messageListRef = useRef(null);
     const socketRef = useRef(null);
     const isSyncingOfflineRef = useRef(false);
     const activeRoomRef = useRef('');
     const requestRoomJoin = useCallback((socket, roomId) => {
       requestAuthorizedSocketJoin(
         socket,
         roomId,
         (currentSocket, currentRoom) => socketRef.current === currentSocket && activeRoomRef.current === currentRoom,
         (joinedRoom) => {
           setJoinedSocketRoom(joinedRoom);
           setMessageError('');
         },
         (error) => {
           setJoinedSocketRoom(null);
           setRoomJoinFeedback({ type: 'error', text: error });
           setMessageError(error);
         }
       );
     }, []);
     const [showNewMessageIndicator, setShowNewMessageIndicator] = useState(false);

     const scrollToBottom = useCallback((force = false) => {
       const el = messageListRef.current;
       if (!el) return;
       if (force) {
         requestAnimationFrame(() => {
           el.scrollTop = el.scrollHeight;
         });
         setShowNewMessageIndicator(false);
       } else {
         const isNearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 180;
         if (isNearBottom) {
           requestAnimationFrame(() => {
             el.scrollTop = el.scrollHeight;
           });
         } else {
           setShowNewMessageIndicator(true);
         }
       }
     }, []);

     const handleScroll = useCallback(() => {
       const el = messageListRef.current;
       if (!el) return;
       const isNearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 180;
       if (isNearBottom) {
         setShowNewMessageIndicator(false);
       }
     }, []);

  useEffect(() => {
    activeRoomRef.current = activeRoom;
  }, [activeRoom]);

  const lastRoomRef = useRef('');
  useEffect(() => {
    if (!loadingMessages && messages.length > 0) {
      if (activeRoom !== lastRoomRef.current) {
        lastRoomRef.current = activeRoom;
        setTimeout(() => scrollToBottom(true), 50);
      }
    }
  }, [messages.length, loadingMessages, activeRoom, scrollToBottom]);

  useEffect(() => {
    const handleKeyDown = async (e) => {
      if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === 'm') {
        e.preventDefault();
        setShowMemoryDebug(prev => !prev);
        if (!showMemoryDebug && activeRoomRef.current) {
          try {
            const { data: { session } } = await supabase.auth.getSession();
            const token = session?.access_token ?? null;
            const res = await fetch(`${API_BASE_URL}/api/memory/${encodeURIComponent(activeRoomRef.current)}`, {
              headers: token ? { Authorization: `Bearer ${token}` } : {},
            });
            const data = await res.json();
            if (data.success) {
              setMemoryDebugInfo(data);
            }
          } catch (err) {
            console.error("Failed to fetch memory debug info", err);
          }
        }
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [showMemoryDebug, activeRoom, supabase]);

   useEffect(() => {
      clearRoomScopedStorage();
    }, []);


  useEffect(() => {
    let authSubscription;
    let disposed = false;
    let initializingSocket = false;

    const initSocket = async () => {
      if (disposed || initializingSocket) return;
      if (socketRef.current) {
        if (!socketRef.current.connected && !socketRef.current.active) socketRef.current.connect();
        return;
      }
      initializingSocket = true;
      try {
      const { data: { session } } = await supabase.auth.getSession();
      if (disposed || socketRef.current) return;
      const currentToken = session?.access_token || (process.env.NODE_ENV === 'development' ? 'mock-development-token' : null);

      if (!currentToken && process.env.NODE_ENV !== 'development') {
        console.warn('[SOCKET] No authentication session token available — socket connection deferred.');
        return;
      }

      const socket = io(SOCKET_URL, {
        // Use a function so Socket.IO fetches a FRESH token on every
        // connection / reconnection attempt — avoids the expired-token error.
        auth: (cb) => {
          supabase.auth.getSession().then(({ data: { session } }) => {
            const token = session?.access_token || (process.env.NODE_ENV === 'development' ? 'mock-development-token' : null);
            cb({ token });
          }).catch(() => {
            const fallbackToken = process.env.NODE_ENV === 'development' ? 'mock-development-token' : null;
            cb({ token: fallbackToken });
          });
        },
        transports: ['websocket', 'polling'],
        withCredentials: true,
        reconnectionAttempts: 15,
        reconnectionDelay: 1000,
        reconnectionDelayMax: 10000,
        timeout: 15000
      });
      socketRef.current = socket;

      socket.on('connect', () => {
        if (disposed || socketRef.current !== socket) return;
        console.log('[SOCKET] Connected:', socket.id);
        setSocketInstance(socket);
        setJoinedSocketRoom(null);
        if (activeRoomRef.current) requestRoomJoin(socket, activeRoomRef.current);
      });

      if (socket.connected) {
        setSocketInstance(socket);
      }

      socket.on('connect_error', (error) => {
        const msg = error.message || String(error);
        if (msg.includes('websocket error') || msg.includes('ECONNREFUSED') || msg.includes('Failed to fetch')) {
          console.warn('[SOCKET] Server unreachable — will retry connecting. Make sure the backend is running on port 5000.');
        } else if (msg.includes('Authentication error') || msg.includes('token')) {
          console.warn('[SOCKET] Authentication status:', msg);
          if (socket?.active) {
            socket.disconnect();
          }
        } else {
          console.warn('[SOCKET] Connection error:', msg);
        }
      });

      socket.on('disconnect', (reason) => {
        if (disposed || socketRef.current !== socket) return;
        console.log('[SOCKET] ⚠️ Disconnected:', reason);
        setSocketInstance(null);
        setJoinedSocketRoom(null);
        // If the server forcefully disconnected us, manually reconnect
        if (reason === 'io server disconnect') {
          socket.connect();
        }
      });

      socket.on('reconnect', (attemptNumber) => {
        console.log('[SOCKET] ✅ Reconnected after', attemptNumber, 'attempts');
      });

      socket.on('reconnect_attempt', (attemptNumber) => {
        console.log('[SOCKET] 🔄 Reconnection attempt #' + attemptNumber);
      });

      socket.on('reconnect_error', (error) => {
        console.warn('[SOCKET] Reconnection attempt failed:', error.message);
      });

      socket.on('message-delivered', ({ clientId }) => {
        if (!clientId) return;
        setMessages((prevMessages) => markMessageStatus(prevMessages, clientId, 'delivered'));
      });

      } finally {
        initializingSocket = false;
      }
    }; // close initSocket

    initSocket();

    const { data: { subscription } } = supabase.auth.onAuthStateChange((_event, session) => {
      if (session?.access_token) {
        if (!socketRef.current || !socketRef.current.connected) {
          initSocket();
        }
      }
    });
    authSubscription = subscription;

    return () => {
      disposed = true;
      if (authSubscription) authSubscription.unsubscribe();
      if (socketRef.current) {
        socketRef.current.off('receive_message');
        socketRef.current.off('message-delivered');
        socketRef.current.off('connect');
        socketRef.current.off('disconnect');
        socketRef.current.off('connect_error');
        socketRef.current.off('reconnect');
        socketRef.current.off('reconnect_attempt');
        socketRef.current.off('reconnect_error');
        socketRef.current.disconnect();
        socketRef.current = null;
        setSocketInstance(null);
      }
    };
  }, [supabase, requestRoomJoin]);

  useEffect(() => {
    setIsOnline(typeof navigator !== 'undefined' ? navigator.onLine : true);
    
    const goOnline = () => {
      setIsOnline(true);
    };
    const goOffline = () => {
      setIsOnline(false);
    };

    window.addEventListener('online', goOnline);
    window.addEventListener('offline', goOffline);

    return () => {
      window.removeEventListener('online', goOnline);
      window.removeEventListener('offline', goOffline);
    };
  }, []);

  useEffect(() => {
    const interval = setInterval(() => {
      if (typeof navigator !== 'undefined' && !navigator.onLine) {
        setIsOnline(false);
      }
    }, 2000);

    return () => clearInterval(interval);
  }, []);

  useEffect(() => {
    setMode(isOnline ? 'server' : 'offline');
  }, [isOnline]);

  useEffect(() => {
    const queuedMessages = getOfflineMessages(activeRoomRef.current);
    setQueuedCount(queuedMessages.length);
  }, [activeRoom, messages, isOnline]);

  useEffect(() => {
    if (!activeRoom || !socketInstance) return;
    
    const socket = socketInstance;
    const handler = (msg) => {
      if (msg.room_id !== activeRoom && msg.roomId !== activeRoom && msg.room !== activeRoom) return;
      
      if (msg.sender_name === 'ThinkRoom AI' || msg.personaId) {
        setIsThinking(false);
      }
      
      setMessages((prev) => addMessageIfMissing(prev, { ...msg, status: msg.status || 'delivered' }));
      
      const isMine = msg.sender_id === currentUserIdRef.current;
      setTimeout(() => {
        scrollToBottom(isMine);
      }, 50);
    };

    const handleStreamStart = (data) => {
      setIsThinking(false);
      addStreamStart(data);
    };
    const handleStreamEnd = (data) => {
      const msgData = useChatStore.getState().streamingMessages[data.messageId];
      finalizeStream(data);
      setMessages((prev) => addMessageIfMissing(prev, {
        id: data.finalDbId,
        text: data.text,
        sender_name: msgData?.sender || "ThinkRoom AI",
        created_at: data.created_at || new Date().toISOString(),
        room_id: activeRoom,
        status: 'delivered',
        color: msgData?.color,
        personaId: msgData?.personaId
      }));
      setTimeout(() => {
        scrollToBottom(false);
      }, 50);
    };

    const chunkBuffer = {};
    let flushTimer = null;
    const flushChunks = () => {
      flushTimer = null;
      Object.entries(chunkBuffer).forEach(([id, acc]) => {
        if (acc) appendStreamChunk(id, acc);
      });
      for (const k in chunkBuffer) delete chunkBuffer[k];
    };
    const bufferedHandleStreamChunk = (data) => {
      chunkBuffer[data.messageId] = (chunkBuffer[data.messageId] || '') + data.chunk;
      if (!flushTimer) flushTimer = setTimeout(flushChunks, 50);
    };

    socket.on("receive_message", handler);
    socket.on("ai_stream_start", handleStreamStart);
    socket.on("ai_stream_chunk", bufferedHandleStreamChunk);
    socket.on("ai_stream_end", handleStreamEnd);

    return () => {
      if (flushTimer) clearTimeout(flushTimer);
      flushChunks();
      socket.off("receive_message", handler);
      socket.off("ai_stream_start", handleStreamStart);
      socket.off("ai_stream_chunk", bufferedHandleStreamChunk);
      socket.off("ai_stream_end", handleStreamEnd);
    };
  }, [activeRoom, socketInstance, addStreamStart, appendStreamChunk, finalizeStream, scrollToBottom]);

useEffect(() => {
    let scrollToBottomTimeout;
    
    async function fetchMessages() {
      if (!activeRoom) return;
      
      setLoadingMessages(true);
      setMessageError('');
      try {
        const { data: { session } } = await supabase.auth.getSession();
        const token = session?.access_token ?? null;
        const allMessages = await fetchMessagesApi(token, activeRoom);
        setMessages((prev) => mergeMessages(allMessages, prev));
      } catch (error) {
        const classified = classifyMessageApiError(error);
        if (classified.logLevel === 'warn') {
          console.warn(`[API] ${classified.kind}:`, classified.userMessage);
        } else {
          console.error('Failed to load messages:', error);
        }
        setMessageError(classified.userMessage);
      } finally {
        setLoadingMessages(false);
      }
      
      scrollToBottomTimeout = setTimeout(() => {
        scrollToBottom(true);
      }, 100);
    }
    fetchMessages();

    return () => {
      if (scrollToBottomTimeout) clearTimeout(scrollToBottomTimeout);
    };
  }, [activeRoom, scrollToBottom, supabase]);

  useEffect(() => {
    const syncOfflineMessages = async () => {
      if (!isOnline || isSyncingOfflineRef.current) {
        return;
      }

      const queuedMessages = getOfflineMessages(activeRoomRef.current);
      if (queuedMessages.length === 0) {
        return;
      }

      isSyncingOfflineRef.current = true;
      const remainingMessages = [];

      const { data: { session } } = await supabase.auth.getSession();
      const token = session?.access_token ?? null;
      for (const queuedMessage of queuedMessages) {
        try {
          const savedMessage = await sendMessageApi(
            queuedMessage.text,
            queuedMessage.sender_id,
            token,
            queuedMessage.sender_name,
            activeRoomRef.current,
            queuedMessage.clientId
          );
          socketRef.current?.emit('send_message', {
            roomId: activeRoomRef.current,
            message: {
              ...savedMessage,
              clientId: queuedMessage.clientId,
              status: 'sent',
              room_id: activeRoomRef.current
            }
          });
        } catch (error) {
          console.error('Error syncing offline message:', error);
          remainingMessages.push(queuedMessage);
        }
      }

      if (remainingMessages.length === 0) {
        clearOfflineMessages(activeRoomRef.current);
      } else {
        saveOfflineMessages(activeRoomRef.current, remainingMessages);
      }

      try {
        const { data: { session } } = await supabase.auth.getSession();
        const token = session?.access_token ?? null;
        const allMessages = await fetchMessagesApi(token, activeRoomRef.current);
        const pendingMsgs = getOfflineMessages(activeRoomRef.current);
        setMessages((prevMessages) => mergeMessages(allMessages, [...prevMessages, ...pendingMsgs]));
      } catch (error) {
        console.error('Error refreshing messages after offline sync:', error);
      }

      isSyncingOfflineRef.current = false;
    };

    syncOfflineMessages();
  }, [isOnline, supabase]);

  useEffect(() => {
    scrollToBottom(false);
  }, [isThinking, streamingMessages, scrollToBottom]);

  const handleSendMessage = async (messageText) => {
    if (!messageText || messageText.trim() === '') return;
    if (mode !== 'offline' && joinedSocketRoom !== activeRoomRef.current) {
      setMessageError('Connecting to room. Please retry in a moment.');
      return;
    }

    const textToSend = messageText.trim();
    const clientId = generateUUID();
    const tempMessage = {
      id: clientId,
      clientId,
      text: textToSend,
      timestamp: new Date().toISOString(),
      sender_id: user?.id || currentUserIdRef.current,
      sender_name: currentUserNameRef.current,
      pending: !isOnline,
      status: mode === 'offline' ? 'pending' : 'sending',
      room_id: activeRoomRef.current
    };

    setMessages((prevMessages) => [...prevMessages, tempMessage]);
    setTimeout(() => {
      scrollToBottom(true);
    }, 50);
    
    setMessageError('');

    if (textToSend.startsWith('@ai') || textToSend.match(/@\w+/)) {
      setIsThinking(true);
    }

    if (mode === 'server') {
      try {
        const { data: { session } } = await supabase.auth.getSession();
        const token = session?.access_token ?? null;
        const savedMessage = await sendMessageApi(
          textToSend,
          currentUserIdRef.current || user?.id,
          token,
          currentUserNameRef.current,
          activeRoomRef.current,
          clientId
        );
        setMessages((prevMessages) => {
          const withoutTemp = prevMessages.filter((msg) => msg.id !== tempMessage.id);
          const alreadyExists = withoutTemp.some((msg) => msg.id === savedMessage.id);
          return alreadyExists
            ? withoutTemp
            : [...withoutTemp, { ...savedMessage, clientId, status: 'sent' }];
        });
        socketRef.current?.emit('send_message', {
          roomId: activeRoomRef.current,
          message: {
            ...savedMessage,
            clientId,
            status: 'sent',
            room_id: activeRoomRef.current
          }
        });
      } catch (error) {
        console.error('Error sending message:', error);
        queueOfflineMessage(activeRoomRef.current, {
          clientId,
          text: textToSend,
          sender_id: user?.id || currentUserIdRef.current,
          sender_name: currentUserNameRef.current,
          timestamp: tempMessage.timestamp,
          status: 'pending',
          roomId: activeRoomRef.current,
        });
        setMessages((prevMessages) =>
          prevMessages.map((msg) =>
            msg.id === tempMessage.id ? { ...msg, pending: true, status: 'failed' } : msg
          )
        );
        setMessageError('Message queued offline and will sync when online');
      }
    } else {
      queueOfflineMessage(activeRoomRef.current, {
        clientId,
        text: textToSend,
        sender_id: user?.id || currentUserIdRef.current,
        sender_name: currentUserNameRef.current,
        timestamp: tempMessage.timestamp,
        status: 'pending',
        roomId: activeRoomRef.current,
      });
      setMessages((prevMessages) => markMessageStatus(prevMessages, clientId, 'pending'));
    }
  };

   const handleJoinRoom = async () => {
     const roomId = roomInput.trim();
     if (!roomId) {
       setRoomJoinFeedback({ type: 'error', text: 'Enter a valid room ID.' });
       return;
     }

     setRoomJoinFeedback(null);
     setInviteFeedback(null);

     try {
       const { data: { session } } = await supabase.auth.getSession();
       const token = session?.access_token ?? null;
       const res = await fetch(`${API_BASE_URL}/api/rooms/join`, {
         method: 'POST',
         headers: {
           'Content-Type': 'application/json',
           ...(token ? { Authorization: `Bearer ${token}` } : {}),
         },
         body: JSON.stringify({ roomId }),
       });
       const payload = await res.json().catch(() => ({}));
       if (!res.ok || !payload.success) {
         setRoomJoinFeedback({
           type: 'error',
           text: payload.message || 'Access denied: you are not authorized to join this room.',
         });
         return;
       }

       if (activeRoomRef.current && socketRef.current) {
         socketRef.current.emit("leave-room", activeRoomRef.current);
       }

       useTaskStore.getState().resetWorkspace();
       useChatStore.getState().resetChat();
       clearRoomScopedStorage();

       setRoomRole(payload.role || 'member');
       setRoomJoinFeedback({
         type: 'success',
         text: payload.created ? `Created and joined "${roomId}" as owner.` : `Joined "${roomId}".`,
       });
       activeRoomRef.current = roomId;
       setMessages([]);
       setMessageError('');
       setJoinedSocketRoom(null);
       setActiveRoom(roomId);
       if (socketRef.current?.connected) requestRoomJoin(socketRef.current, roomId);
     } catch {
       setRoomJoinFeedback({ type: 'error', text: 'Could not verify room access. Check backend connection.' });
     }
   };

  const handleInviteTeammate = async (e) => {
    e?.preventDefault?.();
    const email = inviteEmail.trim();
    if (!activeRoom || !email) {
      setInviteFeedback({ type: 'error', text: 'Enter a teammate email.' });
      return;
    }
    setInviteFeedback(null);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      const token = session?.access_token ?? null;
      const res = await fetch(`${API_BASE_URL}/api/rooms/${encodeURIComponent(activeRoom)}/members`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({ email }),
      });
      const payload = await res.json().catch(() => ({}));
      if (!res.ok || !payload.success) {
        setInviteFeedback({ type: 'error', text: payload.message || 'Failed to invite teammate.' });
        return;
      }
      setInviteEmail('');
      setInviteFeedback({ type: 'success', text: `Invited ${payload.data?.email || email} to ${activeRoom}.` });
    } catch {
      setInviteFeedback({ type: 'error', text: 'Failed to invite teammate.' });
    }
  };

  const resetCurrentRoomState = useCallback(() => {
    setJoinedSocketRoom(null);
    resetRoomUiState({
      socket: socketRef.current,
      activeRoomRef,
      setActiveRoom,
      setRoomInput,
      setRoomRole,
      setRoomJoinFeedback,
      setInviteFeedback,
      setMessages,
      setMessageError,
      resetTaskWorkspace: () => useTaskStore.getState().resetWorkspace(),
      resetChatState: () => useChatStore.getState().resetChat(),
    });
  }, []);

  const handleLeaveRoom = () => {
    resetCurrentRoomState();
  };

  const handleSignOut = async () => {
    await performSignOut({
      socket: socketRef.current,
      socketRef,
      setSocketInstance,
      activeRoomRef,
      resetUiState: resetCurrentRoomState,
      signOut: () => supabase.auth.signOut({ scope: 'global' }),
      navigate: (path) => {
        if (typeof window !== 'undefined') {
          window.location.assign(path);
        }
      },
    });
  };

  const handleRecap = () => {
    if (!activeRoom || !socketRef.current) return;
    
    socketRef.current.emit('request_summary', { 
      roomId: activeRoom, 
      summaryType: 'catch_up',
      requestorName: currentUserNameRef.current
    });
  };

  const isOffline = mode === 'offline';
  const joinedRoomSocket = socketInstance && joinedSocketRoom === activeRoom ? socketInstance : null;

  return (
    <div className="app-workspace">
      <div className="chat-page-container">

        {/* ── Command Center ── */}
        <header className="command-center">
          <div className="cmd-main-row">
            {/* LEFT */}
            <div className="cmd-left">
              <div className="cmd-brand">
                <motion.div
                  className="cmd-brand-dot"
                  animate={{ boxShadow: ['0 0 12px rgba(139,92,246,0.35)', '0 0 20px rgba(139,92,246,0.5)', '0 0 12px rgba(139,92,246,0.35)'] }}
                  transition={{ repeat: Infinity, duration: 3, ease: 'easeInOut' }}
                />
                <span className="cmd-brand-text">ThinkRoom</span>
              </div>
              {activeRoom && (
                <div className="cmd-room-pill">
                  <span className="hash">#</span>
                  <span className="rname">{activeRoom}</span>
                  <button type="button" className="cmd-leave-btn" onClick={handleLeaveRoom} title="Leave room">✕</button>
                </div>
              )}
            </div>

            {/* CENTER */}
            <div className="cmd-center">
              {activeRoom && (
                <>
                  <div className="cmd-room-title">#{activeRoom}</div>
                  <div className="cmd-meta-row">
                    <div className={`cmd-live ${isOffline ? 'offline' : ''}`}>
                      <span className="cmd-live-dot" />
                      <span>{isOffline ? 'Offline' : 'Connected'}</span>
                    </div>
                    <span className="cmd-sep" />
                    <span className="cmd-meta-text">
                      {isOffline ? 'no connection' : 'Live \u2022 25ms'}
                    </span>
                  </div>
                </>
              )}
            </div>

            {/* RIGHT */}
            <div className="cmd-right">
              {activeRoom && (
                <button
                  type="button"
                  className="cmd-btn cmd-btn-icon cmd-recap-btn"
                  onClick={handleRecap}
                  title="Catch Me Up"
                  aria-label="Catch Me Up"
                >
                  <span aria-hidden="true">↺</span>
                  <span className="cmd-recap-label">Catch Me Up</span>
                </button>
              )}
              {activeRoom && (
                <motion.button
                  className="cmd-ws-btn"
                  onClick={() => useTaskStore.getState().togglePanel()}
                  whileHover={{ scale: 1.05 }}
                  whileTap={{ scale: 0.97 }}
                  title="AI Workspace"
                >
                  <span className="ws-sparkle">✨</span>
                  <span className="ws-label">Workspace</span>
                  {wsTotalCount > 0 && (
                    <span className="ws-count">{wsTotalCount}</span>
                  )}
                  {wsPendingCount > 0 && (
                    <motion.span
                      className="ws-pending"
                      animate={{ opacity: [1, 0.5, 1], scale: [1, 1.3, 1] }}
                      transition={{ repeat: Infinity, duration: 1.5 }}
                    />
                  )}
                </motion.button>
              )}
              <motion.div
                className="cmd-avatar"
                whileHover={{ scale: 1.05 }}
                title={currentUserNameRef.current || 'User'}
              >
                {user?.user_metadata?.avatar_url || user?.user_metadata?.picture ? (
                  <img src={user.user_metadata.avatar_url || user.user_metadata.picture} alt="" />
                ) : (
                  (currentUserNameRef.current?.[0] || user?.email?.[0] || '?').toUpperCase()
                )}
              </motion.div>
              <motion.button
                type="button"
                onClick={handleSignOut}
                className="cmd-btn cmd-btn-icon"
                title="Sign Out"
                whileHover={{ scale: 1.05 }}
              >
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" />
                  <polyline points="16 17 21 12 16 7" />
                  <line x1="21" y1="12" x2="9" y2="12" />
                </svg>
              </motion.button>
            </div>
          </div>

          {/* ── Info Strip ── */}
          {activeRoom && (
            <div className="cmd-info-strip">
              <span className="cmd-pill">
                <span className="pill-dot green" />
                <span className="pill-count">{messages.length}</span> messages
              </span>
              <span className="cmd-pill">
                <span className={`pill-dot ${isThinking ? 'purple' : 'gray'}`} />
                AI {isThinking ? 'thinking\u2026' : 'active'}
              </span>
              <span className="cmd-pill">
                <span className={`pill-dot ${socketInstance ? 'green' : 'gray'}`} />
                Socket {socketInstance ? 'connected' : 'disconnected'}
              </span>
              <span className="cmd-pill">
                <span className="pill-dot blue" />
                Private room
              </span>
              {queuedCount > 0 && (
                <span className="cmd-pill">
                  <span className="pill-dot yellow" />
                  {queuedCount} queued
                </span>
              )}
              {roomRole === 'owner' && (
                <form onSubmit={handleInviteTeammate} style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', marginLeft: 'auto' }}>
                  <input
                    type="email"
                    value={inviteEmail}
                    onChange={(e) => setInviteEmail(e.target.value)}
                    placeholder="Invite teammate email"
                    aria-label="Invite teammate email"
                    style={{ fontSize: '12px', padding: '4px 8px', borderRadius: '6px', border: '1px solid rgba(255,255,255,0.16)', background: 'transparent', color: 'inherit' }}
                  />
                  <button type="submit" className="cmd-pill" style={{ cursor: 'pointer' }}>
                    Invite
                  </button>
                  {inviteFeedback && (
                    <span style={{ fontSize: '12px', color: inviteFeedback.type === 'error' ? '#f87171' : '#4ade80' }}>
                      {inviteFeedback.text}
                    </span>
                  )}
                </form>
              )}
            </div>
          )}
        </header>

        {/* ── Body ── */}
        <div className="chat-body">
          {!activeRoom ? (
            <div className="join-prompt">
              <div className="join-prompt-card">
                <div className="join-prompt-icon">✦</div>
                <h2 className="join-prompt-title">Join a Room</h2>
                <p className="join-prompt-subtitle">Enter a room ID to start collaborating with your team</p>
                <div className="join-prompt-input-group">
                  <input
                    type="text"
                    className="join-prompt-input"
                    value={roomInput}
                    onChange={(e) => setRoomInput(e.target.value)}
                    placeholder="e.g. project-alpha"
                    onKeyDown={(e) => e.key === 'Enter' && handleJoinRoom()}
                  />
                  <button type="button" className="join-prompt-btn" onClick={handleJoinRoom}>
                    Join Room
                  </button>
                </div>
                {roomJoinFeedback && (
                  <p
                    role="status"
                    style={{
                      marginTop: '10px',
                      fontSize: '13px',
                      color: roomJoinFeedback.type === 'error' ? '#f87171' : '#4ade80',
                    }}
                  >
                    {roomJoinFeedback.text}
                  </p>
                )}
              </div>
            </div>
          ) : (
            <div className="chat-main">
              <AnimatedBackground />
              <div className="conversation-column">
                <div className="message-list" ref={messageListRef} onScroll={handleScroll}>
                  {loadingMessages ? (
                    <div className="empty-state">Loading messages...</div>
                  ) : messageError ? (
                    <div className="empty-state">{messageError}</div>
                  ) : messages.length > 0 ? (
                    messages.map((msg, idx) => {
                      const isMine = msg.sender_id === currentUserId;
                      const prevMsg = idx > 0 ? messages[idx - 1] : null;
                      const getMsgTime = (m) => {
                        if (!m) return null;
                        const raw = m.created_at || m.timestamp;
                        if (!raw) return null;
                        const t = new Date(raw).getTime();
                        return isNaN(t) ? null : t;
                      };
                      const tMsg = getMsgTime(msg);
                      const tPrev = getMsgTime(prevMsg);
                      const isRecent = (tMsg !== null && tPrev !== null) ? Math.abs(tMsg - tPrev) < 120000 : true;
                      const isSameSender = Boolean(
                        prevMsg && (
                          (msg.sender_id && prevMsg.sender_id && msg.sender_id === prevMsg.sender_id) ||
                          (msg.sender_name && prevMsg.sender_name && msg.sender_name === prevMsg.sender_name)
                        )
                      );
                      const groupedWithPrev = Boolean(
                        prevMsg &&
                        isSameSender &&
                        !msg.isStreaming &&
                        !prevMsg.isStreaming &&
                        isRecent
                      );
                      return (
                        <MessageBubble
                          key={msg.id ?? `${msg.created_at || msg.timestamp}-${msg.text}`}
                          message={msg}
                          isOwnMessage={isMine}
                          groupedWithPrev={groupedWithPrev}
                        />
                      );
                    })
                  ) : (
                    <div className="empty-state">
                      <div className="empty-state-icon">✦</div>
                      <h2 className="empty-title">Welcome to #{activeRoom}</h2>
                      <p className="empty-subtitle">No messages yet. Start the conversation.</p>
                    </div>
                  )}
                  {Object.values(streamingMessages).map(streamMsg => (
                    <MessageBubble
                      key={`stream-${streamMsg.id}`}
                      message={streamMsg}
                      isOwnMessage={false}
                    />
                  ))}
                  {isThinking && (
                    <div className="ai-thinking">
                      <span>ThinkRoom AI is processing</span>
                      <div className="thinking-dots">
                        <span></span><span></span><span></span>
                      </div>
                    </div>
                  )}
                </div>

                {showNewMessageIndicator && (
                  <button
                    type="button"
                    className="new-messages-indicator"
                    onClick={() => scrollToBottom(true)}
                  >
                    New Messages ↓
                  </button>
                )}
              </div>
            </div>
          )}
        </div>

        {/* ── Floating Composer ── */}
        {activeRoom && (
          <div className="composer-area">
            <ChatInput
              onSendMessage={handleSendMessage}
              socket={joinedRoomSocket}
              roomId={activeRoom}
              userName={currentUserNameRef.current}
              placeholder="Message ThinkRoom AI..."
            />
          </div>
        )}

        <Suspense fallback={<div className="ai-workspace-loading">Loading AI Workspace...</div>}>
          <AITaskWorkspace socket={joinedRoomSocket} roomId={activeRoom} />
        </Suspense>

        {showMemoryDebug && memoryDebugInfo && (
          <div className="memory-debug-panel">
            <div className="memory-debug-header">
              <h3 className="memory-debug-title">🧠 Room Memory</h3>
              <button className="memory-debug-close" onClick={() => setShowMemoryDebug(false)}>✕</button>
            </div>
            <div className="memory-debug-meta">
              <strong>Tokens:</strong> {memoryDebugInfo.tokenCount} &middot;
              <strong>Updated:</strong> {new Date(memoryDebugInfo.updatedAt).toLocaleTimeString()}
            </div>
            <pre className="memory-debug-content">{memoryDebugInfo.contextString}</pre>
          </div>
        )}
      </div>
    </div>
  );
}
