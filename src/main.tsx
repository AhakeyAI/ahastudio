import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './styles/tokens.css';
import './components/ui/ui.css';
import './styles.css';
import { launcherPrefs } from './lib/launcher-catalog';
import { bindDocumentAppearance } from './lib/document-theme';
import { terminalSessionStore } from './lib/terminal-session-store';
import { AppErrorBoundary } from './components/AppErrorBoundary';
import { App } from './App';
import { SettingsWindow } from './components/SettingsWindow';
import { ToastViewport } from './components/ToastViewport';
import { TitleTooltips, TooltipProvider } from './components/ui';

const params = new URLSearchParams(window.location.search);
const isSettingsView = params.get('view') === 'settings';

bindDocumentAppearance(terminalSessionStore);

// Only the main renderer owns rooms. Its launcher store also observes writes
// from the settings window. Subscribe once across both mutually exclusive shells.
if (!isSettingsView) {
  const syncRooms = () => {
    const { defaultOrchestratorCli: value, disabledClis } = launcherPrefs.getSnapshot();
    void window.vibeMeet.artifacts.roomAction({ op: 'preferredCli', value, disabledClis });
  };
  launcherPrefs.subscribe(syncRooms);
  syncRooms();
  window.vibeMeet.orchestrationSettings?.onChanged(syncRooms);
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <TooltipProvider>
      <AppErrorBoundary>
        {isSettingsView ? <SettingsWindow /> : <App />}
      </AppErrorBoundary>
      <ToastViewport />
      <TitleTooltips />
    </TooltipProvider>
  </StrictMode>,
);
