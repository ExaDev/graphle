import { schema } from "@octokit/graphql-schema";
import { buildSchema, parse, validate } from "graphql";
import { describe, expect, it } from "vitest";

import {
  BASE_PR,
  BLOCKED_ISSUE,
  ORG_OWNER,
  PARENT_ISSUE,
  parseRequest,
  PRIVATE_REPO,
  PROJECTS,
  PUBLIC_REPO,
  respond,
  STACKED_PR,
  SUB_ISSUE,
  TOKENS,
  USER_OWNER,
  type FakeRequest,
} from "../test/fake-github";
import type { GitHubClient } from "./contract";
import { DEFAULT_REPO_ISSUES_FILTERS, DEFAULT_REPO_PULL_REQUESTS_FILTERS } from "./filters";
import { createGitHubClient } from "./graphql-adapter";

/**
 * The client against an offline GitHub (`src/test/fake-github.ts`), for both token types. Nothing here proves that a real token signs in. What it does check against GitHub itself is every query document, validated against GitHub's published schema.
 */

const signal = new AbortController().signal;

function clientFor(token: string, sent: FakeRequest[] = []): GitHubClient {
  return createGitHubClient({
    token,
    fetch: (input, init) => {
      const url = input instanceof Request ? input.url : input.toString();
      if (url !== "https://api.github.com/graphql") throw new Error(`unexpected URL ${url}`);
      if (typeof init?.body !== "string") throw new Error("expected a string body");
      const request = parseRequest(init.body);
      sent.push(request);
      const { status, body } = respond(new Headers(init.headers).get("Authorization") ?? undefined, request);
      return Promise.resolve(new Response(JSON.stringify(body), { status }));
    },
  });
}

const PUBLIC_TOKENS = [
  { label: "classic", token: TOKENS.classicPublic },
  { label: "fine-grained", token: TOKENS.fineGrainedPublic },
];

describe.each(PUBLIC_TOKENS)("a $label token with public access", ({ token }) => {
  it("resolves the viewer and a public repository", async () => {
    const client = clientFor(token);
    await expect(client.viewer(signal)).resolves.toEqual({ login: USER_OWNER });
    await expect(client.getRepo(PUBLIC_REPO.owner, PUBLIC_REPO.name, signal)).resolves.toMatchObject({
      name: PUBLIC_REPO.name,
      owner: { login: PUBLIC_REPO.owner },
    });
  });

  it.each([USER_OWNER, ORG_OWNER])("reports the private repository of %s as not found", async (owner) => {
    await expect(clientFor(token).getRepo(owner, PRIVATE_REPO, signal)).rejects.toMatchObject({
      kind: { type: "notFound" },
    });
  });
});

describe("account search", () => {
  it("is refused for a classic token without read:org", async () => {
    await expect(clientFor(TOKENS.classicPublic).searchAccounts("octocat", undefined, signal)).rejects.toMatchObject({
      kind: { type: "forbidden", message: "The 'login' field requires one of the following scopes: ['read:org']." },
    });
  });

  it("succeeds for a fine-grained token", async () => {
    const page = await clientFor(TOKENS.fineGrainedPublic).searchAccounts("octocat", undefined, signal);
    expect(page.items).toMatchObject([{ login: "octocat", accountType: "user" }]);
  });
});

describe("a rejected token", () => {
  it("is unauthorised", async () => {
    await expect(clientFor(TOKENS.rejected).viewer(signal)).rejects.toMatchObject({ kind: { type: "unauthorised" } });
  });
});

const PRIVATE_ACCESS = [
  { label: "classic", token: TOKENS.classicPrivate, owner: USER_OWNER },
  { label: "classic", token: TOKENS.classicPrivate, owner: ORG_OWNER },
  { label: "fine-grained", token: TOKENS.fineGrainedPrivate, owner: ORG_OWNER },
] as const;

