import { call } from '../lib/firebase';
import { useState } from 'react';
import { analytics, daily, dayKeys, statusCells, useAllSets, useArchives, useDoc, useLog, useProjects, type Archive, type Project } from '../lib/data';
import { ago, bytes, monthlyCost, num, runDate, tsDate, when } from '../lib/format';
import { link } from '../lib/route';
import { Bars, Kpi, StatusGrid } from '../components/charts';
import { Dialog, Pill, statusTone, useBusy } from '../components/ui';
import { LogList } from './Log';

export const PROJECT_COLORS = ['var(--c1)', 'var(--c2)', 'var(--c3)', 'var(--c4)'];

export function DrillSlot() {
  const slot = useDoc<{ project: string; labels: Record<string, string>; refreshedAt: any }>('drill/slot');
  const { rows: projects } = useProjects();
  const lock = useDoc<{ project: string; action: string; by: string; at: any; until: any }>('drill/lock');
  if (!slot) return null;
  const locked = lock && tsDate(lock.until) && (tsDate(lock.until) as Date) > new Date();
  const l = slot.labels || {};
  const of = l['drill-of'];
  const state = l['drill-data'];
  // A Cloud Run drill is private: only a Hosting site has an address to open.
  const web = (projects || []).find((p) => p.projectId === of)?.parts?.includes('web') !== false;
  return (
    <div className="slot">
      <span className="label">Drill project</span> <code>{slot.project}</code>{' '}
      {!of ? <Pill tone="ok">free</Pill> : state === 'running' ? <Pill tone="warn">busy: drill of {of} running</Pill>
        : <Pill tone={state === 'passed' ? 'info' : 'bad'}>holds a drill of {of} ({state || 'unknown'}{l['drill-site'] ? `, site ${l['drill-site']}` : ''})</Pill>}
      {of && state !== 'running' && l['drill-site'] === 'passed' && web && <> <a id="drill-site-link" href={`https://${slot.project}.web.app`} target="_blank" rel="noopener noreferrer">Open the rebuilt site ↗</a></>}
      {locked && <> <Pill tone="warn">busy: {lock!.action} of {lock!.project}, started {ago(tsDate(lock!.at))} by {lock!.by}</Pill></>}
      <span className="muted small"> · checked {ago(tsDate(slot.refreshedAt))}</span>
    </div>
  );
}

export function RefreshButton() {
  const { busy, run, banner } = useBusy();
  return (
    <>
      <button className="btn" disabled={!!busy} onClick={() => run('refresh', async () => {
        const r = await call<{ results: any[] }>('refresh');
        const bad = r.results.filter((x) => x.error || (x.errors && x.errors.length));
        return { text: bad.length ? `Refreshed, with problems: ${bad.map((b) => `${b.projectId || b.repo}: ${b.error || b.errors.join('; ')}`).join(' · ')}` : 'Refreshed every project.' };
      })}>{busy ? 'Refreshing…' : 'Refresh now'}</button>
      {banner}
    </>
  );
}

function Card({ p }: { p: Project }) {
  const h = p.health || { level: 'bad', text: 'Not read yet' };
  return (
    <a className="pcard" {...link(`/projects/${encodeURIComponent(p.projectId)}`)}>
      <span className="pname">{p.label}</span>
      <code className="small muted">{p.projectId}</code>
      <span><Pill tone={statusTone(h.level)}>{h.text}</Pill></span>
      <span className="small muted">
        {h.newestGood ? `Good backup ${ago(runDate(h.newestGood))}` : 'No good backup'} · {h.goodCount ?? 0} good sets (keeps ≥ {p.keepMinSets})
        {p.totals ? ` · ${bytes(p.totals.bytes)}` : ''}
      </span>
      {p.errors && p.errors.length > 0 && <span className="small bad-text">{p.errors[0]}</span>}
    </a>
  );
}

// Retired projects kept as one full backup in the vault (backup.sh archive).
export function Archives() {
  const { rows } = useArchives();
  const [note, setNote] = useState<{ project: string; text: string } | null>(null);
  const { busy, run, banner } = useBusy();
  if (!rows || rows.length === 0) return null;
  const drillPill = (a: Archive) => !a.drill ? <Pill tone="muted">no drill</Pill>
    : <Pill tone={a.drill.status === 'passed' ? 'ok' : a.drill.status === 'failed' ? 'bad' : 'warn'} title={a.drill.detail || undefined}>
        drill {a.drill.status}{a.drill.site === 'passed' ? ' + site' : a.drill.status === 'passed' ? ' (data)' : ''}
      </Pill>;
  return (
    <section className="panel" id="archives">
      <h4>Archived projects ({rows.length})</h4>
      <p className="small muted">Kept for good in the vault: one full backup, the code (git bundle) and a note on how to bring the project back. No nightly backups.</p>
      <div className="tscroll"><table>
        <thead><tr><th>Project</th><th>Archived</th><th>Holds</th><th>Size</th><th>Drill</th><th /></tr></thead>
        <tbody>
          {[...rows].sort((a, b) => a.projectId.localeCompare(b.projectId)).map((a) => (
            <tr key={a.projectId}>
              <td><code>{a.projectId}</code>{(a.copies || []).length > 1 && <span className="small muted"> · {a.copies!.length} copies</span>}</td>
              <td title={a.id}>{when(runDate(a.id))}</td>
              <td className="small">{num(a.docs)} docs · {num(a.files)} files · {num(a.users)} users{a.hasCode ? ' · code' : ''}</td>
              <td>{bytes(a.bytes)}</td>
              <td>{drillPill(a)}</td>
              <td>{a.hasRestoreNote && <button className="btn small" disabled={!!busy} onClick={() => run(a.projectId, async () => {
                const r = await call<{ text: string }>('archiveNote', { project: a.projectId });
                setNote({ project: a.projectId, text: r.text });
              })}>{busy === a.projectId ? 'Opening…' : 'How to restore'}</button>}</td>
            </tr>
          ))}
        </tbody>
      </table></div>
      {banner}
      {note && <Dialog title={`Bring back ${note.project}`} onClose={() => setNote(null)}><pre className="detail note">{note.text}</pre></Dialog>}
    </section>
  );
}

