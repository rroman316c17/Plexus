import { getToken } from './auth.js';

export const API_URL = import.meta.env.VITE_API_URL || 'http://localhost:3000';

export class ApiError extends Error {
  constructor(message, status, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export async function api(path, options = {}) {
  const token = getToken();
  const headers = new Headers(options.headers || {});
  if (token) headers.set('Authorization', `Bearer ${token}`);
  if (options.body && !(options.body instanceof FormData)) headers.set('Content-Type', 'application/json');
  const response = await fetch(`${API_URL}${path}`, { ...options, headers, cache: 'no-store' });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new ApiError(payload.error || `Ошибка HTTP ${response.status}`, response.status, payload.code);
  return payload;
}

export function json(method, body) {
  return { method, body: JSON.stringify(body) };
}

// Fetch does not expose upload progress. Use XMLHttpRequest only for multipart
// messages; the browser supplies the multipart boundary automatically.
export function uploadMultipart(path, body, { signal, onProgress } = {}) {
  return new Promise((resolve, reject) => {
    const aborted = () => new DOMException('Загрузка прервана', 'AbortError');
    if (signal?.aborted) { reject(aborted()); return; }
    const xhr = new XMLHttpRequest();
    const abort = () => xhr.abort();
    const cleanup = () => signal?.removeEventListener('abort', abort);
    xhr.upload.onprogress = event => onProgress?.(event.lengthComputable
      ? Math.min(100, Math.floor(event.loaded * 100 / event.total)) : null);
    xhr.onload = () => {
      cleanup();
      const payload = xhr.response ?? {};
      if (xhr.status >= 200 && xhr.status < 300) resolve(payload);
      else reject(new ApiError(payload.error || `Ошибка HTTP ${xhr.status}`, xhr.status, payload.code));
    };
    xhr.onerror = () => { cleanup(); reject(new Error('Ошибка загрузки файла')); };
    xhr.onabort = () => { cleanup(); reject(aborted()); };
    signal?.addEventListener('abort', abort, { once: true });
    try {
      xhr.open('POST', `${API_URL}${path}`);
      xhr.responseType = 'json';
      const token = getToken();
      if (token) xhr.setRequestHeader('Authorization', `Bearer ${token}`);
      xhr.send(body);
    } catch (error) { cleanup(); reject(error); }
  });
}

export async function downloadAttachment(id, signal) {
  const token = getToken();
  const headers = new Headers();
  if (token) headers.set('Authorization', `Bearer ${token}`);
  const response = await fetch(`${API_URL}/api/attachments/${encodeURIComponent(id)}/download`, {
    headers, signal, cache: 'no-store',
  });
  if (!response.ok) {
    const payload = await response.json().catch(() => ({}));
    throw new ApiError(payload.error || `Ошибка HTTP ${response.status}`, response.status, payload.code);
  }
  return response.blob();
}
