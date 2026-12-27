// Browser entry: self-hosted Excalidraw assets (fonts served from /fonts).
import React from 'react';
import { createRoot } from 'react-dom/client';
import '@excalidraw/excalidraw/index.css';
import './styles.css';
import { App } from './app.tsx';

// Excalidraw loads its fonts from `${EXCALIDRAW_ASSET_PATH}fonts/...`; the build
// copies the package's fonts to packages/browser/dist/fonts.
window.EXCALIDRAW_ASSET_PATH = '/';

const rootEl = document.getElementById('root');
if (rootEl) {
  createRoot(rootEl).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>,
  );
}
