import { getAccessToken, WORKER_API_URL } from './supabase';

export function isWorkerConfigured(): boolean {
  return Boolean(WORKER_API_URL);
}

export async function workerFetch<T = unknown>(
  endpoint: string,
  options: RequestInit = {}
): Promise<T> {
  if (!WORKER_API_URL) {
    throw new Error('لم يتم ضبط رابط الـ Bot Worker (VITE_WORKER_API_URL) بعد');
  }
  const token = await getAccessToken();
  const headers = new Headers(options.headers || {});
  if (token) headers.set('Authorization', `Bearer ${token}`);
  if (options.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const res = await fetch(`${WORKER_API_URL}${endpoint}`, {
    ...options,
    headers,
  });

  if (!res.ok) {
    const errJson = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
    throw new Error(errJson.error || `HTTP ${res.status}`);
  }
  return (await res.json()) as T;
}

export async function workerDownloadExcel(
  endpoint: string,
  filename: string,
  idsOrBody: string[] | Record<string, unknown> = []
): Promise<void> {
  if (!WORKER_API_URL) {
    throw new Error('لم يتم ضبط رابط الـ Bot Worker (VITE_WORKER_API_URL) بعد');
  }
  const token = await getAccessToken();
  const payload = Array.isArray(idsOrBody) ? { ids: idsOrBody } : idsOrBody;
  const res = await fetch(`${WORKER_API_URL}${endpoint}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    throw new Error(`فشل تصدير ملف الإكسل (HTTP ${res.status})`);
  }

  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}
