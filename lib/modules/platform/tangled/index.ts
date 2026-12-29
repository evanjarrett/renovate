import { isNonEmptyString } from '@sindresorhus/is';
import { GlobalConfig } from '../../../config/global.ts';
import { REPOSITORY_EMPTY } from '../../../constants/error-messages.ts';
import { logger } from '../../../logger/index.ts';
import type { BranchStatus } from '../../../types/index.ts';
import { parseJson } from '../../../util/common.ts';
import * as git from '../../../util/git/index.ts';
import { addSecretForSanitizing, sanitize } from '../../../util/sanitize.ts';
import {
  type LongCommitSha,
  toLongCommitSha,
} from '../../../util/schema-utils/git.ts';
import {
  ensureTrailingSlash,
  joinUrlParts,
  trimTrailingSlash,
} from '../../../util/url.ts';
import { getPrBodyStruct } from '../pr-body.ts';
import type {
  BranchStatusConfig,
  CreatePRConfig,
  EnsureCommentConfig,
  EnsureCommentRemovalConfig,
  EnsureIssueConfig,
  EnsureIssueResult,
  FindPRConfig,
  Issue,
  MergePRConfig,
  PlatformParams,
  PlatformResult,
  Pr,
  RepoParams,
  RepoResult,
  UpdatePrConfig,
} from '../types.ts';
import { findPrInList, repoFingerprint } from '../util.ts';
import { smartTruncate } from '../utils/pr-body.ts';
import type { TangledRepo } from './client.ts';
import { TangledClient } from './client.ts';
import type { TangledPr, TangledTicket } from './types.ts';
import {
  CommitStates,
  combineStatus,
  getCheckedCommit,
  getMergeStyle,
  getWebUrl,
  setCheckedCommit,
  smartLinks,
  toRenovatePr,
} from './utils.ts';

interface TangledRepoConfig {
  repository: string;
  repo: TangledRepo;
  useSsh: boolean;
  ignorePrAuthor: boolean;
  commits: CommitStates;
  prList: TangledPr[] | null;
  issueList: TangledTicket[] | null;
}

export const id = 'tangled';
export const experimental = true;

const defaults = { endpoint: 'https://api.tangled.org/' };

let client: TangledClient;
let config: TangledRepoConfig = {} as any;

export async function initPlatform({
  endpoint,
  username,
  password,
}: PlatformParams): Promise<PlatformResult> {
  if (!username || !password) {
    throw new Error(
      'Init: You must configure a Tangled username and app password',
    );
  }
  if (username.startsWith('did:')) {
    throw new Error(
      'Init: The Tangled username must be a handle such as alice.example.com, not a DID',
    );
  }
  if (endpoint) {
    defaults.endpoint = ensureTrailingSlash(endpoint);
  }
  addSecretForSanitizing(password, 'global');

  try {
    client = await TangledClient.signIn({
      endpoint: trimTrailingSlash(defaults.endpoint),
      username,
      password,
    });
  } catch (err) {
    logger.debug({ err }, 'Init: Error signing in to Tangled');
    throw new Error('Init: Authentication failure');
  }

  return { endpoint: defaults.endpoint, renovateUsername: username };
}

export async function getRepos(): Promise<string[]> {
  logger.debug('Autodiscovering Tangled repositories');
  return await client.getRepos();
}

export async function initRepo({
  repository,
  gitUrl,
  cloneSubmodules,
  cloneSubmodulesFilter,
}: RepoParams): Promise<RepoResult> {
  const repo = await client.getRepo(repository);
  const defaultBranch = await repo.getDefaultBranch();
  if (!defaultBranch) {
    throw new Error(REPOSITORY_EMPTY);
  }

  config = {
    repository,
    repo,
    useSsh: gitUrl === 'ssh',
    ignorePrAuthor: !!GlobalConfig.get('ignorePrAuthor'),
    commits: new CommitStates(),
    prList: null,
    issueList: null,
  };

  // The HTTPS URL has no credentials: anyone can read a public repository, and
  // a push token would expire during the run. See `getPushUrl()`.
  await git.initRepo({
    url: config.useSsh ? repo.sshUrl : repo.cloneUrl,
    defaultBranch,
    cloneSubmodules,
    cloneSubmodulesFilter,
  });

  return {
    defaultBranch,
    isFork: false,
    repoFingerprint: repoFingerprint(repo.did, defaults.endpoint),
  };
}

/** Returns a URL for the next push, or `null` if pushing needs no token. */
export async function getPushUrl(): Promise<string | null> {
  if (config.useSsh) {
    return null;
  }
  const { url, token } = await config.repo.getPushUrl();
  addSecretForSanitizing(token);
  return url;
}

