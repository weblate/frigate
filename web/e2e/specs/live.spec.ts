/**
 * Live page tests -- CRITICAL tier.
 *
 * Dashboard grid, single-camera controls, feature toggles (with WS
 * frame assertions), context menu, birdseye, and mobile layout.
 * Also absorbs the PTZ preset-dropdown regression tests from the
 * now-deleted ptz-overlay.spec.ts.
 */

import { test, expect } from "../fixtures/frigate-test";
import { LivePage } from "../pages/live.page";
import { installWsFrameCapture, waitForWsFrame } from "../helpers/ws-frames";
import {
  expectBodyInteractive,
  waitForBodyInteractive,
} from "../helpers/overlay-interaction";
import { BASE_CONFIG } from "../fixtures/mock-data/config";

const PTZ_CAMERA = "front_door";
const PRESET_NAMES = ["home", "driveway", "front_porch"];

// Matches a still-image request for any camera, e.g.
// /api/front_door/latest.webp?height=360&cache=123.
const WEBP_REQUEST_PATTERN = /\/api\/[^/]+\/latest\.webp(\?|$)/;

/** Clone the front_door fixture camera `count` times under new names, so a
 * dashboard test can force more camera cards than fit in a small viewport. */
function extraCameraOverrides(count: number): Record<string, unknown> {
  const template = BASE_CONFIG.cameras.front_door;
  const cameras: Record<string, unknown> = {};

  for (let i = 0; i < count; i++) {
    const name = `extra_cam_${i}`;
    cameras[name] = {
      ...template,
      name,
      friendly_name: null,
      ui: { ...template.ui, order: template.ui.order + i + 1 },
      live: { ...template.live, streams: { [name]: name } },
    };
  }

  return cameras;
}

