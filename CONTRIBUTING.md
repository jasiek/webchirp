# Contributing to webchirp

Before your first pull request can be merged, you need to agree to the
[Contributor License Agreement](CLA.md). You keep the copyright in your
work; the agreement gives the maintainer the licences needed to ship it.

## Signing the CLA

1. Open your pull request. The CLA assistant bot comments on it with a link.
   You can also sign before opening one, at
   <https://cla-assistant.io/jasiek/webchirp>.
2. Follow the link, sign in with GitHub and click **I agree**.
3. The `license/cla` check on your pull request turns green.

You sign once, and it covers every later contribution. If CLA.md changes,
the bot asks you to agree to the new version on your next pull request.

If an employer or anyone else has rights in what you write, get their
permission before you sign (section 5 of the CLA).

CLA assistant is a free service run by SAP. It records your GitHub username
and when you agreed, and the maintainer can see and export that list.

## Before you open a pull request

- Run `npm test`. It runs the syntax checks, pyright, tsc and the four test
  suites, and the project's code conventions are enforced there: each
  failure names the file and line and says what to do.
- Keep each commit to one change, with a message that says what changes for
  users.
- Leave RELEASE_NOTES.md alone; it is written on master after merging.
- [CLAUDE.md](CLAUDE.md) describes the architecture and the rules the code
  follows.
