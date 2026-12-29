import type * as Sdk from '@tangled-org/sdk';
import type { MockCall, MockTransport, Routes } from '@tangled-org/sdk/testing';
import { didDocument, mockTransport, reply } from '@tangled-org/sdk/testing';
import { fakeSha, logger } from '~test/util.ts';
import {
  PLATFORM_RATE_LIMIT_EXCEEDED,
  REPOSITORY_ACCESS_FORBIDDEN,
  REPOSITORY_NOT_FOUND,
} from '../../../constants/error-messages.ts';
import { ExternalHostError } from '../../../types/errors/external-host-error.ts';
import { parseUrl } from '../../../util/url.ts';
import { TangledClient } from './client.ts';

const sdk = vi.hoisted(() => ({ fetch: vi.fn<typeof fetch>() }));

vi.mock('@tangled-org/sdk', async (importOriginal) => {
  const original = await importOriginal<typeof Sdk>();
  return {
    ...original,
    createTangled: (options: Sdk.TangledOptions) =>
      original.createTangled({
        ...options,
        fetch: sdk.fetch,
        doh: 'https://dns.test/dns-query',
        // retry at once
        sleep: () => Promise.resolve(),
      }),
  };
});

const BOBBIN = 'api.tangled.test';
const KNOT = 'knot.test';
const PDS = 'pds.test';
const SPINDLE = 'spindle.test';

const REPO = 'did:plc:repo4444444444444444444444';
const FORK = 'did:plc:fork5555555555555555555555';
const BOT = 'did:plc:botbotbotbotbotbotbotbot';
const OTHER = 'did:plc:stranger11111111111111111';

const CID = 'bafyreigqhqsxbb57dpk7unbgy345dks6ze3kzzwe2ssuhwewnn57c3pgoa';
const CID2 = 'bafyreidrx3zuxkabls7qaumblfl6kpj3f4b4mvezpcbstx5dha6kvltzsi';
const JWT = `e30.${btoa(JSON.stringify({ exp: 4_102_444_800 })).replace(/=+$/, '')}.sig`;

const TICKET = 'org.tangled.track.ticket';
const PATCH = 'org.tangled.review.patch';
const COMMENT = 'org.tangled.feed.comment';
const COMMENT_URI = `at://${REPO}/${COMMENT}/3n3byhplehirw`;

const GET_RECORD = 'com.atproto.repo.getRecord';
const LIST_RECORDS = 'com.atproto.repo.listRecords';
const CREATE_RECORD = 'com.atproto.repo.createRecord';
const PUT_RECORD = 'com.atproto.repo.putRecord';
const DELETE_RECORD = 'com.atproto.repo.deleteRecord';
const SERVICE_AUTH = 'com.atproto.server.getServiceAuth';
const SUBMIT_PATCH = 'org.tangled.review.submitPatch';
const LIST_PATCHES = 'org.tangled.temp.review.listPatches';
const LIST_COMMENTS = 'org.tangled.feed.listComments';
const MERGE = 'org.tangled.temp.git.mergeCommit';
const SEARCH = 'org.tangled.search.query';
const LIST_COLLABORATORS_BY = 'org.tangled.repo.listCollaboratorsBy';

const base = fakeSha('base');
const head = fakeSha('head');
const oldHead = fakeSha('old-head');

function markdown(text: string): object {
  return {
    $type: 'org.tangled.markup.markdown',
    text,
  };
}

function ticket(fields: object = {}): Record<string, unknown> {
  return {
    $type: TICKET,
    title: { $type: 'org.tangled.markup.markdown#inline', text: 'some title' },
    body: markdown('some body'),
    state: 'open',
    targetBranch: 'main',
    createdAt: '2026-01-01T00:00:00Z',
    'x-tngl-editor': BOT,
    ...fields,
  };
}

function manifest(fields: object = {}): object {
  return {
    $type: 'org.tangled.repo.manifest',
    declaration: { owner: BOT, name: 'some-repo' },
    spindle: `did:web:${SPINDLE}`,
    createdAt: '2025-02-23T18:43:18Z',
    ...fields,
  };
}

