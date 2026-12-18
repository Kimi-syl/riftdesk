import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';

import '@fontsource-variable/space-grotesk';
import '@fontsource-variable/jetbrains-mono';

import './styles.css';
import { App } from './App';

const rootEl = document.getElementById('root');
if (!rootEl) throw new Error('RiftDesk: #root element is missing from index.html');

createRoot(rootEl).render(
  <StrictMode>
    <App />
  </StrictMode>,
);

// App-shell service worker (production only — a dev SW would cache stale modules).
if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    void navigator.serviceWorker
      .register(`${import.meta.env.BASE_URL}sw.js`, { scope: import.meta.env.BASE_URL })
      .catch(() => {
        /* Offline shell is best-effort; the app still works online. */
      });
  });
}
