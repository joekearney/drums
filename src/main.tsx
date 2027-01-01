import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './index.css';
import { App } from './App';
import { PlatformProvider, createWebPlatform, type PlatformServices } from './platform';
import { isTauriRuntime } from './platform/tauriIpc';

const rootEl = document.getElementById('root');
if (!rootEl) {
  throw new Error('Root element #root not found');
}

const root = createRoot(rootEl);

function renderApp(platform: PlatformServices) {
  root.render(
    <StrictMode>
      <PlatformProvider platform={platform}>
        <App />
      </PlatformProvider>
    </StrictMode>,
  );
}

if (isTauriRuntime()) {
  void import('./platform/tauriPlatform')
    .then(({ createTauriPlatform }) => createTauriPlatform())
    .then(renderApp)
    .catch(() => {
      renderApp(createWebPlatform());
    });
} else {
  renderApp(createWebPlatform());
}
