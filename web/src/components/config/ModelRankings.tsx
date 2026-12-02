import { useCallback, useEffect, useState } from 'react';
import { assistantRequest } from '../AssistantWorkspace';
import { UsageRing } from '../ChatModelPicker';
import { usageRefreshTooltip, type AccountUsageLike, type UsageReportLike } from '../../lib/chatModels';
import { configApi } from '../../lib/configApi';
import { taskLabel, type ModelTaskId, type RankEntry, type RankedCandidate, type RankingsPayload } from '../../lib/modelRankings';

function rankEntry(row: RankedCandidate): RankEntry {
  return { provider: row.provider, model: row.model, accountId: row.rankAccountId };
}

function rowKey(row: RankedCandidate): string {
  return JSON.stringify([row.provider, row.model, row.rankAccountId]);
}

export function ModelRankings() {
  const [data, setData] = useState<RankingsPayload | null>(null);
  const [usage, setUsage] = useState<UsageReportLike | null>(null);
  const [refreshingUsage, setRefreshingUsage] = useState(false);
  const [task, setTask] = useState<ModelTaskId>('coding');
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [dragIndex, setDragIndex] = useState<number | null>(null);

  const load = useCallback(async () => {
    try {
      const [ranks, usageReport] = await Promise.all([
        configApi.modelRankings(),
        assistantRequest('/llm/usage').catch(() => null),
      ]);
      setData(ranks);
      if (usageReport) setUsage(usageReport);
    } catch (e) { setNote((e as Error).message); }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const refreshUsage = async (accountLabel?: string, accountId?: string) => {
    if (refreshingUsage) return;
    setRefreshingUsage(true);
    try {
      const result = await configApi.refreshAiAccounts(accountId);
      setUsage(result.usage);
      setData(await configApi.modelRankings());
      if (result.failedAccounts.length) {
        setNote(`Could not refresh models for ${result.failedAccounts.join(', ')}. Try again in a moment.`);
      } else if (accountId && result.usage.accounts?.[accountId]) {
        const au = result.usage.accounts[accountId];
        const rc = au.resetCredits;
        const rcText = rc ? ` · ${rc.availableCount} usage refresh${rc.availableCount === 1 ? '' : 'es'} available` : '';
        setNote(`Models and usage refreshed for ${accountLabel || 'account'}${au.remainingPercent != null ? `: ${au.remainingPercent}% left` : ''}${rcText}.`);
      } else {
        setNote('Models and usage refreshed for all connected accounts.');
      }
    } catch (e) {
      setNote((e as Error).message);
    } finally {
      setRefreshingUsage(false);
    }
  };

  const current = data?.tasks.find((t) => t.id === task);

  const save = async (ranks: RankEntry[]) => {
    setBusy(true);
    try {
      setData(await configApi.setModelRanking(task, ranks));
      setNote(null);
    } catch (e) { setNote((e as Error).message); }
    finally { setBusy(false); }
  };

  const move = (from: number, to: number) => {
    if (!current || from === to || to < 0 || to >= current.ranks.length) return;
    const next = current.ranks.slice();
    const [row] = next.splice(from, 1);
    next.splice(to, 0, row);
    void save(next.map(rankEntry));
  };

  const add = (row: RankedCandidate) => {
    if (!current) return;
    void save([...current.ranks, row].map(rankEntry));
  };

  const reset = async (all = false) => {
    setBusy(true);
    try {
      setData(await configApi.resetModelRankings(all ? undefined : task));
      setNote(all ? 'All rankings reset to defaults.' : `${taskLabel(task)} reset to defaults.`);
    } catch (e) { setNote((e as Error).message); }
    finally { setBusy(false); }
  };

  const usageForRow = (row: RankedCandidate): AccountUsageLike | null => {
    if (!usage) return null;
    if (row.accountId && usage.accounts[row.accountId]) return usage.accounts[row.accountId];
    if (row.rankAccountId && usage.accounts[row.rankAccountId]) return usage.accounts[row.rankAccountId];
    return row.provider === 'chatgpt' ? usage.chatgpt : null;
  };

  const rowText = (row: RankedCandidate, i?: number) => {
    const status = row.usable ? '' : row.hint || 'Unavailable';
    const u = usageForRow(row);
    const refreshCount = u?.resetCredits?.availableCount;
    const tip = usageRefreshTooltip(u);
    const acctId = row.accountId || row.rankAccountId;
    return (
      <>
        {i != null && <span className="model-rankings__rank">{i + 1}</span>}
        <span className="model-rankings__main" title={tip}>
          <span className="model-rankings__name">{row.displayName}</span>
          <span className="model-rankings__sub">{[row.accountLabel, status].filter(Boolean).join(' · ')}</span>
        </span>
        {u && (
          <span className="model-picker__usage-group">
            <button
              type="button"
              className={`model-picker__refresh-pill has-usage-tip${refreshCount ? ' has-credits' : ''}`}
              disabled={refreshingUsage}
              title={tip}
              data-tooltip={tip}
              onClick={() => void refreshUsage(row.accountLabel || row.displayName, acctId)}
            >
              ↻{refreshCount != null ? ` ${refreshCount}` : ' Refresh'}
            </button>
            <UsageRing usage={u} />
          </span>
        )}
      </>
    );
  };

  return (
    <section className="model-rankings" aria-labelledby="model-rankings-title">
      <div className="model-rankings__head">
        <div>
          <h2 id="model-rankings-title">Rankings by task</h2>
          <p>Drag to reorder, or use the arrows on a phone. Pick for me and automatic fallback follow this list. Models you add later appear at the bottom until you rank them. Dimmed rows are disconnected, not entitled, or at their limit.</p>
        </div>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <button type="button" className="cfg-btn cfg-btn--secondary" disabled={busy || refreshingUsage} title="Check all connected accounts for new models and update their usage" onClick={() => void refreshUsage()}>
            {refreshingUsage ? '↻ Refreshing…' : '↻ Refresh models & usage'}
          </button>
          <button type="button" className="cfg-btn cfg-btn--secondary" disabled={busy} onClick={() => void reset(false)}>Reset this list</button>
        </div>
      </div>
      <div className="model-rankings__tabs" role="tablist" aria-label="Task">
        {(data?.tasks ?? []).map((t) => (
          <button key={t.id} type="button" role="tab" aria-selected={task === t.id} className={`model-rankings__tab${task === t.id ? ' is-active' : ''}`} onClick={() => setTask(t.id)}>{t.label}</button>
        ))}
      </div>
      {note && <p className="cfg-field__hint" role="status">{note}</p>}
      {!current ? <p className="cfg-field__hint">Loading rankings…</p> : (
        <>
          <ol className="model-rankings__list">
            {current.ranks.map((row, i) => {
              const dim = !row.usable;
              return (
                <li key={rowKey(row)}
                  className={`model-rankings__row${dim ? ' is-dim' : ''}`}
                  draggable={!busy}
                  onDragStart={() => setDragIndex(i)}
                  onDragOver={(e) => e.preventDefault()}
                  onDrop={() => { if (dragIndex != null) move(dragIndex, i); setDragIndex(null); }}
                  onDragEnd={() => setDragIndex(null)}>
                  <button type="button" className="model-rankings__handle" aria-label="Drag to reorder" disabled={busy}>⋮⋮</button>
                  {rowText(row, i)}
                  <span className="model-rankings__moves">
                    <button type="button" aria-label="Move up" disabled={busy || i === 0} onClick={() => move(i, i - 1)}>↑</button>
                    <button type="button" aria-label="Move down" disabled={busy || i === current.ranks.length - 1} onClick={() => move(i, i + 1)}>↓</button>
                  </span>
                </li>
              );
            })}
          </ol>
          {current.unranked.length > 0 && (
            <>
              <div className="model-rankings__section-label">Unranked models</div>
              <ul className="model-rankings__list">
                {current.unranked.map((row) => (
                  <li key={rowKey(row)} className={`model-rankings__row is-unranked${!row.usable ? ' is-dim' : ''}`}>
                    {rowText(row)}
                    <button type="button" className="cfg-btn cfg-btn--secondary" disabled={busy} onClick={() => add(row)}>Add</button>
                  </li>
                ))}
              </ul>
            </>
          )}
        </>
      )}
    </section>
  );
}

