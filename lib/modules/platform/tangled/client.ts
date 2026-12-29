/**
 * The only file which uses the Tangled SDK. Everything it exports is in
 * Renovate's own terms, so that it can be replaced by an implementation on top
 * of Renovate's HTTP layer.
 */
import { isFunction } from '@sindresorhus/is';
import type {
  Did,
  IssueHandle,
  PullHandle,
  RepoHandle,
  Tangled,
  TangledPromise,
  UserAuth,
} from '@tangled-org/sdk';
import {
  AtUri,
  Cid,
  GitOid,
  Handle,
  Nsid,
  RefName,
  RepoId,
  Revision,
  TangledError,
  createTangled,
  didWebFor,
} from '@tangled-org/sdk';
import {
  PLATFORM_RATE_LIMIT_EXCEEDED,
  REPOSITORY_ACCESS_FORBIDDEN,
  REPOSITORY_NOT_FOUND,
} from '../../../constants/error-messages.ts';
import { logger } from '../../../logger/index.ts';
import { ExternalHostError } from '../../../types/errors/external-host-error.ts';
import { regEx } from '../../../util/regex.ts';
import {
  type LongCommitSha,
  toLongCommitSha,
} from '../../../util/schema-utils/git.ts';
import { parseUrl } from '../../../util/url.ts';
import {
  CollaboratorPage,
  PatchRecord,
  ServiceToken,
  TicketRecord,
  WriteResponse,
} from './schema.ts';
import type {
  CreatePullConfig,
  MergePullConfig,
  PipelineState,
  ResubmitConfig,
  TangledComment,
  TangledCredentials,
  TangledPull,
  TangledTicket,
  TicketChanges,
} from './types.ts';

const TICKET = Nsid.assert('org.tangled.track.ticket');
const PATCH = Nsid.assert('org.tangled.review.patch');
const PUT_RECORD = Nsid.assert('com.atproto.repo.putRecord');
const DELETE_RECORD = Nsid.assert('com.atproto.repo.deleteRecord');
const RECEIVE_PACK = Nsid.assert('org.tangled.git.receivePack');

/** The knot adds this field to every record, and refuses it in a write. */
const EDITOR_FIELD = 'x-tngl-editor';

/** Knots refuse tokens which are valid for more than 5 minutes. */
const PUSH_TOKEN_SECONDS = 240;
const WRITE_TOKEN_SECONDS = 60;

const PAGE_SIZE = 100;

interface SdkFailure {
  kind: string;
  status?: number;
}

/** Returns why an SDK call failed, or `undefined` for any other error. */
function getFailure(err: unknown): SdkFailure | undefined {
  return err instanceof TangledError ? (err.error as SdkFailure) : undefined;
}

/** Turns an SDK error into the error Renovate's workers expect. */
function toRenovateError(err: unknown): unknown {
  const failure = getFailure(err);
  if (failure?.kind === 'rate-limited') {
    return new Error(PLATFORM_RATE_LIMIT_EXCEEDED);
  }
  if (failure?.kind === 'network' || (failure?.status ?? 0) >= 500) {
    return new ExternalHostError(err as Error, 'tangled');
  }
  return err;
}

async function unwrap<T>(call: TangledPromise<T, unknown>): Promise<T> {
  try {
    return await call.ok();
  } catch (err) {
    throw toRenovateError(err);
  }
}

/** Like `unwrap()`, but returns `null` if there is no such thing. */
async function unwrapOrNull<T>(
  call: TangledPromise<T, unknown>,
): Promise<T | null> {
  try {
    return await call.ok();
  } catch (err) {
    const kind = getFailure(err)?.kind;
    if (kind === 'not-found' || kind === 'wrong-kind') {
      return null;
    }
    throw toRenovateError(err);
  }
}

async function collect<T>(pages: AsyncIterable<T>): Promise<T[]> {
  const items: T[] = [];
  try {
    for await (const item of pages) {
      items.push(item);
    }
  } catch (err) {
    throw toRenovateError(err);
  }
  return items;
}

/** The SDK's client for calls it has no method for. Their answers are not typed. */
interface RawClient {
  get(method: string, options: object): Promise<RawResponse>;
  post(method: string, options: object): Promise<RawResponse>;
}

interface RawResponse {
  ok: boolean;
  status: number;
  data: unknown;
}

function getRawData(
  method: string,
  { ok, status, data }: RawResponse,
): unknown {
  if (ok) {
    return data;
  }
  if (status === 429) {
    throw new Error(PLATFORM_RATE_LIMIT_EXCEEDED);
  }
  const err = new Error(
    `${method} failed with status ${status}: ${JSON.stringify(data)}`,
  );
  throw status >= 500 ? new ExternalHostError(err, 'tangled') : err;
}

