import assert from "node:assert/strict";
import http from "node:http";
import { waitForAppReady } from "../../helpers/app-bridge.js";
import { lookUpVideo, lookUpFormats } from "../../helpers/lookup.js";

// Wave 2 A11(c): yt-dlp stdout past the 10 MB cap is reported as truncated, and
// the format listing and video info return an error instead of parsing a cut
// buffer (src-tauri/src/media_info.rs). The inventory is
// e2e/v5-fixes/typed-formats/failure-modes.md ("A11c").
const TRUNCATED = /larger than 10 MB and could not be read/;

// A large HLS master. yt-dlp lists each variant from the master alone, so the
// listing is one long JSON document. 24 000 variants come to well over 10 MB.
function masterWithVariants(count) {
  const lines = ["#EXTM3U", "#EXT-X-VERSION:3"];
  for (let index = 0; index < count; index += 1) {
    lines.push(
      `#EXT-X-STREAM-INF:BANDWIDTH=${100_000 + index},RESOLUTION=640x360,CODECS="avc1.42c01e,mp4a.40.2"`,
      `v${index}.m3u8`,
    );
  }
  lines.push("");
  return lines.join("\n");
}

const SMALL_MASTER = [
  "#EXTM3U",
  "#EXT-X-VERSION:3",
  '#EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=1280x720,CODECS="avc1.64001f,mp4a.40.2"',
  "hi.m3u8",
  '#EXT-X-STREAM-INF:BANDWIDTH=128000,CODECS="mp4a.40.2"',
  "aud.m3u8",
  "",
].join("\n");

async function startMasterServer(masters) {
  const server = http.createServer((request, response) => {
    const body = masters[request.url?.split("?")[0] ?? ""];
    if (body === undefined) {
      response.writeHead(404).end();
      return;
    }
    response
      .writeHead(200, { "content-type": "application/vnd.apple.mpegurl" })
      .end(body);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

describe("V5 Wave 2 A11c: a truncated format listing is refused", () => {
  let server;

  before(async () => {
    server = await startMasterServer({
      "/large.m3u8": masterWithVariants(24_000),
      "/small.m3u8": SMALL_MASTER,
    });
    await waitForAppReady();
  });

  after(async () => {
    await server?.close();
  });

  it("refuses a format listing larger than the cap instead of parsing it", async () => {
    const response = await lookUpFormats(`${server.baseUrl}/large.m3u8`);
    assert.equal(response.ok, false, JSON.stringify(response).slice(0, 300));
    assert.match(
      String(response.error?.message ?? ""),
      TRUNCATED,
      JSON.stringify(response.error).slice(0, 300),
    );
  });

  it("refuses video information larger than the cap", async () => {
    const response = await lookUpVideo(`${server.baseUrl}/large.m3u8`);
    assert.equal(response.ok, false, JSON.stringify(response).slice(0, 300));
    assert.match(
      String(response.error?.message ?? ""),
      TRUNCATED,
      JSON.stringify(response.error).slice(0, 300),
    );
  });

  it("still lists a small format listing (control)", async () => {
    const response = await lookUpFormats(`${server.baseUrl}/small.m3u8`);
    assert.equal(response.ok, true, JSON.stringify(response).slice(0, 300));
    assert.ok(
      Array.isArray(response.data?.formats) && response.data.formats.length > 0,
      `no formats in ${JSON.stringify(response.data).slice(0, 200)}`,
    );
  });
});
