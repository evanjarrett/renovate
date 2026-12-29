import type { MergeStrategy } from '../../../config/types.ts';
import type { BranchStatus } from '../../../types/index.ts';
import { regEx } from '../../../util/regex.ts';
import type { LongCommitSha } from '../../../util/schema-utils/git.ts';
import { getPrBodyStruct } from '../pr-body.ts';
import type {
  PipelineState,
  TangledMergeStyle,
  TangledPr,
  TangledPull,
} from './types.ts';

const checkedCommitRe = regEx(
  /\n*<!--renovate-tangled-checked:(?<sha>[a-f0-9]+)-->/,
);

/**
 * Returns the commit which Renovate finished without a failed or pending
 * check of its own.
 */
export function getCheckedCommit(body: string): string | undefined {
  return checkedCommitRe.exec(body)?.groups?.sha;
}

export function removeCheckedCommit(body: string): string {
  return body.replace(checkedCommitRe, '');
}

export function setCheckedCommit(
  body: string,
  sha: string | undefined,
): string {
  const rest = removeCheckedCommit(body);
  return sha ? `${rest}\n\n<!--renovate-tangled-checked:${sha}-->` : rest;
}

export function toRenovatePr({
  number,
  title,
  body,
  state,
  createdAt,
  sourceBranch,
  targetBranch,
  head,
}: TangledPull): TangledPr {
  return {
    number,
    title,
    state,
    createdAt,
    sourceBranch,
    targetBranch,
    sha: head,
    bodyStruct: getPrBodyStruct(removeCheckedCommit(body)),
  };
}

/** Returns the URL of the website which belongs to an API endpoint. */
export function getWebUrl(endpoint: string): string {
  return endpoint.replace(regEx(/^(?<scheme>https?:\/\/)api\./), '$<scheme>');
}

/** Tangled resolves relative links as paths of files in the repository. */
export function smartLinks(body: string, repoUrl: string): string {
  return body
    .replace(regEx(/\]\(\.\.\/pull\//g), `](${repoUrl}/pulls/`)
    .replace(regEx(/\]\(\.\.\/issues\//g), `](${repoUrl}/issues/`);
}

export function getMergeStyle(
  strategy: MergeStrategy | undefined,
): TangledMergeStyle | null {
  switch (strategy) {
    case 'fast-forward':
      return null;
    case 'merge-commit':
      return 'merge';
    case 'rebase':
      return 'rebase';
    default:
      return 'squash';
  }
}

/**
 * Combines all pipelines of a commit and Renovate's own checks. A commit
 * without a pipeline is never green, because nothing has tested it.
 */
export function combineStatus(
  pipelines: PipelineState[],
  ownChecks: BranchStatus[],
): BranchStatus {
  const hasFailed = pipelines.some((state) =>
    ['failed', 'cancelled'].includes(state),
  );
  if (hasFailed || ownChecks.includes('red')) {
    return 'red';
  }
  const isGreen =
    !!pipelines.length && pipelines.every((state) => state === 'success');
  if (!isGreen || ownChecks.includes('yellow')) {
    return 'yellow';
  }
  return 'green';
}

/** The state of a commit in this run of Renovate. */
interface CommitState {
  pushed: boolean;
  checks: Map<string, BranchStatus>;
}

/**
 * Tangled has no API to set a commit status, so Renovate's own checks are only
 * known in the run which set them.
 */
export class CommitStates {
  private readonly commits = new Map<LongCommitSha, CommitState>();

  private get(sha: LongCommitSha): CommitState {
    let state = this.commits.get(sha);
    if (!state) {
      state = { pushed: false, checks: new Map() };
      this.commits.set(sha, state);
    }
    return state;
  }

  setPushed(sha: LongCommitSha): void {
    this.get(sha).pushed = true;
  }

  setCheck(sha: LongCommitSha, context: string, state: BranchStatus): void {
    this.get(sha).checks.set(context, state);
  }

  getCheck(sha: LongCommitSha, context: string): BranchStatus | null {
    return this.get(sha).checks.get(context) ?? null;
  }

  getChecks(sha: LongCommitSha): BranchStatus[] {
    return [...this.get(sha).checks.values()];
  }

  /**
   * Whether this run pushed the commit, and so would know if updating the
   * artifacts had failed, and it did not fail.
   */
  isChecked(sha: LongCommitSha): boolean {
    return this.get(sha).pushed && !this.getChecks(sha).includes('red');
  }
}