describe.each(PRIVATE_ACCESS)("a $label token reading $owner's private repository", ({ token, owner }) => {
  it("reads the repository, its issues and its stacked pull requests", async () => {
    const client = clientFor(token);
    await expect(client.getRepo(owner, PRIVATE_REPO, signal)).resolves.toMatchObject({ owner: { login: owner } });

    const issues = await client.listRepoIssues(owner, PRIVATE_REPO, undefined, DEFAULT_REPO_ISSUES_FILTERS, signal);
    expect(issues.items.map((issue) => issue.number)).toEqual([PARENT_ISSUE, SUB_ISSUE, BLOCKED_ISSUE]);

    const pulls = await client.listRepoPullRequests(owner, PRIVATE_REPO, undefined, DEFAULT_REPO_PULL_REQUESTS_FILTERS, signal);
    const base = pulls.items.find((pull) => pull.number === BASE_PR);
    const stacked = pulls.items.find((pull) => pull.number === STACKED_PR);
    expect(stacked?.baseRefName).toBe("feature-base");
    expect(base?.headRefName).toBe("feature-base");
    expect(stacked?.headRepository).toEqual({ name: PRIVATE_REPO, owner: { login: owner } });
  });

  it("follows sub-issue and blocking relationships", async () => {
    const client = clientFor(token);
    const subIssues = await client.listIssueSubIssues(owner, PRIVATE_REPO, PARENT_ISSUE, undefined, signal);
    expect(subIssues.items.map((issue) => issue.number)).toEqual([SUB_ISSUE]);
    const blockedBy = await client.listIssueBlockedBy(owner, PRIVATE_REPO, BLOCKED_ISSUE, undefined, signal);
    expect(blockedBy.items.map((issue) => issue.number)).toEqual([PARENT_ISSUE]);
    const blocking = await client.listIssueBlocking(owner, PRIVATE_REPO, PARENT_ISSUE, undefined, signal);
    expect(blocking.items.map((issue) => issue.number)).toEqual([BLOCKED_ISSUE]);
  });

  it("reads the linked project and its items", async () => {
    const client = clientFor(token);
    const linked = await client.listRepoProjects(owner, PRIVATE_REPO, undefined, signal);
    expect(linked.items.map((project) => project.number)).toEqual([PROJECTS[owner].number]);
    const items = await client.listProjectItems(PROJECTS[owner].id, undefined, signal);
    expect(items.items).toMatchObject([{ __typename: "Issue", number: PARENT_ISSUE }]);
  });

  it("finds the repository, issue and pull requests by search", async () => {
    const client = clientFor(token);
    const repos = await client.searchRepositories(`org:${owner} ${PRIVATE_REPO} in:name`, undefined, signal);
    expect(repos.items.map((found) => found.owner.login)).toEqual([owner]);
    const issues = await client.searchIssues(`repo:${owner}/${PRIVATE_REPO} Parent`, undefined, signal);
    expect(issues.items.map((found) => found.number)).toEqual([PARENT_ISSUE]);
    const pulls = await client.searchPullRequests(`repo:${owner}/${PRIVATE_REPO} fixture`, undefined, signal);
    expect(pulls.items.map((found) => found.number)).toEqual([BASE_PR, STACKED_PR]);
  });
});

describe("differences between the private tokens", () => {
  it("lets a classic token read a personal account's project and repositories", async () => {
    const client = clientFor(TOKENS.classicPrivate);
    const { number } = PROJECTS[USER_OWNER];
    await expect(client.getUserProject(USER_OWNER, number, signal)).resolves.toMatchObject({ number });
    const repos = await client.listUserRepos(USER_OWNER, undefined, signal);
    expect(repos.items.map((found) => found.name)).toEqual([PRIVATE_REPO]);
    const projects = await client.listUserProjects(USER_OWNER, undefined, signal);
    expect(projects.items.map((found) => found.number)).toEqual([number]);
  });

  it("limits a fine-grained token to its one resource owner", async () => {
    const client = clientFor(TOKENS.fineGrainedPrivate);
    await expect(client.getRepo(USER_OWNER, PRIVATE_REPO, signal)).rejects.toMatchObject({ kind: { type: "notFound" } });
    await expect(client.getUserProject(USER_OWNER, PROJECTS[USER_OWNER].number, signal)).rejects.toMatchObject({
      kind: { type: "notFound" },
    });
  });

  it.each([TOKENS.classicPrivate, TOKENS.fineGrainedPrivate])("reads organisation projects with %s", async (token) => {
    const client = clientFor(token);
    const { number } = PROJECTS[ORG_OWNER];
    await expect(client.getOrgProject(ORG_OWNER, number, signal)).resolves.toMatchObject({ number });
    const projects = await client.listOrgProjects(ORG_OWNER, undefined, signal);
    expect(projects.items.map((found) => found.number)).toEqual([number]);
  });
});

