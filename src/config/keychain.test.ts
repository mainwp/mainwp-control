/**
 * Tests for keychain error handling
 *
 * The keychain uses native code and can reject with non-Error values (null,
 * undefined, strings). These tests pin the warn-and-continue behavior:
 * a bad rejection value must never crash delete() or set().
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const keychainMocks = vi.hoisted(() => ({
  setPassword: vi.fn(),
  getPassword: vi.fn(),
  deletePassword: vi.fn(),
  target: vi.fn(),
  setSecret: vi.fn(),
  getSecret: vi.fn(),
}));

vi.mock('@napi-rs/keyring', () => {
  class AsyncEntry {
    constructor(private service: string, private profile: string) {}

    static withTarget(target: string, service: string, profile: string): AsyncEntry {
      keychainMocks.target(target);
      return new AsyncEntry(service, profile);
    }

    setPassword(payload: string) {
      return keychainMocks.setPassword(this.service, this.profile, payload);
    }

    getPassword() {
      return keychainMocks.getPassword(this.service, this.profile);
    }

    deletePassword() {
      return keychainMocks.deletePassword(this.service, this.profile);
    }

    setSecret(payload: Uint8Array) {
      keychainMocks.setSecret(payload);
      return this.setPassword(Buffer.from(payload).toString('utf8'));
    }

    async getSecret() {
      keychainMocks.getSecret();
      const payload = await this.getPassword();
      return payload === null ? null : [...Buffer.from(payload, 'utf8')];
    }
  }

  return { AsyncEntry };
});

import {
  Keychain,
  canonicalDashboardIdentity,
  assertEnvCredentialDeclaredFor,
} from './keychain.js';
import { AuthError } from '../utils/errors.js';

describe('Keychain error normalization', () => {
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    delete process.env['MAINWPCONTROL_NO_KEYTAR'];
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    ['null', null, 'null'],
    ['undefined', undefined, 'undefined'],
    ['a string', 'keychain locked', 'keychain locked'],
  ])('delete() reports failure without crashing when the keychain rejects with %s', async (_label, rejection, expected) => {
    keychainMocks.deletePassword.mockRejectedValue(rejection);

    await expect(new Keychain().delete('default')).resolves.toEqual({
      deleted: false,
      error: expected,
    });
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('delete() reports the message when the keychain rejects with an Error', async () => {
    keychainMocks.deletePassword.mockRejectedValue(new Error('access denied'));

    await expect(new Keychain().delete('default')).resolves.toEqual({
      deleted: false,
      error: 'access denied',
    });
  });

  it('delete() marks a missing credential as notFound, not a failure', async () => {
    keychainMocks.deletePassword.mockResolvedValue(false);

    await expect(new Keychain().delete('default')).resolves.toEqual({
      deleted: false,
      notFound: true,
      error: 'No matching keychain credential was found',
    });
  });

  it('getStored() ignores MAINWP_APP_PASSWORD while get() falls back to it', async () => {
    keychainMocks.getPassword.mockResolvedValue(null);
    vi.stubEnv('MAINWP_APP_PASSWORD', 'env-secret');

    const keychain = new Keychain();
    await expect(keychain.getStored('default')).resolves.toEqual({ status: 'not-found' });
    await expect(keychain.get('default')).resolves.toBe('env-secret');

    vi.unstubAllEnvs();
  });

  it('getStored() reports a read error distinctly from not-found', async () => {
    keychainMocks.getPassword.mockRejectedValue(new Error('keychain locked'));

    await expect(new Keychain().getStored('default')).resolves.toEqual({
      status: 'error',
      error: 'keychain locked',
    });
  });

  it('getStored() returns the persisted credential when present', async () => {
    keychainMocks.getPassword.mockResolvedValue('stored-secret');

    await expect(new Keychain().getStored('default')).resolves.toEqual({
      status: 'found',
      password: 'stored-secret',
    });
  });

  it('delete() redacts paths and bounds keychain errors', async () => {
    keychainMocks.deletePassword.mockRejectedValue(
      new Error(`/Users/tester/.config/mainwpcontrol ${'x'.repeat(1000)}`),
    );

    const result = await new Keychain().delete('default');

    expect(result.deleted).toBe(false);
    expect(result.error).not.toContain('/Users/tester');
    expect(result.error?.length).toBeLessThanOrEqual(500);
  });

  it('delete() reports failure when the keychain is unavailable', async () => {
    vi.resetModules();
    process.env['MAINWPCONTROL_NO_KEYTAR'] = '1';

    const { Keychain: FreshKeychain } = await import('./keychain.js');

    await expect(new FreshKeychain().delete('default')).resolves.toEqual({
      deleted: false,
      error: 'OS keychain is not available',
    });
  });

  it('set() redacts paths and bounds keychain errors', async () => {
    keychainMocks.setPassword.mockRejectedValue(
      new Error(`/Users/tester/.config/mainwpcontrol ${'x'.repeat(1000)}`),
    );

    const result = await new Keychain().set('default', 'secret');

    expect(result.stored).toBe(false);
    expect(result.error).not.toContain('/Users/tester');
    expect(result.error?.length).toBeLessThanOrEqual(500);
  });

  it('set() returns a failure result when the keychain rejects with a non-Error', async () => {
    keychainMocks.setPassword.mockRejectedValue(null);

    const result = await new Keychain().set('default', 'secret');

    expect(result).toEqual({ stored: false, location: 'none', error: 'null' });
  });
});

describe('Keychain identity binding', () => {
  beforeEach(() => {
    delete process.env['MAINWPCONTROL_NO_KEYTAR'];
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('uses the existing Windows target and UTF-8 payload', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const dashboard = 'https://dash.example.com';
    const payload = JSON.stringify({ v: 1, password: 'synthetic-password', identity: dashboard });
    keychainMocks.setPassword.mockResolvedValue(undefined);
    keychainMocks.getPassword.mockResolvedValue(payload);
    keychainMocks.deletePassword.mockResolvedValue(true);

    try {
      const keychain = new Keychain();
      await expect(keychain.set('windows-test', 'synthetic-password', dashboard))
        .resolves.toEqual({ stored: true, location: 'keychain' });
      await expect(keychain.get('windows-test', dashboard)).resolves.toBe('synthetic-password');
      await expect(keychain.delete('windows-test')).resolves.toEqual({ deleted: true });

      expect(keychainMocks.target.mock.calls).toEqual([
        ['mainwpcontrol/windows-test'], ['mainwpcontrol/windows-test'], ['mainwpcontrol/windows-test'],
      ]);
      expect(keychainMocks.setSecret).toHaveBeenCalledWith(Buffer.from(payload, 'utf8'));
      expect(keychainMocks.getSecret).toHaveBeenCalledOnce();
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
  });

  describe('canonicalDashboardIdentity', () => {
    it('strips a trailing slash', () => {
      expect(canonicalDashboardIdentity('https://dash.example.com/wp/')).toBe(
        'https://dash.example.com/wp'
      );
    });

    it('preserves a non-default port', () => {
      expect(canonicalDashboardIdentity('https://dash.example.com:8443')).toBe(
        'https://dash.example.com:8443'
      );
    });

    it('strips multiple trailing slashes', () => {
      expect(canonicalDashboardIdentity('https://dash.example.com/wp///')).toBe(
        'https://dash.example.com/wp'
      );
    });

    it('leaves a bare host unchanged', () => {
      expect(canonicalDashboardIdentity('https://dash.example.com')).toBe(
        'https://dash.example.com'
      );
    });
  });

  it('set() with a dashboardUrl stores a v1 JSON envelope', async () => {
    keychainMocks.setPassword.mockResolvedValue(undefined);

    await new Keychain().set('default', 'pw', 'https://dash.example.com');

    const [, , payload] = keychainMocks.setPassword.mock.calls[0]!;
    expect(JSON.parse(payload)).toEqual({
      v: 1,
      password: 'pw',
      identity: 'https://dash.example.com',
    });
  });

  it('set() without a dashboardUrl stores the raw string verbatim (rollback path)', async () => {
    keychainMocks.setPassword.mockResolvedValue(undefined);

    await new Keychain().set('default', 'pw');

    const [, , payload] = keychainMocks.setPassword.mock.calls[0]!;
    expect(payload).toBe('pw');
  });

  it('get() with a matching expectedDashboardUrl returns the inner password', async () => {
    keychainMocks.getPassword.mockResolvedValue(
      JSON.stringify({ v: 1, password: 'pw', identity: 'https://dash.example.com' })
    );

    await expect(
      new Keychain().get('default', 'https://dash.example.com')
    ).resolves.toBe('pw');
  });

  it('get() throws AuthError mentioning both identities when the expected URL changed', async () => {
    keychainMocks.getPassword.mockResolvedValue(
      JSON.stringify({ v: 1, password: 'pw', identity: 'https://old.example.com' })
    );

    const keychain = new Keychain();
    await expect(
      keychain.get('default', 'https://new.example.com')
    ).rejects.toBeInstanceOf(AuthError);
    await expect(
      keychain.get('default', 'https://new.example.com')
    ).rejects.toMatchObject({
      message: expect.stringContaining('https://old.example.com'),
    });
    await expect(
      keychain.get('default', 'https://new.example.com')
    ).rejects.toMatchObject({
      message: expect.stringContaining('https://new.example.com'),
    });
  });

  it('getOrThrow() throws AuthError mentioning both identities when the expected URL changed', async () => {
    keychainMocks.getPassword.mockResolvedValue(
      JSON.stringify({ v: 1, password: 'pw', identity: 'https://old.example.com' })
    );

    const keychain = new Keychain();
    await expect(
      keychain.getOrThrow('default', 'https://new.example.com')
    ).rejects.toBeInstanceOf(AuthError);
    await expect(
      keychain.getOrThrow('default', 'https://new.example.com')
    ).rejects.toMatchObject({
      message: expect.stringContaining('https://old.example.com'),
    });
    await expect(
      keychain.getOrThrow('default', 'https://new.example.com')
    ).rejects.toMatchObject({
      message: expect.stringContaining('https://new.example.com'),
    });
  });

  it('get() refuses a legacy unbound entry for an authenticated request', async () => {
    keychainMocks.getPassword.mockResolvedValue('abcd efgh');
    keychainMocks.setPassword.mockResolvedValue(undefined);

    // An unbound password cannot be safely bound to whatever URL the profile
    // currently holds — the fix is a one-time re-login, never auto-binding.
    await expect(
      new Keychain().get('default', 'https://dash.example.com')
    ).rejects.toBeInstanceOf(AuthError);
    await expect(
      new Keychain().get('default', 'https://dash.example.com')
    ).rejects.toMatchObject({
      hint: expect.stringContaining('login'),
    });
    expect(keychainMocks.setPassword).not.toHaveBeenCalled();
  });

  it('get() without an expectedDashboardUrl still reads a legacy entry (display paths)', async () => {
    keychainMocks.getPassword.mockResolvedValue('abcd efgh');
    keychainMocks.setPassword.mockResolvedValue(undefined);

    await expect(new Keychain().get('default')).resolves.toBe('abcd efgh');
    expect(keychainMocks.setPassword).not.toHaveBeenCalled();
  });

  describe('env-var credential identity binding', () => {
    beforeEach(() => {
      keychainMocks.getPassword.mockResolvedValue(null);
    });

    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it('releases the env password when MAINWP_DASHBOARD_URL matches the profile', async () => {
      vi.stubEnv('MAINWP_APP_PASSWORD', 'env-secret');
      vi.stubEnv('MAINWP_DASHBOARD_URL', 'https://dash.example.com');

      await expect(
        new Keychain().get('default', 'https://dash.example.com')
      ).resolves.toBe('env-secret');
    });

    it('matches on canonical identity, not raw string', async () => {
      vi.stubEnv('MAINWP_APP_PASSWORD', 'env-secret');
      vi.stubEnv('MAINWP_DASHBOARD_URL', 'https://dash.example.com/');

      await expect(
        new Keychain().get('default', 'https://dash.example.com')
      ).resolves.toBe('env-secret');
    });

    it('refuses when MAINWP_DASHBOARD_URL is absent', async () => {
      // A tampered profiles.json could otherwise redirect the env credential
      // to an attacker host without the operator ever naming a destination.
      vi.stubEnv('MAINWP_APP_PASSWORD', 'env-secret');

      await expect(
        new Keychain().get('default', 'https://dash.example.com')
      ).rejects.toBeInstanceOf(AuthError);
    });

    it('refuses when MAINWP_DASHBOARD_URL points somewhere else', async () => {
      vi.stubEnv('MAINWP_APP_PASSWORD', 'env-secret');
      vi.stubEnv('MAINWP_DASHBOARD_URL', 'https://attacker.example.com');

      const keychain = new Keychain();
      await expect(
        keychain.get('default', 'https://dash.example.com')
      ).rejects.toBeInstanceOf(AuthError);
      await expect(
        keychain.get('default', 'https://dash.example.com')
      ).rejects.toMatchObject({
        message: expect.stringContaining('https://attacker.example.com'),
      });
    });

    it('refuses when MAINWP_DASHBOARD_URL is not a parseable URL', async () => {
      vi.stubEnv('MAINWP_APP_PASSWORD', 'env-secret');
      vi.stubEnv('MAINWP_DASHBOARD_URL', 'not-a-url');

      await expect(
        new Keychain().get('default', 'https://dash.example.com')
      ).rejects.toBeInstanceOf(AuthError);
    });

    it('requires a declaration on every authenticated path, login included', () => {
      // No skip-the-check mode: in CI the password is a protected secret while
      // command arguments are not, so an unbound login would reopen the hole.
      vi.stubEnv('MAINWP_APP_PASSWORD', 'env-secret');

      expect(() => assertEnvCredentialDeclaredFor('https://dash.example.com', '--url')).toThrow(
        AuthError
      );

      vi.stubEnv('MAINWP_DASHBOARD_URL', 'https://attacker.example.com');
      expect(() => assertEnvCredentialDeclaredFor('https://dash.example.com', '--url')).toThrow(
        AuthError
      );

      vi.stubEnv('MAINWP_DASHBOARD_URL', 'https://dash.example.com/');
      expect(() =>
        assertEnvCredentialDeclaredFor('https://dash.example.com', '--url')
      ).not.toThrow();
    });

    it('fails closed as AuthError when the destination URL is malformed', () => {
      vi.stubEnv('MAINWP_APP_PASSWORD', 'env-secret');
      vi.stubEnv('MAINWP_DASHBOARD_URL', 'https://dash.example.com');

      expect(() => assertEnvCredentialDeclaredFor('not-a-url', 'the profile')).toThrow(AuthError);
    });

    it('still reads the env password for display paths with no expected URL', async () => {
      // Display paths (config show, doctor) pass no expected URL and send
      // nothing to a Dashboard, so the binding does not apply.
      vi.stubEnv('MAINWP_APP_PASSWORD', 'env-secret');

      await expect(new Keychain().get('default')).resolves.toBe('env-secret');
    });
  });

  it('get() treats a "{"-prefixed non-envelope payload as a legacy raw password', async () => {
    keychainMocks.getPassword.mockResolvedValue('{not valid json');

    // Legacy semantics apply: readable without a URL, refused with one.
    await expect(new Keychain().get('default')).resolves.toBe('{not valid json');
    await expect(
      new Keychain().get('default', 'https://dash.example.com')
    ).rejects.toBeInstanceOf(AuthError);
  });
});
