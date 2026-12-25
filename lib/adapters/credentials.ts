import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

export class AdapterConfigurationError extends Error {
  readonly status = 503;
  constructor(message: string) {
    super(message);
    this.name = 'AdapterConfigurationError';
  }
}

export class AdapterAuthorizationError extends Error {
  readonly status = 403;
  constructor(message: string) {
    super(message);
    this.name = 'AdapterAuthorizationError';
  }
}

export const ADAPTER_SCOPES = [
  'products:read', 'products:write',
  'stock:read', 'stock:write',
  'orders:read',
  'shipments:write',
  'returns:write',
  'credits:write',
  'webhooks:verify',
] as const;

export type AdapterScope = (typeof ADAPTER_SCOPES)[number];

export interface EncryptedAdapterSecret {
  version: 1;
  iv: string;
  tag: string;
  ciphertext: string;
}

export interface AdapterCredentialRecord {
  orgId: string;
  provider: string;
  providerId: string;
  externalAccountId: string;
  endpointUrl: string;
  scopes: AdapterScope[];
  apiSecret: EncryptedAdapterSecret;
  webhookSecret: EncryptedAdapterSecret;
  keyFingerprint: string;
  createdAt: Date;
  updatedAt: Date;
  rotatedAt?: Date;
  connectedBy: string;
}

export interface AdapterCredentialSecrets {
  endpointUrl: string;
  externalAccountId: string;
  scopes: AdapterScope[];
  apiSecret: string;
  webhookSecret: string;
}

interface CredentialCollection {
  findOne(filter: Record<string, unknown>): Promise<Record<string, unknown> | null>;
  updateOne(
    filter: Record<string, unknown>,
    update: Record<string, unknown>,
    options?: Record<string, unknown>,
  ): Promise<unknown>;
  find(filter?: Record<string, unknown>): { toArray(): Promise<Array<Record<string, unknown>>> };
}

export interface AdapterCredentialDb {
  collection(name: string): CredentialCollection;
}

function encryptionKey(encoded: string): Buffer {
  const key = Buffer.from(encoded, 'base64');
  if (!encoded || key.length !== 32 || key.toString('base64') !== encoded) {
    throw new AdapterConfigurationError('A canonical base64-encoded 32-byte INTEGRATION_ENCRYPTION_KEY is required');
  }
  return key;
}

export function adapterKeyFingerprint(encodedKey: string): string {
  return createHash('sha256').update(encryptionKey(encodedKey)).digest('hex').slice(0, 12);
}

function aad(orgId: string, providerId: string, purpose: 'api' | 'webhook'): Buffer {
  return Buffer.from(`adapter:${purpose}:${orgId}:${providerId}:v1`, 'utf8');
}

export function encryptAdapterSecret(
  secret: string,
  args: { orgId: string; providerId: string; purpose: 'api' | 'webhook'; key: string },
): EncryptedAdapterSecret {
  if (!secret || !args.orgId || !args.providerId) {
    throw new AdapterConfigurationError('Adapter secret, workspace and provider are required');
  }
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', encryptionKey(args.key), iv);
  cipher.setAAD(aad(args.orgId, args.providerId, args.purpose));
  const ciphertext = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
  return {
    version: 1,
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    ciphertext: ciphertext.toString('base64'),
  };
}

export function decryptAdapterSecret(
  encrypted: EncryptedAdapterSecret,
  args: { orgId: string; providerId: string; purpose: 'api' | 'webhook'; key: string },
): string {
  if (encrypted.version !== 1) throw new AdapterConfigurationError('Unsupported adapter credential version');
  const decipher = createDecipheriv(
    'aes-256-gcm',
    encryptionKey(args.key),
    Buffer.from(encrypted.iv, 'base64'),
  );
  decipher.setAAD(aad(args.orgId, args.providerId, args.purpose));
  decipher.setAuthTag(Buffer.from(encrypted.tag, 'base64'));
  return Buffer.concat([
    decipher.update(Buffer.from(encrypted.ciphertext, 'base64')),
    decipher.final(),
  ]).toString('utf8');
}

export function validateAdapterScopes(scopes: unknown): AdapterScope[] {
  if (!Array.isArray(scopes) || scopes.length === 0 || scopes.length > ADAPTER_SCOPES.length) {
    throw new AdapterConfigurationError('Adapter credential scopes are required');
  }
  const unique = [...new Set(scopes)];
  for (const scope of unique) {
    if (!(ADAPTER_SCOPES as readonly string[]).includes(String(scope))) {
      throw new AdapterConfigurationError(`Unknown adapter scope: ${String(scope)}`);
    }
  }
  return unique as AdapterScope[];
}

export function requiredScope(objectType: string, direction: 'inbound' | 'outbound'): AdapterScope {
  switch (objectType) {
    case 'product': return direction === 'outbound' ? 'products:write' : 'products:read';
    case 'stock': return direction === 'outbound' ? 'stock:write' : 'stock:read';
    case 'order': return 'orders:read';
    case 'shipment': return 'shipments:write';
    case 'return': return 'returns:write';
    case 'credit_memo': return 'credits:write';
    default: return 'orders:read';
  }
}

export function assertAdapterScopes(granted: string[], required: AdapterScope): void {
  if (!granted.includes(required)) {
    throw new AdapterAuthorizationError(`Adapter credential is missing required scope ${required}`);
  }
}

function credentialCollection(db: AdapterCredentialDb): CredentialCollection {
  return db.collection('integration_credentials');
}

