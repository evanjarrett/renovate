import { GlobalConfig } from '../../../config/global.ts';
import * as git from '../../../util/git/index.ts';
import type { CommitFilesConfig } from '../../../util/git/types.ts';
import { DefaultGitScm } from '../default-scm.ts';
import type { PreparedCommit } from '../types.ts';
import { branchPushed, canMergeWithoutPr, getPushUrl } from './index.ts';

/**
 * Gives the `origin` remote credentials for the next push. They expire after a
 * few minutes, so this has to be called before every push.
 */
async function preparePush(): Promise<void> {
  const url = await getPushUrl();
  if (url) {
    await git.syncGit();
    await git
      .createSimpleGit({ config: { baseDir: GlobalConfig.get('localDir') } })
      .raw(['remote', 'set-url', '--push', 'origin', url]);
  }
}

export class TangledScm extends DefaultGitScm {
  override async prepareCommit(
    commitConfig: CommitFilesConfig,
  ): Promise<PreparedCommit | null> {
    const prepared = await super.prepareCommit(commitConfig);
    if (!prepared) {
      return null;
    }
    return {
      sha: prepared.sha,
      push: async () => {
        await preparePush();
        const sha = await prepared.push();
        if (sha) {
          await branchPushed(commitConfig.branchName, sha);
        }
        return sha;
      },
    };
  }

  override async deleteBranch(branchName: string): Promise<void> {
    await preparePush();
    await super.deleteBranch(branchName);
  }

  /**
   * A branch without a pull request has no place to record that Renovate
   * finished it without errors, so only a commit of this run can be merged.
   */
  override async mergeAndPush(branchName: string): Promise<void> {
    if (!canMergeWithoutPr(branchName)) {
      throw new Error(
        'Tangled can not automerge a branch without a pull request, use automergeType=pr',
      );
    }
    await preparePush();
    await super.mergeAndPush(branchName);
  }
}
