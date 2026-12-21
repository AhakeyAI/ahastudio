import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './styles/tokens.css';
import './components/ui/ui.css';
import './styles.css';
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