/** One call per client method. The mapped type makes a new method fail the typecheck until it is added here. */
const EVERY_METHOD: { [K in Exclude<keyof GitHubClient, "lastRateLimit">]: (client: GitHubClient) => Promise<unknown> } = {
  viewer: (c) => c.viewer(signal),
  listViewerOrgs: (c) => c.listViewerOrgs(undefined, signal),
  listOrgRepos: (c) => c.listOrgRepos(ORG_OWNER, undefined, signal),
  listUserRepos: (c) => c.listUserRepos(USER_OWNER, undefined, signal),
  listRepoIssues: (c) => c.listRepoIssues(ORG_OWNER, PRIVATE_REPO, undefined, DEFAULT_REPO_ISSUES_FILTERS, signal),
  listRepoPullRequests: (c) =>
    c.listRepoPullRequests(ORG_OWNER, PRIVATE_REPO, undefined, DEFAULT_REPO_PULL_REQUESTS_FILTERS, signal),
  listRepoBranches: (c) => c.listRepoBranches(ORG_OWNER, PRIVATE_REPO, undefined, signal),
  getPullRequest: (c) => c.getPullRequest(ORG_OWNER, PRIVATE_REPO, BASE_PR, signal),
  listOrgProjects: (c) => c.listOrgProjects(ORG_OWNER, undefined, signal),
  listUserProjects: (c) => c.listUserProjects(USER_OWNER, undefined, signal),
  listRepoProjects: (c) => c.listRepoProjects(ORG_OWNER, PRIVATE_REPO, undefined, signal),
  listProjectItems: (c) => c.listProjectItems(PROJECTS[ORG_OWNER].id, undefined, signal),
  listIssueSubIssues: (c) => c.listIssueSubIssues(ORG_OWNER, PRIVATE_REPO, PARENT_ISSUE, undefined, signal),
  listIssueBlockedBy: (c) => c.listIssueBlockedBy(ORG_OWNER, PRIVATE_REPO, BLOCKED_ISSUE, undefined, signal),
  listIssueBlocking: (c) => c.listIssueBlocking(ORG_OWNER, PRIVATE_REPO, PARENT_ISSUE, undefined, signal),
  getOrgProject: (c) => c.getOrgProject(ORG_OWNER, PROJECTS[ORG_OWNER].number, signal),
  getUserProject: (c) => c.getUserProject(USER_OWNER, PROJECTS[USER_OWNER].number, signal),
  getRepo: (c) => c.getRepo(ORG_OWNER, PRIVATE_REPO, signal),
  searchRepositories: (c) => c.searchRepositories(ORG_OWNER, undefined, signal),
  searchIssues: (c) => c.searchIssues(ORG_OWNER, undefined, signal),
  searchPullRequests: (c) => c.searchPullRequests(ORG_OWNER, undefined, signal),
  searchAccounts: (c) => c.searchAccounts("octocat", undefined, signal),
};

describe("query documents", () => {
  const githubSchema = buildSchema(schema.idl);

  it.each(Object.entries(EVERY_METHOD))("%s sends a query valid against GitHub's published schema", async (_name, call) => {
    const sent: FakeRequest[] = [];
    // The fine-grained private token is granted account search and the organisation fixture; the calls on the personal account are refused after the query is sent.
    await call(clientFor(TOKENS.fineGrainedPrivate, sent)).catch(() => undefined);
    expect(sent).toHaveLength(1);
    for (const request of sent) {
      expect(validate(githubSchema, parse(request.query))).toEqual([]);
    }
  });
});
