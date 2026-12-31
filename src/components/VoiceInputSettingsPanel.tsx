import { useEffect, useState } from 'react';
import { useRemoteVoiceLock } from '../hooks/useRemoteVoiceLock';
import { useVoiceInputPreferences } from '../hooks/useVoiceInputPreferences';
import { SettingsGroup, SettingsPage, SettingsRow, SettingsSwitchRow } from './settings/SettingsLayout';
import { Button, Input } from './ui';
import { VoiceLockPanel } from './VoiceLockPanel';

export type VoiceLockController = ReturnType<typeof useRemoteVoiceLock>;

/** A write-only key: the saved value never comes back, so the field says whether one exists. */
function SecretRow({ id, title, label, value, configured, disabled, onChange, onClear }: {
  id: string;
  title: string;
  label: string;
  value: string;
  configured: boolean;
  disabled: boolean;
  onChange: (value: string) => void;
  onClear: () => void;
}) {
  return (
    <SettingsRow title={title} htmlFor={id}>
      {configured && <Button variant="ghost" size="sm" disabled={disabled} aria-label={`清除${label}`} onClick={onClear}>清除</Button>}
      <Input
        id={id}
        className="settings-field"
        type="password"
        aria-label={label}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder={configured ? '已保存，输入以替换' : '未设置'}
        autoComplete="off"
      />
    </SettingsRow>
  );
}

/**
 * `voiceLock` is the main window's own pipeline when the panel is embedded there; the standalone
 * settings window drives the main window's pipeline over IPC instead.
 */
