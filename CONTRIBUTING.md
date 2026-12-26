# Contributing

Home Gallery is a personal project, published so others can read, fork, and adapt it. Issues and pull requests are welcome, but it is maintained on a best-effort basis: there is no support commitment, no release schedule, and no guarantee that a proposed change fits the scope in [docs/SPECIFICATION.md](docs/SPECIFICATION.md).

All repository content that can appear on GitHub is written in English — code, tests, documentation, issue and pull request text, commit messages, and user-facing copy.

## Security reports do not belong here

Do not open an issue or a pull request for a suspected vulnerability. [SECURITY.md](SECURITY.md) describes private reporting and the threat model that decides what is in scope.

## Reporting a bug

Say what you ran, what happened, and what you expected instead. The deployment profile decides most of the answer, so include it: the default plain-HTTP profile or the TLS profile, a pulled image tag or a build from source, and the relevant `HOME_GALLERY_*` settings with their values redacted. Server logs from around the failure usually settle a report on their own.

## Proposing a change

Open an issue before writing code for anything larger than a small fix. This is a narrow project with a written scope, and an issue costs less than a rejected pull request.

## Pull requests

One issue per pull request. Repository chores — documentation, CI configuration, dependency bumps — may replace `Closes #<issue-number>` with a one-line reason instead.

The project builds on the Node.js version pinned in [`.nvmrc`](.nvmrc) or a newer release of the same major version. CI reads that file, the `Dockerfile` base images pin the same version, and `engines` in `package.json` and `package-lock.json` sets it as the floor. A Node.js bump changes all four files together, including a Dependabot pull request that only touches the `Dockerfile`; CI fails until they agree.

The server converts videos with ffmpeg, so running it or its tests from source also needs `ffmpeg` and `ffprobe` on the path; the container image brings its own. Debian and Ubuntu's `ffmpeg` package has everything. Homebrew's lacks the `zscale` filter that HDR videos need, so on macOS the test for it is skipped and such videos fail to convert unless `ffmpeg-full` comes first on the path.

Typechecking and builds use TypeScript 7 through the `@typescript/native` npm alias, which supplies `tsc`. ESLint still needs the TypeScript 6 compiler API, so the `typescript` dependency aliases `@typescript/typescript6`, which supplies `tsc6` without conflicting with `tsc`. This follows [Microsoft's side-by-side configuration](https://devblogs.microsoft.com/typescript/announcing-typescript-7-0/#running-side-by-side-with-typescript-6-0). Keep both aliases when updating the compiler until the lint tooling supports the new API.

Before opening a pull request:

```bash
npm ci
npm run check
```

`npm run check` runs `format:check`, `lint`, `typecheck`, `test`, and `build`. The first CI job runs those same checks, preceded by `npm audit --audit-level=high` against the lockfile — that one is left out of `npm run check` so the local loop stays offline-friendly, and it can fail on a freshly published advisory without any change to the branch. Run it yourself with `npm audit --audit-level=high` if CI flags it. CI then runs two deployment checks that `npm run check` does not cover. Changes to the Compose stack, the images, or the deployment scripts need `npm run test:compose`, which exercises upload, restart persistence, backup, and restore in a disposable Compose project. Changes to the TLS profile — `docker-compose.tls.yml`, `docker/Caddyfile`, or the TLS guard in `infra/deploy.sh` — also need `npm run test:tls-config`.

A pull request should:

- use an English title and description, and either close its issue with `Closes #<issue-number>` or say in one line why there is no issue;
- summarize the behavior delivered rather than the files touched;
- list the validation commands that were run, and their results;
- cover new behavior with automated tests;
- contain only the changes its issue needs, with any follow-up work named rather than silently folded in.

## How the project is built

Most of this codebase is written by coding agents, one issue per pull request, under the instructions in [AGENTS.md](AGENTS.md). Pull requests from people are held to the same bar, which is where the requirements above come from. [docs/AGENT_WORKFLOW.md](docs/AGENT_WORKFLOW.md) describes the loop.
