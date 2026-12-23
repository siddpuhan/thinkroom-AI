export function loadItemSources({
  socket,
  roomId,
  itemType,
  itemId,
  setState,
  timeoutMs = 10000,
}) {
  if (!socket || !roomId || !itemType || !itemId) {
    setState({
      loading: false,
      error: 'Unable to load source evidence.',
      sources: [],
      unavailableCount: 0,
      loaded: false,
    });
    return () => {};
  }

  let settled = false;
  setState({
    loading: true,
    error: null,
    sources: [],
    unavailableCount: 0,
    loaded: false,
  });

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
    setState({
      loading: false,
      error: 'Disconnected before source evidence finished loading.',
      sources: [],
      unavailableCount: 0,
      loaded: false,
    });
  };

  const timer = setTimeout(() => {
    if (settled) return;
    settled = true;
    cleanup();
    setState({
      loading: false,
      error: 'Source evidence request timed out. Please retry.',
      sources: [],
      unavailableCount: 0,
      loaded: false,
    });
  }, timeoutMs);

  if (typeof socket.on === 'function') {
    socket.on('disconnect', handleDisconnect);
  }

  socket.emit('get_item_sources', { roomId, itemType, itemId }, (ack) => {
    if (settled) return;
    settled = true;
    cleanup();
    if (ack?.success && Array.isArray(ack.sources)) {
      setState({
        loading: false,
        error: null,
        sources: ack.sources,
        unavailableCount: Number(ack.unavailableCount || 0),
        loaded: true,
      });
    } else {
      setState({
        loading: false,
        error: ack?.error || 'Failed to load source evidence.',
        sources: [],
        unavailableCount: 0,
        loaded: false,
      });
    }
  });

  return () => {
    if (settled) return;
    settled = true;
    cleanup();
  };
}
