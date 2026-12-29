import { StrictMode, Suspense, lazy } from 'react';
import { createRoot } from 'react-dom/client';
import './styles/tokens.css';
import './components/ui/ui.css';
import './styles.css';
// Recovered references can appear before the lazy editor is opened.
import './components/markup/markup.css';
import { bindDocumentAppearance } from './lib/document-theme';
import { terminalSessionStore } from './lib/terminal-session-store';
import { AppErrorBoundary } from './components/AppErrorBoundary';
import { ToastViewport } from './components/ToastViewport';
import { TitleTooltips, TooltipProvider } from './components/ui';

const LazyApp = lazy(() => import('./App').then((m) => ({ default: m.App })));
const LazySettingsWindow = lazy(() => import('./components/SettingsWindow').then((m) => ({ default: m.SettingsWindow })));

const params = new URLSearchParams(window.location.search);
const isSettingsView = params.get('view') === 'settings';

bindDocumentAppearance(terminalSessionStore);

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <TooltipProvider>
      <AppErrorBoundary>
        <Suspense fallback={null}>
          {isSettingsView ? <LazySettingsWindow /> : <LazyApp />}
        </Suspense>
      </AppErrorBoundary>
      <ToastViewport />
      <TitleTooltips />
    </TooltipProvider>
  </StrictMode>,
);
