/**
 * Check only the public health endpoint. Never invokes authentication or AI.
 * @param {string} baseUrl
 * @param {AbortSignal} signal
 * @param {typeof fetch} request
 */
export async function checkBackendReadiness(baseUrl, signal, request = fetch) {
  const response = await request(baseUrl.replace(/\/$/, '') + '/api/ping', {
    method: 'GET',
    cache: 'no-store',
    credentials: 'omit',
    signal,
  });
  if (!response.ok) throw new Error('BACKEND_UNAVAILABLE');
  const payload = await response.json();
  if (payload?.status !== 'ok') throw new Error('BACKEND_UNAVAILABLE');
}
