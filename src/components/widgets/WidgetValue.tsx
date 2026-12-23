// What a widget sends, as the person reads it: before they agree (the confirm bar) and as the message it became.

import { LayoutDashboard } from 'lucide-react';
import { widgetValueFields, widgetValueText } from '../../lib/widget-bridge';
import './widgets.css';

export function WidgetValue({ json }: { json: string }) {
  const fields = widgetValueFields(json);
  if (!fields) {
    const text = typeof JSON.parse(json) === 'string';
    return <pre className={`aha-widget-value${text ? ' is-text' : ''}`} tabIndex={0}>{widgetValueText(json)}</pre>;
  }
  return (
    <dl className="aha-widget-fields" tabIndex={0}>
      {fields.map(({ name, text }) => <div key={name}><dt>{name}</dt><dd>{text}</dd></div>)}
    </dl>
  );
}

export function WidgetSentValue({ sent }: { sent: { name: string; version: number; json: string } }) {
  return (
    <div className="aha-widget-sent">
      <span className="aha-widget-sent-from"><LayoutDashboard size={12} aria-hidden="true" />来自组件「{sent.name}」<span className="tnum">第 {sent.version} 版</span></span>
      <WidgetValue json={sent.json} />
    </div>
  );
}
