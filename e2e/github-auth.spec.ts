import { expect, test, type Page } from "@playwright/test";

import { ORG_OWNER, parseRequest, respond, TOKENS, USER_OWNER } from "../src/test/fake-github";

/**
 * Drives the GitHub sign-in UI for both token types against an offline GitHub (`src/test/fake-github.ts`). It proves the form submits on Enter, sends the token as a bearer header and renders what comes back, not that a real token signs in.
 */

// The app is a PWA, and requests made by a service worker bypass routing.
test.use({ serviceWorkers: "block" });

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "authorization, content-type",
};

/** Answers GitHub's API from the fake and aborts every other request that leaves the machine, returning those aborted. */
async function goOffline(page: Page): Promise<string[]> {
  const escaped: string[] = [];
  await page.route(
    (url) => url.hostname !== "localhost",
    async (route) => {
      const request = route.request();
      if (request.url() !== "https://api.github.com/graphql") {
        escaped.push(request.url());
        await route.abort();
        return;
      }
      if (request.method() === "OPTIONS") {
        await route.fulfill({ status: 204, headers: CORS });
        return;
      }
      const body = request.postData();
      if (body === null) throw new Error("GraphQL request without a body");
      const { status, body: json } = respond((await request.allHeaders()).authorization, parseRequest(body));
      await route.fulfill({ status, headers: CORS, json });
    },
  );
  return escaped;
}

async function submitToken(page: Page, token: string, owner: string | undefined): Promise<void> {
  await page.goto("./");
  await page.getByRole("button", { name: "GitHub" }).click();
  if (owner !== undefined) {
    await page.getByText("Fine-grained", { exact: true }).click();
    await page.getByLabel("Resource owner").fill(owner);
  }
  await page.getByLabel("Personal access token").fill(token);
  await page.keyboard.press("Enter");
}

const SIGN_INS = [
  { label: "classic", token: TOKENS.classicPrivate, owner: undefined },
  { label: "fine-grained", token: TOKENS.fineGrainedPrivate, owner: ORG_OWNER },
];

for (const { label, token, owner } of SIGN_INS) {
  test(`signs in with a ${label} token and lists organisations`, async ({ page }) => {
    const escaped = await goOffline(page);
    await submitToken(page, token, owner);

    await expect(page.getByText(`Signed in as ${USER_OWNER}`)).toBeVisible();
    await expect(page.getByText("Fixture Organisation")).toBeVisible();
    expect(escaped).toEqual([]);
  });
}

test("reports a rejected token and stores nothing", async ({ page }) => {
  const escaped = await goOffline(page);
  await submitToken(page, TOKENS.rejected, undefined);

  await expect(page.getByText("Unauthorised — check your PAT scopes")).toBeVisible();
  await expect(page.getByText("Your organisations")).toBeHidden();
  expect(escaped).toEqual([]);
});
