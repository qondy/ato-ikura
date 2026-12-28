// Web Push（アプリを閉じていても届く通知）の共通部品・ブラウザ側。
// ・この端末の購読を users/{uid}/pushSubs/{endpointのSHA-256} に保存する（ルールは users/{uid}/** の本人のみでそのまま使える）
// ・配信はアプリ側の Vercel 関数（api/push-cron.ts・api/push-test.ts、共通処理は api/_push.ts）
// ・iPhone / iPad は「ホーム画面に追加」したアプリからだけ受け取れる（iOS 16.4 以降）
// ・画面は textContent で組み立てる。スタイルは _webpush.scss、色はアプリ側で --webpush-accent を指定する
import { doc, setDoc, deleteDoc, serverTimestamp } from 'firebase/firestore';
import type { Firestore } from 'firebase/firestore';
import type { User } from 'firebase/auth';

export type PushState = 'unsupported' | 'needs-install' | 'denied' | 'off' | 'on';

export interface PushPanelOptions {
  box: HTMLElement;
  db: Firestore;
  user: User;
  /** 何を・いつごろ知らせるかを1文で（例: 「毎晩21時ごろ、続けている習慣をお知らせします。」） */
  description: string;
  /** GA4 などへの記録（固定の名前だけを渡す） */
  onTrack?: (name: string) => void;
}

const SW_URL = '/sw.js';

function isIOS(): boolean {
  const ua = navigator.userAgent;
  return /iPad|iPhone|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}

function isStandalone(): boolean {
  const nav = navigator as Navigator & { standalone?: boolean };
  return window.matchMedia('(display-mode: standalone)').matches || nav.standalone === true;
}

export function isPushSupported(): boolean {
  return 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
}

function base64UrlToBuffer(base64: string): ArrayBuffer {
  const padding = '='.repeat((4 - (base64.length % 4)) % 4);
  const raw = atob((base64 + padding).replace(/-/g, '+').replace(/_/g, '/'));
  const buf = new ArrayBuffer(raw.length);
  const view = new Uint8Array(buf);
  for (let i = 0; i < raw.length; i += 1) view[i] = raw.charCodeAt(i);
  return buf;
}

async function subId(endpoint: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(endpoint));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

async function saveSubscription(db: Firestore, uid: string, sub: PushSubscription): Promise<void> {
  const json = sub.toJSON();
  if (!json.endpoint || !json.keys?.p256dh || !json.keys?.auth) throw new Error('invalid subscription');
  await setDoc(doc(db, 'users', uid, 'pushSubs', await subId(json.endpoint)), {
    endpoint: json.endpoint,
    keys: { p256dh: json.keys.p256dh, auth: json.keys.auth },
    updatedAt: serverTimestamp(),
  });
}

async function getRegistration(): Promise<ServiceWorkerRegistration | null> {
  if (!isPushSupported()) return null;
  return (await navigator.serviceWorker.getRegistration('/')) ?? null;
}

async function currentSubscription(): Promise<PushSubscription | null> {
  const reg = await getRegistration();
  return reg ? reg.pushManager.getSubscription() : null;
}

export async function getPushState(): Promise<PushState> {
  if (!isPushSupported()) return isIOS() && !isStandalone() ? 'needs-install' : 'unsupported';
  if (Notification.permission === 'denied') return 'denied';
  return (await currentSubscription()) ? 'on' : 'off';
}

let cachedKey: Promise<string> | null = null;

function fetchPublicKey(): Promise<string> {
  if (!cachedKey) {
    cachedKey = fetch('/api/push-key', { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`push-key ${r.status}`))))
      .then((body: { key?: unknown }) => {
        if (typeof body.key !== 'string' || !body.key) throw new Error('push-key empty');
        return body.key;
      });
    cachedKey.catch(() => {
      cachedKey = null;
    });
  }
  return cachedKey;
}

/** ボタンを押したときに呼ぶ（Safari は操作の直後でないと許可を求められない） */
export async function enablePush(db: Firestore, uid: string, reg: ServiceWorkerRegistration, key: string): Promise<void> {
  const permission = await Notification.requestPermission();
  if (permission !== 'granted') throw new Error(`permission ${permission}`);
  const sub =
    (await reg.pushManager.getSubscription()) ??
    (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: base64UrlToBuffer(key) }));
  await saveSubscription(db, uid, sub);
}

export async function disablePush(db: Firestore, uid: string): Promise<void> {
  const sub = await currentSubscription();
  if (!sub) return;
  const id = await subId(sub.endpoint);
  await sub.unsubscribe();
  await deleteDoc(doc(db, 'users', uid, 'pushSubs', id));
}

/** ログアウトの直前に呼ぶ（この端末に前の人の通知が届き続けないように）。失敗しても止めない */
export async function forgetPushOnLogout(db: Firestore, uid: string): Promise<void> {
  try {
    await disablePush(db, uid);
  } catch (err) {
    console.warn('[webpush] logout cleanup failed', err);
  }
}

