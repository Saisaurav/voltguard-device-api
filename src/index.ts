import { createServer } from 'node:http';
import { initializeApp, applicationDefault, getApps } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { getAuth } from 'firebase-admin/auth';
import { getStorage } from 'firebase-admin/storage';
import { loadConfig } from './config.js';
import { createApp } from './app.js';
import { FirestoreDb } from './db/firestore.js';
import type { UrlSigner } from './services/firmware.js';

/**
 * Production entry point. Credentials come from the Cloud Run service account
 * (Application Default Credentials); no key file is used or needed.
 */
const config = loadConfig();
if (!getApps().length) {
  initializeApp({ credential: applicationDefault(), projectId: config.firebaseProjectId, storageBucket: config.storageBucket });
}
const fs = getFirestore();
fs.settings({ ignoreUndefinedProperties: true });
const auth = getAuth();
const signer: UrlSigner | null = config.storageBucket
  ? { sign: async (path, ttl) => (await getStorage().bucket().file(path).getSignedUrl({ version: 'v4', action: 'read', expires: Date.now() + ttl * 1000 }))[0] }
  : null;

const handler = createApp({
  config,
  db: new FirestoreDb(fs),
  verifier: { verifyIdToken: async t => { const d = await auth.verifyIdToken(t, true); return { ...d, uid: d.uid, email: d.email }; } },
  signer,
});
const server = createServer(handler);
server.requestTimeout = 30_000;
server.headersTimeout = 15_000;
server.keepAliveTimeout = 65_000;
server.listen(config.port, () => console.log(JSON.stringify({ severity: 'INFO', message: `voltguard-device-api listening on ${config.port}`, env: config.env })));
const shutdown = () => server.close(() => process.exit(0));
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
