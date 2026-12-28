import { api } from '../api/client';

export interface OneSignalWebSdk {
  init(options: {
    appId: string;
    serviceWorkerPath: string;
    serviceWorkerParam: { scope: string };
    notifyButton: { enable: false };
  }): Promise<void>;
  User: {
    PushSubscription: {
      id: string | null;
      optedIn: boolean;
      optIn(): Promise<void> | void;
      optOut(): Promise<void> | void;
    };
  };
}

declare global {
  interface Window {
    OneSignalDeferred?: Array<(sdk: OneSignalWebSdk) => void>;
  }
}

const SDK_TIMEOUT_MS = 12_000;
const REGISTRATION_DRAIN_MS = 2_000;
let sdk: OneSignalWebSdk | null = null;
let initialization: Promise<OneSignalWebSdk> | null = null;
let initializationAttempt = 0;
let sessionGeneration: number | null = null;
const LOCAL_SUBSCRIPTION_KEY = 'stockalarm-push-subscription-id';
const LOCAL_DISABLED_KEY = 'stockalarm-push-disabled';
let detaching = false;
const registrationWork = new Set<Promise<void>>();

export function setPushSessionGeneration(value: number | null): void {
  sessionGeneration = value;
}

export function prepareOneSignal(appId: string): Promise<OneSignalWebSdk> {
  if (sdk) return Promise.resolve(sdk);
  if (initialization) return initialization;

  const attemptId = ++initializationAttempt;
  let finishTimer = 0;
  let script: HTMLScriptElement | null = null;
  let callback: ((instance: OneSignalWebSdk) => void) | null = null;
  let deferredQueue: Array<(instance: OneSignalWebSdk) => void> | null = null;
  const attempt = new Promise<OneSignalWebSdk>((resolve, reject) => {
    const fail = (error: Error) => {
      if (initializationAttempt !== attemptId) return;
      initializationAttempt += 1;
      window.clearTimeout(finishTimer);
      if (callback && deferredQueue) {
        const index = deferredQueue.indexOf(callback);
        if (index >= 0) deferredQueue.splice(index, 1);
      }
      script?.removeEventListener('error', onError);
      script?.remove();
      initialization = null;
      reject(error);
    };
    const onError = () => fail(new Error('The OneSignal Web SDK could not load. Check your connection and try again.'));

    const queue = window.OneSignalDeferred ?? [];
    deferredQueue = queue;
    window.OneSignalDeferred = queue;
    callback = async (instance) => {
      if (initializationAttempt !== attemptId) return;
      try {
        await instance.init({
          appId,
          serviceWorkerPath: '/push/onesignal/OneSignalSDKWorker.js',
          serviceWorkerParam: { scope: '/push/onesignal/' },
          notifyButton: { enable: false },
        });
        if (initializationAttempt !== attemptId) return;
        window.clearTimeout(finishTimer);
        script?.removeEventListener('error', onError);
        sdk = instance;
        initialization = null;
        resolve(instance);
      } catch {
        fail(new Error('OneSignal could not finish initializing. Check your connection and retry.'));
      }
    };
    queue.push(callback);

    script = document.querySelector<HTMLScriptElement>('script[data-stockalarm-onesignal]');
    if (!script) {
      script = document.createElement('script');
      script.src = 'https://cdn.onesignal.com/sdks/web/v16/OneSignalSDK.page.js';
      script.async = true;
      script.dataset.stockalarmOnesignal = 'true';
      document.head.append(script);
    }
    script.addEventListener('error', onError, { once: true });
    finishTimer = window.setTimeout(() => {
      fail(new Error('OneSignal setup took too long. Check your connection and retry.'));
    }, SDK_TIMEOUT_MS);
  });

  initialization = attempt;
  return attempt;
}

/** Invoke immediately inside the user's click handler so permission keeps its user gesture. */
export function optInFromUserGesture(): Promise<void> {
  if (!sdk) return Promise.reject(new Error('Push setup is still loading. Try again in a moment.'));
  return Promise.resolve(sdk.User.PushSubscription.optIn());
}

export function optOutCurrentSubscription(): Promise<void> {
  if (!sdk) return Promise.resolve();
  return Promise.resolve(sdk.User.PushSubscription.optOut());
}

export function currentSubscriptionId(): string | null {
  return sdk?.User.PushSubscription.optedIn ? sdk.User.PushSubscription.id : null;
}

export function rememberSubscriptionId(id: string): void {
  localStorage.setItem(LOCAL_SUBSCRIPTION_KEY, id);
}

async function currentGeneration(): Promise<number> {
  if (sessionGeneration === null) {
    const config = await api.pushConfig();
    sessionGeneration = config.sessionGeneration;
  }
  if (sessionGeneration === null) throw new Error('Push setup is unavailable for this session. Refresh and try again.');
  return sessionGeneration;
}

export async function registerPushBinding(id: string, platform: string | null): Promise<void> {
  if (detaching) throw new Error('Push is being detached for sign-out. Try again after signing in.');
  const generation = await currentGeneration();
  if (detaching) throw new Error('Push is being detached for sign-out. Try again after signing in.');
  const work = api.registerPushSubscription(id, platform, generation).then(() => { rememberSubscriptionId(id); });
  registrationWork.add(work);
  try {
    await work;
  } finally {
    registrationWork.delete(work);
  }
}

export function rememberedSubscriptionId(): string | null {
  return localStorage.getItem(LOCAL_SUBSCRIPTION_KEY);
}

export function forgetSubscriptionId(): void {
  localStorage.removeItem(LOCAL_SUBSCRIPTION_KEY);
}

export function markPushDisabled(): void {
  localStorage.setItem(LOCAL_DISABLED_KEY, 'true');
}

export function clearPushDisabled(): void {
  localStorage.removeItem(LOCAL_DISABLED_KEY);
}

export function isPushDisabled(): boolean {
  return localStorage.getItem(LOCAL_DISABLED_KEY) === 'true';
}

async function drainRegistrations(): Promise<void> {
  if (registrationWork.size === 0) return;
  let timer = 0;
  try {
    await Promise.race([
      Promise.allSettled([...registrationWork]),
      new Promise<void>((resolve) => { timer = window.setTimeout(resolve, REGISTRATION_DRAIN_MS); }),
    ]);
  } finally {
    window.clearTimeout(timer);
  }
}

export async function detachCurrentPushBinding(): Promise<void> {
  detaching = true;
  sessionGeneration = null;
  await drainRegistrations();
  const result = await api.detachCurrentPushSubscriptions();
  sessionGeneration = result.sessionGeneration;
  forgetSubscriptionId();
}

/** Used by the settings page; unlike sign-out, registration may resume afterwards. */
export async function detachCurrentInstallation(): Promise<void> {
  if (detaching) throw new Error('Push is being detached for sign-out. Try again after signing in.');
  detaching = true;
  sessionGeneration = null;
  try {
    await drainRegistrations();
    const result = await api.detachCurrentPushSubscriptions();
    sessionGeneration = result.sessionGeneration;
    forgetSubscriptionId();
  } finally {
    detaching = false;
  }
}

export function resumePushBinding(): void {
  detaching = false;
  sessionGeneration = null;
}

export function pushSdkReady(): boolean {
  return sdk !== null;
}
