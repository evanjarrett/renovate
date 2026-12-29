import { isFunction } from '@sindresorhus/is';
import type { SimpleGit } from 'simple-git';
import { mock } from 'vitest-mock-extended';
import { fakeSha, git, logger } from '~test/util.ts';
import { GlobalConfig } from '../../../config/global.ts';
import { REPOSITORY_EMPTY } from '../../../constants/error-messages.ts';
import * as sanitize from '../../../util/sanitize.ts';
import type { TangledRepo } from './client.ts';
import { TangledClient } from './client.ts';
import * as tangled from './index.ts';
import type { TangledPull, TangledTicket } from './types.ts';
import { setCheckedCommit } from './utils.ts';

vi.mock('./client.ts');

const base = fakeSha('base');
const head = fakeSha('head');
const newHead = fakeSha('new-head');

function pull(fields: Partial<TangledPull> = {}): TangledPull {
  return {
    number: 1,
    title: 'some title',
    body: 'some body',
    state: 'open',
    createdAt: '2026-01-01T00:00:00Z',
    sourceBranch: 'branch',
    targetBranch: 'main',
    head,
    ...fields,
  };
}

function issue(fields: Partial<TangledTicket> = {}): TangledTicket {
  return {
    number: 10,
    title: 'some issue',
    body: 'some body',
    state: 'open',
    createdAt: '2026-01-01T00:00:00Z',
    ...fields,
  };
}