export function VoiceInputSettingsPanel({ voiceLock: localVoiceLock }: { voiceLock?: VoiceLockController } = {}) {
  const { preferences, loaded, saving, error, update } = useVoiceInputPreferences();
  const remoteVoiceLock = useRemoteVoiceLock();
  const voiceLock = localVoiceLock ?? remoteVoiceLock;
  const [appId, setAppId] = useState('');
  const [xfyunApiKey, setXfyunApiKey] = useState('');
  const [xfyunApiSecret, setXfyunApiSecret] = useState('');
  const [polishApiKey, setPolishApiKey] = useState('');
  const [polishBaseUrl, setPolishBaseUrl] = useState('');
  const [polishModel, setPolishModel] = useState('');
  const [saved, setSaved] = useState<'asr' | 'polish' | null>(null);

  useEffect(() => {
    if (!loaded) return;
    setAppId(preferences.xfyunAsr.appId);
    setPolishBaseUrl(preferences.voicePolishBaseUrl);
    setPolishModel(preferences.voicePolishModel);
  }, [loaded]);

  if (!loaded) return <SettingsPage title="语音输入" />;

  const asrDirty = appId !== preferences.xfyunAsr.appId || Boolean(xfyunApiKey || xfyunApiSecret);
  const polishDirty = polishBaseUrl !== preferences.voicePolishBaseUrl
    || polishModel !== preferences.voicePolishModel
    || Boolean(polishApiKey);

  const saveAsr = async () => {
    const ok = await update({
      xfyunAsr: {
        appId,
        ...(xfyunApiKey ? { apiKey: xfyunApiKey } : {}),
        ...(xfyunApiSecret ? { apiSecret: xfyunApiSecret } : {}),
      },
    });
    if (ok) {
      setXfyunApiKey('');
      setXfyunApiSecret('');
      setSaved('asr');
    }
  };

  const savePolish = async () => {
    const ok = await update({
      voicePolishBaseUrl: polishBaseUrl,
      voicePolishModel: polishModel,
      ...(polishApiKey ? { voicePolishApiKey: polishApiKey } : {}),
    });
    if (ok) {
      setPolishApiKey('');
      setSaved('polish');
    }
  };

  const editing = (set: (value: string) => void) => (value: string) => {
    set(value);
    setSaved(null);
  };

  return (
    <SettingsPage title="语音输入" description="把说的话写进当前终端。">
      {error && <div className="settings-notice" data-tone="danger" role="alert">{error}</div>}

      <SettingsGroup title="语音识别" description="使用讯飞语音听写。密钥留空表示保持原值。" settingId="voice-asr">
        <SettingsRow title="AppID" htmlFor="voice-asr-app-id">
          <Input id="voice-asr-app-id" className="settings-field" value={appId} placeholder="未设置" onChange={(event) => editing(setAppId)(event.target.value)} />
        </SettingsRow>
        <SecretRow
          id="voice-asr-key"
          title="API Key"
          label="讯飞 API Key"
          value={xfyunApiKey}
          configured={preferences.xfyunAsr.apiKeyConfigured}
          disabled={saving}
          onChange={editing(setXfyunApiKey)}
          onClear={() => void update({ xfyunAsr: { apiKey: '' } })}
        />
        <SecretRow
          id="voice-asr-secret"
          title="API Secret"
          label="讯飞 API Secret"
          value={xfyunApiSecret}
          configured={preferences.xfyunAsr.apiSecretConfigured}
          disabled={saving}
          onChange={editing(setXfyunApiSecret)}
          onClear={() => void update({ xfyunAsr: { apiSecret: '' } })}
        />
        <div className="settings-card-foot">
          <span role="status">{saved === 'asr' ? '已保存' : '保存后会重新连接麦克风。'}</span>
          <Button size="sm" disabled={saving || !asrDirty} onClick={() => void saveAsr()}>
            {saving ? '保存中…' : '保存并重连'}
          </Button>
        </div>
      </SettingsGroup>

      <SettingsGroup title="语音整理" settingId="voice-polish">
        <SettingsSwitchRow
          title="整理为书面语"
          description={preferences.voicePolishEnabled ? '口语整理为书面语后再写入当前终端。' : '识别文本原样写入当前终端。'}
          checked={preferences.voicePolishEnabled}
          disabled={saving}
          onCheckedChange={(checked) => void update({ voicePolishEnabled: checked })}
        />
        {!preferences.voicePolishApiKeyConfigured && !polishApiKey && (
          <div className="settings-notice is-inset" data-tone="warning">尚未配置 API Key，开启语音整理也不会改变识别文本。</div>
        )}
        <SecretRow
          id="voice-polish-key"
          title="API Key"
          label="语音整理 API Key"
          value={polishApiKey}
          configured={preferences.voicePolishApiKeyConfigured}
          disabled={saving}
          onChange={editing(setPolishApiKey)}
          onClear={() => void update({ voicePolishApiKey: '' })}
        />
        <SettingsRow title="Base URL" description="可选，需兼容 Anthropic Messages API。" htmlFor="voice-polish-url">
          <Input id="voice-polish-url" className="settings-field" value={polishBaseUrl} placeholder="默认地址" onChange={(event) => editing(setPolishBaseUrl)(event.target.value)} />
        </SettingsRow>
        <SettingsRow title="模型" htmlFor="voice-polish-model">
          <Input id="voice-polish-model" className="settings-field" value={polishModel} placeholder="claude-sonnet-4-20250514" onChange={(event) => editing(setPolishModel)(event.target.value)} />
        </SettingsRow>
        <div className="settings-card-foot">
          <span role="status">{saved === 'polish' ? '已保存' : ''}</span>
          <Button size="sm" disabled={saving || !polishDirty} onClick={() => void savePolish()}>
            {saving ? '保存中…' : '保存'}
          </Button>
        </div>
      </SettingsGroup>

      <VoiceLockPanel
        enabled={voiceLock.voiceLockEnabled}
        enrolledAt={voiceLock.voicePrint?.enrolledAt ?? null}
        modelMatches={true}
        enrollment={voiceLock.enrollment}
        recentlyRejected={voiceLock.recentlyRejected}
        enrollmentToast={voiceLock.enrollmentToast}
        onToggleEnabled={voiceLock.handleToggleVoiceLock}
        onStartEnroll={voiceLock.handleStartEnrollment}
        onCancelEnroll={voiceLock.handleCancelEnrollment}
        onClearEnrollment={voiceLock.handleClearEnrollment}
      />
    </SettingsPage>
  );
}
