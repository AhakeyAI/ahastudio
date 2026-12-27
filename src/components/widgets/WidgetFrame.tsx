// One version of a widget in its sandboxed frame.
// Adapted from Pi Roam's html-widgets plugin (https://github.com/earendil-works/pi, apps/roam/plugins/html-widgets/widget-frame.tsx).
// Copyright (c) 2026 Earendil Inc. — MIT License. See THIRD_PARTY_NOTICES.md.

import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { subscribeDocumentActivity } from '../../lib/document-activity';
import { StateFlight, WIDGET_CHANNEL, widgetMessage } from '../../lib/widget-bridge';
import { widgetRecords, widgetsApi, widgetTheme } from '../../lib/widget-client';
import { useStableCallback } from '../../hooks/useStableValue';
import type { WidgetPlace, WidgetStateSnapshot, WidgetWindow } from '../../types';

const ERRORS_PER_LOAD = 20;
const UPDATE_MS = 250;

/** A value the widget wants to hand over; it is told how that went through `settle`. */
export interface WidgetAsk {
  kind: 'send' | 'fill';
  json: string;
  settle: (result: { ok: true } | { ok: false; error: string }) => void;
}

interface Opened { frame: string; url: string; state: WidgetStateSnapshot; windows: WidgetWindow[] }

