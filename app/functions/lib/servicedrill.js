// The site part of a rebuild drill for a project that runs on Cloud Run: a
// .github/workflows/rebuild-drill.yml that builds the repository's Dockerfile
// from main and starts it in the drill project on the restored data. (Firebase
// Hosting sites have their own, drill.js.)
//
// What a container needs differs per project, so a repository can have a hook,
// backup-kit/drill-service.sh, called twice with PROJECT, REGION and DRILL_TMP:
//   env     writes the container's environment to $DRILL_ENV_FILE, a JSON
//           object of strings (throwaway keys; nothing that sends or charges)
//   check   asks the running copy ($SERVICE_URL) for real data; it is private,
//           so each request carries X-Serverless-Authorization: Bearer $ID_TOKEN
// Without a hook the container only gets GOOGLE_CLOUD_PROJECT, and the check is
// HEALTH_PATH (or that / answers).
import { GUARD_STEP, TELL_STEP, signInSteps } from './drill.js';
import { liveDockerfiles } from './parts.js';

// serviceFacts(paths, firebaseJsonText, fbDir) -> what the workflow needs, or
// null without a Dockerfile. The one nearest the root is the service.
export function serviceFacts(paths, fbText = '', fbDir = '.') {
  const files = liveDockerfiles(paths).sort((a, b) => a.split('/').length - b.split('/').length || (a < b ? -1 : 1));
  // The folder goes into a shell command.
  const file = files.find((f) => /^[\w./-]+$/.test(f));
  if (!file) return null;
  let fb = {};
  try { fb = fbText ? JSON.parse(fbText) : {}; } catch { fb = {}; }
  return { dir: file.replace(/\/?Dockerfile$/, '') || '.', firestore: Boolean(fb.firestore), fbDir };
}