export async function saveAdapterCredential(
  db: AdapterCredentialDb,
  args: {
    orgId: string;
    providerId: string;
    externalAccountId: string;
    endpointUrl: string;
    scopes: unknown;
    apiSecret: string;
    webhookSecret: string;
    connectedBy: string;
    key: string;
    now?: Date;
  },
): Promise<AdapterCredentialRecord> {
  if (!args.orgId || !args.providerId || !args.externalAccountId || !args.endpointUrl) {
    throw new AdapterConfigurationError('Adapter workspace, provider, account and endpoint are required');
  }
  const scopes = validateAdapterScopes(args.scopes);
  const now = args.now ?? new Date();
  const record: AdapterCredentialRecord = {
    orgId: args.orgId,
    provider: `adapter:${args.providerId}`,
    providerId: args.providerId,
    externalAccountId: args.externalAccountId,
    endpointUrl: args.endpointUrl,
    scopes,
    apiSecret: encryptAdapterSecret(args.apiSecret, { orgId: args.orgId, providerId: args.providerId, purpose: 'api', key: args.key }),
    webhookSecret: encryptAdapterSecret(args.webhookSecret, { orgId: args.orgId, providerId: args.providerId, purpose: 'webhook', key: args.key }),
    keyFingerprint: adapterKeyFingerprint(args.key),
    createdAt: now,
    updatedAt: now,
    connectedBy: args.connectedBy,
  };
  await credentialCollection(db).updateOne(
    { orgId: args.orgId, provider: `adapter:${args.providerId}` },
    { $set: record },
    { upsert: true },
  );
  return record;
}

function decryptWithKeys(
  encrypted: EncryptedAdapterSecret,
  args: { orgId: string; providerId: string; purpose: 'api' | 'webhook'; keys: string[] },
): string {
  let lastError: unknown;
  for (const key of args.keys) {
    if (!key) continue;
    try {
      return decryptAdapterSecret(encrypted, { ...args, key });
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError instanceof Error ? lastError : new AdapterConfigurationError('Adapter credential cannot be decrypted');
}

export async function loadAdapterCredential(
  db: AdapterCredentialDb,
  args: { orgId: string; providerId: string; keys: string[] },
): Promise<(AdapterCredentialSecrets & { record: AdapterCredentialRecord }) | null> {
  const stored = await credentialCollection(db).findOne({
    orgId: args.orgId,
    provider: `adapter:${args.providerId}`,
  }) as AdapterCredentialRecord | null;
  if (!stored) return null;
  return {
    record: stored,
    endpointUrl: stored.endpointUrl,
    externalAccountId: stored.externalAccountId,
    scopes: stored.scopes,
    apiSecret: decryptWithKeys(stored.apiSecret, { orgId: args.orgId, providerId: args.providerId, purpose: 'api', keys: args.keys }),
    webhookSecret: decryptWithKeys(stored.webhookSecret, { orgId: args.orgId, providerId: args.providerId, purpose: 'webhook', keys: args.keys }),
  };
}

/** Find a credential by provider + external account (webhook routing before signature checks). */
export async function findAdapterCredentialRecord(
  db: AdapterCredentialDb,
  args: { providerId: string; externalAccountId: string },
): Promise<AdapterCredentialRecord | null> {
  return credentialCollection(db).findOne({
    provider: `adapter:${args.providerId}`,
    externalAccountId: args.externalAccountId,
  }) as Promise<AdapterCredentialRecord | null>;
}

export async function listAdapterCredentials(
  db: AdapterCredentialDb,
  orgId: string,
): Promise<Array<Omit<AdapterCredentialRecord, 'apiSecret' | 'webhookSecret'>>> {
  const docs = await credentialCollection(db).find({ orgId, provider: /^adapter:/ }).toArray()
    .catch(() => []);
  return docs
    .filter((doc) => typeof doc.provider === 'string' && doc.provider.startsWith('adapter:'))
    .map((doc) => {
      const record = doc as unknown as AdapterCredentialRecord;
      return {
        orgId: record.orgId,
        provider: record.provider,
        providerId: record.providerId,
        externalAccountId: record.externalAccountId,
        endpointUrl: record.endpointUrl,
        scopes: record.scopes,
        keyFingerprint: record.keyFingerprint,
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
        ...(record.rotatedAt ? { rotatedAt: record.rotatedAt } : {}),
        connectedBy: record.connectedBy,
      };
    });
}

/**
 * Re-encrypt stored secrets under a new key. Decryption tries the supplied
 * current/previous keys; the replacement key becomes authoritative. This is
 * the safe rotation path: operators rotate the env key only after this runs.
 */
export async function rotateAdapterCredentialSecrets(
  db: AdapterCredentialDb,
  args: { orgId: string; providerId: string; keys: string[]; newKey: string; now?: Date },
): Promise<AdapterCredentialRecord> {
  const loaded = await loadAdapterCredential(db, args);
  if (!loaded) throw new AdapterConfigurationError('Adapter credential not found for rotation');
  const now = args.now ?? new Date();
  const rotated: AdapterCredentialRecord = {
    ...loaded.record,
    apiSecret: encryptAdapterSecret(loaded.apiSecret, { orgId: args.orgId, providerId: args.providerId, purpose: 'api', key: args.newKey }),
    webhookSecret: encryptAdapterSecret(loaded.webhookSecret, { orgId: args.orgId, providerId: args.providerId, purpose: 'webhook', key: args.newKey }),
    keyFingerprint: adapterKeyFingerprint(args.newKey),
    rotatedAt: now,
    updatedAt: now,
  };
  await credentialCollection(db).updateOne(
    { orgId: args.orgId, provider: `adapter:${args.providerId}` },
    { $set: rotated },
  );
  return rotated;
}
