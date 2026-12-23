export function mergeDecisionUpdate(existing, decision) {
  const key = decision.id || decision.decision_id;
  const previousId = decision.supersedes_decision_id;
  const decisions = { ...existing, [key]: decision };
  if (previousId && existing[previousId]) {
    decisions[previousId] = { ...existing[previousId], state: 'superseded' };
  }
  return decisions;
}

export function handleGetDecisionsResponse(
  response,
  { setDecisions, setDecisionsLoading, setDecisionsError }
) {
  if (response?.success && Array.isArray(response.decisions)) {
    setDecisions(response.decisions);
    return;
  }
  setDecisionsLoading(false);
  setDecisionsError(response?.error || 'Failed to load decisions.');
}

export function submitDecisionStateUpdate({
  socket,
  roomId,
  decisionId,
  nextState,
  currentDecision,
  pendingId,
  setPendingId,
  setDecisionsError,
  upsertDecision,
  timeoutMs = 10000,
}) {
  if (!socket || !roomId || !decisionId || pendingId) return false;
  if (!currentDecision || currentDecision.state === 'superseded') return false;

  let settled = false;
  setDecisionsError(null);
  setPendingId(decisionId);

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
    setDecisionsError('Disconnected before decision update completed.');
  };

  const timer = setTimeout(() => {
    if (settled) return;
    settled = true;
    cleanup();
    setPendingId(null);
    setDecisionsError('Decision update timed out. Please retry.');
  }, timeoutMs);

  if (typeof socket.on === 'function') {
    socket.on('disconnect', handleDisconnect);
  }

  socket.emit('update_decision_state', { decisionId, state: nextState, roomId }, (ack) => {
    if (settled) return;
    settled = true;
    cleanup();
    setPendingId(null);
    if (ack?.success && ack.decision) {
      upsertDecision(ack.decision);
    } else {
      // Do not overwrite newer real-time decision_updated state from other users on failure.
      setDecisionsError(ack?.error || 'Failed to update decision state.');
    }
  });

  return true;
}
