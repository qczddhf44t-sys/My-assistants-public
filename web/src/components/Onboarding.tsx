import { useEffect, useState } from 'react';
import { api } from '../lib/api';
import { useConfigUI } from '../configStore';

const request = async <T,>(path: string, method = 'GET', body?: unknown): Promise<T> => {
  const response = await fetch(`/api${path}`, { method, credentials: 'include', headers: body ? { 'Content-Type': 'application/json' } : undefined, body: body ? JSON.stringify(body) : undefined });
  const data = await response.json(); if (!response.ok) throw new Error(data.error ?? 'The request failed.'); return data;
};
const vapidBytes = (value: string) => { const base64 = `${value.replace(/-/g, '+').replace(/_/g, '/')}${'='.repeat((4 - value.length % 4) % 4)}`; return Uint8Array.from(atob(base64), (char) => char.charCodeAt(0)); };

export function Onboarding() {
  const [visible, setVisible] = useState(false); const [step, setStep] = useState(0); const [busy, setBusy] = useState(false); const [note, setNote] = useState('');
  useEffect(() => { void api.onboarding().then((state) => setVisible(!state.completed)); }, []);
  if (!visible) return null;
  const connect = () => { setVisible(false); useConfigUI.getState().openAppSettings('models'); };
  const notifications = async () => {
    setBusy(true); setNote('');
    try {
      const nativeBridge = (window as unknown as { AssistantNativeNotifications?: { enable(): Promise<{ error?: string }> } }).AssistantNativeNotifications;
      if (nativeBridge) {
        const res = await nativeBridge.enable();
        if (res?.error) throw new Error(res.error);
        setNote('Notifications turned on for this device.');
        return;
      }
      if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) throw new Error('This browser doesn’t support Web Push notifications.');
      const config = await request<{ configured: boolean; publicKey: string | null }>('/push/config');
      if (!config.publicKey) throw new Error('Notifications aren’t set up on the server.');
      if (await Notification.requestPermission() !== 'granted') throw new Error('Permission denied on this device.');
      const registration = await navigator.serviceWorker.ready;
      const subscription = await registration.pushManager.getSubscription() ?? await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: vapidBytes(config.publicKey) });
      await request('/push/subscribe', 'POST', subscription.toJSON());
      setNote('Notifications turned on for this device.');
    } catch (error) { setNote((error as Error).message); } finally { setBusy(false); }
  };
  const finish = async () => { setBusy(true); try { await api.completeOnboarding(); setVisible(false); } finally { setBusy(false); } };
  return <div className="onboarding" role="dialog" aria-modal="true" aria-label="Premiers pas"><div className="onboarding__card">
    <div className="onboarding__progress">Step {step + 1} of 3</div>
    {step === 0 && <><h1>Connect an AI account</h1><p>Choose ChatGPT sign-in or add a provider key. The sign-in page opens in your browser; you don’t need the remote computer or terminal.</p><button className="btn btn--primary" onClick={connect}>Open AI accounts</button></>}
    {step === 1 && <><h1>Turn on notifications</h1><p>Get reminders, results and approval requests even when the app isn’t open.</p><button className="btn btn--primary" disabled={busy} onClick={() => void notifications()}>{busy ? 'Turning on…' : 'Turn on for this device'}</button></>}
    {step === 2 && <><h1>Add to Home Screen</h1><p>On iPhone, open this page in Safari, tap <strong>Share</strong>, then <strong>Add to Home Screen</strong>. Then open the app from its new icon.</p><p className="onboarding__hint">Web Push needs iOS 16.4 or later and the app installed on the Home Screen.</p></>}
    {note ? <p className="onboarding__note" role="status">{note}</p> : null}
    <div className="onboarding__actions">{step > 0 ? <button className="btn btn--secondary" onClick={() => { setStep(step - 1); setNote(''); }}>Back</button> : <span />}{step < 2 ? <button className="btn btn--secondary" onClick={() => { setStep(step + 1); setNote(''); }}>Continue</button> : <button className="btn btn--primary" disabled={busy} onClick={() => void finish()}>Finish</button>}</div>
  </div></div>;
}
