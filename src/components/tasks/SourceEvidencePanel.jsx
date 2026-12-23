"use client";
import React, { memo, useCallback, useEffect, useRef, useState } from 'react';
import { loadItemSources } from '../../store/sourceEvidenceActions';

const INITIAL_STATE = {
  loading: false,
  error: null,
  sources: [],
  unavailableCount: 0,
  loaded: false,
};

function formatSourceTime(value) {
  if (!value) return '';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

export const SourceEvidencePanel = memo(({
  itemType,
  itemId,
  socket,
  roomId,
  buttonClassName = 'ai-task-action-btn',
}) => {
  const [isOpen, setIsOpen] = useState(false);
  const [evidenceState, setEvidenceState] = useState(INITIAL_STATE);
  const cancelRef = useRef(null);

  const fetchEvidence = useCallback(() => {
    if (cancelRef.current) {
      cancelRef.current();
    }
    cancelRef.current = loadItemSources({
      socket,
      roomId,
      itemType,
      itemId,
      setState: setEvidenceState,
    });
  }, [socket, roomId, itemType, itemId]);

  useEffect(() => {
    setIsOpen(false);
    setEvidenceState(INITIAL_STATE);
    return () => {
      if (cancelRef.current) {
        cancelRef.current();
        cancelRef.current = null;
      }
    };
  }, [roomId, itemType, itemId]);

  const handleToggle = useCallback((e) => {
    e.stopPropagation();
    setIsOpen((prev) => {
      const next = !prev;
      if (next && !evidenceState.loaded && !evidenceState.loading) {
        fetchEvidence();
      }
      return next;
    });
  }, [evidenceState.loaded, evidenceState.loading, fetchEvidence]);

  return (
    <div style={{ marginTop: '6px' }} onClick={(e) => e.stopPropagation()}>
      <button
        type="button"
        className={buttonClassName}
        onClick={handleToggle}
        aria-expanded={isOpen}
      >
        {isOpen ? 'Hide evidence' : 'Source evidence'}
      </button>

      {isOpen && (
        <div
          style={{
            marginTop: '8px',
            padding: '8px 10px',
            borderRadius: '8px',
            background: 'rgba(15, 23, 42, 0.45)',
            border: '1px solid rgba(148, 163, 184, 0.22)',
            fontSize: '0.76rem',
            lineHeight: 1.4,
          }}
        >
          {evidenceState.loading && (
            <div style={{ color: '#94a3b8' }}>Loading source evidence...</div>
          )}

          {!evidenceState.loading && evidenceState.error && (
            <div role="alert" style={{ color: '#fca5a5', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
              <span>{evidenceState.error}</span>
              <button
                type="button"
                className={buttonClassName}
                onClick={fetchEvidence}
              >
                Retry
              </button>
            </div>
          )}

          {!evidenceState.loading && !evidenceState.error && evidenceState.loaded && evidenceState.sources.length === 0 && (
            <div style={{ color: '#94a3b8' }}>
              {evidenceState.unavailableCount > 0
                ? 'Linked source message is unavailable or was deleted.'
                : 'No linked source messages for this item.'}
            </div>
          )}

          {!evidenceState.loading && !evidenceState.error && evidenceState.sources.length > 0 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
              {evidenceState.sources.map((src) => {
                const timeLabel = formatSourceTime(src.created_at);
                return (
                  <div
                    key={src.id}
                    style={{
                      padding: '6px 8px',
                      borderRadius: '6px',
                      background: 'rgba(30, 41, 59, 0.55)',
                      border: '1px solid rgba(148, 163, 184, 0.14)',
                    }}
                  >
                    <div style={{ display: 'flex', justifyContent: 'space-between', gap: '8px', color: '#cbd5e1', fontWeight: 600, marginBottom: '2px' }}>
                      <span>{src.sender_name || 'Unknown'}</span>
                      {timeLabel && <span style={{ color: '#94a3b8', fontWeight: 400 }}>{timeLabel}</span>}
                    </div>
                    <div style={{ color: '#e2e8f0', wordBreak: 'break-word' }}>
                      {src.preview || '(empty message)'}
                    </div>
                  </div>
                );
              })}
              {evidenceState.unavailableCount > 0 && (
                <div style={{ color: '#94a3b8', fontSize: '0.72rem' }}>
                  {evidenceState.unavailableCount} additional source message{evidenceState.unavailableCount === 1 ? ' is' : 's are'} unavailable or deleted.
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
});

SourceEvidencePanel.displayName = 'SourceEvidencePanel';