export function WidgetFrame({ id, name, version, network, workspaceRead, place, height, onHeight, onAsk, onTouched }: {
  id: string;
  name: string;
  version: number;
  /** Fixed when the frame loads, so a change loads it again. */
  network: boolean;
  /** Fixed when the frame loads, like `network`: whether the page gets `aha.workspace`. */
  workspaceRead: boolean;
  place: WidgetPlace;
  /** Pixels; undefined lets CSS size it. */
  height?: number;
  onHeight?: (height: number) => void;
  onAsk: (ask: WidgetAsk) => void;
  onTouched?: () => void;
}) {
  const iframe = useRef<HTMLIFrameElement>(null);
  const [opened, setOpened] = useState<Opened | null>(null);
  const [error, setError] = useState<string | null>(null);
  const theme = useSyncExternalStore(widgetTheme.subscribe, widgetTheme.get, widgetTheme.get);
  const heard = useStableCallback(onAsk);
  const grown = useStableCallback((value: number) => onHeight?.(value));
  const touched = useStableCallback(() => onTouched?.());
  const post = useRef<(message: Record<string, unknown>) => void>(() => {});

  useEffect(() => {
    const api = widgetsApi();
    if (!api) return;
    let live = true;
    let frame: string | null = null;
    let state: WidgetStateSnapshot | null = null;
    let windows: WidgetWindow[] = [];
    // One per loaded document: a page that reloaded itself never gets answers meant for the one before.
    let flight: StateFlight | null = null;
    let sentErrors = new Set<string>();

    const send = (message: Record<string, unknown>) => {
      iframe.current?.contentWindow?.postMessage({ channel: WIDGET_CHANNEL, ...message }, '*');
    };
    post.current = (message) => { if (flight) send(message); };
    const sendWindows = () => send({
      kind: 'presence',
      windows: windows.map(({ frame: one, version: shown, place: where, visible, since, value }) => ({ frame: one, version: shown, place: where, visible, since, value, me: one === frame })),
    });

    const stopEvents = widgetRecords.onEvent((event) => {
      if (event.kind === 'state' && event.id === id) {
        if (state && event.revision < state.revision) return;
        state = { revision: event.revision, value: event.value };
        flight?.push(state);
      } else if (event.kind === 'windows' && event.id === id) {
        windows = event.windows;
        if (flight) sendWindows();
      } else if (event.kind === 'workspace' && event.frame === frame) send({ kind: 'workspace', value: event.value });
      else if (event.kind === 'run' && event.frame === frame) send({ kind: 'run', id: event.call, code: event.code });
    });

    const onMessage = (event: MessageEvent) => {
      if (!frame || !event.source || event.source !== iframe.current?.contentWindow) return;
      const message = widgetMessage(event.data);
      if (!message) return;
      const own = frame;
      // Moving from one frame straight into another fires no blur, so what a frame says while focused counts too.
      if (document.activeElement === iframe.current) touched();
      if (message.kind === 'ready') {
        flight = new StateFlight((value) => send({ kind: 'state', value: value.value, revision: value.revision }));
        sentErrors = new Set();
        send({ kind: 'theme', theme: widgetTheme.get() });
        if (state) flight.push(state);
        sendWindows();
        void api.update({ frame: own, ready: true });
        return;
      }
      const loaded = flight;
      if (!loaded) return;
      const settled = (call: string, result: Record<string, unknown>) => {
        if (live && flight === loaded) send({ kind: 'settled', id: call, ...result });
      };
      switch (message.kind) {
        case 'size':
          grown(message.height);
          return;
        case 'error':
          if (sentErrors.has(message.text) || sentErrors.size >= ERRORS_PER_LOAD) return;
          sentErrors.add(message.text);
          void api.error({ frame: own, source: message.source, text: message.text });
          return;
        case 'answer':
          void api.answer(message.ok
            ? { frame: own, call: message.id, ok: true, ...(message.json === undefined ? {} : { json: message.json }) }
            : { frame: own, call: message.id, ok: false, error: message.error });
          return;
        case 'change': {
          const change = loaded.begin();
          const done = (result: Record<string, unknown>) => {
            settled(message.id, result);
            loaded.end(change);
          };
          void api.change({ frame: own, ops: message.ops }).then(
            (res) => done(res.ok ? { ok: true, revision: res.value.revision } : { ok: false, error: res.detail ?? res.error }),
            () => done({ ok: false, error: 'the change was not saved' }),
          );
          return;
        }
        case 'workspace':
        case 'workspace-doc':
          void (message.kind === 'workspace' ? api.workspace({ frame: own, watch: message.watch }) : api.workspaceDoc({ frame: own, path: message.path })).then(
            (res) => settled(message.id, res.ok ? { ok: true, value: res.value } : { ok: false, error: res.detail ?? res.error }),
            () => settled(message.id, { ok: false, error: 'the Workstream could not be read' }),
          );
          return;
        case 'presence-set':
          void api.update({ frame: own, value: message.json });
          return;
        case 'send':
        case 'fill':
          // Only the frame the person is working in may ask: one that just loaded, or runs in the background, may not.
          if (document.activeElement !== iframe.current) {
            settled(message.id, { ok: false, error: `aha.${message.kind} works only from the person's click in the widget` });
            return;
          }
          heard({ kind: message.kind, json: message.json, settle: (result) => settled(message.id, result) });
      }
    };
    window.addEventListener('message', onMessage);
    // Clicking into a frame takes the focus off this page; that is all the page sees of it.
    const onBlur = () => { if (document.activeElement === iframe.current) touched(); };
    window.addEventListener('blur', onBlur);

    setOpened(null);
    setError(null);
    void api.open({ id, version, place, theme: widgetTheme.get() }).then((res) => {
      if (!res.ok) {
        if (live) setError(res.error);
        return;
      }
      if (!live) {
        void api.close({ frame: res.value.frame });
        return;
      }
      frame = res.value.frame;
      if (!state || res.value.state.revision > state.revision) state = res.value.state;
      windows = res.value.windows;
      setOpened(res.value);
    }, () => { if (live) setError('组件没有打开，请重试'); });

    return () => {
      live = false;
      stopEvents();
      window.removeEventListener('message', onMessage);
      window.removeEventListener('blur', onBlur);
      post.current = () => {};
      if (frame) void api.close({ frame });
    };
  }, [id, version, network, workspaceRead, place, heard, grown, touched]);

  useEffect(() => post.current({ kind: 'theme', theme }), [theme]);

  // Tells the host what the agent may ask about: whether this window is on screen, and its size.
  const frameId = opened?.frame;
  useEffect(() => {
    const element = iframe.current;
    const api = widgetsApi();
    if (!frameId || !element || !api) return;
    let onScreen = true;
    let last = '';
    let timer: ReturnType<typeof setTimeout> | undefined;
    const report = () => {
      timer = undefined;
      const now = {
        visible: onScreen && document.visibilityState === 'visible',
        width: Math.min(20_000, element.clientWidth), height: Math.min(100_000, element.clientHeight),
      };
      const key = JSON.stringify(now);
      if (key === last) return;
      last = key;
      void api.update({ frame: frameId, ...now });
    };
    const soon = () => { timer ??= setTimeout(report, UPDATE_MS); };
    const seen = new IntersectionObserver((entries) => { onScreen = Boolean(entries.at(-1)?.isIntersecting); soon(); });
    const sized = new ResizeObserver(soon);
    seen.observe(element);
    sized.observe(element);
    const offActivity = subscribeDocumentActivity(soon);
    return () => {
      clearTimeout(timer);
      seen.disconnect();
      sized.disconnect();
      offActivity();
    };
  }, [frameId]);

  const style = height === undefined ? undefined : { height };
  if (error) return <div className="aha-widget-note" role="alert">{error}</div>;
  if (!opened) return <div className="aha-widget-frame" style={style} aria-busy="true" />;
  return (
    <iframe
      ref={iframe}
      key={opened.url}
      className="aha-widget-frame"
      style={style}
      src={opened.url}
      aria-label={`组件：${name}`}
      sandbox="allow-scripts allow-forms allow-modals"
      referrerPolicy="no-referrer"
    />
  );
}