function manifestRecord(value = manifest()): object {
  return {
    uri: `at://${REPO}/org.tangled.repo.manifest/self`,
    cid: CID,
    value,
    knot: KNOT,
  };
}

function patch(
  number: number,
  oid: string,
  createdAt: string,
  source: object = { repo: REPO, branch: `renovate/dep-${number}` },
): object {
  return {
    uri: `at://${REPO}/${PATCH}/3n3byhplehir${number}`,
    cid: CID,
    value: {
      ticket: `${number}`,
      base: { oid: base },
      head: { oid },
      source,
      createdAt,
    },
  };
}

function searchHit(number: number, state = 'open', fields = {}): object {
  return {
    uri: `at://${REPO}/${TICKET}/${number}`,
    cid: CID,
    nsid: TICKET,
    score: 1,
    state,
    author: BOT,
    commentCount: 0,
    value: ticket({ state, ...fields }),
  };
}

function comment(id: string, author: string, text: string): object {
  return {
    uri: `at://${REPO}/${COMMENT}/3n3byhplehir${id}`,
    cid: CID,
    editor: author,
    subject: { uri: `at://${REPO}/${TICKET}/7`, cid: CID },
    body: markdown(text),
    createdAt: '2026-01-01T00:00:00Z',
  };
}

function collaborator(repo: string): object {
  return { uri: `at://${repo}/org.tangled.graph.collaborator/3n3byhplehirw` };
}

function pipeline(id: string, status: string): object {
  return {
    id,
    repo: REPO,
    commit: head,
    createdAt: '2026-02-01T00:00:00Z',
    trigger: {
      $type: 'org.tangled.ci.trigger.manual',
      repo: REPO,
      commit: head,
      ref: 'refs/heads/main',
    },
    workflows: [
      {
        id: 'ci.yml',
        status,
        definition: {
          id: 'ci.yml',
          triggers: [],
          source: {
            $type: 'org.tangled.ci.defs#externalSource',
            link: 'https://example.test/ci.yml',
          },
        },
      },
    ],
  };
}

function raw(body: unknown): () => unknown {
  return () => reply.raw(200, body);
}

/** Answers reads of the repository and its tickets, except for ticket 404. */
function getRecords(ticketFields?: object): Routes {
  return {
    [GET_RECORD]: ({ params }) => {
      const { collection, rkey } = params as Record<string, string>;
      if (collection === 'org.tangled.repo.manifest') {
        return reply.raw(200, manifestRecord());
      }
      if (rkey === '404') {
        return reply.error(404, 'RecordNotFound');
      }
      return reply.raw(200, {
        uri: `at://${REPO}/${collection}/${rkey}`,
        cid: CID,
        value: ticket(ticketFields),
      });
    },
  };
}

/** Answers a write like the server of `did` does. */
function getWritten(did: string, input: unknown): object {
  const { collection, rkey = collection === TICKET ? '7' : '3n3byhplehirw' } =
    input as { collection: string; rkey?: string };
  return { uri: `at://${did}/${collection}/${rkey}`, cid: CID2 };
}

interface Hosts {
  bobbin?: Routes;
  knot?: Routes;
  pds?: Routes;
  spindle?: Routes;
}

