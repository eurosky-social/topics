# eurosky-topics: guide for coding agents

Read [README.md](README.md), [docs/DESIGN.md](docs/DESIGN.md) and
[docs/topic-tag.md](docs/topic-tag.md) first. The workspace rules in `../../CLAUDE.md` apply.

## Ground rules

- `docs/topic-tag.md` is a contract with apps outside this repo (mu and any other
  ATProto app). Never change the prefix, the key rules or the limits without updating it and
  every client. `src/topic.ts` is its reference implementation.
- Record dated decisions in `docs/DESIGN.md` (Decisions table).
- Answers must validate against `lexicons/` and, for Bluesky methods, against the copies in
  `test/fixtures/lexicons/` (`test/server.test.ts` checks).
- Nothing users type may be logged or cached: the type-ahead answers `Cache-Control: no-store`
  and request logging stays off.
- Never push; the user pushes. Work on a branch, never on `main`.

## Commands

```sh
docker compose up -d --wait   # local Postgres on 5436 (tests use database topics_test)
npm run ci                    # type check + all tests (one file at a time: they share the test database)
node --test test/trends.test.ts
```

Node runs the TypeScript directly (type stripping): no build step, only erasable syntax
(no enums, no parameter properties).
