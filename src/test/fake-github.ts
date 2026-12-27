/**
 * Offline stand-in for GitHub's GraphQL endpoint, shared by the integration tests and the Playwright tests. Responses are hand-built in the shapes GitHub returns, and every private owner, repository, project and token here is invented.
 *
 * Each token carries what a real one of its type could see, so the two token types keep their differing access: a classic token here lacks `read:org` (account search is refused), and a fine-grained token is limited to the one resource owner it was granted.
 */

export const USER_OWNER = "fixture-user";
export const ORG_OWNER = "fixture-org";
export const PRIVATE_REPO = "private-fixture";
export const PUBLIC_REPO = { owner: "octocat", name: "Hello-World" };

export const PARENT_ISSUE = 1;
export const SUB_ISSUE = 2;
export const BLOCKED_ISSUE = 3;
export const BASE_PR = 4;
export const STACKED_PR = 5;

export const PROJECTS = {
  [USER_OWNER]: { id: "PVT_fake_user", number: 1 },
  [ORG_OWNER]: { id: "PVT_fake_org", number: 2 },
} as const;

interface Grant {
  login: string;
  privateOwners: readonly string[];
  readOrg: boolean;
}

export const TOKENS = {
  classicPublic: "fake-classic-public",
  fineGrainedPublic: "fake-fine-grained-public",
  classicPrivate: "fake-classic-private",
  fineGrainedPrivate: "fake-fine-grained-private",
  rejected: "fake-rejected",
} as const;

const GRANTS = new Map<string, Grant>([
  [TOKENS.classicPublic, { login: USER_OWNER, privateOwners: [], readOrg: false }],
  [TOKENS.fineGrainedPublic, { login: USER_OWNER, privateOwners: [], readOrg: true }],
  [TOKENS.classicPrivate, { login: USER_OWNER, privateOwners: [USER_OWNER, ORG_OWNER], readOrg: false }],
  [TOKENS.fineGrainedPrivate, { login: USER_OWNER, privateOwners: [ORG_OWNER], readOrg: true }],
]);

export interface FakeRequest {
  operation: string;
  query: string;
  variables: Record<string, unknown>;
}

