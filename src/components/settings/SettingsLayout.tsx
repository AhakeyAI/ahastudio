import { useId, type ReactNode } from 'react';
import { Switch, cx } from '../ui';

/** One settings page: title, one line about what it covers, and optional page-level actions. */
export function SettingsPage({ title, description, actions, className, children }: {
  title: string;
  description?: ReactNode;
  actions?: ReactNode;
  className?: string;
  children?: ReactNode;
}) {
  return (
    <div className={cx('settings-page', className)}>
      <header className="settings-page-head">
        <div>
          <h2>{title}</h2>
          {description && <p>{description}</p>}
        </div>
        {actions && <div className="settings-page-actions">{actions}</div>}
      </header>
      {children}
    </div>
  );
}

/** Related rows in one card. `footer` sits below the card, for facts that cover the whole group. */
export function SettingsGroup({ title, description, actions, footer, settingId, bare = false, className, children }: {
  title?: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  footer?: ReactNode;
  settingId?: string;
  /** No card: the children bring their own surfaces. */
  bare?: boolean;
  className?: string;
  children?: ReactNode;
}) {
  const titleId = useId();
  return (
    <section className={cx('settings-group', className)} aria-labelledby={title ? titleId : undefined} data-setting-id={settingId}>
      {(title || actions) && (
        <div className="settings-group-head">
          <div>
            {title && <h3 id={titleId}>{title}</h3>}
            {description && <p>{description}</p>}
          </div>
          {actions && <div className="settings-group-actions">{actions}</div>}
        </div>
      )}
      {bare ? children : <div className="settings-group-card">{children}</div>}
      {footer && <p className="settings-group-foot">{footer}</p>}
    </section>
  );
}

/** Title and a short explanation on the left, the control on the right. */
export function SettingsRow({ title, description, htmlFor, settingId, stacked = false, error, className, children }: {
  title: ReactNode;
  description?: ReactNode;
  htmlFor?: string;
  settingId?: string;
  /** Puts the control below the text at full width. */
  stacked?: boolean;
  error?: string | null;
  className?: string;
  children?: ReactNode;
}) {
  return (
    <div className={cx('settings-row', className)} data-setting-id={settingId} data-stacked={stacked || undefined}>
      <div className="settings-row-text">
        {htmlFor ? <label htmlFor={htmlFor} className="settings-row-title">{title}</label> : <div className="settings-row-title">{title}</div>}
        {description && <p className="settings-row-desc">{description}</p>}
        {error && <p className="settings-row-error" role="alert">{error}</p>}
      </div>
      {children && <div className="settings-row-control">{children}</div>}
    </div>
  );
}

export function SettingsSwitchRow({ title, description, settingId, checked, disabled, onCheckedChange }: {
  title: string;
  description?: ReactNode;
  settingId?: string;
  checked: boolean;
  disabled?: boolean;
  onCheckedChange: (checked: boolean) => void;
}) {
  const id = useId();
  return (
    <SettingsRow title={title} description={description} htmlFor={id} settingId={settingId}>
      <Switch id={id} checked={checked} disabled={disabled} onCheckedChange={onCheckedChange} />
    </SettingsRow>
  );
}