function toTicket(
  handle: IssueHandle<UserAuth> | PullHandle<UserAuth>,
): TangledTicket {
  const { number, title, body, state, createdAt } = handle;
  return { number, title, body, state, createdAt };
}

export class TangledClient {
  readonly username: string;
  private readonly sdk: Tangled<UserAuth>;

  private constructor(username: string, sdk: Tangled<UserAuth>) {
    this.username = username;
    this.sdk = sdk;
  }

  static async signIn({
    endpoint,
    username,
    password,
  }: TangledCredentials): Promise<TangledClient> {
    const { client } = await unwrap(
      createTangled({ appview: endpoint }).signIn({
        identifier: Handle.assert(username),
        password,
      }),
    );
    return new TangledClient(username, client);
  }

  async getRepo(repository: string): Promise<TangledRepo> {
    const id = RepoId.parse(repository);
    if (!id.ok) {
      throw new Error(REPOSITORY_NOT_FOUND);
    }
    const repo = await unwrapOrNull(this.sdk.repo(id.data));
    if (!repo) {
      throw new Error(REPOSITORY_NOT_FOUND);
    }
    if (repo.visibility === 'private') {
      logger.debug('Private Tangled repositories are not supported');
      throw new Error(REPOSITORY_ACCESS_FORBIDDEN);
    }
    // Reads from the knot see a write at once, while the index lags behind.
    const knotRepo = await unwrap(this.sdk.repo(repo.did, { via: 'knot' }));
    return new TangledRepo(this.username, this.sdk, repo, knotRepo);
  }

  /** Lists the repositories which the account owns or collaborates on. */
  async getRepos(): Promise<string[]> {
    const { did } = this.sdk.auth;
    const actor = await unwrap(this.sdk.actor(did));
    const owned = await collect(actor.repos({ limit: PAGE_SIZE }));
    const repos = owned
      .filter(({ visibility }) => visibility === 'public')
      .map(({ name }) => `${this.username}/${name}`);

    for (const repoDid of await this.getCollaborations(did)) {
      const repo = await unwrapOrNull(this.sdk.repo(repoDid));
      if (repo?.visibility === 'public') {
        const owner = await unwrap(this.sdk.actor(repo.owner));
        repos.push(`${owner.handle ?? repo.owner}/${repo.name}`);
      }
    }
    return repos;
  }

  private async getCollaborations(subject: Did): Promise<Did[]> {
    const method = 'org.tangled.repo.listCollaboratorsBy';
    const bobbin = this.sdk.raw.bobbin as unknown as RawClient;
    const repos = new Set<Did>();
    let cursor: string | undefined;
    do {
      const res = await bobbin.get(method, {
        params: { subject, limit: PAGE_SIZE, cursor },
      });
      const page = CollaboratorPage.parse(getRawData(method, res));
      for (const { uri } of page.items) {
        repos.add(AtUri.parts(AtUri.assert(uri)).repo);
      }
      cursor = page.cursor;
    } while (cursor);
    return [...repos];
  }
}

export class TangledRepo {
  readonly did: string;
  /** can be read without signing in */
  readonly cloneUrl: string;
  private readonly username: string;
  private readonly sdk: Tangled<UserAuth>;
  private readonly repo: RepoHandle<UserAuth>;
  private readonly knotRepo: RepoHandle<UserAuth>;

  constructor(
    username: string,
    sdk: Tangled<UserAuth>,
    repo: RepoHandle<UserAuth>,
    knotRepo: RepoHandle<UserAuth>,
  ) {
    this.username = username;
    this.sdk = sdk;
    this.repo = repo;
    this.knotRepo = knotRepo;
    this.did = repo.did;
    this.cloneUrl = repo.git.cloneUrl;
  }

  get sshUrl(): string {
    const { knot } = this.repo.ref;
    // Tangled's own knot takes SSH connections on tangled.org
    const host =
      knot === 'knot1.tangled.sh'
        ? 'tangled.org'
        : knot.replace(regEx(/:\d+$/), '');
    return `git@${host}:${this.did}`;
  }

  async getDefaultBranch(): Promise<string | null> {
    const res = await unwrap(this.knotRepo.git.branches({ limit: 1 }));
    return res.default;
  }

  /**
   * Returns a URL which can push for the next few minutes, and its token.
   * The knot only accepts the handle as username, a DID contains colons.
   */
  async getPushUrl(): Promise<{ url: string; token: string }> {
    const token = await this.getServiceToken(
      didWebFor(this.repo.ref.knot),
      RECEIVE_PACK,
      PUSH_TOKEN_SECONDS,
    );
    const url = parseUrl(this.cloneUrl)!;
    url.username = this.username;
    url.password = token;
    return { url: url.href, token };
  }