export async function sendTestPush(user: User): Promise<number> {
  const token = await user.getIdToken();
  const r = await fetch('/api/push-test', { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
  if (!r.ok) throw new Error(`push-test ${r.status}`);
  const body = (await r.json()) as { sent?: number };
  return typeof body.sent === 'number' ? body.sent : 0;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

const STATUS_TEXT: Record<PushState, string> = {
  unsupported: 'このブラウザは、アプリを閉じているときの通知に対応していません。',
  'needs-install': 'iPhone・iPad では、Safari の共有ボタンから「ホーム画面に追加」し、追加したアイコンから開くと通知を受け取れます。',
  denied: '通知がブロックされています。端末やブラウザの設定で、このアプリの通知を許可してください。',
  off: 'この端末では、まだ通知を受け取っていません。',
  on: 'この端末で通知を受け取っています。',
};

/** 通知の設定カードを box に描く。ログアウトのときは返り値の関数で片付ける */
export function mountPushPanel(opts: PushPanelOptions): () => void {
  const { box, db, user, description, onTrack } = opts;
  let alive = true;
  let busy = false;
  let reg: ServiceWorkerRegistration | null = null;
  let key: string | null = null;
  let message = '';

  const render = (state: PushState): void => {
    if (!alive) return;
    box.replaceChildren();
    const card = el('section', 'webpush');
    card.setAttribute('aria-label', '通知');
    card.append(el('h3', 'webpush__title', '通知'), el('p', 'webpush__desc', description), el('p', 'webpush__status', STATUS_TEXT[state]));
    const actions = el('div', 'webpush__actions');
    const button = (label: string, primary: boolean, run: () => Promise<string>, track: string): void => {
      const b = el('button', primary ? 'webpush__btn webpush__btn--primary' : 'webpush__btn', label);
      b.type = 'button';
      b.disabled = busy;
      b.addEventListener('click', () => {
        if (busy) return;
        busy = true;
        message = '';
        onTrack?.(track);
        run()
          .then((text) => {
            message = text;
          })
          .catch((err: unknown) => {
            console.warn('[webpush]', err);
            message = errorText(err);
          })
          .finally(() => {
            busy = false;
            void refresh();
          });
        render(state);
      });
      actions.append(b);
    };
    if (state === 'off') {
      button('この端末で通知を受け取る', true, async () => {
        if (!reg) reg = await navigator.serviceWorker.register(SW_URL);
        if (!key) key = await fetchPublicKey();
        await enablePush(db, user.uid, reg, key);
        return '通知をオンにしました。「テスト通知を送る」で届くか確かめられます。';
      }, 'push_enable');
    }
    if (state === 'on') {
      button('テスト通知を送る', true, async () => {
        const sent = await sendTestPush(user);
        return sent > 0 ? 'テスト通知を送りました。数秒で届きます。' : '送り先が見つかりませんでした。通知を一度止めて、もう一度オンにしてください。';
      }, 'push_test');
      button('通知を止める', false, async () => {
        await disablePush(db, user.uid);
        return 'この端末への通知を止めました。';
      }, 'push_disable');
    }
    if (actions.childElementCount > 0) card.append(actions);
    if (busy) card.append(el('p', 'webpush__note', '処理しています…'));
    else if (message) card.append(el('p', 'webpush__note', message));
    box.append(card);
  };

  const refresh = async (): Promise<void> => {
    const state = await getPushState().catch((): PushState => 'unsupported');
    render(state);
    if (state === 'on') {
      // 別のアカウントでログインし直したときなどに、今の人の購読として保存し直す
      const sub = await currentSubscription().catch(() => null);
      if (sub) saveSubscription(db, user.uid, sub).catch((err) => console.warn('[webpush] resave failed', err));
    }
  };

  // ボタンを押した直後に許可を求められるよう、Service Worker と公開鍵は先に用意しておく
  if (isPushSupported()) {
    navigator.serviceWorker
      .register(SW_URL)
      .then((r) => {
        reg = r;
      })
      .catch((err) => console.warn('[webpush] sw register failed', err));
    fetchPublicKey()
      .then((k) => {
        key = k;
      })
      .catch((err) => console.warn('[webpush] key fetch failed', err));
  }
  void refresh();

  return () => {
    alive = false;
    box.replaceChildren();
  };
}

function errorText(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err);
  if (text.startsWith('permission')) return '通知が許可されませんでした。端末やブラウザの設定で許可すると受け取れます。';
  if (text.startsWith('push-key') || text.includes('503')) return '通知の準備がまだできていません（サーバーの設定待ち）。';
  return 'うまくいきませんでした。時間をおいてもう一度お試しください。';
}