export interface FakeResponse {
  status: number;
  body: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Parses a GraphQL POST body. Throws when it is not a named query with variables. */
export function parseRequest(rawBody: string): FakeRequest {
  const parsed: unknown = JSON.parse(rawBody);
  if (!isRecord(parsed) || typeof parsed.query !== "string" || !isRecord(parsed.variables)) {
    throw new Error("fake GitHub: expected a { query, variables } body");
  }
  const operation = /^query\s+(\w+)/.exec(parsed.query)?.[1];
  if (operation === undefined) throw new Error("fake GitHub: unnamed query");
  return { operation, query: parsed.query, variables: parsed.variables };
}

const rateLimit = { remaining: 4999, resetAt: "2000-01-01T00:00:00Z" };

function ok(data: Record<string, unknown>): FakeResponse {
  return { status: 200, body: { data: { ...data, rateLimit } } };
}

/** GitHub reports something invisible to a token exactly like something that does not exist. */
function notFound(data: Record<string, unknown>): FakeResponse {
  return {
    status: 200,
    body: { data: { ...data, rateLimit }, errors: [{ type: "NOT_FOUND", message: "Could not resolve." }] },
  };
}

function connection(nodes: unknown[]) {
  return { pageInfo: { hasNextPage: false, endCursor: null }, nodes };
}

function repo(owner: string, name: string) {
  return { name, owner: { login: owner }, url: `https://github.com/${owner}/${name}`, description: null, isArchived: false };
}

function issue(owner: string, number: number, title: string) {
  return { number, title, state: "OPEN", url: `https://github.com/${owner}/${PRIVATE_REPO}/issues/${String(number)}` };
}

function issueWithRepo(owner: string, number: number, title: string) {
  return { ...issue(owner, number, title), repository: { name: PRIVATE_REPO, owner: { login: owner } } };
}

function pullRequest(owner: string, number: number, title: string, baseRefName: string, headRefName: string) {
  return {
    number,
    title,
    state: "OPEN",
    url: `https://github.com/${owner}/${PRIVATE_REPO}/pull/${String(number)}`,
    baseRefName,
    headRefName,
    headRepository: { name: PRIVATE_REPO, owner: { login: owner } },
  };
}

function pullRequests(owner: string) {
  return [
    pullRequest(owner, BASE_PR, "Base fixture", "main", "feature-base"),
    pullRequest(owner, STACKED_PR, "Stacked fixture", "feature-base", "feature-stacked"),
  ];
}

function isProjectOwner(owner: string): owner is keyof typeof PROJECTS {
  return owner in PROJECTS;
}

function project(owner: keyof typeof PROJECTS) {
  const { id, number } = PROJECTS[owner];
  return { id, number, title: `${owner} board`, url: `https://github.com/${owner}/projects/${String(number)}`, closed: false };
}

function text(variables: Record<string, unknown>, key: string): string {
  const value = variables[key];
  if (typeof value !== "string") throw new Error(`fake GitHub: missing variable ${key}`);
  return value;
}

/** Answers one request as GitHub would for the token in `authorization`. Throws on an operation it has no response for. */
export function respond(authorization: string | undefined, request: FakeRequest): FakeResponse {
  const grant = GRANTS.get(authorization?.replace(/^Bearer /, "") ?? "");
  if (grant === undefined) return { status: 401, body: { message: "Bad credentials" } };

  const { operation, variables } = request;
  const sees = (owner: string): owner is keyof typeof PROJECTS => isProjectOwner(owner) && grant.privateOwners.includes(owner);
  const visibleOwners = [USER_OWNER, ORG_OWNER].filter(sees);

  switch (operation) {
    case "Viewer":
      return ok({ viewer: { login: grant.login } });
    case "ViewerOrgs":
      return ok({
        viewer: {
          login: grant.login,
          organizations: connection([
            { login: ORG_OWNER, name: "Fixture Organisation", url: `https://github.com/${ORG_OWNER}`, avatarUrl: "" },
          ]),
        },
      });
    case "Repo":
    case "RepoIssues":
    case "RepoPullRequests":
    case "RepoProjects":
    case "RepoBranches":
    case "PullRequest":
    case "IssueSubIssues":
    case "IssueBlockedBy":
    case "IssueBlocking": {
      const owner = text(variables, "owner");
      const name = text(variables, "name");
      if (operation === "Repo" && owner === PUBLIC_REPO.owner && name === PUBLIC_REPO.name) {
        return ok({ repository: repo(owner, name) });
      }
      if (!sees(owner) || name !== PRIVATE_REPO) return notFound({ repository: null });
      return repositoryResponse(operation, owner, variables.number);
    }
    case "ProjectItems": {
      const owner = visibleOwners.find((candidate) => PROJECTS[candidate].id === variables.projectId);
      if (owner === undefined) return notFound({ node: null });
      return ok({
        node: { items: connection([{ content: { __typename: "Issue", ...issueWithRepo(owner, PARENT_ISSUE, "Parent issue") } }]) },
      });
    }
    case "OrgProject":
    case "UserProject": {
      const login = text(variables, "login");
      const field = operation === "OrgProject" ? "organization" : "user";
      if (!sees(login)) return notFound({ [field]: null });
      if (variables.number !== PROJECTS[login].number) return notFound({ [field]: { projectV2: null } });
      return ok({ [field]: { projectV2: project(login) } });
    }
    case "OrgProjects":
    case "UserProjects": {
      const login = text(variables, "login");
      const field = operation === "OrgProjects" ? "organization" : "user";
      if (!sees(login)) return notFound({ [field]: null });
      return ok({ [field]: { projectsV2: connection([project(login)]) } });
    }
    case "OrgRepos":
    case "UserRepos": {
      const login = text(variables, "login");
      const field = operation === "OrgRepos" ? "organization" : "user";
      return ok({ [field]: { repositories: connection(sees(login) ? [repo(login, PRIVATE_REPO)] : []) } });
    }
    case "SearchRepositories":
    case "SearchIssues":
    case "SearchPullRequests": {
      const query = text(variables, "query");
      const nodes = visibleOwners
        .filter((owner) => query.includes(owner))
        .flatMap((owner): unknown[] => {
          if (operation === "SearchRepositories") return [{ __typename: "Repository", ...repo(owner, PRIVATE_REPO) }];
          if (operation === "SearchIssues") return [{ __typename: "Issue", ...issueWithRepo(owner, PARENT_ISSUE, "Parent issue") }];
          return pullRequests(owner).map((found) => ({ __typename: "PullRequest", ...found, repository: found.headRepository }));
        });
      return ok({ search: connection(nodes) });
    }
    case "SearchAccounts":
      if (!grant.readOrg) {
        const message = "The 'login' field requires one of the following scopes: ['read:org'].";
        return { status: 200, body: { errors: [{ type: "INSUFFICIENT_SCOPES", message }] } };
      }
      return ok({
        search: connection([{ __typename: "User", login: PUBLIC_REPO.owner, name: null, url: "https://github.com/octocat", avatarUrl: "" }]),
      });
    default:
      throw new Error(`fake GitHub: no response for operation ${operation}`);
  }
}

type RepositoryOperation =
  | "Repo"
  | "RepoIssues"
  | "RepoPullRequests"
  | "RepoProjects"
  | "RepoBranches"
  | "PullRequest"
  | "IssueSubIssues"
  | "IssueBlockedBy"
  | "IssueBlocking";

/** The responses for an operation on a private repository the token can see. */
function repositoryResponse(operation: RepositoryOperation, owner: keyof typeof PROJECTS, number: unknown): FakeResponse {
  switch (operation) {
    case "Repo":
      return ok({ repository: repo(owner, PRIVATE_REPO) });
    case "RepoIssues":
      return ok({
        repository: {
          issues: connection([
            issue(owner, PARENT_ISSUE, "Parent issue"),
            issue(owner, SUB_ISSUE, "Sub-issue"),
            issue(owner, BLOCKED_ISSUE, "Blocked issue"),
          ]),
        },
      });
    case "RepoPullRequests":
      return ok({ repository: { pullRequests: connection(pullRequests(owner)) } });
    case "RepoProjects":
      return ok({ repository: { projectsV2: connection([project(owner)]) } });
    case "RepoBranches":
      return ok({ repository: { refs: connection([{ name: "main" }, { name: "feature-base" }]) } });
    case "PullRequest": {
      const found = pullRequests(owner).find((candidate) => candidate.number === number);
      return found === undefined ? notFound({ repository: { pullRequest: null } }) : ok({ repository: { pullRequest: found } });
    }
    case "IssueSubIssues": {
      const nodes = number === PARENT_ISSUE ? [issue(owner, SUB_ISSUE, "Sub-issue")] : [];
      return ok({ repository: { issue: { subIssues: connection(nodes) } } });
    }
    case "IssueBlockedBy": {
      const nodes = number === BLOCKED_ISSUE ? [issueWithRepo(owner, PARENT_ISSUE, "Parent issue")] : [];
      return ok({ repository: { issue: { blockedBy: connection(nodes) } } });
    }
    case "IssueBlocking": {
      const nodes = number === PARENT_ISSUE ? [issueWithRepo(owner, BLOCKED_ISSUE, "Blocked issue")] : [];
      return ok({ repository: { issue: { blocking: connection(nodes) } } });
    }
  }
}