  /** Reads a file from a branch or tag, by default from the default branch. */
  async getFile(path: string, branchOrTag?: string): Promise<string | null> {
    if (!branchOrTag) {
      return await unwrapOrNull(this.knotRepo.git.file(path).text());
    }
    const name = RefName.assert(branchOrTag);
    for (const at of [Revision.branch(name), Revision.tag(name)]) {
      const content = await unwrapOrNull(
        this.knotRepo.git.file(path, { at }).text(),
      );
      if (content !== null) {
        return content;
      }
    }
    return null;
  }

  /**
   * Lists the pull requests from branches of this repository, newest first.
   *
   * Tangled's list has neither the source branch nor the head commit. Both are
   * in the patches, so this reads all of them and joins the newest patch of
   * every pull request.
   */
  async listPulls(includeOtherAuthors: boolean): Promise<TangledPull[]> {
    const pulls = await collect(
      this.repo.pulls.list({
        limit: PAGE_SIZE,
        ...(!includeOtherAuthors && { author: this.sdk.auth.did }),
      }),
    );
    if (!pulls.length) {
      return [];
    }

    const patches = new Map<number, PatchRecord>();
    const records = await collect(
      this.sdk.records(this.repo.did, PATCH, { limit: PAGE_SIZE }),
    );
    for (const { uri, value } of records) {
      const patch = PatchRecord.safeParse(value);
      if (!patch.success) {
        logger.debug({ uri, err: patch.error }, 'Ignoring unreadable patch');
        continue;
      }
      const { pullNumber, createdAt } = patch.data;
      if (createdAt > (patches.get(pullNumber)?.createdAt ?? 0)) {
        patches.set(pullNumber, patch.data);
      }
    }

    return pulls.flatMap((pull) => {
      const patch = patches.get(pull.number);
      return patch?.sourceRepo === this.did
        ? {
            ...toTicket(pull),
            targetBranch: pull.targetBranch,
            sourceBranch: patch.sourceBranch,
            head: patch.head,
          }
        : [];
    });
  }

  /** Reads the current state of a pull request from a branch of this repository. */
  async getPull(number: number): Promise<TangledPull | null> {
    const pull = await unwrapOrNull(this.knotRepo.pulls.get(number));
    if (!pull) {
      return null;
    }
    const patch = (await unwrap(pull.patches())).at(-1);
    if (patch?.source?.repo !== this.did) {
      return null;
    }
    return {
      ...toTicket(pull),
      targetBranch: pull.targetBranch,
      sourceBranch: patch.source.branch,
      head: toLongCommitSha(patch.head),
    };
  }

  async createPull({
    title,
    body,
    sourceBranch,
    targetBranch,
    base,
    head,
  }: CreatePullConfig): Promise<TangledPull> {
    const pull = await unwrap(
      this.repo.pulls.create({
        title,
        body,
        target: RefName.assert(targetBranch),
        base: GitOid.assert(base),
        head: GitOid.assert(head),
        source: { kind: 'branch', branch: RefName.assert(sourceBranch) },
      }),
    );
    return { ...toTicket(pull), targetBranch, sourceBranch, head };
  }

  /** Submits the commits of a branch as the next version of its pull request. */
  async resubmit(
    number: number,
    { sourceBranch, base, head }: ResubmitConfig,
  ): Promise<void> {
    const pull = await unwrap(this.knotRepo.pulls.get(number));
    await this.written(
      pull.resubmit({
        base: GitOid.assert(base),
        head: GitOid.assert(head),
        source: { kind: 'branch', branch: RefName.assert(sourceBranch) },
      }),
    );
  }

  /**
   * Merges a pull request, unless its newest version does not end at `head`.
   * Returns whether the commits are on the target branch.
   */
  async merge(
    number: number,
    { style, message, head }: MergePullConfig,
  ): Promise<boolean> {
    const pull = await unwrap(this.knotRepo.pulls.get(number));
    const commit = GitOid.assert(head);
    const res = await pull.merge(
      style === 'rebase'
        ? { style, head: commit }
        : { style, message, head: commit },
    );
    if (res.ok || res.error.kind === 'unattested') {
      return true;
    }
    if (res.error.kind === 'merged-unmarked') {
      logger.warn(
        { pr: number, err: res.error },
        'PR was merged, but Tangled still shows it as open',
      );
      return true;
    }
    logger.debug({ pr: number, err: res.error }, 'Tangled refused the merge');
    return false;
  }

  async listIssues(): Promise<TangledTicket[]> {
    const issues = await collect(
      this.repo.issues.list({ limit: PAGE_SIZE, author: this.sdk.auth.did }),
    );
    return issues.map(toTicket);
  }

