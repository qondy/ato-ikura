// Web Push の共通処理・サーバー側（Vercel 関数）。ファイル名が _ で始まるので、これ自体は URL にならない。
// 必要な環境変数（Vercel の Settings → Environment Variables、Production）
//   VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY … `npx web-push generate-vapid-keys` で作る（全アプリ同じでよい）
//   FIREBASE_SERVICE_ACCOUNT … そのアプリの Firebase のサービスアカウント鍵（JSON 1行まるごと）。Git には入れない
//   CRON_SECRET … 長いランダム文字列。Vercel Cron はこれを Authorization: Bearer で付けて呼ぶ
import { cert, getApps, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore } from 'firebase-admin/firestore';
import type { Firestore } from 'firebase-admin/firestore';
import webpush from 'web-push';

export interface Req {
  method?: string;
  headers: Record<string, string | string[] | undefined>;
}

export interface Res {
  status(code: number): Res;
  json(body: unknown): void;
  setHeader(name: string, value: string): void;
}

export interface PushMessage {
  title: string;
  body: string;
  /** タップで開くページ（同じサイトのパス）。省略でトップ */
  url?: string;
  /** 同じ tag の通知は上書きされる */
  tag?: string;
}

interface StoredSub {
  id: string;
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

const DAY = 86_400_000;
const JST_OFFSET = 9 * 3_600_000;

/** 日本時間の今日（YYYY-MM-DD） */
export function jstToday(now = new Date()): string {
  return new Date(now.getTime() + JST_OFFSET).toISOString().slice(0, 10);
}

/** from から to までの日数（YYYY-MM-DD 同士。to が先なら負） */
export function daysBetween(from: string, to: string): number {
  const a = Date.parse(`${from}T00:00:00Z`);
  const b = Date.parse(`${to}T00:00:00Z`);
  if (Number.isNaN(a) || Number.isNaN(b)) return NaN;
  return Math.round((b - a) / DAY);
}

function env(name: string): string {
  return (process.env[name] ?? '').trim();
}

export function pushConfigured(): boolean {
  return Boolean(env('VAPID_PUBLIC_KEY') && env('VAPID_PRIVATE_KEY') && env('FIREBASE_SERVICE_ACCOUNT'));
}

function adminInit(): void {
  if (getApps().length > 0) return;
  initializeApp({ credential: cert(JSON.parse(env('FIREBASE_SERVICE_ACCOUNT'))) });
}

export function adminDb(): Firestore {
  adminInit();
  return getFirestore();
}

function setupVapid(): void {
  const site = env('VERCEL_PROJECT_PRODUCTION_URL');
  const subject = env('VAPID_SUBJECT') || (site ? `https://${site}` : 'https://vercel.com');
  webpush.setVapidDetails(subject, env('VAPID_PUBLIC_KEY'), env('VAPID_PRIVATE_KEY'));
}

function bearer(req: Req): string {
  const raw = req.headers.authorization ?? req.headers.Authorization;
  const value = Array.isArray(raw) ? raw[0] : raw;
  return value && value.startsWith('Bearer ') ? value.slice(7) : '';
}

async function subsOf(db: Firestore, uid: string): Promise<StoredSub[]> {
  const snap = await db.collection('users').doc(uid).collection('pushSubs').get();
  const subs: StoredSub[] = [];
  snap.forEach((d) => {
    const data = d.data();
    if (typeof data.endpoint === 'string' && typeof data.keys?.p256dh === 'string' && typeof data.keys?.auth === 'string') {
      subs.push({ id: d.id, endpoint: data.endpoint, keys: { p256dh: data.keys.p256dh, auth: data.keys.auth } });
    }
  });
  return subs;
}

/** 1人の全端末に送る。もう使えない購読（404/410）は消す */
export async function sendToUser(db: Firestore, uid: string, msg: PushMessage, subs?: StoredSub[]): Promise<{ sent: number; removed: number; failed: number }> {
  setupVapid();
  const list = subs ?? (await subsOf(db, uid));
  const result = { sent: 0, removed: 0, failed: 0 };
  const payload = JSON.stringify(msg);
  await Promise.all(
    list.map(async (s) => {
      try {
        await webpush.sendNotification({ endpoint: s.endpoint, keys: s.keys }, payload, { TTL: 12 * 3600 });
        result.sent += 1;
      } catch (err) {
        const code = (err as { statusCode?: number }).statusCode;
        if (code === 404 || code === 410) {
          await db.collection('users').doc(uid).collection('pushSubs').doc(s.id).delete().catch(() => undefined);
          result.removed += 1;
        } else {
          result.failed += 1;
          console.warn('[push] send failed', code);
        }
      }
    }),
  );
  return result;
}

/**
 * Vercel Cron から1日1回呼ばれる。通知を受け取る設定の人ごとに build で文面を作って送る（null なら送らない）。
 * 文面に入れるのはその人のデータだけ。ログに名前やメモを出さない。
 */
export async function runCron(req: Req, res: Res, build: (db: Firestore, uid: string, today: string) => Promise<PushMessage | null>): Promise<void> {
  if (!env('CRON_SECRET') || bearer(req) !== env('CRON_SECRET')) {
    res.status(401).json({ error: 'unauthorized' });
    return;
  }
  if (!pushConfigured()) {
    res.status(503).json({ error: 'not configured' });
    return;
  }
  const db = adminDb();
  const today = jstToday();
  const users = await db.collection('users').listDocuments();
  const total = { users: 0, notified: 0, sent: 0, removed: 0, failed: 0 };
  for (const userRef of users) {
    try {
      const subs = await subsOf(db, userRef.id);
      if (subs.length === 0) continue;
      total.users += 1;
      const msg = await build(db, userRef.id, today);
      if (!msg) continue;
      total.notified += 1;
      const r = await sendToUser(db, userRef.id, msg, subs);
      total.sent += r.sent;
      total.removed += r.removed;
      total.failed += r.failed;
    } catch (err) {
      total.failed += 1;
      console.warn('[push] user failed', err instanceof Error ? err.message : err);
    }
  }
  console.log('[push] cron done', JSON.stringify(total));
  res.status(200).json(total);
}

/** ログイン中の本人の端末にテスト通知を送る（Firebase の ID トークンで本人確認） */
export async function runTest(req: Req, res: Res, msg: PushMessage): Promise<void> {
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'method not allowed' });
    return;
  }
  if (!pushConfigured()) {
    res.status(503).json({ error: 'not configured' });
    return;
  }
  const token = bearer(req);
  if (!token) {
    res.status(401).json({ error: 'unauthorized' });
    return;
  }
  adminInit();
  let uid: string;
  try {
    uid = (await getAuth().verifyIdToken(token)).uid;
  } catch {
    res.status(401).json({ error: 'unauthorized' });
    return;
  }
  const r = await sendToUser(adminDb(), uid, msg);
  res.status(200).json(r);
}

/** ブラウザが購読に使う公開鍵（秘密ではない） */
export function runKey(_req: Req, res: Res): void {
  const key = env('VAPID_PUBLIC_KEY');
  res.setHeader('Cache-Control', 'no-store');
  if (!key) {
    res.status(503).json({ error: 'not configured' });
    return;
  }
  res.status(200).json({ key });
}
