function emitReliableTaskMutation({
  socket,
  eventName,
  payload,
  taskId,
  pendingId,
  setPendingId,
  setTasksError,
  upsertTask,
  onSuccess,
  timeoutMessage,
  disconnectMessage,
  fallbackError,
  timeoutMs = 10000,
}) {
  if (!socket || !payload?.roomId || !taskId || pendingId) return false;

  let settled = false;
  setTasksError(null);
  setPendingId(taskId);

  const cleanup = () => {
    clearTimeout(timer);
    if (typeof socket.off === 'function') {
      socket.off('disconnect', handleDisconnect);
    }
  };

  const handleDisconnect = () => {
    if (settled) return;
    settled = true;
    cleanup();
    setPendingId(null);
    setTasksError(disconnectMessage);
  };

  const timer = setTimeout(() => {
    if (settled) return;
    settled = true;
    cleanup();
    setPendingId(null);
    setTasksError(timeoutMessage);
  }, timeoutMs);

  if (typeof socket.on === 'function') {
    socket.on('disconnect', handleDisconnect);
  }

  socket.emit(eventName, payload, (ack) => {
    if (settled) return;
    settled = true;
    cleanup();
    setPendingId(null);
    if (ack?.success && ack.task) {
      upsertTask(ack.task);
      if (typeof onSuccess === 'function') onSuccess(ack.task);
    } else {
      // Do not overwrite newer real-time task_updated state from other users on failure.
      setTasksError(ack?.error || fallbackError);
    }
  });

  return true;
}

export function submitTaskStatusUpdate({
  socket,
  roomId,
  taskId,
  nextStatus,
  pendingId,
  setPendingId,
  setTasksError,
  upsertTask,
  timeoutMs = 10000,
}) {
  return emitReliableTaskMutation({
    socket,
    eventName: 'update_task_status',
    payload: { taskId, status: nextStatus, roomId },
    taskId,
    pendingId,
    setPendingId,
    setTasksError,
    upsertTask,
    timeoutMessage: 'Task status update timed out. Please retry.',
    disconnectMessage: 'Disconnected before task status update completed.',
    fallbackError: 'Failed to update task status.',
    timeoutMs,
  });
}

export function submitTaskDetailsUpdate({
  socket,
  roomId,
  taskId,
  updates,
  pendingId,
  setPendingId,
  setTasksError,
  upsertTask,
  onSuccess = undefined,
  timeoutMs = 10000,
}) {
  return emitReliableTaskMutation({
    socket,
    eventName: 'update_task',
    payload: { taskId, roomId, ...updates },
    taskId,
    pendingId,
    setPendingId,
    setTasksError,
    upsertTask,
    onSuccess,
    timeoutMessage: 'Task save timed out. Please retry.',
    disconnectMessage: 'Disconnected before task save completed.',
    fallbackError: 'Failed to save task.',
    timeoutMs,
  });
}
