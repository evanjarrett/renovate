import { z } from 'zod/v4';
import { regEx } from '../../../util/regex.ts';
import { LongCommitSha } from '../../../util/schema-utils/git.ts';

const ObjectId = z.object({ oid: LongCommitSha });

/**
 * An `org.tangled.review.patch` record. Every version of a pull request is one
 * immutable patch.
 */
export const PatchRecord = z
  .object({
    ticket: z.string().regex(regEx(/^[1-9]\d*$/)),
    head: ObjectId,
    source: z.object({ repo: z.string(), branch: z.string() }),
    createdAt: z.iso.datetime({ offset: true }),
  })
  .transform(({ ticket, head, source, createdAt }) => ({
    pullNumber: parseInt(ticket, 10),
    head: head.oid,
    sourceRepo: source.repo,
    sourceBranch: source.branch,
    createdAt: Date.parse(createdAt),
  }));
export type PatchRecord = z.infer<typeof PatchRecord>;

const Markdown = z.looseObject({ text: z.string() });

/**
 * The fields of an `org.tangled.track.ticket` record which Renovate changes.
 * Issues and pull requests are both tickets.
 */
export const TicketRecord = z.looseObject({
  title: Markdown,
  body: Markdown.optional(),
  state: z.string(),
  targetBranch: z.string().optional(),
});
export type TicketRecord = z.infer<typeof TicketRecord>;

/** The collaborator records are stored in the repositories they give access to. */
export const CollaboratorPage = z.object({
  items: z.array(z.object({ uri: z.string() })),
  cursor: z.string().optional(),
});

export const ServiceToken = z.object({ token: z.string() });

export const WriteResponse = z.object({ uri: z.string(), cid: z.string() });