describe('modules/platform/tangled/index', () => {
  const client = mock<TangledClient>();
  const repo = mock<TangledRepo>({
    did: 'did:plc:repo',
    cloneUrl: 'https://knot.example.com/did:plc:repo',
    sshUrl: 'git@knot.example.com:did:plc:repo',
  });
  const simpleGit = mock<SimpleGit>();

  /** Applies the changes of the last `updateTicket()` to a body. */
  function getNewBody(current: string): string | undefined {
    const changes = repo.updateTicket.mock.lastCall![1];
    return isFunction(changes.body) ? changes.body(current) : changes.body;
  }

  beforeEach(async () => {
    vi.mocked(TangledClient.signIn).mockResolvedValue(client);
    client.getRepo.mockResolvedValue(repo);
    repo.getDefaultBranch.mockResolvedValue('main');
    repo.listPulls.mockResolvedValue([]);
    repo.listIssues.mockResolvedValue([]);
    repo.listComments.mockResolvedValue([]);
    repo.getPipelineStates.mockResolvedValue([]);
    git.getBranchCommit.mockReturnValue(head);
    git.remoteBranchRef.mockImplementation(
      (branch) => `refs/remotes/origin/${branch}`,
    );
    git.createSimpleGit.mockReturnValue(simpleGit);
    simpleGit.raw.mockResolvedValue(`${base}\n` as never);

    GlobalConfig.set({ localDir: '/tmp/repo' });
    await tangled.initPlatform({
      endpoint: 'https://api.tangled.org',
      username: 'bot.example.com',
      password: 'app password',
    });
    await tangled.initRepo({ repository: 'some/repo' });
  });

  afterEach(() => {
    GlobalConfig.reset();
  });

  describe('initPlatform()', () => {
    it('signs in', async () => {
      const addSecret = vi.spyOn(sanitize, 'addSecretForSanitizing');
      await expect(
        tangled.initPlatform({
          username: 'bot.example.com',
          password: 'app password',
        }),
      ).resolves.toEqual({
        endpoint: 'https://api.tangled.org/',
        renovateUsername: 'bot.example.com',
      });
      expect(TangledClient.signIn).toHaveBeenLastCalledWith({
        endpoint: 'https://api.tangled.org',
        username: 'bot.example.com',
        password: 'app password',
      });
      expect(addSecret).toHaveBeenCalledWith('app password', 'global');
    });

    it.each([
      [{}],
      [{ username: 'bot.example.com' }],
      [{ password: 'app password' }],
    ])('throws if credentials are missing: %j', async (credentials) => {
      await expect(tangled.initPlatform(credentials)).rejects.toThrow(
        'Init: You must configure a Tangled username and app password',
      );
    });

    it('throws if the username is a DID', async () => {
      await expect(
        tangled.initPlatform({ username: 'did:plc:bot', password: 'secret' }),
      ).rejects.toThrow('must be a handle');
    });

    it('throws if signing in fails', async () => {
      vi.mocked(TangledClient.signIn).mockRejectedValueOnce(new Error('oops'));
      await expect(
        tangled.initPlatform({ username: 'bot.example.com', password: 'bad' }),
      ).rejects.toThrow('Init: Authentication failure');
    });
  });

  it('getRepos() returns the repositories', async () => {
    client.getRepos.mockResolvedValueOnce(['some/repo']);
    await expect(tangled.getRepos()).resolves.toEqual(['some/repo']);
  });

  describe('initRepo()', () => {
    it('clones over HTTPS without credentials', async () => {
      await expect(
        tangled.initRepo({ repository: 'some/repo' }),
      ).resolves.toEqual({
        defaultBranch: 'main',
        isFork: false,
        repoFingerprint: expect.any(String),
      });
      expect(git.initRepo).toHaveBeenLastCalledWith({
        url: 'https://knot.example.com/did:plc:repo',
        defaultBranch: 'main',
      });
    });

    it('clones over SSH', async () => {
      await tangled.initRepo({ repository: 'some/repo', gitUrl: 'ssh' });
      expect(git.initRepo).toHaveBeenLastCalledWith({
        url: 'git@knot.example.com:did:plc:repo',
        defaultBranch: 'main',
      });
    });

    it('throws if the repository is empty', async () => {
      repo.getDefaultBranch.mockResolvedValueOnce(null);
      await expect(
        tangled.initRepo({ repository: 'some/repo' }),
      ).rejects.toThrow(REPOSITORY_EMPTY);
    });
  });

  describe('getPushUrl()', () => {
    it('returns a URL and hides its token from the logs', async () => {
      const addSecret = vi.spyOn(sanitize, 'addSecretForSanitizing');
      repo.getPushUrl.mockResolvedValueOnce({ url: 'some-url', token: 'jwt' });
      await expect(tangled.getPushUrl()).resolves.toBe('some-url');
      expect(addSecret).toHaveBeenLastCalledWith('jwt');
    });

    it('returns null for SSH', async () => {
      await tangled.initRepo({ repository: 'some/repo', gitUrl: 'ssh' });
      await expect(tangled.getPushUrl()).resolves.toBeNull();
    });
  });

  describe('branchPushed()', () => {
    it('submits a new version of an open PR', async () => {
      repo.listPulls.mockResolvedValueOnce([pull()]);
      await tangled.branchPushed('branch', newHead);
      expect(simpleGit.raw).toHaveBeenCalledExactlyOnceWith([
        'merge-base',
        'refs/remotes/origin/main',
        newHead,
      ]);
      expect(repo.resubmit).toHaveBeenCalledExactlyOnceWith(1, {
        sourceBranch: 'branch',
        base,
        head: newHead,
      });
      await expect(tangled.getBranchPr('branch')).resolves.toMatchObject({
        sha: newHead,
      });
    });

    it('does nothing without an open PR', async () => {
      repo.listPulls.mockResolvedValueOnce([pull({ state: 'closed' })]);
      await tangled.branchPushed('branch', newHead);
      expect(repo.resubmit).not.toHaveBeenCalled();
    });

    it('does not throw if the new version is refused', async () => {
      repo.listPulls.mockResolvedValueOnce([pull()]);
      repo.resubmit.mockRejectedValueOnce(new Error('oops'));
      await expect(tangled.branchPushed('branch', newHead)).toResolve();
      expect(logger.logger.warn).toHaveBeenCalledOnce();
      await expect(tangled.getBranchPr('branch')).resolves.toMatchObject({
        sha: head,
      });
    });
  });

  describe('refreshPr()', () => {
    it('repairs a version which was not submitted', async () => {
      repo.listPulls.mockResolvedValueOnce([pull()]);
      git.getBranchCommit.mockReturnValue(newHead);
      await tangled.refreshPr(1);
      expect(repo.resubmit).toHaveBeenCalledExactlyOnceWith(1, {
        sourceBranch: 'branch',
        base,
        head: newHead,
      });
      // another run pushed it, so its result is unknown
      expect(repo.updateTicket).not.toHaveBeenCalled();
    });

    it('marks a commit of this run as checked', async () => {
      repo.listPulls.mockResolvedValueOnce([pull()]);
      await tangled.branchPushed('branch', newHead);
      git.getBranchCommit.mockReturnValue(newHead);
      await tangled.refreshPr(1);
      expect(repo.resubmit).toHaveBeenCalledOnce();
      expect(getNewBody('some body')).toBe(
        setCheckedCommit('some body', newHead),
      );
    });

    it('does not mark a commit with artifact errors', async () => {
      repo.listPulls.mockResolvedValueOnce([pull()]);
      await tangled.branchPushed('branch', head);
      await tangled.setBranchStatus({
        branchName: 'branch',
        context: 'renovate/artifacts',
        description: 'Artifact file update failure',
        state: 'red',
      });
      await tangled.refreshPr(1);
      expect(repo.updateTicket).not.toHaveBeenCalled();
    });

    it('does not throw if marking fails', async () => {
      repo.listPulls.mockResolvedValueOnce([pull()]);
      repo.updateTicket.mockRejectedValueOnce(new Error('oops'));
      await tangled.branchPushed('branch', head);
      await expect(tangled.refreshPr(1)).toResolve();
      expect(logger.logger.warn).toHaveBeenCalledOnce();
    });

    it('does nothing in a dry run', async () => {
      GlobalConfig.set({ localDir: '/tmp/repo', dryRun: 'full' });
      repo.listPulls.mockResolvedValueOnce([pull()]);
      git.getBranchCommit.mockReturnValue(newHead);
      await tangled.refreshPr(1);
      expect(repo.resubmit).not.toHaveBeenCalled();
    });

    it('does nothing if the PR or its branch does not exist', async () => {
      repo.listPulls.mockResolvedValueOnce([pull()]);
      git.getBranchCommit.mockReturnValue(null);
      await tangled.refreshPr(1);
      await tangled.refreshPr(2);
      expect(repo.resubmit).not.toHaveBeenCalled();
      expect(repo.updateTicket).not.toHaveBeenCalled();
    });
  });

  describe('canMergeWithoutPr()', () => {
    it('allows only commits of this run without failed or pending checks', async () => {
      expect(tangled.canMergeWithoutPr('branch')).toBeFalse();
      await tangled.branchPushed('branch', head);
      expect(tangled.canMergeWithoutPr('branch')).toBeTrue();
      await tangled.setBranchStatus({
        branchName: 'branch',
        context: 'renovate/stability-days',
        description: 'some description',
        state: 'yellow',
      });
      expect(tangled.canMergeWithoutPr('branch')).toBeFalse();
    });

    it('returns false if the branch does not exist', () => {
      git.getBranchCommit.mockReturnValue(null);
      expect(tangled.canMergeWithoutPr('branch')).toBeFalse();
    });
  });

  describe('PR lookup', () => {
    beforeEach(() => {
      repo.listPulls.mockResolvedValueOnce([
        pull({ number: 2 }),
        pull({ number: 1, state: 'closed', sourceBranch: 'other' }),
      ]);
    });

    it('getPrList() reads the list once', async () => {
      await expect(tangled.getPrList()).resolves.toMatchObject([
        { number: 2, sha: head },
        { number: 1 },
      ]);
      await tangled.getPrList();
      expect(repo.listPulls).toHaveBeenCalledExactlyOnceWith(false);
    });

    it('getPrList() includes other authors with ignorePrAuthor', async () => {
      GlobalConfig.set({ localDir: '/tmp/repo', ignorePrAuthor: true });
      await tangled.initRepo({ repository: 'some/repo' });
      await tangled.getPrList();
      expect(repo.listPulls).toHaveBeenCalledExactlyOnceWith(true);
    });

    it('findPr() filters by branch, title and state', async () => {
      await expect(
        tangled.findPr({ branchName: 'other', prTitle: 'some title' }),
      ).resolves.toMatchObject({ number: 1 });
      await expect(
        tangled.findPr({ branchName: 'other', state: 'open' }),
      ).resolves.toBeNull();
    });

    it('getBranchPr() returns open PRs only', async () => {
      await expect(tangled.getBranchPr('branch')).resolves.toMatchObject({
        number: 2,
      });
      await expect(tangled.getBranchPr('other')).resolves.toBeNull();
    });

    it('getPr() uses the list', async () => {
      await expect(tangled.getPr(2)).resolves.toMatchObject({ number: 2 });
      expect(repo.getPull).not.toHaveBeenCalled();
    });

    it('getPr() refreshes the list', async () => {
      repo.getPull.mockResolvedValueOnce(pull({ number: 2, title: 'new' }));
      await expect(tangled.getPr(2, true)).resolves.toMatchObject({
        title: 'new',
      });
      await expect(tangled.getPr(2)).resolves.toMatchObject({ title: 'new' });
    });

    it('getPr() reads a PR which is not in the list', async () => {
      repo.getPull.mockResolvedValueOnce(pull({ number: 3 }));
      await expect(tangled.getPr(3)).resolves.toMatchObject({ number: 3 });
      repo.getPull.mockResolvedValueOnce(null);
      await expect(tangled.getPr(4)).resolves.toBeNull();
    });
  });

  describe('createPr()', () => {
    const prConfig = {
      sourceBranch: 'branch',
      targetBranch: 'main',
      prTitle: 'some title',
      prBody: 'some body',
    };

    beforeEach(() => {
      repo.createPull.mockImplementation((config) =>
        Promise.resolve(pull({ body: config.body })),
      );
    });

    it('creates a PR and adds it to the list', async () => {
      const pr = await tangled.createPr(prConfig);
      expect(pr).toMatchObject({ number: 1, sha: head });
      expect(repo.createPull).toHaveBeenCalledExactlyOnceWith({
        title: 'some title',
        body: 'some body',
        sourceBranch: 'branch',
        targetBranch: 'main',
        base,
        head,
      });
      await expect(tangled.getBranchPr('branch')).resolves.toBe(pr);
    });

    it('marks a commit of this run as checked', async () => {
      await tangled.branchPushed('branch', head);
      await tangled.createPr(prConfig);
      expect(repo.createPull).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ body: setCheckedCommit('some body', head) }),
      );
    });

    it('throws if the branch does not exist', async () => {
      git.getBranchCommit.mockReturnValue(null);
      await expect(tangled.createPr(prConfig)).rejects.toThrow(
        'Branch branch does not exist',
      );
    });
  });

  describe('updatePr()', () => {
    it('keeps the checked commit', async () => {
      repo.listPulls.mockResolvedValueOnce([pull()]);
      const [before] = await tangled.getPrList();
      const { bodyStruct } = before;
      await tangled.updatePr({
        number: 1,
        prTitle: 'new title - autoclosed',
        prBody: 'new body',
        state: 'closed',
        targetBranch: 'next',
      });
      expect(repo.updateTicket).toHaveBeenCalledExactlyOnceWith(1, {
        title: 'new title - autoclosed',
        body: expect.any(Function),
        state: 'closed',
        targetBranch: 'next',
      });
      expect(getNewBody(setCheckedCommit('some body', head))).toBe(
        setCheckedCommit('new body', head),
      );
      expect(getNewBody('some body')).toBe('new body');

      const [pr] = await tangled.getPrList();
      expect(pr).toMatchObject({
        title: 'new title - autoclosed',
        state: 'closed',
        targetBranch: 'next',
      });
      expect(pr.bodyStruct).not.toEqual(bodyStruct);
    });

    it('changes only the title', async () => {
      repo.listPulls.mockResolvedValueOnce([pull()]);
      await tangled.updatePr({ number: 1, prTitle: 'new title' });
      expect(repo.updateTicket.mock.lastCall?.[1]).not.toHaveProperty('body');
      await expect(tangled.getPrList()).resolves.toMatchObject([
        { title: 'new title', state: 'open', targetBranch: 'main' },
      ]);
    });

    it('updates a PR which is not in the list', async () => {
      await tangled.updatePr({ number: 5, prTitle: 'new title' });
      expect(repo.updateTicket).toHaveBeenCalledOnce();
    });
  });

  describe('mergePr()', () => {
    const checkedPull = pull({ body: setCheckedCommit('some body', head) });

    beforeEach(() => {
      repo.getPull.mockResolvedValue(checkedPull);
      repo.merge.mockResolvedValue(true);
    });

    it('merges the checked commit', async () => {
      repo.listPulls.mockResolvedValueOnce([pull()]);
      await expect(
        tangled.mergePr({ id: 1, branchName: 'branch', strategy: 'rebase' }),
      ).resolves.toBeTrue();
      expect(repo.merge).toHaveBeenCalledExactlyOnceWith(1, {
        style: 'rebase',
        message: 'some title',
        head,
      });
      await expect(tangled.getPrList()).resolves.toMatchObject([
        { state: 'merged' },
      ]);
    });

    it('merges a PR which is not in the list', async () => {
      await expect(tangled.mergePr({ id: 1 })).resolves.toBeTrue();
    });

    it('returns false if Tangled refuses the merge', async () => {
      repo.merge.mockResolvedValueOnce(false);
      await expect(tangled.mergePr({ id: 1 })).resolves.toBeFalse();
    });

    it('does not support fast-forward', async () => {
      await expect(
        tangled.mergePr({ id: 1, strategy: 'fast-forward' }),
      ).resolves.toBeFalse();
      expect(repo.merge).not.toHaveBeenCalled();
    });

    it.each([
      ['does not exist', null],
      ['is closed', { ...checkedPull, state: 'closed' }],
      ['has an outdated version', { ...checkedPull, head: newHead }],
      ['has no checked commit', pull()],
      [
        'has another checked commit',
        pull({ body: setCheckedCommit('some body', newHead) }),
      ],
    ])('does not merge a PR which %s', async (_, current) => {
      repo.getPull.mockResolvedValueOnce(current);
      await expect(tangled.mergePr({ id: 1 })).resolves.toBeFalse();
      expect(repo.merge).not.toHaveBeenCalled();
    });

    it.each(['yellow', 'red'] as const)(
      'does not merge a PR with a %s check',
      async (state) => {
        await tangled.setBranchStatus({
          branchName: 'branch',
          context: 'renovate/stability-days',
          description: 'some description',
          state,
        });
        await expect(tangled.mergePr({ id: 1 })).resolves.toBeFalse();
        expect(repo.merge).not.toHaveBeenCalled();
      },
    );
  });

  describe('branch status', () => {
    const status = {
      branchName: 'branch',
      context: 'renovate/stability-days',
      description: 'some description',
    };

    it('combines pipelines and own checks', async () => {
      await expect(tangled.getBranchStatus('branch', true)).resolves.toBe(
        'yellow',
      );
      repo.getPipelineStates.mockResolvedValue(['success']);
      await expect(tangled.getBranchStatus('branch', true)).resolves.toBe(
        'green',
      );
      await tangled.setBranchStatus({ ...status, state: 'yellow' });
      await expect(tangled.getBranchStatus('branch', true)).resolves.toBe(
        'yellow',
      );
    });

    it('returns the check of this run', async () => {
      await expect(
        tangled.getBranchStatusCheck('branch', status.context),
      ).resolves.toBeNull();
      await tangled.setBranchStatus({ ...status, state: 'green' });
      await expect(
        tangled.getBranchStatusCheck('branch', status.context),
      ).resolves.toBe('green');
    });

    it('handles a missing branch', async () => {
      git.getBranchCommit.mockReturnValue(null);
      await tangled.setBranchStatus({ ...status, state: 'green' });
      await expect(
        tangled.getBranchStatusCheck('branch', status.context),
      ).resolves.toBeNull();
      await expect(tangled.getBranchStatus('branch', true)).resolves.toBe(
        'yellow',
      );
    });
  });

  describe('issues', () => {
    it('getIssueList() reads the list once', async () => {
      repo.listIssues.mockResolvedValueOnce([issue()]);
      await expect(tangled.getIssueList()).resolves.toEqual([issue()]);
      await tangled.getIssueList();
      expect(repo.listIssues).toHaveBeenCalledOnce();
    });

    it('getIssue() uses the list unless told otherwise', async () => {
      repo.listIssues.mockResolvedValueOnce([issue()]);
      repo.getIssue.mockResolvedValue(issue({ title: 'new title' }));
      await expect(tangled.getIssue(10)).resolves.toEqual(issue());
      await expect(tangled.getIssue(10, false)).resolves.toMatchObject({
        title: 'new title',
      });
      await expect(tangled.getIssue(11)).resolves.toMatchObject({
        title: 'new title',
      });
    });

    it('findIssue() reads the current body', async () => {
      repo.listIssues.mockResolvedValueOnce([
        issue({ number: 11, state: 'closed' }),
        issue(),
      ]);
      repo.getIssue.mockResolvedValueOnce(issue({ body: 'new body' }));
      await expect(tangled.findIssue('some issue')).resolves.toMatchObject({
        number: 10,
        body: 'new body',
      });
      await expect(tangled.findIssue('another issue')).resolves.toBeNull();
    });
  });

  describe('ensureIssue()', () => {
    it('creates an issue', async () => {
      repo.createIssue.mockResolvedValueOnce(issue());
      await expect(
        tangled.ensureIssue({ title: 'some issue', body: 'some body' }),
      ).resolves.toBe('created');
      expect(repo.createIssue).toHaveBeenCalledExactlyOnceWith(
        'some issue',
        'some body',
      );
      await expect(tangled.getIssueList()).resolves.toEqual([issue()]);
    });

    it('does nothing if the issue is up to date', async () => {
      repo.listIssues.mockResolvedValueOnce([issue()]);
      await expect(
        tangled.ensureIssue({ title: 'some issue', body: 'some body' }),
      ).resolves.toBeNull();
      expect(repo.updateTicket).not.toHaveBeenCalled();
    });

    it('updates an open issue and closes duplicates', async () => {
      repo.listIssues.mockResolvedValueOnce([
        issue({ number: 12, state: 'closed' }),
        issue({ number: 11 }),
        issue(),
      ]);
      await expect(
        tangled.ensureIssue({ title: 'some issue', body: 'new body' }),
      ).resolves.toBe('updated');
      expect(repo.updateTicket.mock.calls).toEqual([
        [10, { state: 'closed' }],
        [11, { title: 'some issue', body: 'new body', state: 'open' }],
      ]);
    });

    it('renames an issue', async () => {
      repo.listIssues.mockResolvedValueOnce([issue()]);
      await expect(
        tangled.ensureIssue({
          title: 'new title',
          reuseTitle: 'some issue',
          body: 'some body',
        }),
      ).resolves.toBe('updated');
      expect(repo.updateTicket).toHaveBeenCalledExactlyOnceWith(10, {
        title: 'new title',
        body: 'some body',
        state: 'open',
      });
    });

    it('reopens a closed issue', async () => {
      repo.listIssues.mockResolvedValueOnce([issue({ state: 'closed' })]);
      await expect(
        tangled.ensureIssue({ title: 'some issue', body: 'some body' }),
      ).resolves.toBe('updated');
    });

    it('creates a new issue if it may not reopen the closed one', async () => {
      repo.listIssues.mockResolvedValueOnce([issue({ state: 'closed' })]);
      repo.createIssue.mockResolvedValueOnce(issue({ number: 11 }));
      await expect(
        tangled.ensureIssue({
          title: 'some issue',
          body: 'some body',
          shouldReOpen: false,
        }),
      ).resolves.toBe('created');
    });

    it('leaves a closed issue alone with once', async () => {
      repo.listIssues.mockResolvedValueOnce([issue({ state: 'closed' })]);
      await expect(
        tangled.ensureIssue({
          title: 'some issue',
          body: 'new body',
          once: true,
        }),
      ).resolves.toBeNull();
    });
  });

  it('ensureIssueClosing() closes open issues with the title', async () => {
    repo.listIssues.mockResolvedValueOnce([
      issue(),
      issue({ number: 11, state: 'closed' }),
      issue({ number: 12, title: 'another issue' }),
    ]);
    await tangled.ensureIssueClosing('some issue');
    expect(repo.updateTicket).toHaveBeenCalledExactlyOnceWith(10, {
      state: 'closed',
    });
  });

  describe('comments', () => {
    const comments = [
      { uri: 'at://1', body: '### some topic\n\nsome content' },
      { uri: 'at://2', body: 'plain content' },
    ];

    beforeEach(() => {
      repo.listComments.mockResolvedValue(comments);
    });

    it('creates a comment', async () => {
      await expect(
        tangled.ensureComment({ number: 1, topic: 'new', content: 'content' }),
      ).resolves.toBeTrue();
      await expect(
        tangled.ensureComment({ number: 1, topic: null, content: 'content' }),
      ).resolves.toBeTrue();
      expect(repo.createComment.mock.calls).toEqual([
        [1, '### new\n\ncontent'],
        [1, 'content'],
      ]);
    });

    it('updates a comment', async () => {
      await tangled.ensureComment({
        number: 1,
        topic: 'some topic',
        content: 'new content',
      });
      expect(repo.updateComment).toHaveBeenCalledExactlyOnceWith(
        'at://1',
        '### some topic\n\nnew content',
      );
    });

    it('does nothing if the comment is up to date', async () => {
      await tangled.ensureComment({
        number: 1,
        topic: 'some topic',
        content: 'some content',
      });
      await tangled.ensureComment({
        number: 1,
        topic: null,
        content: 'plain content',
      });
      expect(repo.createComment).not.toHaveBeenCalled();
      expect(repo.updateComment).not.toHaveBeenCalled();
    });

    it('returns false on an error', async () => {
      repo.listComments.mockRejectedValueOnce(new Error('oops'));
      await expect(
        tangled.ensureComment({ number: 1, topic: 'topic', content: 'a' }),
      ).resolves.toBeFalse();
    });

    it('removes a comment by topic or content', async () => {
      await tangled.ensureCommentRemoval({
        type: 'by-topic',
        number: 1,
        topic: 'some topic',
      });
      await tangled.ensureCommentRemoval({
        type: 'by-content',
        number: 1,
        content: 'plain content',
      });
      await tangled.ensureCommentRemoval({
        type: 'by-topic',
        number: 1,
        topic: 'another topic',
      });
      expect(repo.deleteComment.mock.calls).toEqual([['at://1'], ['at://2']]);
    });

    it('does not throw if the removal fails', async () => {
      repo.deleteComment.mockRejectedValueOnce(new Error('oops'));
      await expect(
        tangled.ensureCommentRemoval({
          type: 'by-topic',
          number: 1,
          topic: 'some topic',
        }),
      ).toResolve();
      expect(logger.logger.warn).toHaveBeenCalledOnce();
    });
  });

  it('ignores reviewers, assignees and labels', async () => {
    await expect(tangled.addReviewers(1, ['a'])).toResolve();
    await expect(tangled.addAssignees(1, ['a'])).toResolve();
    await expect(tangled.deleteLabel(1, 'a')).toResolve();
  });

  it('massageMarkdown() uses absolute links', () => {
    expect(tangled.massageMarkdown('[PR](../pull/1)')).toBe(
      '[PR](https://tangled.org/some/repo/pulls/1)',
    );
    expect(tangled.massageMarkdown('a'.repeat(70000)).length).toBeLessThan(
      65536,
    );
  });

  describe('files', () => {
    it('reads a file of the current repository', async () => {
      client.getRepo.mockClear();
      repo.getFile.mockResolvedValueOnce('{"a": 1}');
      await expect(
        tangled.getJsonFile('renovate.json', 'some/repo', 'main'),
      ).resolves.toEqual({ a: 1 });
      expect(repo.getFile).toHaveBeenCalledExactlyOnceWith(
        'renovate.json',
        'main',
      );
      expect(client.getRepo).not.toHaveBeenCalled();
    });

    it('reads a file of another repository', async () => {
      const otherRepo = mock<TangledRepo>();
      otherRepo.getFile.mockResolvedValueOnce('content');
      client.getRepo.mockResolvedValueOnce(otherRepo);
      await expect(tangled.getRawFile('file.txt', 'other/repo')).resolves.toBe(
        'content',
      );
      expect(client.getRepo).toHaveBeenLastCalledWith('other/repo');
    });
  });
});
