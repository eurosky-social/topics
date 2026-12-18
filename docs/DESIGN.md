# Topics: design

Posts can choose a **topic**, like a Threads topic ("Photo of the Day", "Formula 1"). The
apps (mu and other Bluesky clients) show it after the author's name and open a topic page from it.
This service indexes topics from the network, publishes a Bluesky feed per topic, offers a
type-ahead for the composer, and finds trends per language. Topics are meant to grow into
**communities** later.

The tag format is in [topic-tag.md](topic-tag.md).

## Decisions

| Date | Decision |
|---|---|
| 2026-12-06 | The topic is one entry of the post's `tags`: `social.eurosky.topic:<topic>`, at most 40 graphemes, root posts only. Not a separate record: it travels with the post. |
| 2026-12-06 | Posts are grouped by a key that ignores case, spaces and punctuation, so a hashtag lands on the topic with the same key. |
| 2026-12-06 | A topic's feed also holds network posts whose hashtag has its key (kept 30 days), so feeds aren't empty while only our apps write topics. Posts that chose the topic are kept for good. |
| 2026-12-06 | TypeScript on Node 24, Fastify, Postgres, plain SQL migrations: the eurosky-places layout. |
| 2026-12-06 | Served at topics.eurosky.tech (`did:web:topics.eurosky.tech`); feed records published by a dedicated account. |
| 2026-12-10 | `getDailyCounts` gives posts that chose a topic per day, their authors and new topics, for dashboards that follow adoption. Public like the rest of the API: the counts follow from public posts, and name nobody. Blocked keys are left out, as everywhere. |
| 2026-12-11 | `getTopic` also takes a feed's at-uri and answers with that feed's topic, so an app can name the topic of a post written while a topic feed is showing. A feed's record key is a hash of the key, so apps can't read the topic from the at-uri themselves. |
| 2026-12-12 | A blocked key (`topics.blocked_keys`) is left out everywhere: suggestions, topic, trends, feed, and `getTopicPosts`, which answers no posts, as for a topic nobody used. Its posts stay stored, so deleting the row brings the topic back. |

## How it works

```
Jetstream (all posts) ──► listener ──► topics.posts (one row per post and key)
                                        topics.topics (one row per key)
                         worker ──► hourly: counts, spelling to show, what the type-ahead offers
                                    every 5 min: trends per language
                                    every 10 min: publish feed records (a few per run)
                                    daily: drop hashtag posts older than 30 days
apps ──► API: searchTopics, getTopic, getTopicPosts, getTrends
AppView ──► getFeedSkeleton / describeFeedGenerator (topic feeds)
        ──► unspecced trends methods (if BSKY_TOPICS_URL points here)
```

Three processes from one image: `npm start` (API), `npm run listen`, `npm run worker`.

### Listener (`src/listener.ts`, `src/extract.ts`, `src/store.ts`)

- Follows our Jetstream (`wss://jetstream1.eurosky.network/subscribe`) for
  `app.bsky.feed.post`, from the position saved in `meta.listener_cursors`. Writes in batches
  (500 ms or 1000 messages), then saves the position. Everything is keyed by post URI, so a
  replay is recorded once.
- A post counts with its **topic tag** and its first **5 hashtags** (from rich-text facets
  only; the text is not scanned). **Replies count for nothing.**
- Edits replace a post's rows; deletions remove them; a deleted account's posts go.
- Self-labelled adult posts are stored (feeds show them; apps hide them by the viewer's
  settings) but never count for trends or suggestions.
- `sort_at` = the record's `createdAt`, but never later than when the post was first seen.
- Measured on 2026-12-06 (70 s of live traffic): about 3 posts a second carry hashtags, about
  2.7 keys each: roughly 700,000 rows a day, 20 million over the 30-day window.

### Type-ahead (`searchTopics`)

Prefix of the key, so "photo of" and "#PhotoOf" both find "Photo of the Day". An exact match
first, then by people this week, topics people chose counting double. Offered: every topic
someone chose (at once, from the listener), and hashtags at least 3 people used this week
(after the hourly refresh). Blocked keys (`topics.blocked_keys`) never appear.

### Topic pages and feeds

- `getTopicPosts` pages a topic's posts newest first, as post URIs the app loads from an
  AppView. It works from a topic's first post. A blocked key has no posts.
- A topic gets a **published feed** (an `app.bsky.feed.generator` record in the publisher
  account) once someone chose it and it has 5 posts by 3 people (hashtag posts count). Its
  record key is `t-` + 16 hex digits of SHA-256 of the key: valid as a record key whatever the
  script, and stable if the database is rebuilt. At most 20 records per run, every 10 minutes:
  the publisher's PDS allows a few hundred writes an hour. A refusal for too many requests
  ends the run.
- Hashtag-only keys never get a feed record: that would be tens of thousands of feeds.
- Feeds are not personalised; `getFeedSkeleton` checks no login.
- `getTopic?feed=` names the topic of a published feed (a record of the publisher's, with the
  record key of a topic whose feed is out); any other at-uri is `TopicNotFound`. Apps ask it when
  a post is written from a feed, to start the post with that topic.

### Trends (`src/trends.ts`)

- Per language (the post's own `langs`, primary subtag) and across **all** posts.
- Counts **people**, not posts, in the last hour, against an ordinary hour: the average of
  hourly distinct authors over the past week.
- A trend needs ≥ 10 people (≥ 5 within one language), twice an ordinary hour, and a score
  (excess over an ordinary hour in Poisson standard deviations) of 3. Score 10 and up: "hot".
- Posts dated more than a day before they were seen (imports) don't count. No trends until the
  index holds 24 hours of history.
- A trend keeps its start time while it keeps trending (gaps under 2 hours).
- The language comes from `lang`, else the request's `Accept-Language`; a language without
  trends of its own gets those of all languages.

### For the AppView

Our AppView fork forwards `app.bsky.unspecced.getTrends` and `getTrendingTopics` to the
service named by `BSKY_TOPICS_URL` (unset in eurosky-infra today, so those methods answer 501),
with the viewer's `Accept-Language`. This service answers `getTrendsSkeleton` and
`getTrendingTopics`, and empty lists for the four suggestion methods the AppView sends to the
same service (`getSuggestedFeedsSkeleton`, `getSuggestedStarterPacksSkeleton`,
`getSuggestedUsersSkeleton`, `getOnboardingSuggestedStarterPacksSkeleton`).

mu's trending UI asks **Bluesky's** AppView today, not ours: showing these trends in mu needs
the app to ask our AppView (or this service) too.

## What it does not do (yet)

- **Regional trends.** Only posts with a place pin say where they were made, and only our
  apps write pins. Language is the realistic "local" for now.
- **Top posts** on a topic page (only newest first): needs likes per post.
- **Labels from moderation services** (only the post's own labels are seen). Blocking a key
  is an SQL insert into `topics.blocked_keys`; it takes effect within minutes (trends are
  recomputed every 5, answers cached for at most 1).
- **Renaming a published feed** when most people come to spell the topic differently.
- **Communities**: a community will be its own record pointing at a topic key; posts keep
  their tag.