  async getIssue(number: number): Promise<TangledTicket | null> {
    const issue = await unwrapOrNull(this.knotRepo.issues.get(number));
    return issue && toTicket(issue);
  }

  async createIssue(title: string, body: string): Promise<TangledTicket> {
    return toTicket(await unwrap(this.repo.issues.create({ title, body })));
  }

  /** Changes an issue or pull request in one write. */
  async updateTicket(number: number, changes: TicketChanges): Promise<void> {
    await this.editRecord(
      AtUri.assert(`at://${this.did}/${TICKET}/${number}`),
      (value) => {
        const { body: oldBody, ...ticket } = TicketRecord.parse(value);
        const body = isFunction(changes.body)
          ? changes.body(oldBody?.text ?? '')
          : (changes.body ?? oldBody?.text);
        return {
          ...ticket,
          ...(changes.title && {
            title: { ...ticket.title, text: changes.title },
          }),
          // the knot refuses an empty body
          ...(body?.trim() && {
            body: { $type: 'org.tangled.markup.markdown', text: body },
          }),
          ...(changes.state && {
            state: changes.state === 'merged' ? 'completed' : changes.state,
          }),
          ...(changes.targetBranch && { targetBranch: changes.targetBranch }),
        };
      },
    );
  }

  /** Lists the comments of the account on an issue or pull request. */
  async listComments(number: number): Promise<TangledComment[]> {
    const pull = await unwrap(this.knotRepo.pulls.get(number));
    const comments = await collect(pull.comments.list({ limit: PAGE_SIZE }));
    return comments
      .filter(({ author }) => author === this.sdk.auth.did)
      .map(({ uri, body }) => ({ uri, body }));
  }

  async createComment(number: number, body: string): Promise<void> {
    const pull = await unwrap(this.knotRepo.pulls.get(number));
    await this.written(pull.comments.create({ body }));
  }

  async updateComment(uri: string, body: string): Promise<void> {
    await this.editRecord(AtUri.assert(uri), (value) => ({
      ...value,
      body: { $type: 'org.tangled.markup.markdown', text: body },
    }));
  }

  async deleteComment(uri: string): Promise<void> {
    const { collection, rkey } = AtUri.parts(AtUri.assert(uri));
    await this.writeRecord(DELETE_RECORD, { collection, rkey });
  }

  /** Returns the state of every pipeline which ran for a commit. */
  async getPipelineStates(sha: LongCommitSha): Promise<PipelineState[]> {
    const pipelines = await collect(
      this.repo.ci.pipelines({
        commits: [GitOid.assert(sha)],
        limit: PAGE_SIZE,
      }),
    );
    return pipelines.map(({ state }) => state);
  }

  /** A write whose attestation failed is still saved. */
  private async written(call: TangledPromise<unknown, unknown>): Promise<void> {
    try {
      await call.ok();
    } catch (err) {
      if (getFailure(err)?.kind !== 'unattested') {
        throw toRenovateError(err);
      }
      logger.debug({ err }, 'Tangled saved a write without its attestation');
    }
  }

  private async getServiceToken(
    aud: Did,
    lxm: Nsid,
    seconds: number,
  ): Promise<string> {
    const method = 'com.atproto.server.getServiceAuth';
    const pds = this.sdk.raw.pds as unknown as RawClient;
    const res = await pds.get(method, {
      params: { aud, lxm, exp: Math.floor(Date.now() / 1000) + seconds },
    });
    return ServiceToken.parse(getRawData(method, res)).token;
  }

  /** The SDK can't change comments or the target branch of a pull request. */
  private async editRecord(
    uri: AtUri,
    change: (value: Record<string, unknown>) => Record<string, unknown>,
  ): Promise<void> {
    const { collection, rkey } = AtUri.parts(uri);
    const { cid, value } = await unwrap(this.sdk.record(uri));
    const { [EDITOR_FIELD]: _editor, ...current } = value;
    const res = await this.writeRecord(PUT_RECORD, {
      collection,
      rkey,
      swapRecord: cid,
      record: change(current),
    });
    const written = WriteResponse.parse(res);
    await this.written(
      this.sdk.attest({
        uri: AtUri.assert(written.uri),
        cid: Cid.assert(written.cid),
        visibility: 'public',
      }),
    );
  }

  private async writeRecord(
    method: Nsid,
    input: Record<string, unknown>,
  ): Promise<unknown> {
    const token = await this.getServiceToken(
      this.repo.did,
      method,
      WRITE_TOKEN_SECONDS,
    );
    const knot = this.sdk.raw.knot(this.repo.ref.knot) as unknown as RawClient;
    const res = await knot.post(method, {
      input: { repo: this.repo.did, ...input },
      headers: { authorization: `Bearer ${token}` },
    });
    return getRawData(method, res);
  }
}
