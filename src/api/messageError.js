export class ApiError extends Error {
  constructor(message, { status = 0, isNetworkError = false, code = 'API_ERROR' } = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.isNetworkError = isNetworkError;
    this.code = code;
  }
}

export function classifyMessageApiError(error) {
  if (error?.isNetworkError) {
    return {
      kind: 'network',
      userMessage: 'Unable to connect right now. The server may be waking up; please try again shortly.',
      logLevel: 'warn',
    };
  }
  if (error?.status === 401) {
    return {
      kind: 'auth',
      userMessage: 'Authentication required. Please sign in again.',
      logLevel: 'warn',
    };
  }
  if (error?.status === 403) {
    return {
      kind: 'forbidden',
      userMessage: error?.message || 'Access denied: you are not authorized to access this room.',
      logLevel: 'warn',
    };
  }
  return {
    kind: 'http',
    userMessage: error?.message || 'Unable to load messages.',
    logLevel: 'error',
  };
}

export function createHttpError(status, payload, fallbackPrefix) {
  if (status === 401) {
    return new ApiError(
      payload?.message || 'Authentication required. Please sign in again.',
      { status, isNetworkError: false, code: 'UNAUTHORIZED' }
    );
  }
  if (status === 403) {
    return new ApiError(
      payload?.message || 'Access denied: you are not authorized to access this room.',
      { status, isNetworkError: false, code: 'FORBIDDEN' }
    );
  }
  return new ApiError(
    payload?.message || `${fallbackPrefix} (HTTP ${status})`,
    { status, isNetworkError: false, code: `HTTP_${status}` }
  );
}
