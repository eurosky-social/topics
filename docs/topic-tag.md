# The topic tag

A post can name **one topic**, like a Threads topic: "Photo of the Day", "Formula 1",
"Women's Health". The topic is stored in the post itself, as one entry in the
`tags` array of its `app.bsky.feed.post` record. Any app can write it and any app can read
it; this service indexes it from the network firehose.

## Format

```
social.eurosky.topic:<topic>
```

```json
{
  "$type": "app.bsky.feed.post",
  "text": "First light over the Spree",
  "tags": ["social.eurosky.topic:Photo of the Day"],
  "langs": ["en"],
  "createdAt": "2026-12-07T08:12:00.000Z"
}
```

- **Prefix.** `social.eurosky.topic:` is in the `social.eurosky` namespace, which Eurosky owns
  (the same one as `social.eurosky.place.pin`). Nobody else writes tags that start this way,
  so the prefix never collides with an ordinary tag. Namespaces never contain `:`, so
  everything after the **first** `:` is the topic, spaces and colons included.
- **Topic.** What the author chose, spelled as they wrote it. Spaces are allowed. Writers keep
  it to **40 graphemes** (characters as people see them): the post lexicon allows 64 per
  tag and the prefix takes 21.
- **One per post.** A post carries at most one topic tag. A reader takes the first valid one
  and ignores any others.
- **Root posts only.** Only the first post of a thread carries a topic; replies don't. This
  service ignores topic tags on replies.
- The other entries of `tags` are untouched. Apps may keep their own markers there (some
  do); the topic tag is just one more entry, and a post holds 8 at most.

### Cleaning a topic before writing it

1. Unicode NFKC.
2. Control characters become spaces; invisible format characters are removed, except the
   zero-width joiner that emoji sequences need.
3. Runs of whitespace become one space; leading and trailing spaces are removed.
4. Leading `#` signs are removed ("#Photo" → "Photo").
5. Refuse an empty result or one longer than 40 graphemes.

`src/topic.ts` (`cleanTopic`, `encodeTopicTag`) is the reference.

## Matching: one topic, many spellings

Readers group posts by a **key**, not by the spelling. The key is the cleaned topic in lower
case, with all whitespace and punctuation removed:

| Written | Key |
|---|---|
| `Photo of the Day` | `photooftheday` |
| `photo of the day` | `photooftheday` |
| `#PhotoOfTheDay` (a hashtag in the text) | `photooftheday` |
| `Women's Health` | `womenshealth` |
| `Industry 4.0` | `industry40` |

This is what lets a hashtag land on an existing topic, and why the service counts hashtags
too: a topic's feed holds the posts that chose it **and** the posts whose hashtag has the same
key (hashtag posts for the last 30 days). Cashtags (`$AAPL`), which clients write as tag facets as
well, name a stock rather than a topic and are ignored, both when the service counts
hashtags and when a composer fills the topic from the first hashtag.

`src/topic.ts` (`topicKey`) is the reference. Apps don't need to compute keys: they ask the
service (`social.eurosky.topic.getTopic` and `searchTopics` take any spelling).

## Reading a topic from a post

Take the first entry of `tags` that starts with `social.eurosky.topic:`, clean the rest as
above, and show it if it isn't empty. Show it **as the author spelled it** (the topic page may
show the most common spelling instead).

## Side effects on other apps

- Bluesky's search treats every entry of `tags` as a hashtag: searching posts with
  `tag=social.eurosky.topic:Photo of the Day` finds them, and feed builders that filter by
  hashtag can target a topic.
- A muted word that equals the whole tag hides the post, as it would a hashtag.
- Bluesky's app doesn't display `tags` entries, so nothing unusual shows up there.

## Why a tag and not a separate record

The topic travels with the post: one write, one event in the firehose, deleted with the post,
and readable without a second lookup. When topics become **communities**, a community will be
its own record that points at a topic key; posts keep their tag and are never rewritten.
