import type { LongCommitSha } from '../../../util/schema-utils/git.ts';
import type { Pr } from '../types.ts';

export interface TangledCredentials {
  /** URL of the Tangled API */
  endpoint: string;
  /** the handle of the account */
  username: string;
  /** an app password of the account */
  password: string;
}

export type TangledState = 'open' | 'closed' | 'merged';

export interface TangledTicket {
  number: number;
  title: string;
  body: string;
  state: string;
  createdAt: string;
}

export interface TangledPull extends TangledTicket {
  targetBranch: string;
  /** the branch of the newest version */
  sourceBranch: string;
  /** the last commit of the newest version */
  head: LongCommitSha;
}

/** `Pr.sha` is the last commit of the newest version, which a push alone does not change */
export type TangledPr = Pr & { sha: LongCommitSha };

export interface TicketChanges {
  title?: string;
  /** a function gets the current body */
  body?: string | ((current: string) => string);
  state?: TangledState;
  targetBranch?: string;
}

export interface CreatePullConfig {
  title: string;
  body: string;
  sourceBranch: string;
  targetBranch: string;
  base: LongCommitSha;
  head: LongCommitSha;
}

export interface ResubmitConfig {
  sourceBranch: string;
  base: LongCommitSha;
  head: LongCommitSha;
}

export type TangledMergeStyle = 'merge' | 'rebase' | 'squash';

export interface MergePullConfig {
  style: TangledMergeStyle;
  message: string;
  head: LongCommitSha;
}

export interface TangledComment {
  uri: string;
  body: string;
}

export type PipelineState =
  'pending' | 'blocked' | 'running' | 'success' | 'failed' | 'cancelled';
