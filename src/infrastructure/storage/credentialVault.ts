import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { app, safeStorage } from 'electron';

export interface CredentialVault {
  encrypt(value: string): Buffer;
  decrypt(value: Buffer): string;
}

const LOCAL_PREFIX = Buffer.from('local:v1:', 'utf8');
const IV_LENGTH = 12;
const TAG_LENGTH = 16;

const resolveVaultDirectory = (fallbackDirectory?: string): string => {
  if (fallbackDirectory) return fallbackDirectory;
  try {
    return app.getPath('userData');
  } catch {
    return tmpdir();
  }
};

const loadOrCreateLocalKey = (fallbackDirectory?: string): Buffer => {
  const directory = resolveVaultDirectory(fallbackDirectory);
  const keyPath = join(directory, '.vault-key');
  if (existsSync(keyPath)) {
    const existing = readFileSync(keyPath);
    if (existing.length === 32) return existing;
  }
  mkdirSync(directory, { recursive: true });
  const key = randomBytes(32);
  writeFileSync(keyPath, key, { mode: 0o600 });
  return key;
};

export const createCredentialVault = (fallbackDirectory?: string): CredentialVault => ({
  encrypt(value) {
    try {
      if (safeStorage.isEncryptionAvailable()) {
        return safeStorage.encryptString(value);
      }
    } catch (error) {
      console.warn('[CredentialVault] safeStorage encrypt failed, using local fallback:', error);
    }
    const key = loadOrCreateLocalKey(fallbackDirectory);
    const iv = randomBytes(IV_LENGTH);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return Buffer.concat([LOCAL_PREFIX, iv, tag, ciphertext]);
  },
  decrypt(value) {
    if (value.length >= LOCAL_PREFIX.length && value.subarray(0, LOCAL_PREFIX.length).equals(LOCAL_PREFIX)) {
      const payload = value.subarray(LOCAL_PREFIX.length);
      if (payload.length < IV_LENGTH + TAG_LENGTH) {
        throw new Error('账号凭据格式无效');
      }
      const key = loadOrCreateLocalKey(fallbackDirectory);
      const iv = payload.subarray(0, IV_LENGTH);
      const tag = payload.subarray(IV_LENGTH, IV_LENGTH + TAG_LENGTH);
      const ciphertext = payload.subarray(IV_LENGTH + TAG_LENGTH);
      const decipher = createDecipheriv('aes-256-gcm', key, iv);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
    }
    if (!safeStorage.isEncryptionAvailable()) {
      throw new Error('当前系统无法解密账号凭据');
    }
    return safeStorage.decryptString(value);
  },
});