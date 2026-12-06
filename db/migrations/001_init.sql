-- Topics: posts grouped by topic key (docs/topic-tag.md). A key collects the posts that chose
-- the topic (topic tag) and the posts whose hashtag has the same key.
CREATE SCHEMA topics;

-- One row per key ever seen. The counts are refreshed by the worker (src/stats.ts); the
-- listener only adds rows, and marks a key suggestable as soon as someone chooses it as a topic.
CREATE TABLE topics.topics (
  key                text PRIMARY KEY,
  -- The spelling to show: the one most people chose, set by the worker.
  display_name       text,
  -- Record key of the topic's feed (app.bsky.feed.generator), derived from the key.
  feed_rkey          text NOT NULL UNIQUE,
  first_seen_at      timestamptz NOT NULL DEFAULT now(),
  last_post_at       timestamptz,
  -- Posts that chose this topic, and their authors, all time.
  topic_posts        integer NOT NULL DEFAULT 0,
  topic_authors      integer NOT NULL DEFAULT 0,
  -- Posts (topic and hashtag) and their authors in the last 7 days.
  posts_7d           integer NOT NULL DEFAULT 0,
  authors_7d         integer NOT NULL DEFAULT 0,
  -- Offered by the type-ahead: chosen as a topic at least once, or a hashtag several people use.
  suggestable        boolean NOT NULL DEFAULT false,
  -- The published feed record, once there is one.
  feed_published_at  timestamptz,
  feed_cid           text,
  feed_display_name  text
);
-- Type-ahead: prefix of the key, among suggestable topics only.
CREATE INDEX topics_suggest ON topics.topics (key text_pattern_ops) WHERE suggestable;
CREATE INDEX topics_unpublished ON topics.topics (topic_posts) WHERE feed_published_at IS NULL AND topic_posts > 0;

-- One row per post and key it belongs to.
CREATE TABLE topics.posts (
  key         text NOT NULL,
  uri         text NOT NULL,
  did         text NOT NULL,
  -- 1: the post chose this topic; 2: one of its hashtags has this key.
  source      smallint NOT NULL CHECK (source IN (1, 2)),
  -- As written (topic as spelled, hashtag without "#").
  spelling    text NOT NULL,
  -- Primary language subtags of the post's langs.
  langs       text[] NOT NULL DEFAULT '{}',
  -- Self-labelled adult or graphic content: in feeds, never in trends or suggestions.
  labeled     boolean NOT NULL DEFAULT false,
  -- The record's createdAt.
  created_at  timestamptz,
  -- Feed order: createdAt, but never later than when the post was first seen, so a post
  -- dated in the future can't sit on top of a feed.
  sort_at     timestamptz NOT NULL,
  -- When the listener first saw it: trends and retention go by this.
  seen_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (key, uri)
);
CREATE INDEX posts_feed ON topics.posts (key, sort_at, uri);
CREATE INDEX posts_uri ON topics.posts (uri);
CREATE INDEX posts_did ON topics.posts (did);
CREATE INDEX posts_seen ON topics.posts (seen_at);
-- Posts that chose a topic: few, kept for good, counted by every hourly refresh.
CREATE INDEX posts_chosen ON topics.posts (key, did) WHERE source = 1;

-- Keys never suggested, trended or given a feed (adult content, slurs). Operators add rows.
CREATE TABLE topics.blocked_keys (
  key        text PRIMARY KEY,
  reason     text NOT NULL,
  added_at   timestamptz NOT NULL DEFAULT now()
);
INSERT INTO topics.blocked_keys (key, reason) VALUES
  ('nsfw', 'adult'), ('porn', 'adult'), ('porno', 'adult'), ('xxx', 'adult'), ('nude', 'adult'),
  ('nudes', 'adult'), ('onlyfans', 'adult'), ('fansly', 'adult'), ('hentai', 'adult'), ('sex', 'adult');

-- The current trends per language ('all' for every language), replaced by each run.
CREATE TABLE topics.trends (
  lang          text NOT NULL,
  rank          smallint NOT NULL,
  key           text NOT NULL,
  display_name  text NOT NULL,
  authors_1h    integer NOT NULL,
  posts_1h      integer NOT NULL,
  -- Authors an hour usually has (average over the last week).
  baseline      real NOT NULL,
  score         real NOT NULL,
  status        text,
  started_at    timestamptz NOT NULL,
  -- A few of the recent authors, for avatars.
  sample_dids   text[] NOT NULL DEFAULT '{}',
  computed_at   timestamptz NOT NULL,
  PRIMARY KEY (lang, rank)
);

-- When a key started trending in a language, kept while it keeps trending.
CREATE TABLE topics.trend_state (
  lang          text NOT NULL,
  key           text NOT NULL,
  started_at    timestamptz NOT NULL,
  last_seen_at  timestamptz NOT NULL,
  PRIMARY KEY (lang, key)
);

-- Where the listener is in Jetstream's stream (time_us, microseconds since 1970).
CREATE TABLE meta.listener_cursors (
  collection  text PRIMARY KEY,
  time_us     bigint NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now()
);
