/**
 * Headless tests for the RiftDesk Native Shell (no network, no native window).
 * Run: nsh test
 */
import { expect, open, test } from "nsh/test";

const PAIR_URL = "POST http://127.0.0.1:47800/api/pair";

test("renders the connect screen with the host defaults", async () => {
  const app = await open("./App.tsx", { network: null });
  expect(app.texts()).toContain("Connect to a host");
  expect(app.texts()).toContain("RiftDesk");
  expect(app.shows("id:pair")).toBe(true);
  expect(app.value("id:host")).toBe("http://127.0.0.1:47800");
  expect(app.value("id:pin")).toBe("");
  expect(app.value("id:device")).toBe("RiftDesk Native");
});

test("asks for a 6-digit PIN before touching the network", async () => {
  const app = await open("./App.tsx", { network: null });
  await app.type("id:pin", "12");
  await app.press("id:pair");
  expect(app.texts()).toContain("Enter the 6-digit PIN shown on the host PC.");
  // Still on the connect screen.
  expect(app.shows("id:host")).toBe(true);
  expect(app.shows("id:stage")).toBe(false);
});

test("rejects a malformed host address", async () => {
  const app = await open("./App.tsx", { network: null });
  await app.type("id:host", "not a host");
  await app.type("id:pin", "246810");
  await app.press("id:pair");
  expect(app.texts()).toContain("Enter the host address, for example http://192.168.1.20:47800.");
});

test("shows the host's invalid-PIN message", async () => {
  const app = await open("./App.tsx", {
    network: {
      [PAIR_URL]: { status: 401, headers: { "content-type": "application/json" }, body: JSON.stringify({ error: "invalid_pin" }) },
    },
  });
  await app.type("id:pin", "000000");
  await app.press("id:pair");
  await app.waitFor("id:notice");
  expect(app.texts()).toContain("That PIN isn't right. Check the 6-digit PIN on the host PC.");
  expect(app.value("id:pin")).toBe("000000");
});

test("shows the rate-limit message with the retry delay", async () => {
  const app = await open("./App.tsx", {
    network: {
      [PAIR_URL]: {
        status: 429,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ error: "rate_limited", retryAfterSeconds: 42 }),
      },
    },
  });
  await app.type("id:pin", "246810");
  await app.press("id:pair");
  await app.waitFor("id:notice");
  expect(app.texts()).toContain("Too many attempts. Try again in 42 seconds.");
});

test("pairs, enters the session screen and reports an unreachable stream", async () => {
  // Pair answers with a token; nothing listens on 47801, so the stream connect fails.
  const app = await open("./App.tsx", {
    network: {
      "POST http://127.0.0.1:47801/api/pair": {
        status: 200,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token: "spike-token", expiresAt: Date.now() + 60000 }),
      },
    },
  });
  await app.clear("id:host");
  await app.type("id:host", "http://127.0.0.1:47801");
  await app.type("id:pin", "246810");
  await app.press("id:pair");
  await app.waitFor("id:status");
  expect(app.shows("id:stage")).toBe(true);
  expect(app.texts()).toContain("CONNECTING");
  // The failed stream connect brings us back to the connect screen with a notice.
  await app.waitFor("id:notice");
  expect(app.shows("id:stage")).toBe(false);
  expect(app.texts()).toContain("Could not open the stream to the host. Is the host still running?");
});
