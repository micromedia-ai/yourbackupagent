// The Cloud Run drill workflow: what it is made from, and its scripts run
// for real (bash) against stand-ins for gcloud, docker and curl.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, chmodSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { signIn } from '../lib/drill.js';
import { serviceFacts, serviceWorkflow } from '../lib/servicedrill.js';

const facts = serviceFacts(['sites/hosting/Dockerfile', 'Dockerfile', 'src/server.ts'], '{"firestore":{"rules":"firestore.rules"}}');
const wf = serviceWorkflow({ projectId: 'shop-prod', label: 'Shop', facts, signIn: signIn('workload_identity_provider: P\nservice_account: S', '') });

// The `run: |` script of a named step.
function script(name) {
  const step = wf.split('\n      - name: ').find((s) => s.startsWith(name));
  assert.ok(step, name);
  return step.split('        run: |\n')[1].split('\n').map((l) => l.replace(/^ {10}/, '')).join('\n');
}

const FAKE = `#!/bin/bash
tool=$(basename "$0"); echo "$tool $*" >> "$T/calls"
case "$tool $*" in
  *"service-accounts describe"*|*"repositories describe"*) exit 1 ;;
  *"print-access-token"*) echo token ;;
  *"services describe"*) echo https://drill-app.example ;;
  *generateIdToken*) [ -f "$T/asked" ] || { touch "$T/asked"; exit 22; }; echo '{"token":"idt"}' ;;
  curl*https://drill-app.example*) n=$(cat "$T/n" 2>/dev/null || echo 0); echo $((n+1)) > "$T/n"; [ "$n" = 0 ] && printf 403 || printf "$CODE" ;;
esac
`;
// -e: how GitHub runs a step that names no shell.
function bash(code, { env = {}, hook, backupEnv = 'REGIONS="europe-west1 us-east1"\nHEALTH_PATH=/health\nCI_SA=ci@shop.iam.gserviceaccount.com\n' } = {}) {
  const T = mkdtempSync(join(tmpdir(), 'drill-'));
  mkdirSync(join(T, 'bin')); mkdirSync(join(T, 'backup-kit'));
  for (const t of ['gcloud', 'docker', 'curl', 'sleep']) { writeFileSync(join(T, 'bin', t), FAKE); chmodSync(join(T, 'bin', t), 0o755); }
  writeFileSync(join(T, 'backup-kit/backup.env'), backupEnv);
  if (hook) writeFileSync(join(T, 'backup-kit/drill-service.sh'), hook);
  const r = spawnSync('bash', ['-e', '-c', code], { cwd: T, encoding: 'utf8', env: { PATH: `${T}/bin:${process.env.PATH}`, T, HOOK: 'backup-kit/drill-service.sh', PROJECT: 'my-drill', PRODUCTION: 'shop-prod', GITHUB_ENV: `${T}/genv`, GITHUB_STEP_SUMMARY: `${T}/sum`, GITHUB_RUN_ID: '7', GITHUB_RUN_ATTEMPT: '1', CODE: '200', ...env } });
  const read = (f) => (existsSync(join(T, f)) ? readFileSync(join(T, f), 'utf8') : '');
  const out = { status: r.status, out: r.stdout + r.stderr, calls: read('calls'), genv: read('genv') };
  rmSync(T, { recursive: true });
  return out;
}

test('made from the Dockerfile nearest the root, or not at all', () => {
  assert.deepEqual(facts, { dir: '.', firestore: true, fbDir: '.' });
  assert.equal(serviceFacts(['app/Dockerfile', 'test/Dockerfile']).dir, 'app');
  assert.equal(serviceFacts(['test/Dockerfile', 'package.json']), null);
  assert.equal(serviceFacts(['a;b/Dockerfile']), null);
});

test('the workflow guards production, signs in keyless after the build, deploys indexes', () => {
  assert.match(wf, /PRODUCTION: shop-prod\n/);
  assert.match(wf, /if: github\.ref == 'refs\/heads\/main'/);
  assert.match(wf, /id-token: write/);
  assert.ok(wf.indexOf('docker build') < wf.indexOf('google-github-actions/auth'));
  assert.match(wf, /deploy --only firestore --project "\$PROJECT"/);
  assert.doesNotMatch(serviceWorkflow({ projectId: 'p', label: 'P', facts: { ...facts, firestore: false }, signIn: signIn('', 'K') }), /firebase-tools|id-token/);
  for (const project of ['shop-prod', 'other-app']) assert.notEqual(bash(script('Check the target'), { env: { PROJECT: project } }).status, 0, project);
  assert.equal(bash(script('Check the target')).status, 0);
});

test('start: a private single instance under its own account, settings from the hook', () => {
  const r = bash(script('Start the container'), { hook: `[ "$1" = env ] && echo '{"KEY":"secret-value"}' > "$DRILL_ENV_FILE"` });
  assert.equal(r.status, 0, r.out);
  assert.match(r.calls, /gcloud run deploy drill-app --image europe-west1-docker\.pkg\.dev\/my-drill\/drill-app\/app:7-1 --region europe-west1 --project my-drill .*--no-allow-unauthenticated .*--max-instances 1/);
  assert.match(r.calls, /--member serviceAccount:ci@shop\.iam\.gserviceaccount\.com --role roles\/iam\.serviceAccountTokenCreator/);
  assert.doesNotMatch(r.calls, /shop-prod|allUsers/);
  assert.match(r.out, /settings: KEY/);
  assert.doesNotMatch(r.out + r.calls, /secret-value/);
  assert.equal(bash(script('Start the container')).status, 0);
  const bad = bash(script('Start the container'), { hook: 'echo "[1]" > "$DRILL_ENV_FILE"' });
  assert.notEqual(bad.status, 0);
  assert.doesNotMatch(bad.calls, /run deploy/);
});

test('check: waits for the permission, then needs the health path and the hook to pass', () => {
  const env = { REGION: 'europe-west1', SA: 'drill-app@my-drill.iam.gserviceaccount.com', DRILL_TMP: '/tmp/drill-none' };
  const check = script('Check the rebuilt service');
  const ok = bash(check, { env, hook: '[ "$1" = check ] && echo "asked $SERVICE_URL with $ID_TOKEN"' });
  assert.equal(ok.status, 0, ok.out);
  assert.match(ok.out, /asked https:\/\/drill-app\.example with idt[\s\S]*REBUILD DRILL PASSED/);
  assert.match(ok.calls, /X-Serverless-Authorization: Bearer idt https:\/\/drill-app\.example\/health/);
  assert.equal(bash(check, { env, hook: 'exit 1' }).status, 1);
  for (const CODE of ['404', '500', '403']) assert.equal(bash(check, { env: { ...env, CODE } }).status, 1, CODE);
  // Without a health path any page counts, a missing one with a warning.
  const none = { backupEnv: 'REGIONS=x\n' };
  assert.equal(bash(check, { env: { ...env, CODE: '404' }, ...none }).status, 0);
  assert.equal(bash(check, { env: { ...env, CODE: '503' }, ...none }).status, 1);
});