function mockHosts(hosts: Hosts = {}): MockTransport {
  const bobbin: Routes = {
    'blue.microcosm.identity.resolveMiniDoc': raw({
      did: BOT,
      handle: 'bot.test',
      pds: `https://${PDS}`,
    }),
    'org.tangled.temp.repo.getRepoByName': raw(manifestRecord()),
    'org.tangled.repo.getRepoByRepoDid': raw(manifestRecord()),
    'org.tangled.temp.git.getRef': raw({
      name: 'refs/heads/main',
      oid: base,
      message: 'm',
      author: {
        name: 'bot',
        email: 'bot@example.com',
        when: '2026-11-24T18:17:27Z',
      },
      totalCommits: 1,
    }),
    [LIST_PATCHES]: raw({
      items: [
        patch(7, oldHead, '2026-01-01T00:00:00Z'),
        patch(7, head, '2026-01-02T00:00:00Z'),
      ],
    }),
    ...hosts.bobbin,
  };
  const transport = mockTransport(
    {
      [BOBBIN]: bobbin,
      [KNOT]: {
        ...getRecords(),
        [CREATE_RECORD]: ({ input }) => getWritten(REPO, input),
        [PUT_RECORD]: ({ input }) => getWritten(REPO, input),
        [DELETE_RECORD]: raw({}),
        [SUBMIT_PATCH]: raw({
          uri: `at://${REPO}/${PATCH}/3n3byhplehirx`,
          cid: CID2,
        }),
        ...hosts.knot,
      },
      [PDS]: {
        // a signed-in client reads from bobbin through its PDS
        ...bobbin,
        'com.atproto.server.createSession': raw({
          did: BOT,
          handle: 'bot.test',
          accessJwt: JWT,
          refreshJwt: JWT,
          active: true,
        }),
        [SERVICE_AUTH]: ({ params }) => ({
          token: ['jwt', params.aud, params.lxm].join(':'),
        }),
        [PUT_RECORD]: ({ input }) => getWritten(BOT, input),
        ...hosts.pds,
      },
      [SPINDLE]: { ...hosts.spindle },
      // the account's handle is resolved with DNS
      'dns.test': {
        '/dns-query': ({ params }) => ({
          Status: 0,
          TC: false,
          RD: true,
          RA: true,
          AD: false,
          CD: false,
          Question: [{ name: params.name, type: 16 }],
          Answer: [
            { name: params.name, type: 16, TTL: 300, data: `"did=${BOT}"` },
          ],
        }),
      },
      'bot.test': {
        '/.well-known/atproto-did': () => reply.error(404, 'NotFound'),
      },
    },
    {
      didDocuments: {
        [REPO]: didDocument(REPO, {
          tangled_knot: { type: 'TangledKnot', endpoint: `https://${KNOT}` },
        }),
        [BOT]: didDocument(
          BOT,
          {
            atproto_pds: {
              type: 'AtprotoPersonalDataServer',
              endpoint: `https://${PDS}`,
            },
          },
          'bot.test',
        ),
      },
    },
  );
  sdk.fetch.mockImplementation(transport.fetch);
  return transport;
}

function signIn(): Promise<TangledClient> {
  return TangledClient.signIn({
    endpoint: `https://${BOBBIN}`,
    username: 'bot.test',
    password: 'app password',
  });
}

async function setup(hosts?: Hosts) {
  const transport = mockHosts(hosts);
  const client = await signIn();
  const repo = await client.getRepo('bot.test/some-repo');
  function knotCalls(nsid: string): MockCall[] {
    return transport.callsTo(nsid).filter(({ host }) => host === KNOT);
  }
  return { transport, client, repo, knotCalls };
}

const refuseAttestation: Routes = {
  [PUT_RECORD]: () => reply.error(400, 'InvalidRequest'),
};

