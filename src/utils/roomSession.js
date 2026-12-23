export function clearRoomScopedStorage(storage = typeof window !== 'undefined' ? window.localStorage : null) {
  if (!storage || typeof storage.removeItem !== 'function') return;
  storage.removeItem('roomId');
}

export function resetRoomUiState({
  socket,
  activeRoomRef,
  setActiveRoom,
  setRoomInput,
  setRoomRole,
  setRoomJoinFeedback,
  setInviteFeedback,
  setMessages,
  setMessageError,
  resetTaskWorkspace,
  resetChatState,
  storage,
}) {
  const currentRoom = activeRoomRef?.current;
  if (currentRoom && socket && typeof socket.emit === 'function') {
    socket.emit('leave-room', currentRoom);
  }
  if (activeRoomRef) {
    activeRoomRef.current = '';
  }
  setActiveRoom?.('');
  setRoomInput?.('');
  setRoomRole?.(null);
  setRoomJoinFeedback?.(null);
  setInviteFeedback?.(null);
  setMessages?.([]);
  setMessageError?.('');
  resetTaskWorkspace?.();
  resetChatState?.();
  clearRoomScopedStorage(storage);
}

export async function performSignOut({
  socket,
  activeRoomRef,
  resetUiState,
  setSocketInstance,
  socketRef,
  signOut,
  navigate,
}) {
  resetUiState();
  const activeSocket = socketRef?.current || socket;
  if (activeSocket && typeof activeSocket.disconnect === 'function') {
    activeSocket.disconnect();
  }
  if (socketRef) {
    socketRef.current = null;
  }
  setSocketInstance?.(null);
  if (activeRoomRef) {
    activeRoomRef.current = '';
  }

  try {
    if (typeof signOut === 'function') {
      await signOut();
    }
  } finally {
    if (typeof navigate === 'function') {
      navigate('/');
    }
  }
}
