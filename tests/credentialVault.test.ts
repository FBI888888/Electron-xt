import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const { safeStorageMock } = vi.hoisted(() => ({
  safeStorageMock: {
    isEncryptionAvailable: vi.fn(() => true),
    encryptString: vi.fn((value: string) => Buffer.from(`safe:${value}`, 'utf8')),
    decryptString: vi.fn((buffer: Buffer) => buffer.toString('utf8').replace(/^safe:/u, '')),
  },
}));

const dirs: string[] = [];

vi.mock('electron', () => ({
  app: { getPath: () => tmpdir() },
  safeStorage: safeStorageMock,
}));

import { createCredentialVault } from '../src/infrastructure/storage/credentialVault';

const createTempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'xt-vault-'));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  vi.clearAllMocks();
  safeStorageMock.isEncryptionAvailable.mockReturnValue(true);
  safeStorageMock.encryptString.mockImplementation((value: string) => Buffer.from(`safe:${value}`, 'utf8'));
  safeStorageMock.decryptString.mockImplementation((buffer: Buffer) => buffer.toString('utf8').replace(/^safe:/u, ''));
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('CredentialVault', () => {
  it('safeStorage 不可用时自动降级为本地 AES-256-GCM 加解密', () => {
    safeStorageMock.isEncryptionAvailable.mockReturnValue(false);
    const dir = createTempDir();
    const vault = createCredentialVault(dir);

    const encrypted = vault.encrypt('star_sessionid=abc123; tt_webid=999');
    expect(encrypted.subarray(0, 9).toString('utf8')).toBe('local:v1:');
    expect(vault.decrypt(encrypted)).toBe('star_sessionid=abc123; tt_webid=999');
  });

  it('safeStorage.encryptString 抛出异常时自动降级到本地加密', () => {
    safeStorageMock.isEncryptionAvailable.mockReturnValue(true);
    safeStorageMock.encryptString.mockImplementation(() => {
      throw new Error('Keychain access denied');
    });
    const dir = createTempDir();
    const vault = createCredentialVault(dir);

    const encrypted = vault.encrypt('star_sessionid=macos-unsigned');
    expect(encrypted.subarray(0, 9).toString('utf8')).toBe('local:v1:');
    expect(vault.decrypt(encrypted)).toBe('star_sessionid=macos-unsigned');
  });

  it('兼容解密旧版 safeStorage 写入的凭据 Buffer', () => {
    const dir = createTempDir();
    const vault = createCredentialVault(dir);
    const legacyCipher = Buffer.from('safe:legacy-cookie-value', 'utf8');

    expect(vault.decrypt(legacyCipher)).toBe('legacy-cookie-value');
  });
});