/** Returns the commit of the target branch which a branch starts from. */
async function getBase(
  targetBranch: string,
  head: LongCommitSha,
): Promise<LongCommitSha> {
  await git.syncGit();
  const res = await git
    .createSimpleGit({ config: { baseDir: GlobalConfig.get('localDir') } })
    .raw(['merge-base', git.remoteBranchRef(targetBranch), head]);
  return toLongCommitSha(res.trim());
}

/**
 * Makes the current commit of a branch the newest version of its pull request.
 * Tangled does not do so on a push.
 */
async function resubmit(pr: TangledPr, head: LongCommitSha): Promise<void> {
  logger.debug(`Submitting ${head} as new version of PR #${pr.number}`);
  try {
    await config.repo.resubmit(pr.number, {
      sourceBranch: pr.sourceBranch,
      base: await getBase(pr.targetBranch!, head),
      head,
    });
    pr.sha = head;
  } catch (err) {
    // The PR can't be merged until `refreshPr()` succeeds, in this run or a later one.
    logger.warn({ err, pr: pr.number }, 'Failed to submit new version of PR');
  }
}

/** Has to be called after every push of a branch. */
export async function branchPushed(
  branchName: string,
  sha: LongCommitSha,
): Promise<void> {
  config.commits.setPushed(sha);
  const pr = findPrInList(await getTangledPrs(), { branchName, state: 'open' });
  if (pr) {
    await resubmit(pr, sha);
  }
}

/** Whether a commit was pushed in this run, and has no failed or pending check. */
export function canMergeWithoutPr(branchName: string): boolean {
  const sha = git.getBranchCommit(branchName);
  return (
    !!sha &&
    config.commits.isChecked(sha) &&
    !config.commits.getChecks(sha).includes('yellow')
  );
}

export async function refreshPr(number: number): Promise<void> {
  const pr = (await getTangledPrs()).find((p) => p.number === number);
  const sha = pr && git.getBranchCommit(pr.sourceBranch);
  if (!sha) {
    return;
  }

  // the caller does not check this
  if (GlobalConfig.get('dryRun')) {
    logger.info(`DRY-RUN: Would refresh PR #${number}`);
    return;
  }

  if (pr.sha !== sha) {
    await resubmit(pr, sha);
  }

  if (config.commits.isChecked(sha)) {
    try {
      await config.repo.updateTicket(number, {
        body: (body) => setCheckedCommit(body, sha),
      });
    } catch (err) {
      logger.warn({ err, pr: number }, 'Failed to mark PR as checked');
    }
  }
}

async function getTangledPrs(): Promise<TangledPr[]> {
  if (!config.prList) {
    const pulls = await config.repo.listPulls(config.ignorePrAuthor);
    config.prList = pulls.map(toRenovatePr);
    logger.debug(`Retrieved ${config.prList.length} pull requests`);
  }
  return config.prList;
}

export async function getPrList(): Promise<Pr[]> {
  return await getTangledPrs();
}

export async function findPr({
  branchName,
  prTitle,
  state = 'all',
}: FindPRConfig): Promise<Pr | null> {
  logger.debug(`findPr(${branchName}, ${prTitle!}, ${state})`);
  const pr = findPrInList(await getTangledPrs(), {
    branchName,
    prTitle,
    state,
  });
  return pr ?? null;
}

export async function getBranchPr(branchName: string): Promise<Pr | null> {
  return await findPr({ branchName, state: 'open' });
}

export async function getPr(
  number: number,
  refreshCache?: boolean,
): Promise<Pr | null> {
  const prList = await getTangledPrs();
  const index = prList.findIndex((pr) => pr.number === number);
  if (index >= 0 && !refreshCache) {
    return prList[index];
  }

  const pull = await config.repo.getPull(number);
  if (!pull) {
    return null;
  }
  const pr = toRenovatePr(pull);
  if (index >= 0) {
    prList[index] = pr;
  }
  return pr;
}

export async function createPr({
  sourceBranch,
  targetBranch,
  prTitle,
  prBody,
}: CreatePRConfig): Promise<Pr> {
  const head = git.getBranchCommit(sourceBranch);
  if (!head) {
    throw new Error(`Branch ${sourceBranch} does not exist`);
  }
  const pull = await config.repo.createPull({
    title: prTitle,
    body: setCheckedCommit(
      sanitize(prBody),
      config.commits.isChecked(head) ? head : undefined,
    ),
    sourceBranch,
    targetBranch,
    base: await getBase(targetBranch, head),
    head,
  });
  logger.debug(`Created PR #${pull.number}`);

  const pr = toRenovatePr(pull);
  (await getTangledPrs()).unshift(pr);
  return pr;
}

