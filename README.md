# VoltGuard Device API (Cloud Run)

Independent service that VoltGuard ESP32 devices talk to. It shares the website's Firebase project
(Auth, Firestore, Storage) through the **Firebase Admin SDK**, and is deployed separately from the
website (which stays on Cloudflare Workers). Updating one never requires redeploying the other.

```
Website / Dashboard ──Firebase Auth──▶ Firestore / Storage ◀── Cloud Run Device API ◀── ESP32 devices
        └────────── /api/admin/v1 (Firebase ID token) ──────────▶ (key management only)
```

- Device API: `/api/device/v1/*` — see `openapi.json` (also served at `/api/device/v1/openapi.json`).
- Admin API: `/api/admin/v1/*` — claim codes, key rotation/revocation, disable/enable. Called by the dashboard.
- Health: `GET /health`.
- Firmware guide: `docs/FIRMWARE_INTEGRATION.md`.

## Layout

```
src/index.ts              production entry (Admin SDK via Application Default Credentials)
src/app.ts                HTTP pipeline: routing, CORS (admin only), errors, request logs
src/config.ts             environment configuration
src/http/                 router, JSON body with size limit, error model, rate limiter
src/auth/                 device key + claim-code hashing, device auth, Firebase ID-token auth
src/db/                   Db interface, Firestore adapter, in-memory adapter (tests)
src/services/             registry/ownership, locations (+ETag), sync ingestion, logs,
                          firmware manifest, device config, key management, audit
src/validation/schemas.ts tolerant request validation (zod)
src/routes/               device and admin routes
test/                     52 HTTP-level tests against the real app + in-memory Firestore
openapi.json              OpenAPI 3.0.3 contract
```

## Security model

| Concern | Implementation |
|---|---|
| Device identity | `X-Device-Serial` identifies; `Authorization: Bearer vgk_<credId>_<secret>` authenticates. Serial alone grants nothing. |
| Key storage | Only `HMAC-SHA256(pepper, secret)` is stored (`deviceRegistry/{serial}/credentials/{credId}`). Pepper is in Secret Manager. Constant-time comparison. Keys are shown once. |
| Provisioning | Admin-issued, single-use, expiring (30 d), hashed claim codes; lock after 10 wrong attempts; per-IP and per-serial rate limits. Unknown serial and wrong code return the same error. |
| Rotation / revocation | Admin requests rotation → device calls `/key/rotate` (old key valid 24 h). Revoke = immediate 401 until re-provisioned. Disable = 403. All events go to `deviceRegistry/{serial}/events` and the org audit log. |
| Org isolation | Ownership comes only from `deviceRegistry/{serial}`; the body cannot choose an org. All writes go under the resolved owner's root. Location codes are checked against the device's permitted set. |
| Admin auth | Firebase ID token (revocation checked) + `orgs/{orgId}/members/{uid}` Active Admin — same rule as `firestore.rules`. |
| Abuse | Body limits (sync 256 KiB, logs 64 KiB, others 8 KiB), max 100 records/sync, per-instance rate limits, `Retry-After`. Errors never include stack traces. |
| CORS | Only `/api/admin/v1/*`, only for `ALLOWED_ORIGINS`. Device routes send no CORS headers. |

> **Required before go-live:** deploy `firestore.rules` (`firebase deploy --only firestore:rules,firestore:indexes,storage`).
> It already denies all browser access to `deviceRegistry` and its subcollections.

## Data written (all additive to FIREBASE_SCHEMEA.md)

| Path | Written by API |
|---|---|
| `deviceRegistry/{serial}` | `ownerType`, `orgId`/`orgDeviceId` or `ownerUid`, `status`, claim-code hash + expiry, `activeCredentialId`, `rotationRequested`, `lastSeenAt`, versions |
| `deviceRegistry/{serial}/credentials/{id}` | `keyHash`, `keyPrefix`, `status`, `graceUntil`, timestamps |
| `deviceRegistry/{serial}/events/{id}` | security events |
| `{root}/records/{serial}_{seq}` | existing fields + `serial`, `locCode`, `locListVer`, `locStatus`, `resolvedLocCode`, `unusual`, `extra`, `receivedAt`, `syncId` |
| `{root}/syncs/{id}` | existing `deviceId, at, records, ok` + counts, rejections, battery, firmware |
| `{root}/devices/{id}` | `battery`, `firmware`, `storage`, `lastSyncAt`, `hardwareVersion`, `clockOk`, `locListVer`, `lastErrorAt` … |
| `{root}/locationStats/{code}` | `readingCount`, `unusualCount`, `lastReadingAt`, `lastUnusualAt`, `lastDeviceId`, `maxPeak` |
| `{root}/deviceLogs/{id}` | diagnostics |
| `orgs/{orgId}/audit/{id}` | admin key actions (`cat: 'Device'`) |

`{root}` is `orgs/{orgId}` for organisation devices and `users/{uid}` for personal devices.
The API reads `orgs/{orgId}.locationVersion`, `.settings.locationThresholds`, `.settings.device`, `.firmware.current`,
`{root}/locations`, `{root}/locationAliases`, `{devicePath}/assignments`, `config/firmware`, `firmwareReleases/{version}`.

## Local development

```bash
npm ci
npm test           # build + 52 tests (in-memory Firestore, no credentials needed)
npm run lint       # strict TypeScript incl. unused code
cp .env.example .env   # then: gcloud auth application-default login
set -a; . ./.env; set +a; npm run dev
```

## Deploy to Cloud Run

Replace `PROJECT_ID` (Firebase project, e.g. `voltguard-9e76b`) and `REGION` (e.g. `asia-south1`).

