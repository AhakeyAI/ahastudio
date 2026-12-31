// A question or a report the app itself puts into a widget's card: set apart from the page, which cannot draw it.

import type { ReactNode } from 'react';
import './widgets.css';

export function WidgetNotice({ label, tone, icon, title, children, actions }: {
  label: string;
  tone: 'ask' | 'danger';
  icon: ReactNode;
  title: string;
  children: ReactNode;
  actions: ReactNode;
}) {
  return (
    <div className={`aha-widget-notice is-${tone}`} role="group" aria-label={label}>
      <span className="aha-widget-notice-icon" aria-hidden="true">{icon}</span>
      <div className="aha-widget-notice-main">
        <span className="aha-widget-notice-title">{title}</span>
        <div className="aha-widget-notice-text">{children}</div>
        <div className="aha-widget-actions-row">{actions}</div>
      </div>
    </div>
  );
}
