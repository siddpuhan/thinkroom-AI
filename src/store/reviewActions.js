export function handleGetReviewItemsResponse(
  response,
  { setReviewItems, setReviewLoading, setReviewError, append = false }
) {
  if (response?.success && Array.isArray(response.items)) {
    setReviewItems(response.items, {
      total: Number(response.total ?? response.items.length),
      hasMore: Boolean(response.hasMore),
      append,
    });
    return;
  }
  setReviewLoading(false);
  setReviewError(response?.error || 'Failed to load review items.');
}

export function loadReviewItems({
  socket,
  roomId,
  limit = 10,
  offset = 0,
  append = false,
  setReviewItems,
  setReviewLoading,
  setReviewError,
  timeoutMs = 10000,
}) {
  if (!socket || !roomId) {
    setReviewLoading(false);
    setReviewError('Unable to load review items.');
    return () => {};
  }

  let settled = false;
  setReviewLoading(true);
  setReviewError(null);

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
    setReviewLoading(false);
    setReviewError('Disconnected before review items finished loading.');
  };

  const timer = setTimeout(() => {
    if (settled) return;
    settled = true;
    cleanup();
    setReviewLoading(false);
    setReviewError('Timed out loading review items.');
  }, timeoutMs);

  if (typeof socket.on === 'function') {
    socket.on('disconnect', handleDisconnect);
  }

  socket.emit('get_review_items', { roomId, limit, offset }, (response) => {
    if (settled) return;
    settled = true;
    cleanup();
    handleGetReviewItemsResponse(response, {
      setReviewItems,
      setReviewLoading,
      setReviewError,
      append,
    });
  });

  return () => {
    if (settled) return;
    settled = true;
    cleanup();
  };
}

export function submitDismissReviewItem({
  socket,
  roomId,
  reviewItemId,
  pendingId,
  setPendingId,
  setReviewError,
  removeReviewItem,
  timeoutMs = 10000,
}) {
  if (!socket || !roomId || !reviewItemId || pendingId) return false;

  let settled = false;
  setReviewError(null);
  setPendingId(reviewItemId);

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
    setReviewError('Disconnected before review item dismissal completed.');
  };

  const timer = setTimeout(() => {
    if (settled) return;
    settled = true;
    cleanup();
    setPendingId(null);
    setReviewError('Review item dismissal timed out. Please retry.');
  }, timeoutMs);

  if (typeof socket.on === 'function') {
    socket.on('disconnect', handleDisconnect);
  }

  socket.emit('dismiss_review_item', { roomId, reviewItemId }, (ack) => {
    if (settled) return;
    settled = true;
    cleanup();
    setPendingId(null);
    if (ack?.success) {
      removeReviewItem(reviewItemId);
    } else {
      setReviewError(ack?.error || 'Failed to dismiss review item.');
    }
  });

  return true;
}
