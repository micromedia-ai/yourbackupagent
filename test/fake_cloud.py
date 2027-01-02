#!/usr/bin/env python3
"""Stand-in for `gcloud` and `curl` in backup-kit/test/run.sh.

Buckets are folders under $FAKE_GCS; Google APIs answer canned JSON shaped
like the real ones. Every call is appended to $FAKE_GCS/../calls.log so the
tests can check what the script did (and did not) touch.
"""
import base64
import hashlib
import json
import os
import re
import shutil
import sys
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(os.environ["FAKE_GCS"])
LOG = ROOT.parent / "calls.log"
PROJECT = os.environ.get("FAKE_PROJECT", "demo-app")


def log(line):
    with open(LOG, "a") as f:
        f.write(line + "\n")


def local(gs):
    assert gs.startswith("gs://"), gs
    return ROOT / gs[5:]


def files_under(p):
    if p.is_file():
        return [p]
    return sorted(x for x in p.rglob("*") if x.is_file()) if p.exists() else []


# ---------------------------------------------------------------- gcloud
def gcloud(args):
    args = [a for a in args if not a.startswith("--account=")]
    log("gcloud " + " ".join(args))
    if os.environ.get("CLOUDSDK_AUTH_ACCESS_TOKEN_FILE"):
        with open(ROOT.parent / "tokenfile.log", "a") as f:
            f.write(" ".join(args) + "\n")
    flags = [a for a in args if a.startswith("--")]
    pos = [a for a in args if not a.startswith("-")]
    head = " ".join(pos[:3])
    if pos[:3] == ["config", "get-value", "account"]:
        print("owner@example.com")
        return 0
    if pos[:2] == ["auth", "print-access-token"]:
        if any(f.startswith("--scopes") for f in flags):
            return 1  # a person's login cannot ask for extra scopes
        print("fake-token")
        return 0
    if pos[:2] == ["projects", "update"] and any(f.startswith(("--update-labels", "--clear-labels")) for f in flags):
        print("ERROR: (gcloud.projects.update) unrecognized arguments: (labels are alpha-only)", file=sys.stderr)
        return 2
    if pos[:3] == ["run", "services", "list"]:
        loc = {"cloud.googleapis.com/location": "europe-west1"}
        print(json.dumps([{"metadata": {"name": "drill-app", "labels": loc}},
                          {"metadata": {"name": "hello-fn", "labels": {**loc, "goog-managed-by": "cloudfunctions"}}}]))
        return 0
    if pos[:3] == ["artifacts", "repositories", "list"]:
        print(json.dumps([{"name": f"projects/demo-drill/locations/europe-west1/repositories/{r}"} for r in ("drill-app", "gcf-artifacts")]))
        return 0
    if pos[:2] == ["projects", "describe"]:
        if "projectNumber" in " ".join(flags):
            print("123456")
        elif "json" in " ".join(flags):
            print(json.dumps({"projectId": pos[2], "labels": json.loads(os.environ.get("FAKE_LABELS", "{}"))}))
        else:
            print(pos[2])
        return 0
    if pos[:3] == ["storage", "buckets", "describe"]:
        p = local(pos[3])
        if not p.is_dir():
            return 1
        if "json" in " ".join(flags):
            print(json.dumps({"name": pos[3][5:], "location": "US"}))
        elif "--raw" in flags and "projectNumber" in " ".join(flags):
            print("123456")
        elif "value(location)" in " ".join(flags):
            print("US-EAST1")
        else:
            print(pos[3][5:])
        return 0
    if pos[:3] == ["storage", "buckets", "list"]:
        proj = next((args[i + 1] for i, a in enumerate(args) if a == "--project"), "")
        for b in sorted(ROOT.iterdir()):
            if b.is_dir() and proj and b.name.startswith(proj):
                print(b.name)
        return 0
    if pos[:3] == ["storage", "buckets", "create"]:
        local(pos[3]).mkdir(parents=True, exist_ok=True)
        return 0
    if pos[:2] == ["storage", "rsync"]:
        src, dst = local(pos[2]), local(pos[3])
        for f in files_under(src):
            t = dst / f.relative_to(src)
            if "--no-clobber" in flags and t.exists():
                continue
            t.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy(f, t)
            print(f"Copying {pos[2]}/{f.relative_to(src)} to {pos[3]}/{f.relative_to(src)}", file=sys.stderr)
        return 0
    if pos[:3] == ["storage", "objects", "list"]:
        p = local(pos[3].removesuffix("/**"))
        if "--format=json" in flags:
            found = files_under(p)
            if not found:
                print("ERROR: (gcloud.storage.objects.list) One or more URLs matched no objects.", file=sys.stderr)
                return 1
            out = []
            for f in found:
                out.append({"name": str(f.relative_to(ROOT)).split("/", 1)[1],
                             "md5Hash": base64.b64encode(hashlib.md5(f.read_bytes()).digest()).decode(),
                             "size": str(f.stat().st_size),
                             "timeCreated": datetime.fromtimestamp(f.stat().st_mtime, timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")})
            print(json.dumps(out))
            return 0
        for f in files_under(p):
            print(str(f.relative_to(ROOT)).split("/", 1)[1])
        return 0
    if pos[:2] == ["storage", "ls"]:
        p = local(pos[2].rstrip("/"))
        if not p.exists():
            return 1
        if p.is_file():
            print(pos[2])
            return 0
        for c in sorted(p.iterdir()):
            print("gs://" + str(c.relative_to(ROOT)) + ("/" if c.is_dir() else ""))
        return 0
    if pos[:2] == ["storage", "cat"]:
        p = local(pos[2])
        if not p.is_file():
            return 1
        sys.stdout.write(p.read_text())
        return 0
    if pos[:2] == ["storage", "du"]:
        p = local(pos[2])
        print(sum(f.stat().st_size for f in files_under(p)), pos[2])
        return 0
    if pos[:2] == ["storage", "cp"]:
        srcs, dst = pos[2:-1], pos[-1]
        for s in srcs:
            if s.startswith("gs://"):
                sp = local(s.rstrip("*").rstrip("/"))
                items = list(sp.iterdir()) if s.endswith("/*") else [sp]
                if not any(i.exists() for i in items):
                    return 1
            else:
                items = [Path(s)]
            for it in items:
                if dst.startswith("gs://"):
                    base = local(dst)
                    target = base / it.name if dst.endswith("/") else base
                else:
                    target = Path(dst) / it.name if Path(dst).is_dir() else Path(dst)
                if it.is_dir():
                    for f in files_under(it):
                        t = target / f.relative_to(it)
                        t.parent.mkdir(parents=True, exist_ok=True)
                        shutil.copy(f, t)
                else:
                    target.parent.mkdir(parents=True, exist_ok=True)
                    shutil.copy(it, target)
        return 0
    if pos[:2] == ["storage", "rm"] and "-I" in args:
        for line in sys.stdin.read().split("\n"):
            if line.strip():
                f = local(line.strip())
                if f.is_file():
                    f.unlink()
        return 0
    if pos[:2] == ["storage", "rm"]:
        p = local(pos[2].removesuffix("/**"))
        if not p.exists():
            return 1
        for f in files_under(p):
            print(f"Removing gs://{f.relative_to(ROOT)}...", file=sys.stderr)
            f.unlink()
        if "-r" in sys.argv and p.is_dir():
            shutil.rmtree(p)
        return 0
    if pos[:3] == ["firestore", "backups", "list"] or pos[:4] == ["firestore", "backups", "schedules", "list"]:
        print("[]")
        return 0
    if pos[:3] == ["firestore", "databases", "list"]:
        return 0
    if pos[:2] == ["iam", "workload-identity-pools"]:
        state = ROOT.parent / "wif"
        state.mkdir(exist_ok=True)
        name = ("provider-" + pos[4]) if pos[2] == "providers" else ("pool-" + pos[3])
        verb = pos[3] if pos[2] == "providers" else pos[2]
        if verb == "describe":
            return 0 if (state / name).exists() else 1
        if verb.startswith("create"):
            (state / name).touch()
        return 0
    if pos[:3] == ["iam", "service-accounts", "describe"] and os.environ.get("FAKE_NO_CI_SA"):
        return 1
    if pos[:2] == ["iam", "service-accounts"]:
        print("github-deploy@demo-app.iam.gserviceaccount.com")
        return 0
    if pos[:2] == ["projects", "get-iam-policy"]:
        print(json.dumps({"bindings": [{"role": "roles/owner", "members": ["serviceAccount:old-ci@other.iam.gserviceaccount.com", "serviceAccount:kit-runner@yourbackupagent-app.iam.gserviceaccount.com", "user:owner@example.com"]}]}))
        return 0
    if pos[:2] == ["billing", "projects"]:
        print("True")
        return 0
    if pos[:3] == ["secrets", "versions", "access"]:
        return 1
    if pos[:2] in (["secrets", "list"], ["secrets", "describe"]):
        return 1 if pos[1] == "describe" else 0
    if pos[:2] == ["kms", "keyrings"] or pos[:2] == ["kms", "keys"]:
        return 1 if pos[2] == "describe" else 0
    # Everything else (IAM bindings, enables, updates, creates, liens): succeed quietly.
    return 0


# ---------------------------------------------------------------- curl
USERS = [
    {"localId": "u1", "email": "a@example.com", "emailVerified": True, "passwordHash": "aGFzaA==", "salt": "c2FsdA==",
     "passwordUpdatedAt": 1700000000000, "createdAt": "1700000000000", "lastLoginAt": "1700000001000",
     "customAttributes": "{\"admin\":true}", "validSince": "1700000000", "lastRefreshAt": "2026-01-01T00:00:00Z",
     "providerUserInfo": [{"providerId": "password", "federatedId": "a@example.com", "email": "a@example.com", "rawId": "a@example.com"}]},
    {"localId": "u2", "email": "b@example.com", "displayName": "B", "createdAt": "1700000000000",
     "providerUserInfo": [{"providerId": "google.com", "rawId": "1234", "federatedId": "1234", "email": "b@example.com", "displayName": "B"}]},
    {"localId": "u3", "email": "c@example.com", "emailLinkSignin": True, "createdAt": "1700000000000",
     "providerUserInfo": [{"providerId": "password", "email": "c@example.com", "rawId": "c@example.com"}]},
]
COUNTS = {"users": 5, "polls": 3}


def curl(args):
    method, data, url, i = "GET", "", None, 0
    while i < len(args):
        a = args[i]
        if a == "-X":
            method = args[i + 1]; i += 2; continue
        if a in ("--data", "-d"):
            data = args[i + 1]; i += 2; continue
        if a in ("-H", "-w", "--max-time", "-o"):
            i += 2; continue
        if a.startswith("http"):
            url = a
        i += 1
    log(f"curl {method} {url}")
    status, body = route(method, url, json.loads(data) if data else {})
    sys.stdout.write(json.dumps(body) + "\n" + str(status))
    return 0


def route(method, url, data):
    fail = os.environ.get("FAKE_FAIL", "")
    if fail and re.search(fail, url):
        return 403, {"error": {"message": "fake permission denied"}}
    if url.endswith(":exportDocuments"):
        out = local(data["outputUriPrefix"])
        out.mkdir(parents=True, exist_ok=True)
        (out / (out.name + ".overall_export_metadata")).write_text("meta")
        (out / "all_namespaces").mkdir(exist_ok=True)
        (out / "all_namespaces" / "output-0").write_text("docs")
        return 200, {"name": "projects/x/databases/(default)/operations/export1"}
    if url.endswith(":importDocuments"):
        return 200, {"name": "projects/x/databases/(default)/operations/import1"}
    if "/operations/" in url:
        return 200, {"done": True}
    if url.endswith(":listCollectionIds"):
        return 200, {"collectionIds": sorted(COUNTS)}
    if url.endswith(":runAggregationQuery"):
        c = data["structuredAggregationQuery"]["structuredQuery"]["from"][0]["collectionId"]
        return 200, [{"result": {"aggregateFields": {"n": {"integerValue": str(COUNTS[c])}}}}]
    if os.environ.get("FAKE_NO_FIRESTORE") == "1" and "firestore.googleapis.com" in url:
        if re.search(r"/projects/[^/]+/databases$", url):
            return 200, {}
        return 404, {"error": {"message": "Project or database '(default)' does not exist."}}
    if re.search(r"/projects/[^/]+/databases$", url):
        return 200, {"databases": [{"name": "projects/x/databases/(default)"}, {"name": "projects/x/databases/drill-202601010000"}]}
    if re.search(r"/databases/[^/:]+$", url) and method == "GET":
        if "drill" in url and os.environ.get("FAKE_DRILL_DB_EXISTS") != "1":
            return 404, {"error": {"message": "not found"}}
        return 200, {"name": url, "locationId": "nam5", "pointInTimeRecoveryEnablement": "POINT_IN_TIME_RECOVERY_ENABLED",
                     "deleteProtectionState": "DELETE_PROTECTION_ENABLED"}
    if "firebasestorage.googleapis.com" in url and url.endswith("/buckets"):
        p = re.search(r"projects/([^/]+)/", url).group(1)
        return 200, {"buckets": [{"name": f"projects/{p}/buckets/{p}.firebasestorage.app"}]}
    if "firebasedatabase.googleapis.com" in url:
        return 200, {}
    # Deleted users are gone until the next import, so a wipe ends after one page.
    wiped = LOG.parent / ("wiped-" + (re.search(r"/projects/([^/:]+)", url) or [0, "none"])[1])
    if "accounts:batchDelete" in url:
        wiped.touch()
        return 200, {}
    if "accounts:batchGet" in url and wiped.exists():
        return 200, {}
    if "accounts:batchGet" in url:
        return 200, {"users": USERS}
    if url.endswith("/config") and "identitytoolkit" in url and method == "GET":
        return 200, {"signIn": {"email": {"enabled": True}, "hashConfig": {"algorithm": "SCRYPT", "signerKey": "a2V5", "saltSeparator": "Bw==", "rounds": 8, "memoryCost": 14}},
                     "client": {"apiKey": "AIza-secret"}}
    if "accounts:batchCreate" in url:
        Path(LOG.parent / "batchCreate.json").write_text(json.dumps(data))
        wiped.unlink(missing_ok=True)
        return 200, {}
    if "cloudresourcemanager.googleapis.com/v3/projects/" in url:
        if method == "PATCH":
            with open(LOG.parent / "labels.log", "a") as f:
                f.write(json.dumps(data.get("labels", {}), sort_keys=True) + "\n")
            # Like the real one: an empty map changes nothing. FAKE_LABELS_STICK
            # also keeps labels that are only left out.
            state = LOG.parent / "labels.state"
            if data.get("labels") and os.environ.get("FAKE_LABELS_FILE"):
                old = json.loads(state.read_text()) if state.exists() and os.environ.get("FAKE_LABELS_STICK") else {}
                state.write_text(json.dumps({**old, **data["labels"]}))
            return 200, {"name": "operations/labels", "done": True}
        if os.environ.get("FAKE_LABELS_FILE"):
            return 200, {"labels": json.loads((LOG.parent / "labels.state").read_text())}
        return 200, {"labels": json.loads(os.environ.get("FAKE_LABELS", "{}"))}
    if "secretmanager" in url:
        return 200, {"secrets": [{"name": "projects/x/secrets/RESEND_API_KEY"}, {"name": "projects/x/secrets/EVM_RELAYER_KEY"}]}
    return 200, {}


if __name__ == "__main__":
    tool = os.path.basename(sys.argv[1])
    sys.exit(gcloud(sys.argv[2:]) if tool == "gcloud" else curl(sys.argv[2:]))
