# eurosky-topics

Topics for posts, like Threads' topics. A post chooses a topic with one entry in its `tags`
(`social.eurosky.topic:Photo of the Day`, see [docs/topic-tag.md](docs/topic-tag.md)). This
service indexes topics and hashtags from the network and offers:

- a **type-ahead** for the composer's topic field,
- **topic pages**: a topic's posts, newest first,
- a **Bluesky feed per topic**, published once a topic has a few posts,
- **trends per language**, also in the formats our AppView forwards.

Design and decisions: [docs/DESIGN.md](docs/DESIGN.md).

## API

All `GET`, public, any origin. Schemas in [lexicons/social/eurosky/topic](lexicons/social/eurosky/topic).

| Endpoint | What |
|---|---|
| `/xrpc/social.eurosky.topic.searchTopics?q=&limit=` | Type-ahead: topics starting with what was typed. |
| `/xrpc/social.eurosky.topic.getTopic?topic=` or `?feed=` | One topic by any spelling (`#PhotoOfTheDay` finds "Photo of the Day"), or the topic of one of its published feeds (an at-uri). |
| `/xrpc/social.eurosky.topic.getTopicPosts?topic=&limit=&cursor=` | A topic's posts as URIs, newest first. |
| `/xrpc/social.eurosky.topic.getTrends?lang=&limit=` | Trends in a language (default: `Accept-Language`). |
| `/xrpc/social.eurosky.topic.getDailyCounts?days=` | Posts that chose a topic per day (UTC), their authors, and topics chosen for the first time; for dashboards. |
| `/xrpc/app.bsky.feed.getFeedSkeleton`, `describeFeedGenerator` | The topic feeds. |
| `/xrpc/app.bsky.unspecced.getTrendsSkeleton`, `getTrendingTopics` (+ 4 empty suggestion methods) | For the AppView's `BSKY_TOPICS_URL`. |
| `/.well-known/did.json`, `/health` | Service DID; health and how far behind the listener is. |

## Run it locally

```sh
docker compose up -d --wait     # Postgres on 127.0.0.1:5436
npm install
npm run migrate
npm run listen                  # follows Jetstream into the local database
npm run worker                  # stats, trends, feed publishing, cleanup (or: npm run worker -- stats)
npm start                       # API on http://127.0.0.1:3000
npm run ci                      # type check + tests (tests recreate topics_test)
```

Settings: [.env.example](.env.example).

## Deploying

eurosky-infra deploys it natively, like eurosky-places: its `topics` role clones this
repository at a pinned commit (anonymously over HTTPS), runs `npm ci --omit=dev` and runs
the three processes as systemd services under Node 24 (API, listener, worker), with
`node src/migrate.ts` before the API. Caddy in front serves `/health`,
`/.well-known/did.json` and `/xrpc/*` at topics.eurosky.tech. Upgrading means bumping
`topics_version` there to a commit on GitHub. Details: eurosky-infra's
`ansible/roles/local/topics/README.md`.
