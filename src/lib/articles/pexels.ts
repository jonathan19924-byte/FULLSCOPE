import { callClaude, callClaudeVision, parseClaudeJson, rethrowIfClaudeUnavailable } from "./claude";

interface PexelsPhoto {
  src: {
    large: string;
  };
}

interface PexelsSearchResponse {
  photos: PexelsPhoto[];
}

interface UnsplashPhoto {
  urls: {
    regular: string;
  };
}

interface UnsplashSearchResponse {
  results: UnsplashPhoto[];
}

const CANDIDATES_PER_SEARCH = 20;

async function searchManyPexels(query: string, apiKey: string): Promise<string[]> {
  const url = `https://api.pexels.com/v1/search?query=${encodeURIComponent(query)}&per_page=${CANDIDATES_PER_SEARCH}&orientation=landscape`;
  const res = await fetch(url, { headers: { Authorization: apiKey } });

  if (!res.ok) {
    console.error(`Pexels search error for "${query}": HTTP ${res.status}`);
    return [];
  }

  const data = (await res.json()) as PexelsSearchResponse;
  return data.photos.map((p) => p.src.large);
}

/** Second stock source, tried alongside Pexels for every query — same
 * free-to-use (Unsplash License) terms, just a different library, so a
 * query with a thin Pexels result set has a real second pool to draw from
 * instead of immediately falling back to an even more generic query. */
async function searchManyUnsplash(query: string, accessKey: string): Promise<string[]> {
  const url = `https://api.unsplash.com/search/photos?query=${encodeURIComponent(query)}&per_page=${CANDIDATES_PER_SEARCH}&orientation=landscape`;
  const res = await fetch(url, { headers: { Authorization: `Client-ID ${accessKey}` } });

  if (!res.ok) {
    console.error(`Unsplash search error for "${query}": HTTP ${res.status}`);
    return [];
  }

  const data = (await res.json()) as UnsplashSearchResponse;
  return data.results.map((p) => p.urls.regular);
}

/** What the photo has to fit. */
export interface PhotoStory {
  title: string;
  summary: string;
  category: string;
}

/** Shared by the story-generation prompt and deriveImageKeywords, so both
 * routes search the same way. Stock libraries hold very few real Israeli
 * news photos: "police officer" returns Americans, while places and objects
 * return something usable. */
export const IMAGE_KEYWORD_RULES =
  "Stock libraries have almost no real Israeli news photos, so prefer PLACES and OBJECTS over people: " +
  "'Knesset building', 'Israel flag', 'courtroom gavel', 'police lights night', 'fuel pump'. " +
  "Avoid phrases that would return people in uniform, protesters, or politicians, since those photos " +
  "nearly always show another country. Never use a person's name. Every phrase must relate to the story's topic: " +
  "a general city view or street is not enough. Make the last phrase a simple object or setting that is not tied to any country.";

/** Total photos inspected per story, across every phrase. Past this the
 * story keeps its category icon: no photo beats a misleading one. */
const MAX_VISION_CHECKS = 8;
/** Stops one bad phrase from using up the whole allowance. */
const MAX_CHECKS_PER_PHRASE = 3;

function buildVisionQuestion(story: PhotoStory): string {
  return `You choose photos for an Israeli news app that presents both sides of each story neutrally. This is a generic stock photo, not a photo of the event. Could it illustrate the story below without misleading a reader?

<story>
Category: ${story.category}
Title: ${story.title}
Summary: ${story.summary}
</story>

The story takes place in Israel unless it says otherwise. Reject the photo if ANY of these is true:
- It visibly belongs to the wrong country: uniforms, badges, flags, police cars, currency, licence plates, landmarks or distinctive architecture from a place the story is not about.
- It shows a recognizable person's face prominently enough that a reader could take them for someone in the story.
- It contains a legible slogan, banner, protest sign, graffiti or other readable message. Incidental tiny text is fine.
- It takes a side, or makes a person or group look guilty, threatening or ridiculous.
- It shows something more dramatic than the story reports, such as weapons, fire, injuries or destruction the story does not mention.
- It shows a specific date, number or name that contradicts the story.
- It has no link to the story's topic, such as a random skyline, street or building.

A neutral place, object or symbol linked to the topic is enough; it does not need to show the event or explain the story. For Israeli politics or government stories, the Knesset, an Israeli flag or a ballot box is always a good enough link.

Reply with exactly two lines:
REASON: one short sentence in English
VERDICT: accept or reject`;
}

/**
 * Shows Claude the actual photo together with the story it would illustrate.
 * The earlier check asked only about legible text (motivated by a banner
 * reading "Trump, Netanyahu = war criminals"), so a US officer with a
 * Portland badge passed on a story about Israel's police chief.
 *
 * Anything unclear counts as a rejection, including a failed download or an
 * unparseable reply: the category icon is always a safe alternative.
 */
