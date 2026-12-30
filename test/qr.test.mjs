// QR encoder checks against published reference values. A full decode is
// done by the browser test (OpenCV) since no decoder is installed here.
import { test } from "node:test";
import assert from "node:assert/strict";
import { qrMatrix, qrSvg } from "../src/qr.js";

test("capacity picks the right version (byte mode, ECC M)", () => {
  assert.equal(qrMatrix("a".repeat(14)).version, 1); // V1-M holds 14 bytes
  assert.equal(qrMatrix("a".repeat(15)).version, 2);
  assert.equal(qrMatrix("a".repeat(62)).version, 4); // V4-M holds 62
  assert.equal(qrMatrix("a".repeat(63)).version, 5);
  assert.equal(qrMatrix("a".repeat(213)).version, 10); // V10-M holds 213
  assert.throws(() => qrMatrix("a".repeat(214)));
});

test("structure: size, finder patterns, timing, dark module", () => {
  const { modules: m, version } = qrMatrix("https://biavoibo.vercel.app/?join=AB2Z#p=abcdefghijklmnopqrstuvwx&l=en");
  const size = version * 4 + 17;
  assert.equal(m.length, size);
  // finder centers are dark, ring at distance 2 is light
  for (const [x, y] of [[3, 3], [size - 4, 3], [3, size - 4]]) {
    assert.equal(m[y][x], true);
    assert.equal(m[y][x + 2], false);
    assert.equal(m[y][x + 3], true);
  }
  for (let i = 8; i < size - 8; i++) assert.equal(m[6][i], i % 2 === 0);
  assert.equal(m[size - 8][8], true);
});

test("Reed–Solomon matches the published 'HELLO WORLD' 1-M vector", async () => {
  // thonky.com QR tutorial: data codewords for "HELLO WORLD" (alphanumeric,
  // version 1-M) and their 10 error-correction codewords
  const { _internal } = await import("../src/qr.js");
  const data = [32, 91, 11, 120, 209, 114, 220, 77, 67, 64, 236, 17, 236, 17, 236, 17];
  assert.deepEqual(_internal.rsRemainder(data, _internal.rsDivisor(10)), [196, 35, 39, 119, 235, 215, 231, 226, 93, 23]);
});

test("svg output", () => {
  const s = qrSvg("hello", { border: 2 });
  assert.match(s, /^<svg [^>]*viewBox="0 0 25 25"/);
});
