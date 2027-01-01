import { expect, test } from "@playwright/test";

import { useAnnotatorFixture } from "./annotator-fixture";

useAnnotatorFixture("/tests/playwright/fixtures/annotator/index.html");

test("moves clear of a late composer and follows the viewport without saving an automatic placement", async ({ page }) => {
  const toolbar = page.locator(".vpg-annotator-toolbar");
  const originalSize = page.viewportSize()!;
  const initial = (await toolbar.boundingBox())!;
  await page.evaluate(() => {
    const input = document.createElement("textarea");
    input.setAttribute("aria-label", "Message");
    input.style.cssText = "position:fixed; right:0; bottom:0; width:430px; height:120px";
    document.body.append(input);
  });
  const input = page.getByRole("textbox", { name: "Message" });
  const clearOfInput = async () => {
    const box = (await toolbar.boundingBox())!;
    return box.y + box.height <= (await input.boundingBox())!.y;
  };
  await expect.poll(clearOfInput).toBe(true);
  await input.click({ timeout: 2000 });
  await expect(input).toBeFocused();

  await page.setViewportSize({ width: 640, height: 560 });
  await expect(toolbar).toBeInViewport({ ratio: 1 });
  await expect.poll(clearOfInput).toBe(true);
  await input.click({ timeout: 2000 });
  expect(await page.evaluate(() => localStorage.getItem("vpg-annotator-toolbar-position"))).toBeNull();

  await input.evaluate(element => element.remove());
  await page.setViewportSize(originalSize);
  await expect.poll(() => toolbar.boundingBox()).toEqual(initial);
});

test("keeps a drag across reloads until the user chooses automatic placement again", async ({ page }) => {
  const toolbar = page.locator(".vpg-annotator-toolbar");
  const initial = (await toolbar.boundingBox())!;
  const handle = page.locator(".vpg-annotator-toolbar-handle");
  await handle.hover();
  await page.mouse.down();
  await page.mouse.move(420, 450, { steps: 5 });
  await page.mouse.up();
  const pinned = await toolbar.boundingBox();
  expect(pinned).not.toEqual(initial);
  await page.reload();
  await expect.poll(() => toolbar.boundingBox()).toEqual(pinned);

  await page.getByRole("button", { name: "Annotator settings" }).click();
  await page.getByRole("button", { name: "Use automatic position" }).click({ timeout: 2000 });
  await expect.poll(() => toolbar.boundingBox()).toEqual(initial);
  await page.reload();
  await expect.poll(() => toolbar.boundingBox()).toEqual(initial);
});

test("avoids marked regions only while visible and ignores its own panels", async ({ page }) => {
  const toolbar = page.locator(".vpg-annotator-toolbar");
  const initial = (await toolbar.boundingBox())!;
  await page.evaluate(() => {
    const panel = document.createElement("aside");
    panel.setAttribute("data-callout-avoid", "");
    panel.style.cssText = "position:fixed; right:0; top:0; height:100%; width:400px";
    document.body.append(panel);
  });
  await expect.poll(async () => (await toolbar.boundingBox())!.x).toBeLessThan(initial.x);
  await page.locator("aside").evaluate(element => element.style.visibility = "hidden");
  await expect.poll(() => toolbar.boundingBox()).toEqual(initial);
  await page.getByRole("button", { name: "Annotator settings" }).click();
  await expect(page.getByRole("checkbox", { name: "Outline source elements" })).toBeVisible();
  expect(await toolbar.boundingBox()).toEqual(initial);
});

test("adjusts as a control scrolls underneath, and saves the displayed position after a drag past the edge", async ({ page }) => {
  const toolbar = page.locator(".vpg-annotator-toolbar");
  const initial = (await toolbar.boundingBox())!;
  await page.evaluate(() => {
    const control = document.createElement("button");
    control.textContent = "Save draft";
    control.style.cssText = "position:absolute; right:20px; top:110vh; width:200px; height:60px";
    document.body.append(control);
    document.body.style.height = "200vh";
    window.scrollTo(0, window.innerHeight * 0.1 + 80);
  });
  await expect.poll(async () => (await toolbar.boundingBox())!.y).toBeLessThan(initial.y);
  await page.evaluate(() => window.scrollTo(0, 0));
  await expect.poll(() => toolbar.boundingBox()).toEqual(initial);

  await page.locator(".vpg-annotator-toolbar-handle").hover();
  await page.mouse.down();
  await page.mouse.move(1, 1);
  await page.mouse.up();
  const { x, y } = (await toolbar.boundingBox())!;
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem("vpg-annotator-toolbar-position")!))).toEqual({ left: x, top: y });
});
