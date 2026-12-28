// 今月あといくら の計算（サーバー側）。画面の src/ts/calc.ts・dates.ts・store.ts と同じ考え方を、
// 日付文字列（YYYY-MM-DD・日本時間）だけで計算するように移したもの。ファイル名が _ で始まるので URL にはならない
import { daysBetween } from './_push';

export interface AllowanceStep {
  from: string;
  amount: number;
}

export interface Settings {
  allowances: AllowanceStep[];
  payday: number;
  startPeriod: string;
  carryPlus: boolean;
  carryMinus: boolean;
}

export interface ExpenseLite {
  date: string;
  amount: number;
}

export interface PeriodLite {
  key: string;
  piggyIn: number;
  piggyOut: number;
}

export interface Summary {
  key: string;
  start: string;
  end: string;
  available: number;
  spent: number;
  remain: number;
}

export type Pace = 'good' | 'caution' | 'over';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const PERIOD_RE = /^\d{4}-\d{2}$/;
const MAX_AMOUNT = 9_999_999;

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const int = (v: unknown): number =>
  typeof v === 'number' && Number.isFinite(v) ? Math.min(MAX_AMOUNT, Math.max(0, Math.round(v))) : 0;
const pad = (n: number): string => String(n).padStart(2, '0');

function ymdUTC(t: number): string {
  const d = new Date(t);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

function periodKeyOf(y: number, m1: number): string {
  const d = new Date(Date.UTC(y, m1 - 1, 1));
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}`;
}

function splitYmd(s: string): [number, number, number] {
  const [y, m, d] = s.split('-').map(Number);
  return [y, m, d || 1];
}

export function shiftPeriod(key: string, delta: number): string {
  const [y, m] = splitYmd(key);
  return periodKeyOf(y, m + delta);
}

/** 日付がどの期間に入るか（支給日より前なら前の月の期間） */
export function periodOfDate(date: string, payday: number): string {
  const [y, m, d] = splitYmd(date);
  return d >= payday ? periodKeyOf(y, m) : periodKeyOf(y, m - 1);
}

export function periodRange(key: string, payday: number): { start: string; end: string } {
  const [y, m] = splitYmd(key);
  return { start: ymdUTC(Date.UTC(y, m - 1, payday)), end: ymdUTC(Date.UTC(y, m, payday - 1)) };
}

/** users/{uid}/settings/main を画面と同じ規則で読む。未設定なら null */
export function cleanSettings(d: Record<string, unknown> | undefined): Settings | null {
  if (!d) return null;
  const allowances = (Array.isArray(d.allowances) ? d.allowances : [])
    .map((s: unknown) => {
      const o = (s && typeof s === 'object' ? s : {}) as Record<string, unknown>;
      return { from: PERIOD_RE.test(str(o.from)) ? str(o.from) : '', amount: int(o.amount) };
    })
    .filter((s) => s.from)
    .sort((a, b) => (a.from < b.from ? -1 : 1));
  const startPeriod = PERIOD_RE.test(str(d.startPeriod)) ? str(d.startPeriod) : '';
  if (!allowances.length || !startPeriod) return null;
  const payday = typeof d.payday === 'number' && d.payday >= 1 && d.payday <= 28 ? Math.floor(d.payday) : 1;
  return { allowances, payday, startPeriod, carryPlus: d.carryPlus !== false, carryMinus: d.carryMinus !== false };
}

export function cleanExpense(d: Record<string, unknown>): ExpenseLite | null {
  const date = str(d.date);
  const amount = int(d.amount);
  return DATE_RE.test(date) && amount ? { date, amount } : null;
}

export function cleanPeriod(id: string, d: Record<string, unknown>): PeriodLite | null {
  return PERIOD_RE.test(id) ? { key: id, piggyIn: int(d.piggyIn), piggyOut: int(d.piggyOut) } : null;
}

function allowanceFor(s: Settings, key: string): number {
  let amount = 0;
  for (const step of s.allowances) if (step.from <= key) amount = step.amount;
  if (!amount && s.allowances.length) amount = s.allowances[0].amount;
  return amount;
}

/** 指定の期間の、繰越込みの残り（画面の summarize と同じ計算） */
export function summaryFor(s: Settings, expenses: ExpenseLite[], periods: PeriodLite[], key: string): Summary | null {
  const spentBy = new Map<string, number>();
  for (const e of expenses) {
    const k = periodOfDate(e.date, s.payday);
    spentBy.set(k, (spentBy.get(k) ?? 0) + e.amount);
  }
  const docBy = new Map(periods.map((p) => [p.key, p]));
  let first = s.startPeriod;
  spentBy.forEach((_, k) => {
    if (k < first) first = k;
  });
  if (first > key) return null; // 使い始めがまだ先
  let carry = 0;
  let n = 0;
  for (let k = first; ; k = shiftPeriod(k, 1)) {
    const doc = docBy.get(k);
    const available = allowanceFor(s, k) + carry + (doc?.piggyOut ?? 0) - (doc?.piggyIn ?? 0);
    const spent = spentBy.get(k) ?? 0;
    const remain = available - spent;
    if (k >= key || (n += 1) > 600) {
      const { start, end } = periodRange(key, s.payday);
      return { key, start, end, available, spent, remain };
    }
    if (remain >= 0) carry = s.carryPlus ? remain : 0;
    else carry = s.carryMinus ? remain : 0;
  }
}

/** 画面の「いいペース／ちょっと早めのペース／使いすぎ」と同じ判定 */
export function paceOf(sum: Summary, today: string): { pace: Pace; daysLeft: number; perDay: number } {
  const totalDays = daysBetween(sum.start, sum.end) + 1;
  const daysLeft = Math.max(1, daysBetween(today, sum.end) + 1);
  const perDay = sum.remain > 0 ? Math.floor(sum.remain / daysLeft) : 0;
  let pace: Pace = 'good';
  if (sum.remain < 0) pace = 'over';
  else if (sum.available > 0 && sum.remain < sum.available * (daysLeft / totalDays) * 0.8) pace = 'caution';
  return { pace, daysLeft, perDay };
}

export function yen(n: number): string {
  const sign = n < 0 ? '-' : '';
  return `${sign}${Math.abs(Math.round(n)).toLocaleString('ja-JP')}円`;
}

/** この期間にもう知らせた「残りが少ない」の段階（同じ期間で同じか軽い段階なら送らない） */
export interface Notified {
  period: string;
  level: 'caution' | 'over';
}

export interface Decision {
  body: string;
  /** 保存し直す「知らせた段階」。変えないなら undefined */
  notified?: Notified;
}

const RANK = { good: 0, caution: 1, over: 2 } as const;

/**
 * 今日（JST）送る1通を決める。
 * ・支給日（今の期間の初日）: 今月使える額
 * ・それ以外: 「ちょっと早めのペース」「使いすぎ」に初めてなった日だけ（同じ期間で、より重い段階になったときにもう一度）
 */
export function decide(
  s: Settings,
  expenses: ExpenseLite[],
  periods: PeriodLite[],
  today: string,
  last: Notified | null,
): Decision | null {
  const key = periodOfDate(today, s.payday);
  const sum = summaryFor(s, expenses, periods, key);
  if (!sum) return null;
  if (today === sum.start) {
    if (sum.remain > 0) return { body: `今日は支給日です。今月は${yen(sum.remain)}使えます（1日あたり${yen(paceOf(sum, today).perDay)}）。` };
    return { body: `今日は支給日です。先月の使いすぎを差し引いて、今月は${yen(sum.remain)}からのスタートです。` };
  }
  const { pace, daysLeft, perDay } = paceOf(sum, today);
  if (pace === 'good') return null;
  const already = last && last.period === key ? RANK[last.level] : 0;
  if (RANK[pace] <= already) return null;
  const notified: Notified = { period: key, level: pace };
  if (pace === 'caution') {
    return {
      body: `ちょっと早めのペースです。今月あと${yen(sum.remain)}、残り${daysLeft}日（1日あたり${yen(perDay)}）。少しだけ控えめにいきましょう。`,
      notified,
    };
  }
  return {
    body: s.carryMinus
      ? `今月のお小遣いを${yen(-sum.remain)}使いすぎています。オーバーした分は、翌月のお小遣いから差し引かれます。`
      : `今月のお小遣いを${yen(-sum.remain)}使いすぎています。支給日まであと${daysLeft}日、ここからは控えめに。`,
    notified,
  };
}