export async function updatePr({
  number,
  prTitle,
  prBody,
  state,
  targetBranch,
}: UpdatePrConfig): Promise<void> {
  await config.repo.updateTicket(number, {
    title: prTitle,
    ...(isNonEmptyString(prBody) && {
      body: (current) =>
        setCheckedCommit(sanitize(prBody), getCheckedCommit(current)),
    }),
    state,
    targetBranch,
  });
  logger.debug(`Updated PR #${number}`);

  const pr = (await getTangledPrs()).find((p) => p.number === number);
  if (pr) {
    pr.title = prTitle;
    pr.state = state ?? pr.state;
    pr.targetBranch = targetBranch ?? pr.targetBranch;
    if (isNonEmptyString(prBody)) {
      pr.bodyStruct = getPrBodyStruct(prBody);
    }
  }
}

export async function mergePr({
  id: number,
  strategy,
}: MergePRConfig): Promise<boolean> {
  const style = getMergeStyle(strategy);
  if (!style) {
    logger.warn({ strategy }, 'Tangled does not support this merge strategy');
    return false;
  }

  const pull = await config.repo.getPull(number);
  if (pull?.state !== 'open') {
    logger.debug(`PR #${number} is not open, not merging it`);
    return false;
  }

  const { head, sourceBranch, title } = pull;
  if (head !== git.getBranchCommit(sourceBranch)) {
    logger.debug(
      `The newest version of PR #${number} is not the branch commit, not merging it`,
    );
    return false;
  }

  if (config.commits.getChecks(head).some((status) => status !== 'green')) {
    logger.debug(`A check of PR #${number} is not green, not merging it`);
    return false;
  }

  // Without this mark, an earlier run may have failed to update the artifacts.
  if (getCheckedCommit(pull.body) !== head) {
    logger.info(
      { pr: number },
      'Not merging PR, because there is no record that Renovate finished its newest commit without errors',
    );
    return false;
  }

  if (!(await config.repo.merge(number, { style, message: title, head }))) {
    return false;
  }
  const pr = (await getTangledPrs()).find((p) => p.number === number);
  if (pr) {
    pr.state = 'merged';
  }
  return true;
}

export async function getBranchStatus(
  branchName: string,
  _internalChecksAsSuccess: boolean,
): Promise<BranchStatus> {
  const sha = git.getBranchCommit(branchName);
  if (!sha) {
    return 'yellow';
  }
  const pipelines = await config.repo.getPipelineStates(sha);
  logger.debug({ branchName, sha, pipelines }, 'Tangled pipelines');
  return combineStatus(pipelines, config.commits.getChecks(sha));
}

/** Tangled can't store a status, so this only lasts for the run. */
export function setBranchStatus({
  branchName,
  context,
  state,
}: BranchStatusConfig): Promise<void> {
  const sha = git.getBranchCommit(branchName);
  if (sha) {
    config.commits.setCheck(sha, context, state);
  }
  return Promise.resolve();
}

export function getBranchStatusCheck(
  branchName: string,
  context: string,
): Promise<BranchStatus | null> {
  const sha = git.getBranchCommit(branchName);
  return Promise.resolve(sha ? config.commits.getCheck(sha, context) : null);
}

async function getTangledIssues(): Promise<TangledTicket[]> {
  if (!config.issueList) {
    config.issueList = await config.repo.listIssues();
    logger.debug(`Retrieved ${config.issueList.length} issues`);
  }
  return config.issueList;
}

export async function getIssueList(): Promise<Issue[]> {
  return await getTangledIssues();
}

export async function getIssue(
  number: number,
  memCache = true,
): Promise<Issue | null> {
  if (memCache) {
    const issues = await getTangledIssues();
    const issue = issues.find((i) => i.number === number);
    if (issue) {
      return issue;
    }
  }
  return await config.repo.getIssue(number);
}

export async function findIssue(title: string): Promise<Issue | null> {
  logger.debug(`findIssue(${title})`);
  const issues = await getTangledIssues();
  const issue = issues.find((i) => i.state === 'open' && i.title === title);
  if (!issue) {
    return null;
  }
  return await config.repo.getIssue(issue.number);
}

async function closeIssue(issue: TangledTicket): Promise<void> {
  await config.repo.updateTicket(issue.number, { state: 'closed' });
  issue.state = 'closed';
}

