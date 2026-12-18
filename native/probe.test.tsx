import { expect, open, test } from "nsh/test";

test("disconnect press after look toggles", async () => {
  const app = await open("./App.tsx", { network: "live", platform: "windows", width: 1280, height: 800 });
  await app.clear("id:pin");
  await app.type("id:pin", "246810");
  await app.press("id:pair");
  await app.waitFor("id:frame", { timeout: 15000 });
  await app.wait(1500);
  const snap = (label: string) => console.log(label + " :: " + app.texts().filter((t) => t.length < 40).join(" | "));
  await app.hover("id:stage");
  await app.press("id:stage");
  await app.wheel("id:stage", { y: 100 });
  await app.rightClick("id:stage");
  await app.hover("id:stage");
  await app.press("id:capture");
  await app.press("id:capture");
  await app.press("id:look");
  snap("look on");
  await app.hover("id:stage");
  snap("hover with look");
  await app.press("id:look");
  snap("look off");
  await app.press("id:release");
  snap("released");
  await app.press("id:disconnect");
  await app.wait(2500);
  snap("after disconnect");
}, 120000);