export function Kpis({ days = 30 }: { days?: number }) {
  const { rows: projects } = useProjects();
  const sets = useAllSets();
  const { rows: log } = useLog(300);
  if (!projects || !sets || !log) return null;
  const a = analytics(projects, sets, log, days);
  const worst = a.oldestNewestGoodHours;
  return (
    <div className="kpis">
      <Kpi label="Projects" value={`${a.healthy} of ${a.projects - a.paused}`} sub={a.paused ? `healthy · ${a.paused} paused` : 'healthy'} tone={a.healthy === a.projects - a.paused ? 'ok' : 'warn'} />
      <Kpi label={`Good runs, ${days} days`} value={a.rate == null ? '—' : `${a.rate}%`} sub={`${a.good} of ${a.runs}`} tone={a.rate == null ? undefined : a.rate >= 95 ? 'ok' : a.rate >= 80 ? 'warn' : 'bad'} />
      <Kpi label="Furthest behind" value={worst == null ? '—' : worst < 48 ? `${Math.round(worst)}h` : `${Math.round(worst / 24)}d`} sub="since a project's newest good backup" tone={worst == null ? 'bad' : worst <= 26 ? 'ok' : worst <= 50 ? 'warn' : 'bad'} />
      <Kpi label="Stored" value={bytes(a.bytes)} sub={`${a.sets} sets · about $${monthlyCost(a.bytes).toFixed(2)}/month`} />
      <Kpi label={`Drills, ${days} days`} value={`${a.drillsPassed} passed`} sub={a.drillsFailed ? `${a.drillsFailed} failed` : 'none failed'} tone={a.drillsFailed ? 'bad' : a.drillsPassed ? 'ok' : undefined} />
    </div>
  );
}

export function Overview() {
  const { rows: projects, error } = useProjects();
  const sets = useAllSets();
  const { rows: log } = useLog(8);
  const ids = (projects || []).map((p) => p.projectId);
  const d = sets && projects ? daily(sets, ids) : null;
  const k = dayKeys(30);
  // The nightly refresh failed silently once, and old numbers looked current.
  const stale = (projects || []).filter((p) => Date.now() - (tsDate(p.refreshedAt)?.getTime() ?? Date.now()) > 30 * 3600000);
  const oldest = (projects || []).map((p) => tsDate(p.refreshedAt)).filter((x): x is Date => !!x).sort((a, b) => a.getTime() - b.getTime())[0];
  return (
    <div className="stack">
      <div className="row between">
        <h1>Overview</h1>
        <div className="row"><RefreshButton /></div>
      </div>
      {error && <p className="banner bad">{error}</p>}
      {stale.length > 0 && <p className="banner warn" role="status">Old numbers for {stale.map((p) => p.label).join(', ')}: last read {ago(oldest)}. The nightly refresh has not finished since, so email alerts may be off too. This says nothing about the backups themselves. Press Refresh now.</p>}
      <Kpis />
      <DrillSlot />
      <div className="cards">
        {(projects || []).map((p) => <Card key={p.projectId} p={p} />)}
        <a className="pcard add" {...link('/protect')}>+ Protect a repository</a>
      </div>
      <Archives />
      {projects && projects.length === 0 && <p className="muted">No projects read yet. Press Refresh now (it reads every repository listed in Settings).</p>}
      {sets && projects && projects.length > 0 && (
        <section className="panel">
          <h4>Every night, last 30 days</h4>
          <StatusGrid days={30} dayLabels={k.labels} rows={projects.map((p) => ({ label: p.label, cells: statusCells(sets, p.projectId, k.keys) }))} />
          <div className="legend"><span><i className="cell succeeded" />good</span><span><i className="cell failed" />failed</span><span><i className="cell incomplete" />incomplete</span><span><i className="cell none" />no run</span></div>
        </section>
      )}
      <div className="split">
        <section className="panel">
          <h4>Size of each night's good backup</h4>
          {d ? <Bars labels={d.labels} flags={d.failed} unit={bytes} series={(projects || []).map((p, i) => ({ label: p.label, color: PROJECT_COLORS[i % 4], values: d.values[i] }))} /> : <p className="muted">Loading…</p>}
          <div className="legend">
            {(projects || []).map((p, i) => <span key={p.projectId}><i style={{ background: PROJECT_COLORS[i % 4] }} />{p.label}</span>)}
            <span><i style={{ background: 'var(--bad)', height: 4 }} />red mark: a run failed that day</span>
          </div>
        </section>
        <section className="panel">
          <div className="row between"><h4>Latest actions</h4><a className="small" {...link('/log')}>Whole log</a></div>
          {log ? <LogList rows={log} compact /> : <p className="muted">Loading…</p>}
          {log && log.length === 0 && <p className="muted">Nothing yet.</p>}
          <p className="small muted">Times are your local time. Every project was read since {when(oldest)}.</p>
        </section>
      </div>
    </div>
  );
}
