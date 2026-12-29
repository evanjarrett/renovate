# Tangled

Renovate supports [Tangled](https://tangled.org), a Git platform built on the AT Protocol.
This platform is considered experimental.

## Authentication

1. Create an account for the bot
1. Create an app password for that account
1. Set the [`platform`](../../../self-hosted-configuration.md#platform) config option to `tangled`
1. Put the handle of the account in the `RENOVATE_USERNAME` environment variable, for example `renovate.example.com`. You can not use a DID here
1. Put the app password in the `RENOVATE_PASSWORD` environment variable

You only need to set [`endpoint`](../../../self-hosted-configuration.md#endpoint) if you do not use `https://api.tangled.org/`.

## Permissions

Add the account as a collaborator of each repository.
Without this, Renovate can not push branches, merge pull requests or remove its comments.

Only public repositories are supported.

## Pushing over HTTPS or SSH

By default, Renovate reads repositories over HTTPS without signing in, and requests a new short-lived token for every push.

If you set [`gitUrl`](../../../self-hosted-configuration.md#giturl) to `ssh`, you must add an SSH key to the bot's account and make it available to Renovate.

## Dependency Dashboard

Renovate creates the Dependency Dashboard as an issue, but the Tangled website does not let you select its checkboxes.
The same applies to the rebase checkbox in pull requests.
Change `[ ]` to `[x]` in the text of the issue or pull request instead.
The website only lets the author do this, so other collaborators need the `tangled` CLI, for example `tangled issue edit`.

## Checks

Tangled has no API to set the status of a commit.
Checks such as `renovate/stability-days` and `renovate/artifacts` are therefore not visible on Tangled.
Renovate still takes them into account when it automerges.

## Automerge

Renovate merges a pull request only if all of the following are true:

- at least one pipeline ran for the newest commit, and every pipeline of that commit succeeded
- the commit is the newest version of the pull request
- Renovate's own checks, such as the minimum release age, are met in the current run
- the pull request has a hidden mark which says that Renovate finished the commit without failing to update artifacts

This has some consequences:

- Repositories without a spindle can not automerge, unless you set `ignoreTests=true`
- A failed or cancelled pipeline blocks the merge, even if you retry it successfully. The next commit to the branch clears this
- If Renovate stops after a push, or creates the pull request in a later run than the branch, the mark is missing. You then need to merge the pull request yourself, or wait until Renovate updates the branch
- Do not use `automergeType=branch`. Renovate can only merge a branch in the run which pushed it, and otherwise creates a pull request which you need to merge yourself
- `automergeStrategy=fast-forward` is not supported. The default is `squash`
- If you turn off the artifact error check with `statusCheckWhen` or `statusCheckNames`, Renovate can merge a pull request whose artifacts it failed to update

## Features which are not supported

- Reviewers, assignees and labels
- Draft pull requests
- Proxy settings for requests to the Tangled API
