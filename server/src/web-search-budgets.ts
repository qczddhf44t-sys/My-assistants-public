import { db } from './db.js';

export const meteredSearchProviders = ['tavily', 'serper'] as const;
export type MeteredSearchProvider = typeof meteredSearchProviders[number];
export const meteredSearchNames = { tavily: 'Tavily', serper: 'Serper' };

export function isMeteredSearchProvider(provider: string): provider is MeteredSearchProvider {
  return provider === 'tavily' || provider === 'serper';
}

function currentMonth(date = new Date()) {
  const month = date.toISOString().slice(0, 7);
  const resetsAt = Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1);
  return { month, resetsAt };
}

export function webSearchBudgets(userId: string) {
  const { month, resetsAt } = currentMonth();
  const rows = db.prepare('SELECT provider, monthly_limit, month, used FROM web_search_budgets WHERE user_id=?')
    .all(userId) as { provider: MeteredSearchProvider; monthly_limit: number | null; month: string; used: number }[];
  return meteredSearchProviders.map((provider) => {
    const row = rows.find((entry) => entry.provider === provider);
    return { provider, monthlyLimit: row?.monthly_limit ?? null, used: row?.month === month ? row.used : 0, resetsAt };
  });
}

export function setWebSearchBudget(userId: string, provider: MeteredSearchProvider, monthlyLimit: unknown) {
  if (monthlyLimit !== null && (typeof monthlyLimit !== 'number' || !Number.isSafeInteger(monthlyLimit) || monthlyLimit < 0)) {
    throw new Error('Enter a whole number of credits, zero to pause, or leave the limit blank.');
  }
  db.prepare(`
    INSERT INTO web_search_budgets (user_id, provider, month, monthly_limit) VALUES (?, ?, ?, ?)
    ON CONFLICT (user_id, provider) DO UPDATE SET monthly_limit=excluded.monthly_limit
  `).run(userId, provider, currentMonth().month, monthlyLimit);
  return webSearchBudgets(userId);
}

// The search endpoints used by the app cost one credit per query, including Tavily at basic depth.
// Reserve before dispatch so parallel searches cannot overshoot the cap.
export function reserveWebSearchCredit(userId: string, provider: MeteredSearchProvider) {
  const { month } = currentMonth();
  const reservation = db.prepare(`
    INSERT INTO web_search_budgets (user_id, provider, month, used) VALUES (?, ?, ?, 1)
    ON CONFLICT (user_id, provider) DO UPDATE SET
      used=CASE WHEN month=excluded.month THEN used + 1 ELSE 1 END,
      month=excluded.month
    WHERE monthly_limit IS NULL OR monthly_limit > CASE WHEN month=excluded.month THEN used ELSE 0 END
    RETURNING id
  `).get(userId, provider, month) as { id: string } | undefined;
  if (!reservation) {
    throw new Error(`${meteredSearchNames[provider]} monthly assistant limit reached. Choose another search provider or change the limit in Settings → Connections → Web Search.`);
  }
  return () => {
    // Refund only the original period and row, even if settings were wiped while the request ran.
    db.prepare('UPDATE web_search_budgets SET used=used-1 WHERE user_id=? AND provider=? AND month=? AND id=? AND used>0')
      .run(userId, provider, month, reservation.id);
  };
}
