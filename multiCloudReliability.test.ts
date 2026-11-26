import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  canConnectAnotherAccount,
  countActiveConnectedAccounts,
  recommendUploadDestination,
} from '../../utils/fileManagerLogic';
import {
  cloudProviderService,
  isProviderOAuthConfigured,
  ProviderAuthError,
} from '../cloudProviderService';
import { AccountRef, AccountState, MAX_CONNECTED_ACCOUNTS, QuotaUsage } from '../../types';

function makeAccount(
  localId: number,
  provider: AccountRef['provider'] = 'GOOGLE_DRIVE',
  state: AccountState = AccountState.CONNECTED
): AccountRef {
  return {
    localId,
    provider,
    providerAccountId: `${provider}_${localId}`,
    displayEmail: `user${localId}@example.com`,
    displayName: `Account ${localId}`,
    color: '#1a73e8',
    badgeLabel: `Acct ${localId}`,
    state,
    grantedScopes: ['write', 'files.content.write', 'root_readwrite'],
    lastVerifiedAt: Date.now(),
  };
}

describe('Batch 2 — Multi-Cloud Architecture, 5-Account Limit & Google Drive Reliability', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    cloudProviderService.clearAllSessionTokens();
    cloudProviderService.setActiveUserId('firebase_uid_batch2');
    delete window.UnifiedCloudBridge;
    vi.restoreAllMocks();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('enforces the 5-account limit per user, handles concurrent in-flight slots, and releases on disconnect', () => {
    const fourAccounts = [1, 2, 3, 4].map((id) => makeAccount(id));
    expect(canConnectAnotherAccount(fourAccounts, 0, MAX_CONNECTED_ACCOUNTS)).toBe(true);
    // Simultaneous 2nd in-flight attempt would reach 6 -> rejected
    expect(canConnectAnotherAccount(fourAccounts, 1, MAX_CONNECTED_ACCOUNTS)).toBe(false);

    const fiveAccounts = [...fourAccounts, makeAccount(5, 'DROPBOX')];
    expect(countActiveConnectedAccounts(fiveAccounts)).toBe(5);
    expect(canConnectAnotherAccount(fiveAccounts, 0, MAX_CONNECTED_ACCOUNTS)).toBe(false);

    // Disconnecting one account releases its slot
    const withOneDisconnected = fiveAccounts.map((a) =>
      a.localId === 5 ? { ...a, state: AccountState.DISCONNECTED } : a
    );
    expect(countActiveConnectedAccounts(withOneDisconnected)).toBe(4);
    expect(canConnectAnotherAccount(withOneDisconnected, 0, MAX_CONNECTED_ACCOUNTS)).toBe(true);
  });

  it('recommends upload destination using verified free storage and ignores REAUTH_REQUIRED accounts', () => {
    const accounts: AccountRef[] = [
      makeAccount(1, 'GOOGLE_DRIVE', AccountState.REAUTH_REQUIRED),
      makeAccount(2, 'DROPBOX', AccountState.CONNECTED),
      makeAccount(3, 'ONE_DRIVE', AccountState.CONNECTED),
      makeAccount(4, 'BOX', AccountState.CONNECTED),
    ];
    const quotas: Record<number, QuotaUsage> = {
      1: { providerId: 'GOOGLE_DRIVE', accountId: 1, usedBytes: 0, limitBytes: 100_000_000, manageUrl: null },
      2: { providerId: 'DROPBOX', accountId: 2, usedBytes: 1_900, limitBytes: 2_000, manageUrl: null },
      3: { providerId: 'ONE_DRIVE', accountId: 3, usedBytes: 1_000, limitBytes: 10_000, manageUrl: null },
      4: { providerId: 'BOX', accountId: 4, usedBytes: 500, limitBytes: null, manageUrl: null },
    };

    const rec = recommendUploadDestination(accounts, quotas, 500);
    expect(rec?.accountId).toBe(3);
    expect(rec?.hasVerifiedQuota).toBe(true);
    expect(rec?.freeBytes).toBe(9_000);

    // When file exceeds all verified quotas, falls back to account with unreported (null) quota
    const recLarge = recommendUploadDestination(accounts, quotas, 20_000);
    expect(recLarge?.accountId).toBe(4);
    expect(recLarge?.hasVerifiedQuota).toBe(false);
    expect(recLarge?.freeBytes).toBeNull();
  });

  it('reports Google Drive OAuth as Not Configured when client ID and bridge are absent', () => {
    expect(isProviderOAuthConfigured('GOOGLE_DRIVE')).toBe(false);
    expect(isProviderOAuthConfigured('ONE_DRIVE')).toBe(false);
    expect(isProviderOAuthConfigured('DROPBOX')).toBe(false);
    expect(isProviderOAuthConfigured('BOX')).toBe(false);
  });

  it('throws ProviderAuthError on expired Google Drive token without refresh token and on HTTP 401', async () => {
    const gdrive = makeAccount(1, 'GOOGLE_DRIVE');
    cloudProviderService.storeTokenForAccount(1, {
      accessToken: 'expired_gd_token',
      expiresAtMillis: Date.now() - 5_000,
      grantedScopes: gdrive.grantedScopes,
      provider: 'GOOGLE_DRIVE',
    });

    await expect(cloudProviderService.listRemoteFiles(gdrive, null)).rejects.toThrow(
      ProviderAuthError
    );

    // Valid timestamp, but provider returns HTTP 401 (revoked)
    cloudProviderService.storeTokenForAccount(1, {
      accessToken: 'revoked_gd_token',
      expiresAtMillis: Date.now() + 3_600_000,
      grantedScopes: gdrive.grantedScopes,
      provider: 'GOOGLE_DRIVE',
    });
    globalThis.fetch = vi.fn().mockResolvedValue(new Response('', { status: 401 })) as unknown as typeof fetch;

    await expect(cloudProviderService.listRemoteFiles(gdrive, null)).rejects.toThrow(
      ProviderAuthError
    );
  });

  it('paginates Google Drive listRemoteFiles across multiple nextPageToken pages', async () => {
    const gdrive = makeAccount(1, 'GOOGLE_DRIVE');
    cloudProviderService.storeTokenForAccount(1, {
      accessToken: 'live_gd_token',
      expiresAtMillis: Date.now() + 3_600_000,
      grantedScopes: gdrive.grantedScopes,
      provider: 'GOOGLE_DRIVE',
    });

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            nextPageToken: 'page_2_tok',
            files: [{ id: 'f1', name: 'Page1.pdf', mimeType: 'application/pdf', size: '100' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            files: [{ id: 'f2', name: 'Page2.pdf', mimeType: 'application/pdf', size: '200' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const files = await cloudProviderService.listRemoteFiles(gdrive, null);
    expect(files?.map((f) => f.ref.fileId)).toEqual(['f1', 'f2']);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('rejects missing OAuth state, mismatched OAuth state, UID switch, and callback replay', async () => {
    const ssMap: Record<string, string> = {};
    Object.defineProperty(globalThis, 'sessionStorage', {
      value: {
        getItem: (k: string) => ssMap[k] ?? null,
        setItem: (k: string, v: string) => { ssMap[k] = String(v); },
        removeItem: (k: string) => { delete ssMap[k]; },
        clear: () => { Object.keys(ssMap).forEach((k) => delete ssMap[k]); },
      },
      writable: true,
    });

    const savePending = (uid = 'firebase_uid_batch2', state = 'expected_state_123') => {
      ssMap['ucfm_pkce_state_v1'] = JSON.stringify({
        provider: 'GOOGLE_DRIVE',
        badgeLabel: 'Drive',
        verifier: 'pkce_verifier_xyz',
        redirectUri: 'https://app.example.com/',
        scopes: ['read'],
        state,
        firebaseUid: uid,
        createdAt: Date.now(),
      });
    };

    // 1. Missing state in callback URL
    savePending();
    window.history.replaceState({}, '', '/?code=auth_code_1');
    await expect(cloudProviderService.completePendingOAuthCallback()).rejects.toThrow(/missing or mismatched/i);

    // 2. Mismatched state
    savePending();
    window.history.replaceState({}, '', '/?code=auth_code_2&state=wrong_state');
    await expect(cloudProviderService.completePendingOAuthCallback()).rejects.toThrow(/missing or mismatched/i);

    // 3. Firebase UID switched before callback
    savePending('firebase_uid_A', 'state_uid_switch');
    cloudProviderService.setActiveUserId('firebase_uid_B');
    window.history.replaceState({}, '', '/?code=auth_code_3&state=state_uid_switch');
    await expect(cloudProviderService.completePendingOAuthCallback()).rejects.toThrow(/does not match initiating user/i);

    // 4. Valid callback succeeds once, replay returns null without re-exchanging
    cloudProviderService.setActiveUserId('firebase_uid_A');
    savePending('firebase_uid_A', 'valid_state_1');
    window.history.replaceState({}, '', '/?code=auth_code_4&state=valid_state_1');
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ access_token: 'gd_access_tok', expires_in: 3600 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            user: { permissionId: 'perm_1', emailAddress: 'a@gmail.com', displayName: 'A' },
            storageQuota: { usage: '100', limit: '1000' },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const first = await cloudProviderService.completePendingOAuthCallback();
    expect(first?.account.displayEmail).toBe('a@gmail.com');

    // Replay with same URL does not call fetch again
    const replay = await cloudProviderService.completePendingOAuthCallback();
    expect(replay).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('throws ProviderAuthError AUTH_REVOKED on HTTP 401 in executeRemoteMutation, deleteRemotePermanently, and fetchRevisions', async () => {
    const gdrive = makeAccount(1, 'GOOGLE_DRIVE');
    cloudProviderService.storeTokenForAccount(1, {
      accessToken: 'live_gd_token',
      expiresAtMillis: Date.now() + 3_600_000,
      grantedScopes: gdrive.grantedScopes,
      provider: 'GOOGLE_DRIVE',
    });
    globalThis.fetch = vi.fn().mockResolvedValue(new Response('', { status: 401 })) as unknown as typeof fetch;

    await expect(
      cloudProviderService.executeRemoteMutation(gdrive, {
        operation: 'RENAME',
        fileId: 'f1',
        name: 'NewName.pdf',
      })
    ).rejects.toThrow(ProviderAuthError);

    await expect(
      cloudProviderService.deleteRemotePermanently(gdrive, {
        ref: { provider: 'GOOGLE_DRIVE', accountId: 1, fileId: 'f1' },
        name: 'f1.pdf',
        mimeType: 'application/pdf',
        sizeBytes: 10,
        modifiedTimeMillis: Date.now(),
        isFolder: false,
        parentFolderId: null,
        isShared: false,
        isOwnedByUser: true,
        isStarred: false,
        isTrashed: true,
      })
    ).rejects.toThrow(ProviderAuthError);

    await expect(
      cloudProviderService.fetchRevisions(gdrive, {
        ref: { provider: 'GOOGLE_DRIVE', accountId: 1, fileId: 'f1' },
        name: 'f1.pdf',
        mimeType: 'application/pdf',
        sizeBytes: 10,
        modifiedTimeMillis: Date.now(),
        isFolder: false,
        parentFolderId: null,
        isShared: false,
        isOwnedByUser: true,
        isStarred: false,
        isTrashed: false,
      })
    ).rejects.toThrow(ProviderAuthError);
  });

  it('sets truncated=true in listRemoteFilesWithMeta when MAX_PAGES=10 is reached with remaining pages', async () => {
    const gdrive = makeAccount(1, 'GOOGLE_DRIVE');
    cloudProviderService.storeTokenForAccount(1, {
      accessToken: 'live_gd_token',
      expiresAtMillis: Date.now() + 3_600_000,
      grantedScopes: gdrive.grantedScopes,
      provider: 'GOOGLE_DRIVE',
    });

    let pageIdx = 0;
    globalThis.fetch = vi.fn().mockImplementation(async () => {
      pageIdx += 1;
      return new Response(
        JSON.stringify({
          nextPageToken: `next_page_${pageIdx}`,
          files: [{ id: `f_${pageIdx}`, name: `File${pageIdx}.txt`, mimeType: 'text/plain', size: '10' }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }) as unknown as typeof fetch;

    const result = await cloudProviderService.listRemoteFilesWithMeta(gdrive, null);
    expect(result?.pageCount).toBe(10);
    expect(result?.files.length).toBe(10);
    expect(result?.truncated).toBe(true);
  });
});
