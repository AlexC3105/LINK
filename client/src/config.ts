// EXPO_PUBLIC_API_URL is fixed at build time. "same-origin" serves the API from the page's own origin.
const configured = process.env.EXPO_PUBLIC_API_URL;

export const API_BASE_URL =
  configured === 'same-origin'
    ? typeof window !== 'undefined'
      ? window.location.origin
      : ''
    : configured || 'http://127.0.0.1:3001';

/** Random version 4 UUID for client message ids. */
export function newId(): string {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === 'function') return c.randomUUID();
  const b = new Uint8Array(16);
  c.getRandomValues(b);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
