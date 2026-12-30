// src/analytics.js: off without a key; batches to PostHog with the device id.
import { test } from "node:test";
import assert from "node:assert/strict";

const sent = [];
globalThis.window = { addEventListener() {}, matchMedia: () => ({ matches: false }) };
globalThis.document = { addEventListener() {}, visibilityState: "visible" };
globalThis.location = { search: "", origin: "https://example.test", pathname: "/" };
Object.defineProperty(globalThis, "navigator", {
  value: { userAgent: "node", language: "en", sendBeacon: (url, blob) => (beacons++, url.endsWith("/batch/") && blob.type === "text/plain") },
  configurable: true,
});
let beacons = 0;
globalThis.fetch = async (url, init) => (sent.push({ url, body: JSON.parse(init.body) }), new Response("{}"));

const A = await import("../src/analytics.js");

test("nothing is sent without a key; queued events go out once a key arrives", () => {
  A.track("early", { a: 1 });
  A.flush();
  assert.equal(sent.length, 0);
  A.initAnalytics({ key: "phc_test", host: "https://us.i.posthog.com/" }, "dev-123", { gate: "on" });
  A.track("utterance", { dir: "en", src_chars: 12, dst_chars: 15 });
  A.flush();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].url, "https://us.i.posthog.com/batch/");
  assert.equal(sent[0].body.api_key, "phc_test");
  const [early, utt] = sent[0].body.batch;
  assert.equal(early.event, "early");
  assert.equal(early.properties.distinct_id, "dev-123");
  assert.equal(utt.properties.gate, "on");
  assert.equal(utt.properties.src_chars, 12);
  assert.ok(!JSON.stringify(sent[0].body).includes("src:"), "no transcript text");
});

test("a flush while leaving uses sendBeacon (text/plain), not fetch", () => {
  const before = sent.length;
  A.track("session_ended", { reason: "pagehide" });
  A.flush(true);
  assert.equal(beacons, 1);
  assert.equal(sent.length, before);
});
