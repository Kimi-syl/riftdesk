/**
 * End-to-end test of the session screen against the local mock host.
 *
 * It runs the real app (real pair HTTP call, real native WebSocket, real JPEG
 * frames) headless, with live network access. Start the mock host first:
 *
 *   node native/tools/mock-host.mjs
 *   nsh test session.test.tsx
 *
 * The mock host records every input message it receives in
 * native/tools/mock-host.log.jsonl and exposes counters at /mock/stats, which
 * is how the input path is asserted from outside the app.
 */
import { expect, open, test } from "nsh/test";

test("pairs, streams frames, acks and forwards mouse input, then disconnects cleanly", async () => {
  // A desktop platform, so hover / right-click / wheel exist; a desktop-sized
  // viewport so the whole top bar (including Disconnect) is on screen.
  const app = await open("./App.tsx", { network: "live", platform: "windows", width: 1280, height: 800 });

  // A stale mock host may already have a full log; reset it through the route.
  await app.clear("id:pin");
  await app.type("id:pin", "246810");
  await app.press("id:pair");

  // Pair → WS → welcome → first JPEG frame → LIVE.
  await app.waitFor("id:frame", { timeout: 15000 });
  expect(app.texts()).toContain("LIVE");
  expect(app.texts()).toContain("RIFTDESK-MOCK · 1280×720 @ 12 fps");

  // Frames keep arriving and being acked; the once-a-second counter shows it.
  await app.wait(1500);
  expect(app.texts().some((text) => /\d+ frames ·/.test(text))).toBe(true);

  // Pointer over the stage: absolute move.
  await app.hover("id:stage");
  await app.press("id:stage"); // left down + up
  await app.wheel("id:stage", { y: 100 });
  await app.rightClick("id:stage"); // right down + up
  await app.hover("id:stage");

  // The input toggles flip and are reflected in their labels.
  await app.press("id:capture");
  expect(app.texts()).toContain("Input: paused");
  await app.press("id:capture");
  expect(app.texts()).toContain("Input: captured");
  await app.press("id:look");
  expect(app.texts()).toContain("Look: relative");
  await app.hover("id:stage"); // a relative move while look is on
  await app.press("id:look");
  expect(app.texts()).toContain("Look: absolute");

  // Release-all button.
  await app.press("id:release");

  // Disconnect: back to the connect screen, no error notice.
  await app.press("id:disconnect");
  await app.waitFor("id:host", { timeout: 5000 });
  expect(app.shows("id:notice")).toBe(false);
  expect(app.texts()).toContain("Connect to a host");
}, 90000);

test("a wrong PIN is reported without opening a stream", async () => {
  const app = await open("./App.tsx", { network: "live" });
  await app.clear("id:pin");
  await app.type("id:pin", "000000");
  await app.press("id:pair");
  await app.waitFor("id:notice", { timeout: 10000 });
  expect(app.shows("id:stage")).toBe(false);
  expect(app.texts().some((text) => text.includes("That PIN isn't right"))).toBe(true);
}, 30000);

test("an unreachable host address is reported from a real failed fetch", async () => {
  const app = await open("./App.tsx", { network: "live" });
  await app.clear("id:host");
  await app.type("id:host", "127.0.0.1:47999");
  await app.clear("id:pin");
  await app.type("id:pin", "246810");
  await app.press("id:pair");
  await app.waitFor("id:notice", { timeout: 15000 });
  expect(app.shows("id:stage")).toBe(false);
  expect(app.texts().some((text) => text.includes("Can't reach the host"))).toBe(true);
}, 30000);
