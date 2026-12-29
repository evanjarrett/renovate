import type { SimpleGit } from 'simple-git';
import { mock } from 'vitest-mock-extended';
import { fakeSha, git } from '~test/util.ts';
import { GlobalConfig } from '../../../config/global.ts';
import type { CommitFilesConfig } from '../../../util/git/types.ts';
import * as _tangled from './index.ts';
import { TangledScm } from './scm.ts';

vi.mock('./index.ts');
const tangled = vi.mocked(_tangled);

describe('modules/platform/tangled/scm', () => {
  const sha = fakeSha('commit');
  const pushUrl = 'https://bot.example.com:token@knot.example.com/did:plc:repo';
  const commitConfig = {
    baseBranch: 'main',
    branchName: 'branch',
    files: [],
    message: 'msg',
  } satisfies CommitFilesConfig;

  const simpleGit = mock<SimpleGit>();
  const scm = new TangledScm();

  beforeEach(() => {
    GlobalConfig.set({ localDir: '/tmp/repo' });
    git.createSimpleGit.mockReturnValue(simpleGit);
    git.prepareCommit.mockResolvedValue({
      parentCommitSha: fakeSha('parent'),
      commitSha: sha,
      files: [],
    });
    git.pushPreparedCommit.mockResolvedValue(sha);
    tangled.getPushUrl.mockResolvedValue(pushUrl);
  });

  afterEach(() => {
    GlobalConfig.reset();
  });

  function expectNewTokenBefore(push: {
    mock: { invocationCallOrder: number[] };
  }) {
    expect(git.createSimpleGit).toHaveBeenCalledExactlyOnceWith({
      config: { baseDir: '/tmp/repo' },
    });
    expect(simpleGit.raw).toHaveBeenCalledExactlyOnceWith([
      'remote',
      'set-url',
      '--push',
      'origin',
      pushUrl,
    ]);
    expect(simpleGit.raw.mock.invocationCallOrder[0]).toBeLessThan(
      push.mock.invocationCallOrder[0],
    );
  }

  describe('prepareCommit()', () => {
    it('requests a token when it pushes, not before', async () => {
      const prepared = await scm.prepareCommit(commitConfig);
      expect(prepared?.sha).toBe(sha);
      expect(tangled.getPushUrl).not.toHaveBeenCalled();

      await expect(prepared?.push()).resolves.toBe(sha);
      expectNewTokenBefore(git.pushPreparedCommit);
      expect(tangled.branchPushed).toHaveBeenCalledExactlyOnceWith(
        'branch',
        sha,
      );
    });

    it('returns null if there is nothing to commit', async () => {
      git.prepareCommit.mockResolvedValueOnce(null);
      await expect(scm.prepareCommit(commitConfig)).resolves.toBeNull();
    });

    it('does not report a push which failed', async () => {
      git.pushPreparedCommit.mockResolvedValueOnce(null);
      const prepared = await scm.prepareCommit(commitConfig);
      await expect(prepared?.push()).resolves.toBeNull();
      expect(tangled.branchPushed).not.toHaveBeenCalled();
    });

    it('does not change the remote if pushing needs no token', async () => {
      tangled.getPushUrl.mockResolvedValueOnce(null);
      const prepared = await scm.prepareCommit(commitConfig);
      await expect(prepared?.push()).resolves.toBe(sha);
      expect(simpleGit.raw).not.toHaveBeenCalled();
    });
  });

  it('deleteBranch() requests a token', async () => {
    await scm.deleteBranch('branch');
    expect(git.deleteBranch).toHaveBeenCalledExactlyOnceWith('branch');
    expectNewTokenBefore(git.deleteBranch);
  });

  describe('mergeAndPush()', () => {
    it('merges a commit of this run', async () => {
      tangled.canMergeWithoutPr.mockReturnValueOnce(true);
      await scm.mergeAndPush('branch');
      expect(git.mergeBranch).toHaveBeenCalledExactlyOnceWith('branch');
      expectNewTokenBefore(git.mergeBranch);
    });

    it('refuses another commit', async () => {
      tangled.canMergeWithoutPr.mockReturnValueOnce(false);
      await expect(scm.mergeAndPush('branch')).rejects.toThrow(
        'Tangled can not automerge a branch without a pull request',
      );
      expect(git.mergeBranch).not.toHaveBeenCalled();
    });
  });
});
