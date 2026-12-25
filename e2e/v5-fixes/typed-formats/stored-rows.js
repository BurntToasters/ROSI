import fs from "node:fs";
import path from "node:path";

export const storedUrl = (name) => `https://example.com/stored-${name}`;

/** Stored request snapshots, each with what a fresh start must make of it. */
export function storedCases(downloads, dataDir) {
  const output = { outputPath: downloads };
  return [
    {
      name: "legacy",
      request: {
        ...output,
        url: "https://example.com/replaced-by-the-row-url",
        profile: "audio",
        profileEnabled: false,
        ffmpegPath: path.join(dataDir, "gone", "ffmpeg"),
        playlist: { mode: "all", start: null },
        bestQuality: null,
        unknown: 1,
      },
      kept: { ...output, profile: "compatible", playlist: { mode: "all" } },
    },
    {
      name: "ffmpeg-type",
      request: { ...output, ffmpegPath: 5 },
      kept: output,
    },
    {
      name: "null-ffmpeg",
      request: { ...output, ffmpegPath: null, bestQuality: true },
      kept: { ...output, bestQuality: true },
    },
    {
      name: "bad-profile",
      request: { ...output, profile: "bogus", ffmpegPath: "ffmpeg" },
    },
    { name: "bad-flag", request: { ...output, profileEnabled: "no" } },
    { name: "array", request: [] },
    { name: "text", request: "x" },
  ];
}

/**
 * Write an activity history for the next app start. Only the activity file
 * survives this app's exit: the queue is saved again on every shutdown.
 */
export function seedStoredActivity(dataDir, downloads) {
  const items = storedCases(downloads, dataDir).map(({ name, request }) => ({
    id: name,
    url: storedUrl(name),
    owner: "manual",
    outcome: "success",
    statusMessage: "Download completed.",
    startedAt: 1,
    completedAt: 2,
    request,
  }));
  fs.writeFileSync(
    path.join(dataDir, "download-activity.json"),
    JSON.stringify({ schemaVersion: 1, items }),
  );
}
