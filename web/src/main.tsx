import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { CallPanelDemo } from './dev/CallPanelDemo';
import { ActionGateDemo } from './dev/ActionGateDemo';
import { VoiceProviderDemo } from './dev/VoiceProviderDemo';
import './styles/tokens.css';
import './styles/base.css';
import './styles/shell.css';
import './styles/chat.css';
import './styles/cards.css';
import './styles/details.css';
import './styles/modals.css';
import './styles/viewer.css';
import './styles/voice.css';
import './styles/refinements.css';
import './styles/repairs.css';
import './styles/mobile.css';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    {location.hash === '#call-panel-demo' ? <CallPanelDemo /> : location.hash === '#action-gate-demo' ? <ActionGateDemo /> : location.hash === '#voice-provider-demo' ? <VoiceProviderDemo /> : <App />}
  </StrictMode>,
);

if ('serviceWorker' in navigator && import.meta.env.PROD) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/service-worker.js', { updateViaCache: 'none' }).then((registration) => {
      void registration.update();
    }).catch((error) => {
      console.warn('[pwa] service worker registration failed', error);
    });
  });
}
