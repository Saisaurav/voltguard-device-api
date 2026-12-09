/** Environment configuration. All secrets come from the environment (Cloud Run: Secret Manager refs). */
export interface Config {
  port: number;
  env: 'production' | 'development' | 'test';
  firebaseProjectId?: string;
  storageBucket?: string;
  /** HMAC pepper for device keys and claim codes. Required in production. */
  keyPepper: string;
  /** Browser origins allowed to call /api/admin/v1 (the dashboard). Device routes never send CORS headers. */
  allowedOrigins: string[];
  /** If true, a serial must already exist in deviceRegistry (pre-registered at manufacture) before an org can claim it. */
  requireKnownSerials: boolean;
  claimCodeTtlDays: number;
  maxClaimAttempts: number;
  /** Rate limits (requests per minute, per Cloud Run instance). */
  rl: { device: number; provision: number; admin: number; time: number };
  /** Trust X-Forwarded-For (true behind Cloud Run's front end). */
  trustProxy: boolean;
  firmwareUrlTtlSec: number;
  logRequests: boolean;
}

function int(v: string | undefined, d: number): number {
  const n = v == null || v === '' ? NaN : Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : d;
}
function bool(v: string | undefined, d: boolean): boolean {
  if (v == null || v === '') return d;
  return /^(1|true|yes|on)$/i.test(v);
}

export function loadConfig(e: NodeJS.ProcessEnv = process.env): Config {
  const env = (e.NODE_ENV === 'production' ? 'production' : e.NODE_ENV === 'test' ? 'test' : 'development') as Config['env'];
  const keyPepper = e.DEVICE_KEY_PEPPER || '';
  if (env === 'production' && keyPepper.length < 32) {
    throw new Error('DEVICE_KEY_PEPPER must be set (>= 32 chars) in production');
  }
  return {
    port: int(e.PORT, 8080),
    env,
    firebaseProjectId: e.FIREBASE_PROJECT_ID || e.GOOGLE_CLOUD_PROJECT || undefined,
    storageBucket: e.FIREBASE_STORAGE_BUCKET || undefined,
    keyPepper: keyPepper || 'dev-only-insecure-pepper-change-me-0000000000',
    allowedOrigins: (e.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean),
    requireKnownSerials: bool(e.REQUIRE_KNOWN_SERIALS, false),
    claimCodeTtlDays: int(e.CLAIM_CODE_TTL_DAYS, 30),
    maxClaimAttempts: int(e.MAX_CLAIM_ATTEMPTS, 10),
    rl: {
      device: int(e.RATE_LIMIT_DEVICE_PER_MIN, 60),
      provision: int(e.RATE_LIMIT_PROVISION_PER_MIN, 10),
      admin: int(e.RATE_LIMIT_ADMIN_PER_MIN, 120),
      time: int(e.RATE_LIMIT_TIME_PER_MIN, 30),
    },
    trustProxy: bool(e.TRUST_PROXY, true),
    firmwareUrlTtlSec: int(e.FIRMWARE_URL_TTL_SEC, 900),
    logRequests: bool(e.LOG_REQUESTS, env !== 'test'),
  };
}