async function photoFitsStory(imageUrl: string, story: PhotoStory): Promise<boolean> {
  try {
    const imgRes = await fetch(imageUrl);
    if (!imgRes.ok) return false;

    const mediaType = imgRes.headers.get("content-type") ?? "image/jpeg";
    const base64 = Buffer.from(await imgRes.arrayBuffer()).toString("base64");

    const answer = await callClaudeVision(base64, mediaType, buildVisionQuestion(story), 150);
    const accepted = /VERDICT:\W*accept\b/i.test(answer);
    if (!accepted) {
      const reason = answer.match(/REASON:\s*(.+)/i)?.[1] ?? "unclear reply";
      console.log(`Photo rejected for "${story.title}": ${reason}`);
    }
    return accepted;
  } catch (err) {
    rethrowIfClaudeUnavailable(err);
    console.error("Error checking photo against story:", err instanceof Error ? err.message : String(err));
    return false;
  }
}

/** Both stock sources for one phrase, alternating between them so the few
 * checks each phrase gets aren't all spent on one library. One source being
 * down doesn't lose the other's results. */
async function searchCandidates(query: string): Promise<string[]> {
  const pexelsKey = process.env.PEXELS_API_KEY;
  const unsplashKey = process.env.UNSPLASH_ACCESS_KEY;

  const settled = await Promise.allSettled([
    pexelsKey ? searchManyPexels(query, pexelsKey) : Promise.resolve([]),
    unsplashKey ? searchManyUnsplash(query, unsplashKey) : Promise.resolve([]),
  ]);
  const [pexels, unsplash] = settled.map((result) => {
    if (result.status === "fulfilled") return result.value;
    console.error(`Photo search failed for "${query}":`, String(result.reason));
    return [];
  });

  const merged: string[] = [];
  for (let i = 0; i < Math.max(pexels.length, unsplash.length); i++) {
    if (pexels[i]) merged.push(pexels[i]);
    if (unsplash[i]) merged.push(unsplash[i]);
  }
  return merged;
}

/** English search phrases for a story that has none of its own (the
 * backfill path). The stock indexes are effectively English-only: a Hebrew
 * query returns unrelated photos rather than no match, which is how a
 * bathroom photo once landed on a story about a soldier recognition ruling. */
export async function deriveImageKeywords(story: PhotoStory): Promise<string[]> {
  try {
    const raw = await callClaude(
      `Give 4 DISTINCT 2-5 word ENGLISH search phrases for finding a stock photo to illustrate this news story, best first. ${IMAGE_KEYWORD_RULES}

Return ONLY a JSON array of 4 strings, always in English regardless of the story's language.

Title: ${story.title}
Summary: ${story.summary}`,
      200,
    );
    const parsed = parseClaudeJson<unknown>(raw);
    return Array.isArray(parsed) ? parsed.filter((p): p is string => typeof p === "string" && p.trim() !== "") : [];
  } catch (err) {
    rethrowIfClaudeUnavailable(err);
    console.error("Error deriving image keywords:", err instanceof Error ? err.message : String(err));
    return [];
  }
}

/** Identifies a photo regardless of its query string: Unsplash adds
 * per-search tracking parameters, so one photo has many URLs. */
export function photoKey(url: string): string {
  return url.split("?")[0];
}

/**
 * Best-effort: throws only when Claude itself is unavailable. Tries each
 * phrase in order and returns the first unused photo that fits the story, or
 * null, in which case the app shows the category icon. There is deliberately
 * no category-name fallback search: "Politics" says nothing about the story.
 *
 * usedPhotos holds the photoKey of every photo on another live story, so two
 * stories don't end up with the same one. This function adds its pick itself,
 * reserving each candidate before the (slow) check so that concurrent callers
 * sharing the set can't both choose it.
 */
export async function findStoryImage(
  keywordPhrases: string[],
  story: PhotoStory,
  usedPhotos: Set<string>,
): Promise<string | null> {
  if (!process.env.PEXELS_API_KEY && !process.env.UNSPLASH_ACCESS_KEY) return null;

  const tried = new Set<string>();

  for (const phrase of keywordPhrases) {
    let checksForPhrase = 0;
    for (const candidate of await searchCandidates(phrase)) {
      if (tried.size >= MAX_VISION_CHECKS) return null;
      if (checksForPhrase >= MAX_CHECKS_PER_PHRASE) break;
      const key = photoKey(candidate);
      if (usedPhotos.has(key) || tried.has(key)) continue;

      tried.add(key);
      usedPhotos.add(key);
      checksForPhrase++;
      if (await photoFitsStory(candidate, story)) return candidate;
      usedPhotos.delete(key);
    }
  }

  return null;
}
