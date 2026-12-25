// @ts-nocheck
import { API_BASE_URL } from '../apiConfig';
import { ApiError, classifyMessageApiError, createHttpError } from './messageError.js';
const BASE_URL = API_BASE_URL;

export { ApiError, classifyMessageApiError, createHttpError };

export const fetchMessagesApi = async (token, roomId) => {
  const headers = {};
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  const queryParams = roomId ? `?roomId=${encodeURIComponent(roomId)}` : '';

  let response;
  try {
    response = await fetch(`${BASE_URL}/api/messages${queryParams}`, {
      headers,
    });
  } catch (err) {
    if (err instanceof TypeError) {
      throw new ApiError(
        'Unable to connect right now. The server may be waking up; please try again shortly.',
        { status: 0, isNetworkError: true, code: 'NETWORK_ERROR' }
      );
    }
    throw err;
  }

  const payload = await response.json().catch(() => null);

  if (!response.ok) {
    throw createHttpError(response.status, payload, 'Unable to load messages');
  }

  if (!payload?.success) {
    throw new ApiError(payload?.message || 'Unable to load messages', {
      status: response.status,
      isNetworkError: false,
      code: 'API_FAILURE',
    });
  }

  return payload.data || [];
};

export const sendMessageApi = async (text, sender_id, token = null, sender_name = 'Anonymous', room_id = null, id = null) => {
  const headers = {
    'Content-Type': 'application/json',
  };

  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  let response;
  try {
    response = await fetch(`${BASE_URL}/api/messages`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        id,
        text,
        sender_id,
        sender_name,
        room_id
      }),
    });
  } catch (err) {
    if (err instanceof TypeError) {
      throw new ApiError(
        'Unable to connect right now. The server may be waking up; please try again shortly.',
        { status: 0, isNetworkError: true, code: 'NETWORK_ERROR' }
      );
    }
    throw err;
  }

  const payload = await response.json().catch(() => null);

  if (!response.ok) {
    throw createHttpError(response.status, payload, 'Unable to send message');
  }

  if (!payload?.success) {
    throw new ApiError(payload?.message || 'Unable to send message', {
      status: response.status,
      isNetworkError: false,
      code: 'API_FAILURE',
    });
  }

  return payload.data;
};
