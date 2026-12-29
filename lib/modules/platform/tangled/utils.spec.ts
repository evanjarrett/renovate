import { fakeSha } from '~test/util.ts';
import {
  CommitStates,
  combineStatus,
  getCheckedCommit,
  getMergeStyle,
  getWebUrl,
  removeCheckedCommit,
  setCheckedCommit,
  smartLinks,
  toRenovatePr,
} from './utils.ts';

const sha = fakeSha('commit');
const otherSha = fakeSha('other');

describe('modules/platform/tangled/utils', () => {
  describe('checked commit', () => {
    it('adds, replaces and removes the commit', () => {
      const body = setCheckedCommit('some body', sha);
      expect(body).toBe(`some body\n\n<!--renovate-tangled-checked:${sha}-->`);
      expect(getCheckedCommit(body)).toBe(sha);
      expect(getCheckedCommit(setCheckedCommit(body, otherSha))).toBe(otherSha);
      expect(setCheckedCommit(body, undefined)).toBe('some body');
      expect(removeCheckedCommit(body)).toBe('some body');
    });

    it('returns undefined if there is none', () => {
      expect(getCheckedCommit('some body')).toBeUndefined();
    });
  });

  describe('toRenovatePr()', () => {
    it('leaves the checked commit out of the body', () => {
      const pull = {
        number: 1,
        title: 'some title',
        body: 'some body',
        state: 'open',
        createdAt: '2026-01-01T00:00:00Z',
        sourceBranch: 'branch',
        targetBranch: 'main',
        head: sha,
      };
      const pr = toRenovatePr(pull);
      expect(pr).toEqual({
        number: 1,
        title: 'some title',
        state: 'open',
        createdAt: '2026-01-01T00:00:00Z',
        sourceBranch: 'branch',
        targetBranch: 'main',
        sha,
        bodyStruct: { hash: expect.any(String) },
      });
      expect(
        toRenovatePr({ ...pull, body: setCheckedCommit(pull.body, sha) }),
      ).toEqual(pr);
    });
  });

  it.each([
    ['https://api.tangled.org/', 'https://tangled.org/'],
    ['https://tangled.example.com/', 'https://tangled.example.com/'],
  ])('getWebUrl(%s) -> %s', (endpoint, expected) => {
    expect(getWebUrl(endpoint)).toBe(expected);
  });

  it('smartLinks() replaces relative links', () => {
    expect(
      smartLinks('[a](../pull/1) [b](../issues/2)', 'https://tangled.org/a/b'),
    ).toBe(
      '[a](https://tangled.org/a/b/pulls/1) [b](https://tangled.org/a/b/issues/2)',
    );
  });

  it.each([
    ['auto', 'squash'],
    ['fast-forward', null],
    ['merge-commit', 'merge'],
    ['rebase', 'rebase'],
    ['squash', 'squash'],
    [undefined, 'squash'],
  ] as const)('getMergeStyle(%s) -> %s', (strategy, expected) => {
    expect(getMergeStyle(strategy)).toBe(expected);
  });

  it.each([
    { pipelines: [], ownChecks: [], expected: 'yellow' },
    { pipelines: [], ownChecks: ['green'], expected: 'yellow' },
    { pipelines: [], ownChecks: ['red'], expected: 'red' },
    { pipelines: ['success'], ownChecks: [], expected: 'green' },
    { pipelines: ['success'], ownChecks: ['green'], expected: 'green' },
    { pipelines: ['success'], ownChecks: ['yellow'], expected: 'yellow' },
    { pipelines: ['success'], ownChecks: ['yellow', 'red'], expected: 'red' },
    { pipelines: ['success', 'failed'], ownChecks: [], expected: 'red' },
    { pipelines: ['running', 'cancelled'], ownChecks: [], expected: 'red' },
    { pipelines: ['success', 'running'], ownChecks: [], expected: 'yellow' },
    { pipelines: ['success', 'pending'], ownChecks: [], expected: 'yellow' },
    { pipelines: ['success', 'blocked'], ownChecks: [], expected: 'yellow' },
  ] as const)(
    'combineStatus($pipelines, $ownChecks) -> $expected',
    ({ pipelines, ownChecks, expected }) => {
      expect(combineStatus([...pipelines], [...ownChecks])).toBe(expected);
    },
  );

  describe('CommitStates', () => {
    it('stores checks per commit', () => {
      const commits = new CommitStates();
      commits.setCheck(sha, 'some-check', 'yellow');
      commits.setCheck(sha, 'some-check', 'green');
      commits.setCheck(sha, 'other-check', 'red');
      expect(commits.getCheck(sha, 'some-check')).toBe('green');
      expect(commits.getCheck(otherSha, 'some-check')).toBeNull();
      expect(commits.getChecks(sha)).toEqual(['green', 'red']);
    });

    it('is checked only if it was pushed without a failure', () => {
      const commits = new CommitStates();
      expect(commits.isChecked(sha)).toBeFalse();
      commits.setPushed(sha);
      expect(commits.isChecked(sha)).toBeTrue();
      commits.setCheck(sha, 'renovate/stability-days', 'yellow');
      expect(commits.isChecked(sha)).toBeTrue();
      commits.setCheck(sha, 'renovate/artifacts', 'red');
      expect(commits.isChecked(sha)).toBeFalse();
    });
  });
});
