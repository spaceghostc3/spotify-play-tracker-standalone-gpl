/*
 * Spotify Play Tracker - tracks your Spotify listening history, with full
 * per-playlist session reports.
 * Copyright (C) 2026 Robert W Dreyer
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program.  If not, see <https://www.gnu.org/licenses/>.
 */

// Track metadata for the Spotify Play Tracker.
//
// The Spotify now-playing payload carries no album artwork, so cover
// art originally came from Spotify's public oEmbed endpoint:
//   GET https://open.spotify.com/oembed?url=<track page URL>
// returns JSON with a `thumbnail_url` (300x300).
//
// Since 2026-12-18 Spotify has also been stripping the track metadata
// itself from now-playing responses (seen live on the hosted version's
// connector feed: the item carries only its URI/URL and duration_ms 0,
// no name, no artists — exactly what an ad break used to look like, so
// real tracks were misread as ads and nothing was logged). The fix
// resolves the missing metadata from the track's public page: its Open
// Graph / music meta tags (og:title, music:musician_description,
// og:image) still carry the title, artist names, and cover art even
// when oEmbed returns an empty title. oEmbed remains as a fallback for
// title and thumbnail.
//
// The returned thumbnail URL is stored on the play row and rendered as
// an <img src>, so it is host-checked here first: only https URLs on
// Spotify's image CDNs — i.scdn.co and the image-cdn-*.spotifycdn.com
// mirrors — pass; anything else becomes null and the row renders its
// typographic tile. Title/artists are length-capped to match the
// action boundary's free-text cap. Every field is best-effort: a
// failed lookup returns nulls and the caller falls back gracefully.

// Kept in sync with the same check in actions.ts.
export function isSpotifyArtworkUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "https:") return false;
    const host = parsed.hostname;
    return host.endsWith(".scdn.co") || host.endsWith(".spotifycdn.com");
  } catch {
    return false;
  }
}

const TEXT_CAP = 1000;

function cleanText(value: string | null | undefined): string | null {
  if (!value) return null;
  const trimmed = value.trim().slice(0, TEXT_CAP);
  return trimmed ? trimmed : null;
}

// Meta tag attribute values are HTML-escaped (&amp;, &#x27;, &quot;,
// numeric entities). Decode the common forms so titles and artist
// names store as plain text.
function decodeHtmlEntities(value: string): string {
  return value
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) =>
      String.fromCodePoint(parseInt(hex, 16)),
    )
    .replace(/&#(\d+);/g, (_, dec: string) =>
      String.fromCodePoint(parseInt(dec, 10)),
    )
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

// All <meta> tags with the given property/name, content values decoded.
// Attribute order varies, so each tag is matched whole and its content
// attribute extracted separately.
function metaContents(html: string, key: string): string[] {
  const out: string[] = [];
  const tagRe = /<meta\b[^>]*>/gi;
  let tag: RegExpExecArray | null;
  while ((tag = tagRe.exec(html)) !== null) {
    const text = tag[0];
    const keyMatch = text.match(/\b(?:property|name)\s*=\s*["']([^"']+)["']/i);
    if (!keyMatch || keyMatch[1] !== key) continue;
    const contentMatch = text.match(/\bcontent\s*=\s*["']([^"']*)["']/i);
    if (contentMatch?.[1]) out.push(decodeHtmlEntities(contentMatch[1]));
  }
  return out;
}

export interface TrackMetadata {
  title: string | null;
  // Artist names joined with ", ", matching the plays table shape.
  artists: string | null;
  thumbnailUrl: string | null;
}

export async function fetchTrackMetadata(
  spotifyUrl: string,
): Promise<TrackMetadata> {
  let trackUrl: string;
  try {
    const parsed = new URL(spotifyUrl);
    if (parsed.hostname !== "open.spotify.com") {
      return { title: null, artists: null, thumbnailUrl: null };
    }
    trackUrl = `${parsed.origin}${parsed.pathname}`;
  } catch {
    return { title: null, artists: null, thumbnailUrl: null };
  }

  let title: string | null = null;
  let artists: string | null = null;
  let thumbnailUrl: string | null = null;

  // Primary: the track page's meta tags. og:title is the track title;
  // one music:musician_description per credited artist; og:image is
  // the cover art. (og:description's first segment is the lead
  // artist, used only if no musician tags are present.)
  try {
    const res = await fetch(trackUrl, {
      headers: { accept: "text/html" },
      signal: AbortSignal.timeout(15000),
    });
    if (res.ok) {
      const html = await res.text();
      title = cleanText(metaContents(html, "og:title")[0]);
      const musicians = metaContents(html, "music:musician_description")
        .map((name) => cleanText(name))
        .filter((name): name is string => name !== null);
      if (musicians.length > 0) {
        artists = cleanText(musicians.join(", "));
      } else {
        const description = metaContents(html, "og:description")[0];
        if (description) {
          artists = cleanText(description.split(" · ")[0]);
        }
      }
      const image = metaContents(html, "og:image")[0];
      if (image && isSpotifyArtworkUrl(image)) thumbnailUrl = image;
    }
  } catch {
    // Fall through to oEmbed.
  }

  // Fallback: oEmbed title/thumbnail, for anything the page meta did
  // not provide.
  if (title === null || thumbnailUrl === null) {
    try {
      const res = await fetch(
        `https://open.spotify.com/oembed?url=${encodeURIComponent(trackUrl)}`,
        {
          headers: { accept: "application/json" },
          signal: AbortSignal.timeout(15000),
        },
      );
      if (res.ok) {
        const data: unknown = await res.json();
        if (data !== null && typeof data === "object") {
          const record = data as Record<string, unknown>;
          if (title === null && typeof record.title === "string") {
            title = cleanText(record.title);
          }
          if (
            thumbnailUrl === null &&
            typeof record.thumbnail_url === "string" &&
            isSpotifyArtworkUrl(record.thumbnail_url)
          ) {
            thumbnailUrl = record.thumbnail_url;
          }
        }
      }
    } catch {
      // Metadata is best-effort: whatever resolved above stands.
    }
  }

  return { title, artists, thumbnailUrl };
}
