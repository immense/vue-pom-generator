import { expect, test, type Page } from "@playwright/test";

import { OVERLAY_AVOID_PADDING } from "../../class-generation/overlay-geometry";
import { __internal } from "../../plugin/runtime/annotator/client";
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
  expect(await page.evaluate(key => localStorage.getItem(key), __internal.toolbarPositionStorageKey)).toBeNull();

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
  expect(await page.evaluate(key => JSON.parse(localStorage.getItem(key)!), __internal.toolbarPositionStorageKey)).toEqual({ left: x, top: y });
});

/** Wait for the initial scan so it cannot mask a missed layout change. */
async function addComposer(page: Page, content: string) {
  const toolbar = page.locator(".vpg-annotator-toolbar");
  const initial = (await toolbar.boundingBox())!;
  await page.evaluate((html) => {
    const composer = document.createElement("footer");
    composer.style.cssText = "position:fixed; right:20px; bottom:20px; width:300px; height:70px";
    composer.innerHTML = html;
    document.body.append(composer);
  }, content);
  const top = async () => (await toolbar.boundingBox())!.y;
  await expect.poll(top).toBeLessThan(initial.y);
  return { top, initial };
}

test("suspends pending placement while the handle is held and resumes on release without a drag", async ({ page }) => {
  await page.locator("main").evaluate(element => element.remove());
  const { top, initial } = await addComposer(page, "<button>Send</button>");
  const heldTop = await top();
  await page.locator(".vpg-annotator-toolbar-handle").hover();
  await page.clock.install({ time: 0 });
  await page.clock.pauseAt(1000);
  await page.locator("footer").evaluate(element => element.remove());
  await page.mouse.down();
  await page.clock.fastForward(500);
  expect(await top()).toBe(heldTop);
  await page.mouse.up();
  await expect.poll(top).toBe(initial.y);
  expect(await page.evaluate(key => localStorage.getItem(key), __internal.toolbarPositionStorageKey)).toBeNull();
});

test("responds to root classes and input type changes", async ({ page }) => {
  await page.addStyleTag({ content: "html.closed footer { display: none }" });
  const { top, initial } = await addComposer(page, "<input>");
  await page.evaluate(() => document.documentElement.classList.add("closed"));
  await expect.poll(top).toBe(initial.y);
  await page.evaluate(() => document.documentElement.classList.remove("closed"));
  await expect.poll(top).toBeLessThan(initial.y);
  const input = page.locator("footer input");
  await input.evaluate(element => element.setAttribute("type", "hidden"));
  await expect.poll(top).toBe(initial.y);
  await input.evaluate(element => element.setAttribute("type", "text"));
  await expect.poll(top).toBeLessThan(initial.y);
});

test("tracks links and editable regions as they become interactive", async ({ page }) => {
  const { top, initial } = await addComposer(page, '<a href="#">Draft</a>');
  const link = page.locator("footer a");
  await link.evaluate(element => element.removeAttribute("href"));
  await expect.poll(top).toBe(initial.y);
  await link.evaluate(element => element.setAttribute("contenteditable", "true"));
  await expect.poll(top).toBeLessThan(initial.y);
});

test("tracks application state attributes and text reflow in place", async ({ page }) => {
  await page.addStyleTag({ content: 'footer[data-state="closed"] { display: none }' });
  const { top, initial } = await addComposer(page, '<div style="white-space:pre">Draft</div><button>Send</button>');
  const footer = page.locator("footer");
  await footer.evaluate(element => element.setAttribute("data-state", "closed"));
  await expect.poll(top).toBe(initial.y);
  await footer.evaluate(element => element.setAttribute("data-state", "open"));
  await expect.poll(top).toBeLessThan(initial.y);
  await footer.locator("div").evaluate((element) => {
    element.firstChild!.nodeValue = "Line\n".repeat(10);
  });
  await expect.poll(top).toBe(initial.y);
});

test("tracks CSS visibility driven by focus and checkbox state", async ({ page }) => {
  await page.addStyleTag({ content: `
    footer input { position: fixed; left: 10px; top: 10px }
    footer:focus-within button, footer input:checked + button { display: none }
  ` });
  const { top, initial } = await addComposer(page, '<input type="checkbox"><button>Send</button>');
  const toggle = page.locator("footer input");
  await toggle.focus();
  await expect.poll(top).toBe(initial.y);
  await toggle.blur();
  await expect.poll(top).toBeLessThan(initial.y);
  await toggle.evaluate((input: HTMLInputElement) => input.click());
  await expect.poll(top).toBe(initial.y);
});

test("rechecks controls when an image finishes loading", async ({ page }) => {
  const { top, initial } = await addComposer(page, '<img style="display:block"><button>Send</button>');
  await page.locator("footer img").evaluate((image: HTMLImageElement) => {
    image.src = 'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" width="1" height="100"/>';
  });
  await expect.poll(top).toBe(initial.y);
});

test("rechecks controls when a CSS animation finishes", async ({ page }) => {
  await page.addStyleTag({ content: `
    @keyframes slide { to { transform: translateY(-200px) } }
    footer { animation: slide 1s paused forwards }
  ` });
  const { top, initial } = await addComposer(page, "<button>Send</button>");
  await page.locator("footer").evaluate(element => element.getAnimations()[0].finish());
  await expect.poll(top).toBe(initial.y);
});

test("reserves only the visible part of a control in a scroll container", async ({ page }) => {
  const { top, initial } = await addComposer(page, '<button style="height:140px; width:100%">Send</button>');
  const footer = page.locator("footer");
  await footer.evaluate((element) => {
    element.style.bottom = "30px";
    element.style.overflow = "auto";
    element.scrollTop = 70;
  });
  const visibleTop = (await footer.boundingBox())!.y;
  await expect.poll(top).toBe(visibleTop - initial.height - OVERLAY_AVOID_PADDING);
  await footer.evaluate((element) => {
    element.style.bottom = "100px";
    element.style.height = "20px";
    element.firstElementChild!.setAttribute("style", "margin-top:40px; height:60px; width:100%");
    element.scrollTop = 0;
  });
  await expect.poll(top).toBe(initial.y);
});
