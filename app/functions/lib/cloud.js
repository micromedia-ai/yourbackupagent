// Google Cloud calls the app's runner service account makes: read backup
// sets in each project's backup bucket and the vault, delete a set from a
// project's bucket, read the drill project's labels, start the kit runner job.
import { Storage } from '@google-cloud/storage';
import { GoogleAuth } from 'google-auth-library';
import { summarize, RUN_ID } from './sets.js';
import { groupArchives, archiveRow } from './archives.js';

const storage = new Storage();
const auth = new GoogleAuth({ scopes: ['https://www.googleapis.com/auth/cloud-platform'] });

// FAKE_GOOGLE_API: only for the offline end-to-end test (a fake Resource
// Manager and Cloud Run at that address, no Google sign-in).
async function api(method, url, body) {
  if (process.env.FAKE_GOOGLE_API) {
    const res = await fetch(url.replace(/^https:\/\/[^/]+/, process.env.FAKE_GOOGLE_API), {
      method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) throw Object.assign(new Error(`${method} ${url}: ${res.status}`), { status: res.status });
    return res.json();
  }
  const client = await auth.getClient();
  const res = await client.request({ method, url, data: body, validateStatus: () => true });
  if (res.status >= 400) {
    const msg = res.data && res.data.error ? res.data.error.message : String(res.status);
    const err = new Error(`${method} ${url.split('?')[0]}: ${msg}`);
    err.status = res.status;
    throw err;
  }
  return res.data;
}

// eachObject(bucket, prefix, fn): fn(name, bytes) for every object, one page at
// a time. Keeping whole listings of every project in memory at once ran the
// nightly refresh out of its 512 MiB, so callers keep totals only.
async function eachObject(bucket, prefix, fn) {
  let query = { prefix, autoPaginate: false, maxResults: 1000, fields: 'items(name,size),nextPageToken' };
  while (query) {
    const [files, next] = await storage.bucket(bucket).getFiles(query);
    // With `fields` the library hands back plain { name, size } objects.
    for (const f of files) fn(f.name, Number(f.size || 0));
    query = next;
  }
}

// listSets(bucket, known) -> [summary]. known: Map id -> earlier summary;
// a finished set whose size has not changed is not read again.
export async function listSets(bucket, known = new Map()) {
  const runs = new Map();
  await eachObject(bucket, 'runs/', (name, size) => {
    const m = name.match(/^runs\/([0-9]{8}T[0-9]{6}Z)\/(.+)$/);
    if (!m || !RUN_ID.test(m[1])) return;
    const r = runs.get(m[1]) || { bytes: 0, objects: 0, hasManifest: false };
    r.bytes += size;
    r.objects += 1;
    if (m[2] === 'manifest.json') r.hasManifest = true;
    runs.set(m[1], r);
  });
  const out = [];
  for (const [id, listing] of runs) {
    const old = known.get(id);
    // Summaries from before storeBytes existed are read once more.
    if (old && old.bytes === listing.bytes && 'storeBytes' in old && (old.status === 'succeeded' || old.status === 'failed')) {
      out.push(old);
      continue;
    }
    let manifest = null;
    if (listing.hasManifest) {
      try {
        const [buf] = await storage.bucket(bucket).file(`runs/${id}/manifest.json`).download();
        manifest = JSON.parse(buf.toString('utf8'));
      } catch {
        manifest = null; // summarize() marks it unknown: never deleted
      }
    }
    out.push(summarize(id, manifest, listing));
  }
  return out.sort((a, b) => (a.id < b.id ? 1 : -1));
}

// listArchives(bucket) -> one row per archive/<project>/<id>/ in that bucket,
// with its manifest counts and drill result (archives.js). A missing bucket
// (e.g. no EU archives yet) is an empty list.
export async function listArchives(bucket) {
  const files = [];
  try {
    await eachObject(bucket, 'archive/', (name, size) => files.push({ name, size }));
  } catch (e) {
    if (e && e.code === 404) return [];
    throw e;
  }
  const groups = groupArchives(files);
  const json = async (name) => {
    try { const [buf] = await storage.bucket(bucket).file(name).download(); return JSON.parse(buf.toString('utf8')); } catch { return null; }
  };
  const out = [];
  for (const a of groups.values()) {
    const base = `archive/${a.projectId}/${a.id}`;
    out.push(archiveRow(bucket, a, a.hasManifest ? await json(`${base}/manifest.json`) : null, a.hasDrill ? await json(`${base}/drill.json`) : null));
  }
  return out;
}

// restoreNote(bucket, project, id) -> RESTORE.md text, or null.
export async function restoreNote(bucket, project, id) {
  try {
    const [buf] = await storage.bucket(bucket).file(`archive/${project}/${id}/RESTORE.md`).download();
    return buf.toString('utf8');
  } catch {
    return null;
  }
}

// storeBytes(bucket): size of the shared file store (files/) that sets in
// changed-files mode (STORAGE_MODE=changed) refer to.
export async function storeBytes(bucket) {
  let total = 0;
  await eachObject(bucket, 'files/', (_name, size) => { total += size; });
  return total;
}

export async function deleteSet(bucket, id) {
  if (!RUN_ID.test(id)) throw new Error(`not a backup id: ${id}`);
  await storage.bucket(bucket).deleteFiles({ prefix: `runs/${id}/`, force: true });
}

// The drill project's labels (set by backup.sh rebuild): who holds it.
export async function drillLabels(project) {
  const p = await api('GET', `https://cloudresourcemanager.googleapis.com/v3/projects/${project}`);
  return p.labels || {};
}

// Start one execution of the kit runner job with these args and env.
export async function runJob({ project, region, job, args, env }) {
  const url = `https://run.googleapis.com/v2/projects/${project}/locations/${region}/jobs/${job}:run`;
  const op = await api('POST', url, {
    overrides: { containerOverrides: [{ args, env: Object.entries(env).map(([name, value]) => ({ name, value: String(value) })) }] },
  });
  return op && op.metadata ? op.metadata.name : op && op.name;
}

export function jobRunning(execution) {
  return api('GET', `https://run.googleapis.com/v2/${execution}`).then((e) => !e.completionTime).catch(() => false);
}

// ---- a person's own short-lived Google sign-in ("Set it up here") -----------
// Only checked here (who it is, that it owns the project); the kit runner
// does the work with it. FAKE_GOOGLE_API serves these in the offline test.
async function asUser(token, method, url, body) {
  const target = process.env.FAKE_GOOGLE_API ? url.replace(/^https:\/\/[^/]+/, process.env.FAKE_GOOGLE_API) : url;
  const res = await fetch(target, {
    method, headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error((data.error && (data.error.message || data.error_description || data.error)) || String(res.status)), { status: res.status });
  return data;
}

// tokenInfo(token) -> { email, scopes, expiresIn } of a Google access token.
export async function tokenInfo(token) {
  const t = await asUser(token, 'GET', `https://oauth2.googleapis.com/tokeninfo?access_token=${encodeURIComponent(token)}`);
  return { email: String(t.email || '').toLowerCase(), scopes: String(t.scope || '').split(' '), expiresIn: Number(t.expires_in || 0) };
}

// ownsProject(token, project): may that sign-in change the project's IAM policy?
export async function ownsProject(token, project) {
  const r = await asUser(token, 'POST', `https://cloudresourcemanager.googleapis.com/v1/projects/${project}:testIamPermissions`,
    { permissions: ['resourcemanager.projects.setIamPolicy'] }).catch(() => ({}));
  return (r.permissions || []).includes('resourcemanager.projects.setIamPolicy');
}
