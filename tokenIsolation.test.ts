import { describe, it, expect, beforeEach } from 'vitest';
import { cloudProviderService } from '../cloudProviderService';

const storageBacking: Record<string, string> = {};
const ssBacking: Record<string, string> = {};

Object.defineProperty(globalThis, 'localStorage', {
  value: {
    getItem: (k: string) => storageBacking[k] ?? null,
    setItem: (k: string, v: string) => {
      storageBacking[k] = String(v);
    },
    removeItem: (k: string) => {
      delete storageBacking[k];
    },
    clear: () => {
      Object.keys(storageBacking).forEach((k) => delete storageBacking[k]);
    },
  },
  writable: true,
});

Object.defineProperty(globalThis, 'sessionStorage', {
  value: {
    get length() {
      return Object.keys(ssBacking).length;
    },
    key: (i: number) => Object.keys(ssBacking)[i] ?? null,
    getItem: (k: string) => ssBacking[k] ?? null,
    setItem: (k: string, v: string) => {
      ssBacking[k] = String(v);
    },
    removeItem: (k: string) => {
      delete ssBacking[k];
    },
    clear: () => {
      Object.keys(ssBacking).forEach((k) => delete ssBacking[k]);
    },
  },
  writable: true,
});

describe('OAuth Token Scoping & Cross-User Isolation', () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    cloudProviderService.clearAllSessionTokens();
    cloudProviderService.setActiveUserId(null);
  });

  it('isolates tokens between User A and User B even for identical cloud accountId=1', () => {
    cloudProviderService.setActiveUserId('firebase_uid_A');
    cloudProviderService.storeTokenForAccount(1, {
      accessToken: 'secret_token_user_A',
      grantedScopes: ['read'],
      provider: 'GOOGLE_DRIVE',
    });

    // Switch active user to User B
    cloudProviderService.setActiveUserId('firebase_uid_B');
    expect(cloudProviderService.getTokenForAccount(1)).toBeNull();
    expect(cloudProviderService.hasLiveToken(1)).toBe(false);

    // Store User B's token on accountId=1
    cloudProviderService.storeTokenForAccount(1, {
      accessToken: 'secret_token_user_B',
      grantedScopes: ['read'],
      provider: 'DROPBOX',
    });

    expect(cloudProviderService.getTokenForAccount(1)).toBe('secret_token_user_B');

    // Switch back to User A (if still in memory before logout)
    cloudProviderService.setActiveUserId('firebase_uid_A');
    expect(cloudProviderService.getTokenForAccount(1)).toBe('secret_token_user_A');
  });

  it('keeps web OAuth tokens memory-only and never writes plaintext tokens to sessionStorage or localStorage', () => {
    cloudProviderService.setActiveUserId('firebase_uid_A');
    cloudProviderService.storeTokenForAccount(1, {
      accessToken: 'plaintext_secret_access_token',
      refreshToken: 'plaintext_secret_refresh_token',
      grantedScopes: ['write'],
      provider: 'GOOGLE_DRIVE',
    });

    const allSessionValues = Object.values(ssBacking).join(' ');
    const allLocalValues = Object.values(storageBacking).join(' ');
    expect(allSessionValues).not.toContain('plaintext_secret_access_token');
    expect(allSessionValues).not.toContain('plaintext_secret_refresh_token');
    expect(allLocalValues).not.toContain('plaintext_secret_access_token');
  });

  it('clears only the targeted user tokens with clearSessionTokensForUser without disturbing another user', () => {
    cloudProviderService.storeTokenForAccount(
      1,
      { accessToken: 'tok_a_1', grantedScopes: ['read'], provider: 'GOOGLE_DRIVE' },
      'uid_A'
    );
    cloudProviderService.storeTokenForAccount(
      2,
      { accessToken: 'tok_a_2', grantedScopes: ['read'], provider: 'BOX' },
      'uid_A'
    );
    cloudProviderService.storeTokenForAccount(
      1,
      { accessToken: 'tok_b_1', grantedScopes: ['read'], provider: 'ONE_DRIVE' },
      'uid_B'
    );

    cloudProviderService.clearSessionTokensForUser('uid_A');

    expect(cloudProviderService.getTokenForAccount(1, 'uid_A')).toBeNull();
    expect(cloudProviderService.getTokenForAccount(2, 'uid_A')).toBeNull();
    expect(cloudProviderService.getTokenForAccount(1, 'uid_B')).toBe('tok_b_1');
  });

  it('clears all in-memory and legacy sessionStorage tokens on clearAllSessionTokens()', () => {
    ssBacking['ucfm_oauth_token_v2_1'] = '{"accessToken":"legacy_tok"}';
    cloudProviderService.storeTokenForAccount(
      1,
      { accessToken: 'tok_a_1', grantedScopes: ['read'], provider: 'GOOGLE_DRIVE' },
      'uid_A'
    );
    cloudProviderService.storeTokenForAccount(
      1,
      { accessToken: 'tok_b_1', grantedScopes: ['read'], provider: 'BOX' },
      'uid_B'
    );

    cloudProviderService.clearAllSessionTokens();

    expect(cloudProviderService.getTokenForAccount(1, 'uid_A')).toBeNull();
    expect(cloudProviderService.getTokenForAccount(1, 'uid_B')).toBeNull();
    expect(ssBacking['ucfm_oauth_token_v2_1']).toBeUndefined();
  });
});