// serviceWorkflow({projectId, label, facts, signIn}) -> workflow text.
export function serviceWorkflow({ projectId, label, facts, signIn: si }) {
  const { dir, firestore, fbDir } = facts;
  const indexes = firestore ? `

      - name: Firestore rules and indexes${fbDir !== '.' ? `\n        working-directory: ${fbDir}` : ''}
        run: |
          set -euo pipefail
          # An import brings documents only; queries need the indexes too.
          npx --yes firebase-tools@latest deploy --only firestore --project "$PROJECT" --non-interactive --force
          for i in $(seq 1 60); do
            left=$(gcloud firestore indexes composite list --project "$PROJECT" --format='value(state)' | grep -vc READY || true)
            echo "indexes still building: $left"
            [ "$left" = "0" ] && break
            [ "$i" = "60" ] && { echo "::error::$left indexes are still building after 15 minutes"; exit 1; }
            sleep 15
          done` : '';
  return `name: Rebuild drill

# Made by YourBackupAgent for this repository's Dockerfile (${label}).
# YourBackupAgent's rebuild drill ("Restore…" on a backup set in the manager
# app) restores the set into its shared drill project, makes this repository's
# backup service account owner there for the drill, and starts this workflow.
# It builds the container from main, starts it there on Cloud Run with the
# restored data, and checks it. The copy is private, runs at most once at a
# time and gets no production secret: its settings come from
# backup-kit/drill-service.sh (when there is one), which also checks it.
# Never touches ${projectId}. Prints names, counts and statuses only.
# Edit freely: the app only remakes this file when asked, by pull request.
on:
  workflow_dispatch:
    inputs:
      project:
        description: 'Drill project id (must contain drill; YourBackupAgent passes it)'
        required: true
      run:
        description: 'Backup id that was restored (for the record)'
        required: false

permissions:
  contents: read${si.keyless ? '\n  id-token: write   # signing in to Google with Workload Identity (no stored key)' : ''}

concurrency:
  group: rebuild-drill
  cancel-in-progress: false

jobs:
  rebuild:
    if: github.ref == 'refs/heads/main'
    runs-on: ubuntu-latest
    timeout-minutes: 60
    env:
      PROJECT: \${{ inputs.project }}
      PRODUCTION: ${projectId}
      HOOK: backup-kit/drill-service.sh
    steps:
${GUARD_STEP}

      - name: Checkout
        uses: actions/checkout@v4
        with:
          persist-credentials: false

      - name: Set up Node 22
        uses: actions/setup-node@v4
        with:
          node-version: '22'

      - name: Build the container (before signing in to Google)
        run: docker build --tag drill-app ${dir}

${signInSteps(si)}
          gcloud services enable run.googleapis.com artifactregistry.googleapis.com iam.googleapis.com \\
            iamcredentials.googleapis.com firestore.googleapis.com firebaserules.googleapis.com --project "$PROJECT"${indexes}

      - name: Start the container on the restored data
        run: |
          set -euo pipefail
          # Permissions of a new account take a while to apply.
          retry() { local i; for i in 1 2 3 4 5 6; do "$@" && return 0; [ "$i" = "6" ] || sleep 10; done; return 1; }
          REGION=$(sed -n 's/^REGIONS=//p' backup-kit/backup.env | tail -1 | tr -d \\"\\' | awk '{print $1}')
          REGION=\${REGION:-us-central1}
          SA="drill-app@$PROJECT.iam.gserviceaccount.com"
          DRILL_TMP=$(mktemp -d)
          { echo "REGION=$REGION"; echo "SA=$SA"; echo "DRILL_TMP=$DRILL_TMP"; } >> "$GITHUB_ENV"
          export REGION DRILL_TMP DRILL_ENV_FILE="$DRILL_TMP/env.yaml"

          # The copy's own account: the restored data in the drill project, nothing else.
          gcloud iam service-accounts describe "$SA" --project "$PROJECT" >/dev/null 2>&1 \\
            || gcloud iam service-accounts create drill-app --display-name "Rebuild drill (Cloud Run)" --project "$PROJECT"
          for role in roles/datastore.user roles/storage.objectAdmin; do
            retry gcloud projects add-iam-policy-binding "$PROJECT" --member "serviceAccount:$SA" --role "$role" --condition=None --quiet --format=none
          done
          # Itself, to sign storage addresses; this workflow, to call the private copy.
          ME=$(sed -n 's/^CI_SA=//p' backup-kit/backup.env | tail -1 | tr -d \\"\\')
          ME=\${ME:-$(gcloud config get-value account 2>/dev/null)}
          for member in "$SA" "$ME"; do
            retry gcloud iam service-accounts add-iam-policy-binding "$SA" --member "serviceAccount:$member" \\
              --role roles/iam.serviceAccountTokenCreator --project "$PROJECT" --quiet --format=none
          done

          if [ -f "$HOOK" ]; then bash "$HOOK" env
          else jq -n --arg p "$PROJECT" '{GOOGLE_CLOUD_PROJECT: $p}' > "$DRILL_ENV_FILE"; fi
          jq -e 'type == "object" and all(.[]; type == "string")' "$DRILL_ENV_FILE" >/dev/null \\
            || { echo "::error::$HOOK env must write a JSON object of strings"; exit 1; }
          echo "settings: $(jq -r 'keys | join(", ")' "$DRILL_ENV_FILE")"

          IMAGE="$REGION-docker.pkg.dev/$PROJECT/drill-app/app:$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT"
          gcloud artifacts repositories describe drill-app --location "$REGION" --project "$PROJECT" >/dev/null 2>&1 \\
            || retry gcloud artifacts repositories create drill-app --repository-format=docker --location "$REGION" --project "$PROJECT" --quiet
          gcloud auth configure-docker "$REGION-docker.pkg.dev" --quiet
          docker tag drill-app "$IMAGE"
          retry docker push --quiet "$IMAGE"
          retry gcloud run deploy drill-app --image "$IMAGE" --region "$REGION" --project "$PROJECT" --service-account "$SA" \\
            --no-allow-unauthenticated --min-instances 0 --max-instances 1 --memory 1Gi --labels drill=copy \\
            --env-vars-file "$DRILL_ENV_FILE" --quiet
          retry gcloud run services add-iam-policy-binding drill-app --region "$REGION" --project "$PROJECT" \\
            --member "serviceAccount:$SA" --role roles/run.invoker --quiet --format=none

      - name: Check the rebuilt service
        id: check
        run: |
          # GitHub runs steps with -e: off here, so that a refused try is tried again.
          set +e -uo pipefail
          HEALTH=$(sed -n 's/^HEALTH_PATH=//p' backup-kit/backup.env | tail -1 | tr -d \\"\\')
          [[ "\${HEALTH:-/}" =~ ^/[A-Za-z0-9._/-]*$ ]] || { echo "::error::HEALTH_PATH must be a path such as /health"; exit 1; }
          SERVICE_URL=$(gcloud run services describe drill-app --region "$REGION" --project "$PROJECT" --format='value(status.url)')
          [ -n "$SERVICE_URL" ] || { echo "::error::the service has no address"; exit 1; }
          ID_TOKEN=""; code=000
          for i in $(seq 1 20); do
            [ -n "$ID_TOKEN" ] || ID_TOKEN=$(curl -fsS -X POST -H "Authorization: Bearer $(gcloud auth print-access-token)" -H 'Content-Type: application/json' \\
              "https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/$SA:generateIdToken" \\
              -d "$(jq -nc --arg a "$SERVICE_URL" '{audience: $a, includeEmail: true}')" 2>/dev/null | jq -r '.token // empty')
            if [ -n "$ID_TOKEN" ]; then
              echo "::add-mask::$ID_TOKEN"
              code=$(curl -s -o /dev/null -m 60 -w '%{http_code}' -H "X-Serverless-Authorization: Bearer $ID_TOKEN" "$SERVICE_URL\${HEALTH:-/}")
              # 401 and 403: the permission to call it has not applied yet.
              case "$code" in 000|401|403|5*) ;; *) break ;; esac
            fi
            [ "$i" = "20" ] || sleep 10
          done
          fail=0
          if [[ "$code" =~ ^2 ]]; then echo "service: \${HEALTH:-/} ok (HTTP $code)"
          elif [ -z "$HEALTH" ] && [[ "$code" =~ ^(3|404) ]]; then echo "::warning::/ answered HTTP $code: the service runs. Set HEALTH_PATH for a strict check."
          else echo "::error::\${HEALTH:-/} answered HTTP $code"; fail=1; fi
          if [ "$fail" = "0" ] && [ -f "$HOOK" ]; then
            export SERVICE_URL ID_TOKEN
            bash "$HOOK" check || { echo "::error::$HOOK check failed"; fail=1; }
          fi
          rm -rf "$DRILL_TMP"
          [ "$fail" = "0" ] && echo "REBUILD DRILL PASSED" || echo "::error::REBUILD DRILL FAILED"
          echo "### Rebuild drill on Cloud Run: $([ "$fail" = "0" ] && echo passed || echo FAILED) (backup \${{ inputs.run }})" >> "$GITHUB_STEP_SUMMARY"
          exit "$fail"

${TELL_STEP}
`;
}
