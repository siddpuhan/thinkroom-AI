/** Mark a socket room ready only after the server confirms membership and join. */
export function requestAuthorizedSocketJoin(socket, roomId, isCurrent, onAccepted, onRejected) {
  if (!socket?.connected || !roomId) return false;
  socket.emit('join-room', roomId, (ack) => {
    if (!isCurrent(socket, roomId)) return;
    if (ack?.success && ack.roomId === roomId) {
      onAccepted(roomId);
    } else {
      onRejected(ack?.error || 'Unauthorized room access.');
    }
  });
  return true;
}