export async function ensureIssue({
  title,
  reuseTitle,
  body: content,
  once,
  shouldReOpen = true,
}: EnsureIssueConfig): Promise<EnsureIssueResult | null> {
  logger.debug(`ensureIssue(${title})`);
  const body = sanitize(content);
  const issueList = await getTangledIssues();
  let issues = issueList.filter((i) => i.title === title);
  if (!issues.length) {
    issues = issueList.filter((i) => i.title === reuseTitle);
  }

  const [newest] = issues;
  if (newest) {
    const issue = issues.find((i) => i.state === 'open') ?? newest;
    if (issue.state !== 'open') {
      if (once) {
        logger.debug('Issue already closed - skipping update');
        return null;
      }
      if (shouldReOpen) {
        logger.debug('Reopening previously closed issue');
      }
    }

    for (const duplicate of issues) {
      if (duplicate.state === 'open' && duplicate !== issue) {
        logger.warn({ issueNo: duplicate.number }, 'Closing duplicate issue');
        await closeIssue(duplicate);
      }
    }

    if (issue.state === 'open' || shouldReOpen) {
      if (
        issue.title === title &&
        issue.body === body &&
        issue.state === 'open'
      ) {
        logger.debug(`Issue #${issue.number} is open and up to date`);
        return null;
      }
      const changes = { title, body, state: 'open' as const };
      await config.repo.updateTicket(issue.number, changes);
      Object.assign(issue, changes);
      logger.debug(`Updated issue #${issue.number}`);
      return 'updated';
    }
  }

  const issue = await config.repo.createIssue(title, body);
  issueList.unshift(issue);
  logger.debug(`Created issue #${issue.number}`);
  return 'created';
}

export async function ensureIssueClosing(title: string): Promise<void> {
  logger.debug(`ensureIssueClosing(${title})`);
  for (const issue of await getTangledIssues()) {
    if (issue.state === 'open' && issue.title === title) {
      await closeIssue(issue);
      logger.debug(`Closed issue #${issue.number}`);
    }
  }
}

export async function ensureComment({
  number,
  topic,
  content,
}: EnsureCommentConfig): Promise<boolean> {
  const text = sanitize(content);
  const heading = topic && `### ${topic}\n\n`;
  const body = `${heading ?? ''}${text}`;
  try {
    const comments = await config.repo.listComments(number);
    const comment = comments.find((c) =>
      heading ? c.body.startsWith(heading) : c.body === body,
    );
    if (!comment) {
      await config.repo.createComment(number, body);
      logger.debug(`Added comment to PR #${number}`);
    } else if (comment.body !== body) {
      await config.repo.updateComment(comment.uri, body);
      logger.debug(`Updated comment on PR #${number}`);
    }
    return true;
  } catch (err) {
    logger.warn({ err, pr: number, topic }, 'Error ensuring comment');
    return false;
  }
}

export async function ensureCommentRemoval(
  removal: EnsureCommentRemovalConfig,
): Promise<void> {
  const { number } = removal;
  try {
    const comments = await config.repo.listComments(number);
    const comment = comments.find(({ body }) =>
      removal.type === 'by-topic'
        ? body.startsWith(`### ${removal.topic}\n\n`)
        : body === sanitize(removal.content),
    );
    if (comment) {
      await config.repo.deleteComment(comment.uri);
      logger.debug(`Removed comment from PR #${number}`);
    }
  } catch (err) {
    logger.warn({ err, pr: number }, 'Error removing comment');
  }
}

export function addReviewers(
  _number: number,
  _reviewers: string[],
): Promise<void> {
  logger.debug('Tangled has no reviewers');
  return Promise.resolve();
}

export function addAssignees(
  _number: number,
  _assignees: string[],
): Promise<void> {
  logger.debug('Not implemented addAssignees');
  return Promise.resolve();
}

export function deleteLabel(_number: number, _label: string): Promise<void> {
  logger.debug('Not implemented deleteLabel');
  return Promise.resolve();
}

export function massageMarkdown(prBody: string): string {
  const repoUrl = joinUrlParts(getWebUrl(defaults.endpoint), config.repository);
  return smartTruncate(smartLinks(prBody, repoUrl), maxBodyLength());
}

/** Tangled allows 65536 characters, some of which are needed for the checked commit. */
export function maxBodyLength(): number {
  return 60000;
}

export async function getRawFile(
  fileName: string,
  repoName?: string,
  branchOrTag?: string,
): Promise<string | null> {
  let { repo } = config;
  if (repoName && repoName !== config.repository) {
    repo = await client.getRepo(repoName);
  }
  return await repo.getFile(fileName, branchOrTag);
}

export async function getJsonFile(
  fileName: string,
  repoName?: string,
  branchOrTag?: string,
): Promise<any> {
  const raw = await getRawFile(fileName, repoName, branchOrTag);
  return parseJson(raw, fileName);
}
