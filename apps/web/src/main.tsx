import '@fontsource-variable/inter';
import './styles/tokens.css';
import './styles/app.css';

import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { CloudPoller, takeViewKeyFromPage } from './connection/cloud';
import { useCloudTransport, type LiveLink } from './connection/link';
import { LiveSocket } from './connection/socket';
import { LiveContext } from './state/hooks';
import { setCloudMode } from './state/mode';
import { Store } from './state/store';

// On the laptop (localhost): the WebSocket. On the family link (any other host, or `?cloud=1`):
// poll the site's own /api/state with the view key from the link.
const cloud = useCloudTransport(window.location.hostname, window.location.search);
setCloudMode(cloud);

const store = new Store();
const socket: LiveLink = cloud ? new CloudPoller(store, takeViewKeyFromPage()) : new LiveSocket(store);
socket.start();

// Development only (not in the production build): lets a tester pause the socket and inject
// messages from the browser console to see every state, e.g. `__wth.socket.stop()`.
if (import.meta.env.DEV) {
  (window as unknown as { __wth: unknown }).__wth = { store, socket };
}

const root = document.getElementById('root');
if (!root) throw new Error('#root is missing from index.html');

createRoot(root).render(
  <StrictMode>
    <LiveContext.Provider value={{ store, socket }}>
      <App />
    </LiveContext.Provider>
  </StrictMode>,
);
