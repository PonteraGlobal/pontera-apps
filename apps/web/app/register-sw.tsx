'use client';
import { useEffect } from 'react';
/** Registers the offline helper (production builds only, so development hot-reload is not affected). */
export function RegisterSw() {
  useEffect(() => { if (process.env.NODE_ENV === 'production' && 'serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => undefined); }, []);
  return null;
}
