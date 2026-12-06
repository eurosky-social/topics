import { readdir, readFile } from "node:fs/promises";
import { Lexicons } from "@atproto/lexicon";

// Bluesky's lexicons this service answers to (test/fixtures/lexicons/README.md) and this
// repo's own.
const DIRS = [new URL("../fixtures/lexicons/", import.meta.url), new URL("../../lexicons/social/eurosky/topic/", import.meta.url)];

export async function lexicons(): Promise<Lexicons> {
  const lex = new Lexicons();
  for (const dir of DIRS) {
    for (const file of (await readdir(dir)).filter((f) => f.endsWith(".json")).sort()) {
      lex.add(JSON.parse(await readFile(new URL(file, dir), "utf8")));
    }
  }
  return lex;
}
