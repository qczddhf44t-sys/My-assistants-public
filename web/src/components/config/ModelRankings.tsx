import { useCallback, useEffect, useState } from 'react';
import { configApi } from '../../lib/configApi';
import { taskLabel, type ModelTaskId, type RankedCandidate, type RankingsPayload } from '../../lib/modelRankings';

export function ModelRankings() {
  const [data, setData] = useState<RankingsPayload | null>(null);
  const [task, setTask] = useState<ModelTaskId>('coding');
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [dragIndex, setDragIndex] = useState<number | null>(null);

  const load = useCallback(async () => {
    try { setData(await configApi.modelRankings()); }
    catch (e) { setNote((e as Error).message); }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const current = data?.tasks.find((t) => t.id === task);

  const save = async (ranks: { provider: string; model: string }[]) => {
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
    void save(next.map((r) => ({ provider: r.provider, model: r.model })));
  };

  const add = (row: RankedCandidate) => {
    if (!current) return;
    void save([...current.ranks, row].map((r) => ({ provider: r.provider, model: r.model })));
  };

  const reset = async (all = false) => {
    setBusy(true);
    try {
      setData(await configApi.resetModelRankings(all ? undefined : task));
      setNote(all ? 'All rankings reset to defaults.' : `${taskLabel(task)} reset to defaults.`);
    } catch (e) { setNote((e as Error).message); }
    finally { setBusy(false); }
  };

  const rowText = (row: RankedCandidate, i?: number) => {
    const status = !row.connected ? (row.hint || 'Not connected') : row.atLimit ? 'At its limit' : (!row.available ? (row.hint || 'Unavailable') : (row.accountLabel || ''));
    return (
      <>
        {i != null && <span className="model-rankings__rank">{i + 1}</span>}
        <span className="model-rankings__main">
          <span className="model-rankings__name">{row.displayName}</span>
          <span className="model-rankings__sub">{status}</span>
        </span>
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
        <button type="button" className="cfg-btn cfg-btn--secondary" disabled={busy} onClick={() => void reset(false)}>Reset this list</button>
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
                <li key={`${row.provider}::${row.model}`}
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
                  <li key={`${row.provider}::${row.model}`} className={`model-rankings__row is-unranked${!row.usable ? ' is-dim' : ''}`}>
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

