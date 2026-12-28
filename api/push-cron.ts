// 毎朝8時ごろ（Vercel Cron・UTC 23時）に送る。
// ・支給日の朝: 今月使える額
// ・残りが少なくなったとき（画面の「ちょっと早めのペース」「使いすぎ」）: その状態に初めてなった日だけ。
//   知らせた期間と段階を users/{uid}/pushState/lowBalance に保存し、同じ期間で同じ段階を毎日送り続けない
import { runCron, daysBetween, jstToday } from './_push';
import type { Req, Res } from './_push';
import { cleanExpense, cleanPeriod, cleanSettings, decide } from './_allowance';
import type { ExpenseLite, Notified, PeriodLite } from './_allowance';

/** 最後に記録や設定をしてからこの日数を過ぎた人には送らない（使っていない人を追いかけない） */
const INACTIVE_DAYS = 60;

function jstDateOf(v: unknown): string | null {
  return v && typeof (v as { toDate?: unknown }).toDate === 'function' ? jstToday((v as { toDate: () => Date }).toDate()) : null;
}

export default function handler(req: Req, res: Res): Promise<void> {
  return runCron(req, res, async (db, uid, today) => {
    const user = db.collection('users').doc(uid);
    const [settingsSnap, expensesSnap, periodsSnap, stateSnap] = await Promise.all([
      user.collection('settings').doc('main').get(),
      user.collection('expenses').get(),
      user.collection('periods').get(),
      user.collection('pushState').doc('lowBalance').get(),
    ]);
    const settings = cleanSettings(settingsSnap.data());
    if (!settings) return null;

    const expenses: ExpenseLite[] = [];
    let lastActive = jstDateOf(settingsSnap.get('updatedAt')) ?? '';
    expensesSnap.forEach((d) => {
      const e = cleanExpense(d.data());
      if (e) expenses.push(e);
      const created = jstDateOf(d.get('createdAt'));
      if (created && created > lastActive) lastActive = created;
    });
    if (!lastActive || daysBetween(lastActive, today) > INACTIVE_DAYS) return null;

    const periods: PeriodLite[] = [];
    periodsSnap.forEach((d) => {
      const p = cleanPeriod(d.id, d.data());
      if (p) periods.push(p);
    });

    const st = stateSnap.data();
    const last: Notified | null =
      st && typeof st.period === 'string' && (st.level === 'caution' || st.level === 'over')
        ? { period: st.period, level: st.level }
        : null;

    const decision = decide(settings, expenses, periods, today, last);
    if (!decision) return null;
    if (decision.notified) {
      await user.collection('pushState').doc('lowBalance').set({ ...decision.notified, updatedAt: new Date() });
    }
    return { title: '今月あといくら', body: decision.body, tag: decision.notified ? 'low-balance' : 'payday', url: '/' };
  });
}