describe('modules/platform/tangled/client', () => {
  describe('signIn()', () => {
    it('signs in with an app password', async () => {
      const transport = mockHosts();
      await expect(signIn()).resolves.toMatchObject({ username: 'bot.test' });
      expect(
        transport.callsTo('com.atproto.server.createSession')[0],
      ).toMatchObject({ host: PDS, input: { password: 'app password' } });
    });

    it('throws if the password is wrong', async () => {
      mockHosts({
        pds: {
          'com.atproto.server.createSession': () =>
            reply.error(401, 'AuthenticationRequired'),
        },
      });
      await expect(signIn()).rejects.toThrow('AuthenticationRequired');
    });

    it('throws if the username is not a handle', async () => {
      await expect(
        TangledClient.signIn({
          endpoint: `https://${BOBBIN}`,
          username: 'bot',
          password: 'app password',
        }),
      ).rejects.toThrow('handle');
    });
  });

  describe('getRepo()', () => {
    it('returns the URLs of a repository', async () => {
      const { repo } = await setup();
      expect(repo.did).toBe(REPO);
      expect(repo.cloneUrl).toBe(`https://${KNOT}/${REPO}`);
      expect(repo.sshUrl).toBe(`git@${KNOT}:${REPO}`);
    });

    it('uses the public SSH host of the default knot', async () => {
      const { repo } = await setup({
        bobbin: {
          'org.tangled.temp.repo.getRepoByName': () =>
            reply.raw(200, { ...manifestRecord(), knot: 'knot1.tangled.sh' }),
        },
      });
      expect(repo.sshUrl).toBe(`git@tangled.org:${REPO}`);
    });

    it('throws if the name is invalid', async () => {
      mockHosts();
      const client = await signIn();
      await expect(client.getRepo('nonsense')).rejects.toThrow(
        REPOSITORY_NOT_FOUND,
      );
    });

    it('throws if the repository does not exist', async () => {
      mockHosts({
        bobbin: {
          'org.tangled.temp.repo.getRepoByName': () =>
            reply.error(404, 'RepoNotFound'),
        },
      });
      const client = await signIn();
      await expect(client.getRepo('bot.test/missing')).rejects.toThrow(
        REPOSITORY_NOT_FOUND,
      );
    });

    it('throws if the repository is private', async () => {
      mockHosts({
        bobbin: {
          'org.tangled.temp.repo.getRepoByName': raw(
            manifestRecord(manifest({ visibility: 'private' })),
          ),
        },
      });
      const client = await signIn();
      await expect(client.getRepo('bot.test/some-repo')).rejects.toThrow(
        REPOSITORY_ACCESS_FORBIDDEN,
      );
    });

    it('throws if the rate limit is exceeded', async () => {
      mockHosts({
        bobbin: {
          'org.tangled.temp.repo.getRepoByName': () =>
            reply.error(429, 'RateLimitExceeded'),
        },
      });
      const client = await signIn();
      await expect(client.getRepo('bot.test/some-repo')).rejects.toThrow(
        PLATFORM_RATE_LIMIT_EXCEEDED,
      );
    });

    it('throws an external host error if Tangled fails', async () => {
      mockHosts({
        bobbin: {
          'org.tangled.temp.repo.getRepoByName': () =>
            reply.error(500, 'InternalServerError'),
        },
      });
      const client = await signIn();
      await expect(client.getRepo('bot.test/some-repo')).rejects.toThrow(
        ExternalHostError,
      );
    });
  });

  describe('getDefaultBranch()', () => {
    it.each([['main'], [null]])('returns %s', async (defaultBranch) => {
      const { repo } = await setup({
        knot: {
          'org.tangled.git.listBranches': () =>
            reply.raw(200, {
              total: 0,
              branches: [],
              ...(defaultBranch && { defaultBranch }),
            }),
        },
      });
      await expect(repo.getDefaultBranch()).resolves.toBe(defaultBranch);
    });
  });

  describe('getPushUrl()', () => {
    it('puts the handle and a new token in the URL', async () => {
      vi.useFakeTimers({ now: 1_800_000_000_000, toFake: ['Date'] });
      const { repo, transport } = await setup();
      const { url, token } = await repo.getPushUrl();
      vi.useRealTimers();

      expect(token).toBe(`jwt:did:web:${KNOT}:org.tangled.git.receivePack`);
      const parsed = parseUrl(url)!;
      expect(parsed.username).toBe('bot.test');
      expect(decodeURIComponent(parsed.password)).toBe(token);
      expect(`${parsed.host}${parsed.pathname}`).toBe(`${KNOT}/${REPO}`);
      expect(transport.callsTo(SERVICE_AUTH).at(-1)?.params).toEqual({
        aud: `did:web:${KNOT}`,
        lxm: 'org.tangled.git.receivePack',
        exp: '1800000240',
      });
    });

    it.each([
      [429, PLATFORM_RATE_LIMIT_EXCEEDED],
      [500, 'external-host-error'],
      [400, 'com.atproto.server.getServiceAuth failed with status 400'],
    ])('throws on status %i', async (status, message) => {
      const { repo } = await setup({
        pds: { [SERVICE_AUTH]: () => reply.error(status, 'SomeError') },
      });
      await expect(repo.getPushUrl()).rejects.toThrow(message);
    });
  });

  describe('getRepos()', () => {
    const listRepos: Routes = {
      'org.tangled.repo.listRepos': () =>
        reply.raw(200, { items: [manifestRecord()] }),
    };

    it('returns owned and shared repositories', async () => {
      const { client, transport } = await setup({
        bobbin: {
          ...listRepos,
          [LIST_COLLABORATORS_BY]: ({ params }) =>
            params.cursor
              ? { items: [collaborator(OTHER)] }
              : {
                  items: [collaborator(FORK), collaborator(FORK)],
                  cursor: 'next',
                },
          'org.tangled.repo.getRepoByRepoDid': ({ params }) =>
            Object.values(params).includes(FORK)
              ? reply.raw(200, {
                  ...manifestRecord(
                    manifest({ declaration: { owner: BOT, name: 'shared' } }),
                  ),
                  uri: `at://${FORK}/org.tangled.repo.manifest/self`,
                })
              : reply.error(404, 'RepoNotFound'),
        },
      });

      await expect(client.getRepos()).resolves.toEqual([
        'bot.test/some-repo',
        'bot.test/shared',
      ]);
      expect(
        transport.callsTo(LIST_COLLABORATORS_BY).map(({ params }) => params),
      ).toEqual([
        { subject: BOT, limit: '100' },
        { subject: BOT, limit: '100', cursor: 'next' },
      ]);
    });

    it('uses the DID of an owner without a valid handle', async () => {
      const { client } = await setup({
        bobbin: {
          'org.tangled.repo.listRepos': () => ({ items: [] }),
          [LIST_COLLABORATORS_BY]: () => ({
            items: [collaborator(REPO)],
          }),
          'blue.microcosm.identity.resolveMiniDoc': ({ params }) => ({
            did: BOT,
            handle: Object.values(params).includes(BOT)
              ? 'handle.invalid'
              : 'bot.test',
            pds: `https://${PDS}`,
          }),
        },
      });
      await expect(client.getRepos()).resolves.toEqual([`${BOT}/some-repo`]);
    });

    it('throws if a list fails', async () => {
      const { client } = await setup({
        bobbin: {
          ...listRepos,
          'org.tangled.repo.listRepos': () =>
            reply.error(400, 'InvalidRequest'),
        },
      });
      await expect(client.getRepos()).rejects.toThrow('InvalidRequest');
    });
  });

  describe('getFile()', () => {
    const blobs: Routes = {
      'org.tangled.git.getBlob': ({ params }) => {
        if (params.path === 'broken.json') {
          return reply.error(400, 'InvalidRequest');
        }
        const refs = [undefined, 'HEAD', 'refs/tags/v1'];
        return params.path === 'renovate.json' &&
          refs.includes(params.ref as string | undefined)
          ? reply.bytes(new TextEncoder().encode('{}'), 'text/plain')
          : reply.error(404, 'PathNotFound');
      },
    };

    it('reads a file from the default branch', async () => {
      const { repo } = await setup({ knot: blobs });
      await expect(repo.getFile('renovate.json')).resolves.toBe('{}');
    });

    it('reads a file from a branch or else a tag', async () => {
      const { repo, transport } = await setup({ knot: blobs });
      await expect(repo.getFile('renovate.json', 'v1')).resolves.toBe('{}');
      expect(
        transport
          .callsTo('org.tangled.git.getBlob')
          .map(({ params }) => params.ref),
      ).toEqual(['refs/heads/v1', 'refs/tags/v1']);
    });

    it('returns null if there is no such file', async () => {
      const { repo } = await setup({ knot: blobs });
      await expect(repo.getFile('missing.json')).resolves.toBeNull();
      await expect(repo.getFile('missing.json', 'v1')).resolves.toBeNull();
    });

    it('throws on another error', async () => {
      const { repo } = await setup({ knot: blobs });
      await expect(repo.getFile('broken.json')).rejects.toThrow(
        'InvalidRequest',
      );
    });
  });

  describe('listPulls()', () => {
    function search(...hits: object[]): Routes {
      return { [SEARCH]: raw({ hits, total: hits.length }) };
    }

    function patches(...records: object[]): Routes {
      return { [LIST_RECORDS]: raw({ records }) };
    }

    it('joins the newest version of every pull request', async () => {
      const { repo, transport } = await setup({
        bobbin: search(
          searchHit(4, 'completed'),
          searchHit(3, 'closed'),
          searchHit(2),
          searchHit(1),
        ),
        knot: patches(
          patch(4, head, '2026-01-01T00:00:00Z'),
          // from a fork
          patch(3, head, '2026-01-01T00:00:00Z', {
            repo: FORK,
            branch: 'main',
          }),
          patch(2, head, '2026-01-02T00:00:00Z'),
          patch(2, oldHead, '2026-01-01T00:00:00Z'),
          // has no source
          { ...patch(1, head, ''), value: { ticket: '1' } },
        ),
      });

      const pull = {
        title: 'some title',
        body: 'some body',
        createdAt: '2026-01-01T00:00:00Z',
        targetBranch: 'main',
        head,
      };
      await expect(repo.listPulls(false)).resolves.toEqual([
        {
          ...pull,
          number: 4,
          state: 'merged',
          sourceBranch: 'renovate/dep-4',
        },
        { ...pull, number: 2, state: 'open', sourceBranch: 'renovate/dep-2' },
      ]);
      expect(transport.callsTo(SEARCH)[0].params).toMatchObject({
        author: BOT,
        repo: REPO,
        kind: 'pull',
      });
    });

    it('does not read patches if there are no pull requests', async () => {
      const { repo, transport } = await setup({ bobbin: search() });
      await expect(repo.listPulls(false)).resolves.toEqual([]);
      expect(transport.callsTo(LIST_RECORDS)).toBeEmpty();
    });

    it('includes other authors', async () => {
      const { repo, transport } = await setup({
        bobbin: {
          'org.tangled.repo.listPulls': () =>
            reply.raw(200, { items: [], total: 0 }),
        },
      });
      await expect(repo.listPulls(true)).resolves.toEqual([]);
      expect(transport.callsTo(SEARCH)).toBeEmpty();
    });
  });

  describe('getPull()', () => {
    it('returns the current state and the newest version', async () => {
      const { repo } = await setup();
      await expect(repo.getPull(7)).resolves.toEqual({
        number: 7,
        title: 'some title',
        body: 'some body',
        state: 'open',
        createdAt: '2026-01-01T00:00:00Z',
        targetBranch: 'main',
        sourceBranch: 'renovate/dep-7',
        head,
      });
    });

    it('returns null if there is no such pull request', async () => {
      const { repo } = await setup();
      await expect(repo.getPull(404)).resolves.toBeNull();
    });

    it.each([
      ['has no version', []],
      [
        'is from a fork',
        [patch(7, head, '2026-01-01T00:00:00Z', { repo: FORK, branch: 'a' })],
      ],
    ])('returns null if it %s', async (_, items) => {
      const { repo } = await setup({
        bobbin: { [LIST_PATCHES]: () => reply.raw(200, { items }) },
      });
      await expect(repo.getPull(7)).resolves.toBeNull();
    });
  });

  describe('createPull()', () => {
    it('creates a pull request', async () => {
      const { repo, knotCalls } = await setup();
      await expect(
        repo.createPull({
          title: 'new title',
          body: 'new body',
          sourceBranch: 'renovate/dep-7',
          targetBranch: 'main',
          base,
          head,
        }),
      ).resolves.toMatchObject({
        number: 7,
        title: 'new title',
        body: 'new body',
        state: 'open',
        sourceBranch: 'renovate/dep-7',
        targetBranch: 'main',
        head,
      });
      expect(knotCalls(CREATE_RECORD)[0].input).toMatchObject({
        collection: TICKET,
        record: { targetBranch: 'main' },
      });
    });
  });

  describe('resubmit()', () => {
    it('submits a new version', async () => {
      const { repo, knotCalls } = await setup();
      await repo.resubmit(7, { sourceBranch: 'renovate/dep-7', base, head });
      expect(knotCalls(SUBMIT_PATCH)[0].input).toEqual({
        repo: REPO,
        patch: {
          ticket: '7',
          base: { oid: base },
          head: { oid: head },
          sourceRepo: REPO,
          sourceBranch: 'renovate/dep-7',
        },
      });
    });

    it('accepts a version without attestation', async () => {
      const { repo } = await setup({ pds: refuseAttestation });
      await expect(
        repo.resubmit(7, { sourceBranch: 'renovate/dep-7', base, head }),
      ).toResolve();
    });

    it('throws if the version is refused', async () => {
      const { repo } = await setup({
        knot: { [SUBMIT_PATCH]: () => reply.error(400, 'InvalidRequest') },
      });
      await expect(
        repo.resubmit(7, { sourceBranch: 'renovate/dep-7', base, head }),
      ).rejects.toThrow('InvalidRequest');
    });
  });

  describe('merge()', () => {
    it.each([
      ['squash', { commit: { message: 'some message' } }],
      ['merge', { commit: { message: 'some message' } }],
      ['rebase', {}],
    ] as const)('merges with style %s', async (style, input) => {
      const { repo, transport } = await setup({
        bobbin: { [MERGE]: () => ({}) },
      });
      await expect(
        repo.merge(7, { style, message: 'some message', head }),
      ).resolves.toBeTrue();
      expect(transport.callsTo(MERGE)[0].input).toMatchObject({ style: input });
    });

    it('does not merge another version', async () => {
      const { repo, transport } = await setup({
        bobbin: { [MERGE]: () => ({}) },
      });
      await expect(
        repo.merge(7, { style: 'rebase', message: '', head: oldHead }),
      ).resolves.toBeFalse();
      expect(transport.callsTo(MERGE)).toBeEmpty();
    });

    it('returns false if the merge is refused', async () => {
      const { repo } = await setup({
        bobbin: { [MERGE]: () => reply.error(409, 'MergeConflict') },
      });
      await expect(
        repo.merge(7, { style: 'rebase', message: '', head }),
      ).resolves.toBeFalse();
    });

    it('returns true if the pull request could not be marked as merged', async () => {
      const { repo } = await setup({
        bobbin: { [MERGE]: () => ({}) },
        knot: { [PUT_RECORD]: () => reply.error(409, 'InvalidSwap') },
      });
      await expect(
        repo.merge(7, { style: 'rebase', message: '', head }),
      ).resolves.toBeTrue();
      expect(logger.logger.warn).toHaveBeenCalledOnce();
    });
  });

  describe('issues', () => {
    it('lists the issues of the account', async () => {
      const { repo, transport } = await setup({
        bobbin: {
          [SEARCH]: () =>
            reply.raw(200, {
              hits: [searchHit(7, 'closed', { targetBranch: undefined })],
              total: 1,
            }),
        },
      });
      await expect(repo.listIssues()).resolves.toMatchObject([
        { number: 7, title: 'some title', state: 'closed' },
      ]);
      expect(transport.callsTo(SEARCH)[0].params).toMatchObject({
        author: BOT,
        kind: 'issue',
      });
    });

    it('reads an issue', async () => {
      const { repo } = await setup({
        knot: getRecords({ targetBranch: undefined }),
      });
      await expect(repo.getIssue(7)).resolves.toMatchObject({ number: 7 });
      await expect(repo.getIssue(404)).resolves.toBeNull();
    });

    it('creates an issue', async () => {
      const { repo } = await setup();
      await expect(
        repo.createIssue('new title', 'new body'),
      ).resolves.toMatchObject({ number: 7, title: 'new title' });
    });
  });

  describe('updateTicket()', () => {
    it('changes everything in one write', async () => {
      const { repo, transport, knotCalls } = await setup();
      await repo.updateTicket(7, {
        title: 'new title',
        body: (current) => `${current}, changed`,
        state: 'closed',
        targetBranch: 'next',
      });

      const calls = knotCalls(PUT_RECORD);
      expect(calls).toHaveLength(1);
      expect(calls[0].headers.get('authorization')).toBe(
        `Bearer jwt:${REPO}:${PUT_RECORD}`,
      );
      const { 'x-tngl-editor': _, ...record } = ticket({
        title: {
          $type: 'org.tangled.markup.markdown#inline',
          text: 'new title',
        },
        body: markdown('some body, changed'),
        state: 'closed',
        targetBranch: 'next',
      });
      expect(calls[0].input).toEqual({
        repo: REPO,
        collection: TICKET,
        rkey: '7',
        swapRecord: CID,
        record,
      });
      expect(
        transport.callsTo(PUT_RECORD).find(({ host }) => host === PDS)?.input,
      ).toMatchObject({
        repo: BOT,
        record: {
          subject: { uri: `at://${REPO}/${TICKET}/7`, cid: CID2 },
        },
      });
    });

    it('stores a merged pull request as completed', async () => {
      const { repo, knotCalls } = await setup();
      await repo.updateTicket(7, { body: 'new body', state: 'merged' });
      expect(knotCalls(PUT_RECORD)[0].input).toMatchObject({
        record: { state: 'completed', body: markdown('new body') },
      });
    });

    it('keeps an empty body out of the record', async () => {
      const { repo, knotCalls } = await setup({
        knot: getRecords({ body: undefined }),
      });
      await repo.updateTicket(7, { state: 'open' });
      await repo.updateTicket(7, { body: (current) => current });
      for (const { input } of knotCalls(PUT_RECORD)) {
        expect(input).not.toHaveProperty('record.body');
      }
    });

    it('throws if the write is refused', async () => {
      const { repo } = await setup({
        knot: { [PUT_RECORD]: () => reply.error(409, 'InvalidSwap') },
      });
      await expect(repo.updateTicket(7, { state: 'closed' })).rejects.toThrow(
        'com.atproto.repo.putRecord failed with status 409',
      );
    });
  });

  describe('comments', () => {
    it('lists the comments of the account', async () => {
      const { repo } = await setup({
        bobbin: {
          [LIST_COMMENTS]: () =>
            reply.raw(200, {
              items: [
                comment('w', BOT, 'my comment'),
                comment('x', OTHER, 'another comment'),
              ],
            }),
        },
      });
      await expect(repo.listComments(7)).resolves.toEqual([
        { uri: COMMENT_URI, body: 'my comment' },
      ]);
    });

    it('throws if the answer is malformed', async () => {
      const { repo } = await setup({
        bobbin: { [LIST_COMMENTS]: () => reply.raw(200, { items: [{}] }) },
      });
      await expect(repo.listComments(7)).rejects.toThrow(TypeError);
    });

    it('creates a comment', async () => {
      const { repo, knotCalls } = await setup();
      await repo.createComment(7, 'new comment');
      expect(knotCalls(CREATE_RECORD)[0].input).toMatchObject({
        collection: COMMENT,
        record: { body: markdown('new comment') },
      });
    });

    it('updates a comment', async () => {
      const { repo, knotCalls } = await setup();
      await repo.updateComment(COMMENT_URI, 'changed');
      expect(knotCalls(PUT_RECORD)[0].input).toMatchObject({
        collection: COMMENT,
        rkey: '3n3byhplehirw',
        swapRecord: CID,
        record: { body: markdown('changed') },
      });
    });

    it('deletes a comment', async () => {
      const { repo, knotCalls } = await setup();
      await repo.deleteComment(COMMENT_URI);
      const [call] = knotCalls(DELETE_RECORD);
      expect(call.headers.get('authorization')).toBe(
        `Bearer jwt:${REPO}:${DELETE_RECORD}`,
      );
      expect(call.input).toEqual({
        repo: REPO,
        collection: COMMENT,
        rkey: '3n3byhplehirw',
      });
    });
  });

  describe('getPipelineStates()', () => {
    it('returns the state of all pipelines', async () => {
      const { repo, transport } = await setup({
        spindle: {
          'org.tangled.ci.queryPipelines': ({ params }) =>
            reply.raw(
              200,
              params.cursor
                ? { total: 2, pipelines: [pipeline('second', 'success')] }
                : {
                    total: 2,
                    pipelines: [pipeline('first', 'failed')],
                    cursor: 'next',
                  },
            ),
        },
      });
      await expect(repo.getPipelineStates(head)).resolves.toEqual([
        'failed',
        'success',
      ]);
      expect(
        transport.callsTo('org.tangled.ci.queryPipelines')[0].params,
      ).toMatchObject({ repo: REPO, commits: head });
    });

    it('returns nothing if the repository has no spindle', async () => {
      const { repo } = await setup({
        bobbin: {
          'org.tangled.temp.repo.getRepoByName': () =>
            reply.raw(200, manifestRecord(manifest({ spindle: undefined }))),
        },
      });
      await expect(repo.getPipelineStates(head)).resolves.toEqual([]);
    });
  });
});
