import { browser } from "@wdio/globals";
import { api } from "./app-bridge.js";

// Direct backend lookups for specs, with the ticket the renderer would send.

const STALE_PRIVACY = /cookie or proxy settings changed/;

/**
 * A spec that saves a cookie or proxy value itself can be ahead of the
 * renderer, which learns the new privacy epoch from an event. That refusal is
 * asked again with a newer ticket; every other reply is returned.
 */
async function lookUp(method, request) {
  const deadline = Date.now() + 5_000;
  for (;;) {
    const ticket = await browser.execute(() =>
      window.__ROSI_E2E__.modules.settings.settingsTicket(),
    );
    const reply = await api(method, { ...request, ticket });
    const stale =
      reply?.ok === false && STALE_PRIVACY.test(reply.error?.message ?? "");
    if (!stale || Date.now() > deadline) return reply;
    await browser.pause(100);
  }
}

/** Always a fresh lookup. `data` is the VideoInfo itself. */
export async function lookUpVideo(url, extra = {}) {
  const reply = await lookUp("lookUpVideo", {
    url,
    cache: "refresh",
    ...extra,
  });
  return reply?.ok ? { ...reply, data: reply.data.info } : reply;
}

export function lookUpFormats(url, extra = {}) {
  return lookUp("lookUpFormats", { url, ...extra });
}