```bash
PROJECT_ID=voltguard-9e76b
REGION=asia-south1
SA=voltguard-device-api@$PROJECT_ID.iam.gserviceaccount.com
BUCKET=$PROJECT_ID.firebasestorage.app

gcloud config set project $PROJECT_ID
gcloud services enable run.googleapis.com cloudbuild.googleapis.com artifactregistry.googleapis.com \
  secretmanager.googleapis.com firestore.googleapis.com iamcredentials.googleapis.com

# 1. Service account with only what the API needs
gcloud iam service-accounts create voltguard-device-api --display-name "VoltGuard Device API"
gcloud projects add-iam-policy-binding $PROJECT_ID --member serviceAccount:$SA --role roles/datastore.user
gcloud projects add-iam-policy-binding $PROJECT_ID --member serviceAccount:$SA --role roles/firebaseauth.viewer
# firmware downloads: read objects + sign URLs as itself
gcloud storage buckets add-iam-policy-binding gs://$BUCKET --member serviceAccount:$SA --role roles/storage.objectViewer
gcloud iam service-accounts add-iam-policy-binding $SA --member serviceAccount:$SA --role roles/iam.serviceAccountTokenCreator

# 2. Pepper secret (generated on your machine, never committed or pasted into chat)
openssl rand -base64 48 | tr -d '\n' | gcloud secrets create device-key-pepper --data-file=-
gcloud secrets add-iam-policy-binding device-key-pepper --member serviceAccount:$SA --role roles/secretmanager.secretAccessor

# 3. Build and deploy from this directory
gcloud run deploy voltguard-device-api \
  --source . --region $REGION --service-account $SA \
  --allow-unauthenticated \
  --port 8080 --cpu 1 --memory 512Mi --concurrency 80 --min-instances 0 --max-instances 10 --timeout 30 \
  --set-secrets DEVICE_KEY_PEPPER=device-key-pepper:latest \
  --set-env-vars "^@^NODE_ENV=production@FIREBASE_PROJECT_ID=$PROJECT_ID@FIREBASE_STORAGE_BUCKET=$BUCKET@ALLOWED_ORIGINS=https://voltguard.in,https://www.voltguard.in"

# 4. Verify
URL=$(gcloud run services describe voltguard-device-api --region $REGION --format 'value(status.url)')
curl -s $URL/health
curl -s $URL/api/device/v1/time
```

`--allow-unauthenticated` is correct: devices and the dashboard authenticate at the application layer
(device keys / Firebase ID tokens); Cloud Run IAM auth cannot be used by ESP32 firmware.

**Never rotate the pepper casually**: every stored key and claim-code hash depends on it. Changing it
invalidates all device keys (all devices must be re-provisioned).

### Custom domain (recommended for firmware)

Point a stable hostname such as `device-api.<your-domain>` at the service so firmware never embeds a
`*.run.app` URL:

```bash
gcloud beta run domain-mappings create --service voltguard-device-api --domain device-api.YOUR-DOMAIN --region $REGION
```

(or put an external HTTPS load balancer with Cloud Armor in front for global rate limiting).
Firmware base URL format: `https://device-api.YOUR-DOMAIN/api/device/v1`.

### Environment variables

| Variable | Required | Default | Purpose |
|---|---|---|---|
| `DEVICE_KEY_PEPPER` | **prod** | — | ≥32 chars, from Secret Manager |
| `FIREBASE_PROJECT_ID` | yes | `GOOGLE_CLOUD_PROJECT` | Same project as the website |
| `FIREBASE_STORAGE_BUCKET` | for firmware | — | Enables signed firmware URLs |
| `ALLOWED_ORIGINS` | for dashboard | — | Comma-separated site origins for `/api/admin/v1` |
| `REQUIRE_KNOWN_SERIALS` | no | `false` | `true` = orgs can only claim serials pre-registered at manufacture |
| `CLAIM_CODE_TTL_DAYS` | no | 30 | |
| `MAX_CLAIM_ATTEMPTS` | no | 10 | |
| `RATE_LIMIT_*_PER_MIN` | no | 60/10/120/30 | device / provision / admin / time, per instance |
| `FIRMWARE_URL_TTL_SEC` | no | 900 | |
| `PORT` | no | 8080 | set by Cloud Run |

### Firmware releases

1. Build the image, compute `sha256`, sign the digest with the offline Ed25519 private key (never stored in GCP or the repo).
2. Upload to Storage: `firmware/<version>.bin`.
3. Create `firmwareReleases/<version>` = `{ storagePath, size, sha256, signature, signatureAlg: "ed25519", keyId, mandatoryBelow?, notes?, releasedAt }`.
4. Set the target: `orgs/{orgId}.firmware.current` (existing dashboard field) and/or `config/firmware.latest` for personal devices.

Unsigned or checksum-less releases are never offered.

## Platform staff

Give a staff account the custom claim once (Admin SDK, from a trusted machine):
`admin.auth().setCustomUserClaims(uid, { vgPlatformAdmin: true })`. Staff can then
`POST /api/admin/v1/platform/serials` to pre-register manufactured serials and get box ownership codes.

## Testing notes

Tests start the real HTTP server and hit it with `fetch`, backed by an in-memory store that mirrors the
Firestore semantics the service relies on (`create()` fails on existing docs, atomic transactions).
The Firestore Emulator could not be downloaded in the build environment, so the Firestore adapter
(`src/db/firestore.ts`) is type-checked but has not been run against Firestore yet; emulator tests
are planned for Part 9.
