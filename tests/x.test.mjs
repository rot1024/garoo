// Run with Node 22.6+ using --experimental-strip-types.
import assert from "node:assert/strict";
import test from "node:test";
import { getPost } from "../src/providers/x.ts";

const url = "https://x.com/author/status/123";
const keys = { TWITTERAPI_IO_KEY: "old", BLIPBIRD_API_KEY: "new" };

test("saving an X link keeps its gallery identity and media across providers", async (t) => {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (input, init) => {
    calls.push([input, init.headers["X-API-Key"]]);
    assert.equal(init.redirect, "error");
    return Response.json({ tweets: [{
      id: "123",
      text: "post",
      createdAt: "Tue Mar 21 20:50:14 +0000 2006",
      extendedEntities: { media: [{
        type: "video",
        video_info: { variants: [{ content_type: "video/mp4", url: "https://example.com/a.mp4" }] },
      }] },
    }] });
  });
  const post = await getPost({ ...keys, X_POST_PROVIDER: "blipbird" }, url);
  assert.equal(post.provider, "twitter");
  assert.equal(post.url, url);
  assert.equal(post.media[0].url, "https://example.com/a.mp4");
  assert.deepEqual(await getPost(keys, url), post);
  assert.deepEqual(calls, [
    ["https://api.blipbird.com/twitter/tweets?tweet_ids=123", "new"],
    ["https://api.twitterapi.io/twitter/tweets?tweet_ids=123", "old"],
  ]);
});

test("no fallback to the old key, no storage of a mismatched post", async (t) => {
  const request = t.mock.method(globalThis, "fetch", async () =>
    Response.json({ tweets: [{ id: "456" }] })
  );
  const env = { X_POST_PROVIDER: "blipbird", TWITTERAPI_IO_KEY: "old" };
  await assert.rejects(getPost(env, url), /BLIPBIRD_API_KEY/);
  assert.equal(request.mock.callCount(), 0);
  await assert.rejects(getPost({ ...env, ...keys }, url), /Post not found/);
  assert.equal(request.mock.callCount(), 1);
});