test.describe("Live Dashboard @critical", () => {
  test("every configured camera renders on the dashboard", async ({
    frigateApp,
  }) => {
    await frigateApp.goto("/");
    const live = new LivePage(frigateApp.page, !frigateApp.isMobile);
    for (const cam of ["front_door", "backyard", "garage"]) {
      await expect(live.cameraCard(cam)).toBeVisible({ timeout: 10_000 });
    }
  });

  test("clicking a camera card opens the single-camera view via hash", async ({
    frigateApp,
  }) => {
    await frigateApp.goto("/");
    const live = new LivePage(frigateApp.page, !frigateApp.isMobile);
    await live.cameraCard("front_door").first().click({ timeout: 10_000 });
    await expect(frigateApp.page).toHaveURL(/#front_door/);
  });

  test("birdseye route renders without crash", async ({ frigateApp }) => {
    await frigateApp.goto("/#birdseye");
    await expect(frigateApp.page.locator("body")).toBeVisible();
    await expect(frigateApp.page.locator("#pageRoot")).toBeVisible();
  });

  test("empty group shows fallback content", async ({ frigateApp }) => {
    await frigateApp.page.goto("/?group=nonexistent");
    await frigateApp.page.waitForSelector("#pageRoot", { timeout: 10_000 });
    await expect(frigateApp.page.locator("#pageRoot")).toBeVisible();
  });
});

/** Parsed `<camera>/latest.webp?height=N` request, or null if the URL
 * doesn't match that shape. */
function parseWebpRequest(
  url: string,
): { camera: string; height: string | null } | null {
  const match = new URL(url).pathname.match(/\/api\/([^/]+)\/latest\.webp$/);
  if (!match) {
    return null;
  }
  return {
    camera: match[1],
    height: new URL(url).searchParams.get("height"),
  };
}

test.describe("Live Dashboard still-image requests @critical", () => {
  test("requests each visible camera's still image at one stable height and skips off-screen cameras", async ({
    frigateApp,
  }) => {
    // Force a viewport short enough that only some of the camera grid is
    // on-screen at first render, exercising both the resolved-height gate (no
    // camera should ever fire two DIFFERENT-height latest.webp requests) and
    // the off-screen skip (a camera below the fold should fire zero requests).
    await frigateApp.page.setViewportSize({ width: 800, height: 400 });

    await frigateApp.api.install({
      config: { cameras: extraCameraOverrides(6) },
    });

    const webpRequests: string[] = [];
    frigateApp.page.on("request", (request) => {
      if (WEBP_REQUEST_PATTERN.test(request.url())) {
        webpRequests.push(request.url());
      }
    });

    await frigateApp.goto("/");

    // This test asserts an UPPER bound on request count per camera (no
    // duplicate fetch at a different height), which a condition-based wait
    // can't express -- polling for "no more requests ever arrive" has no
    // stopping condition. Wait a bounded window long enough for the
    // resize/intersection observers and the resolved-height fallback timer
    // to settle, but well under the 30s still-reload interval so this only
    // captures the INITIAL load, not a periodic reload.
    await frigateApp.page.waitForTimeout(1_500); // e2e-lint-allow

    // Determine which camera cards are actually on-screen using the same
    // 50% intersection threshold the app itself uses to compute
    // `visibleCameras`, rather than hardcoding the grid's layout.
    const cameraVisibility = await frigateApp.page.$$eval(
      "[data-camera]",
      (elements) => {
        const viewportHeight = window.innerHeight;
        const viewportWidth = window.innerWidth;
        return elements.map((el) => {
          const rect = el.getBoundingClientRect();
          const visibleHeight =
            Math.min(rect.bottom, viewportHeight) - Math.max(rect.top, 0);
          const visibleWidth =
            Math.min(rect.right, viewportWidth) - Math.max(rect.left, 0);
          const totalArea = rect.height * rect.width;
          const visible =
            visibleHeight > 0 &&
            visibleWidth > 0 &&
            totalArea > 0 &&
            (visibleHeight * visibleWidth) / totalArea >= 0.5;
          return { name: el.getAttribute("data-camera"), visible };
        });
      },
    );

    const visibleCameraNames = cameraVisibility
      .filter((c) => c.visible)
      .map((c) => c.name);
    const offScreenCameraNames = cameraVisibility
      .filter((c) => !c.visible)
      .map((c) => c.name);

    // Sanity check that the shrunk viewport actually forced some cameras
    // off-screen -- otherwise this test isn't exercising the skip logic.
    expect(visibleCameraNames.length).toBeGreaterThanOrEqual(1);
    expect(offScreenCameraNames.length).toBeGreaterThanOrEqual(1);

    const parsedRequests = webpRequests
      .map(parseWebpRequest)
      .filter((r) => r !== null);

    // Off-screen cameras must fire zero still-image requests at initial
    // load, not merely fewer than the visible ones.
    for (const camera of offScreenCameraNames) {
      expect(parsedRequests.filter((r) => r.camera === camera)).toHaveLength(0);
    }

    // Each visible camera's still image is loaded via a "periodic cache"
    // pair: an initial bucketed fetch, then an immediate real-time refresh
    // once that loads. Both must use the same height. A request at the 360px
    // fallback height followed by one at the measured height would mean the
    // image was requested before the container's height resolved.
    for (const camera of visibleCameraNames) {
      const heights = parsedRequests
        .filter((r) => r.camera === camera)
        .map((r) => r.height);
      expect(heights).toHaveLength(2);
      expect(new Set(heights).size).toBe(1);
    }
  });
});

test.describe("Live Single Camera — desktop controls @critical", () => {
  test.skip(
    ({ frigateApp }) => frigateApp.isMobile,
    "Desktop-only header controls",
  );

  test("single-camera view shows Back and History buttons", async ({
    frigateApp,
  }) => {
    await frigateApp.goto("/#front_door");
    const live = new LivePage(frigateApp.page, true);
    await expect(live.backButton).toBeVisible({ timeout: 5_000 });
    await expect(live.historyButton).toBeVisible();
  });

  test("feature toggles render (at least 3)", async ({ frigateApp }) => {
    await frigateApp.goto("/#front_door");
    const live = new LivePage(frigateApp.page, true);
    // Wait for the single-camera header to render before counting toggles.
    await expect(live.backButton).toBeVisible({ timeout: 5_000 });
    await expect(live.featureToggles.first()).toBeVisible({ timeout: 5_000 });
    const count = await live.featureToggles.count();
    expect(count).toBeGreaterThanOrEqual(3);
  });

  test("clicking a feature toggle sends the matching WS frame", async ({
    frigateApp,
  }) => {
    await installWsFrameCapture(frigateApp.page);
    await frigateApp.goto("/#front_door");
    const live = new LivePage(frigateApp.page, true);
    // Wait for feature toggles to render (WS camera_activity must arrive first).
    await expect(live.activeFeatureToggles.first()).toBeVisible({
      timeout: 5_000,
    });
    const activeBefore = await live.activeFeatureToggles.count();
    expect(activeBefore).toBeGreaterThan(0);

    await live.activeFeatureToggles.first().click();

    // The toggle dispatches a frame on <camera>/<feature>/set — match on
    // front_door/ prefix + /set suffix (any feature).
    await waitForWsFrame(
      frigateApp.page,
      (frame) => frame.includes("front_door/") && frame.includes("/set"),
      {
        message:
          "feature toggle should dispatch a <camera>/<feature>/set frame",
      },
    );
  });

  test("keyboard shortcut f does not crash", async ({ frigateApp }) => {
    await frigateApp.goto("/");
    await frigateApp.page.keyboard.press("f");
    await expect(frigateApp.page.locator("body")).toBeVisible();
    // Note: headless Chromium rejects fullscreen requests without a user
    // gesture, so document.fullscreenElement cannot be asserted reliably
    // in e2e. We assert the keypress doesn't crash the app; real
    // fullscreen behavior is covered by manual testing.
  });

  test("settings gear opens a dropdown with Stream/Play menu items", async ({
    frigateApp,
  }) => {
    await frigateApp.goto("/#front_door");
    // Wait for the single-camera view to render — use the Back button
    // as a deterministic marker.
    const live = new LivePage(frigateApp.page, true);
    await expect(live.backButton).toBeVisible({ timeout: 10_000 });

    // The gear icon button is the last button-like element in the
    // single-camera header. Clicking it opens a Radix dropdown.
    const gearButtons = frigateApp.page.locator("button:has(svg)");
    const count = await gearButtons.count();
    expect(count).toBeGreaterThan(0);
    await gearButtons.last().click();

    const menu = frigateApp.page
      .locator('[role="menu"], [data-radix-menu-content]')
      .first();
    await expect(menu).toBeVisible({ timeout: 3_000 });
    await frigateApp.page.keyboard.press("Escape");
    await expect(menu).not.toBeVisible({ timeout: 3_000 });
  });
});

test.describe("Live Context Menu (desktop) @critical", () => {
  test.skip(
    ({ frigateApp }) => frigateApp.isMobile,
    "Right-click is desktop-only",
  );

  test("right-click opens the context menu", async ({ frigateApp }) => {
    await frigateApp.goto("/");
    const live = new LivePage(frigateApp.page, true);
    const menu = await live.openContextMenuOn("front_door");
    await expect(menu).toBeVisible({ timeout: 5_000 });
  });

  test("context menu closes on Escape and leaves body interactive", async ({
    frigateApp,
  }) => {
    await frigateApp.goto("/");
    const live = new LivePage(frigateApp.page, true);
    const menu = await live.openContextMenuOn("front_door");
    await expect(menu).toBeVisible({ timeout: 5_000 });
    await frigateApp.page.keyboard.press("Escape");
    await expect(menu).not.toBeVisible();
    await waitForBodyInteractive(frigateApp.page);
    await expectBodyInteractive(frigateApp.page);
  });
});

test.describe("Live PTZ preset dropdown @critical", () => {
  // Migrated from ptz-overlay.spec.ts. Guards:
  //  1. After selecting a preset, the "Presets" tooltip must not re-pop.
  //  2. Keyboard shortcuts after close should not re-open the dropdown.

  test("selecting a preset closes menu cleanly and does not re-open on keyboard", async ({
    frigateApp,
  }) => {
    test.skip(frigateApp.isMobile, "PTZ preset dropdown is desktop-only");

    await frigateApp.api.install({
      config: {
        cameras: {
          [PTZ_CAMERA]: { onvif: { host: "10.0.0.50" } },
        },
      },
    });
    await frigateApp.page.route(`**/api/${PTZ_CAMERA}/ptz/info`, (route) =>
      route.fulfill({
        json: {
          name: PTZ_CAMERA,
          features: ["pt", "zoom"],
          presets: PRESET_NAMES,
          profiles: [],
        },
      }),
    );

    await installWsFrameCapture(frigateApp.page);
    await frigateApp.goto(`/#${PTZ_CAMERA}`);

    const presetTrigger = frigateApp.page.getByRole("button", {
      name: /presets/i,
    });
    await expect(presetTrigger.first()).toBeVisible({ timeout: 5_000 });
    await presetTrigger.first().click();

    const menu = frigateApp.page
      .locator('[role="menu"], [data-radix-menu-content]')
      .first();
    await expect(menu).toBeVisible({ timeout: 3_000 });

    await menu.getByRole("menuitem", { name: PRESET_NAMES[0] }).first().click();
    await expect(menu).not.toBeVisible({ timeout: 3_000 });

    await waitForWsFrame(
      frigateApp.page,
      (frame) =>
        frame.includes(`"${PTZ_CAMERA}/ptz"`) &&
        frame.includes(`preset_${PRESET_NAMES[0]}`),
    );

    await waitForBodyInteractive(frigateApp.page);
    await expectBodyInteractive(frigateApp.page);

    await expect
      .poll(
        async () =>
          frigateApp.page
            .locator('[role="tooltip"]')
            .filter({ hasText: /presets/i })
            .isVisible()
            .catch(() => false),
        { timeout: 1_000 },
      )
      .toBe(false);

    await frigateApp.page.keyboard.press("ArrowUp");
    await frigateApp.page.keyboard.press("Space");
    await frigateApp.page.keyboard.press("Enter");
    await expect
      .poll(() => menu.isVisible().catch(() => false), { timeout: 1_000 })
      .toBe(false);
  });
});

test.describe("Live mobile layout @critical @mobile", () => {
  test("mobile dashboard has no sidebar and renders cameras", async ({
    frigateApp,
  }) => {
    test.skip(!frigateApp.isMobile, "Mobile-only");
    await frigateApp.goto("/");
    await expect(frigateApp.page.locator("aside")).toHaveCount(0);
    const live = new LivePage(frigateApp.page, false);
    await expect(live.cameraCard("front_door")).toBeVisible({
      timeout: 10_000,
    });
  });

  test("mobile camera tap opens single view", async ({ frigateApp }) => {
    test.skip(!frigateApp.isMobile, "Mobile-only");
    await frigateApp.goto("/");
    const live = new LivePage(frigateApp.page, false);
    await live.cameraCard("front_door").first().click({ timeout: 10_000 });
    await expect(frigateApp.page).toHaveURL(/#front_door/);
  });

  test("mobile onvif single-camera view loads without freezing body", async ({
    frigateApp,
  }) => {
    test.skip(!frigateApp.isMobile, "Mobile-only");
    // Migrated from ptz-overlay.spec.ts — dismissable-layer dedupe smoke test.
    await frigateApp.api.install({
      config: {
        cameras: { [PTZ_CAMERA]: { onvif: { host: "10.0.0.50" } } },
      },
    });
    await frigateApp.page.route(`**/api/${PTZ_CAMERA}/ptz/info`, (route) =>
      route.fulfill({
        json: {
          name: PTZ_CAMERA,
          features: ["pt", "zoom"],
          presets: PRESET_NAMES,
          profiles: [],
        },
      }),
    );
    await frigateApp.goto(`/#${PTZ_CAMERA}`);
    await expectBodyInteractive(frigateApp.page);
    await expect(frigateApp.page.locator("body")).toBeVisible();
  });
});

test.describe("Live on-demand recording @medium @mobile", () => {
  test.skip(
    ({ frigateApp }) => !frigateApp.isMobile,
    "The desktop button only has an icon",
  );

  for (const [name, record, warning] of [
    ["warns when recording is turned off", {}, 1],
    ["warns when alerts aren't kept", { alerts: { retain: { days: 0 } } }, 1],
    ["doesn't warn when alerts are kept", {}, 0],
  ] as const) {
    test(name, async ({ frigateApp }) => {
      const page = frigateApp.page;
      await frigateApp.installDefaults({
        config: {
          cameras: {
            front_door: {
              record: { enabled: true, enabled_in_config: true, ...record },
            },
          },
        },
      });
      await page.route("**/api/events/front_door/on_demand/create", (route) =>
        route.fulfill({ json: { success: true, event_id: "1.0-abc" } }),
      );
      await frigateApp.goto("/#front_door");
      await page.locator("#pageRoot button[aria-haspopup='dialog']").click();

      const recording = page.getByRole("switch", { name: "Recording" });
      await expect(recording).toBeChecked();

      if (name.includes("turned off")) {
        await recording.click();
        await expect(recording).not.toBeChecked();
      }

      await page
        .getByRole("button", { name: "Start on-demand recording" })
        .click();

      await expect(
        page.getByText("Started manual on-demand recording."),
      ).toBeVisible();
      await expect(page.getByText("only a snapshot will be saved")).toHaveCount(
        warning,
      );
    });
  }
});

test.describe("Live camera groups @medium", () => {
  test("a group with an invalid icon renders a fallback icon", async ({
    frigateApp,
  }) => {
    await frigateApp.installDefaults({
      config: {
        camera_groups: {
          outdoor: { cameras: ["front_door"], icon: "generic" },
        },
      },
    });
    await frigateApp.goto("/");
    const group = frigateApp.page
      .locator('[aria-label="Camera Groups"]:not([inert] *)')
      .first();
    await expect(group.locator("svg")).toBeVisible({ timeout: 10_000 });
  });
});
