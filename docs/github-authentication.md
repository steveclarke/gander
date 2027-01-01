# GitHub authentication decision

Status: approved for follow-up implementation

Decision date: 2026-08-18

## Decision

Gander will add built-in GitHub.com sign-in using a **GitHub App user access
token obtained through GitHub's device flow**. The GitHub App will request read
access to repository metadata and write access to pull requests, use expiring
user access tokens, and store access and refresh tokens through Electron's OS-backed
`safeStorage` API.

This issue is an investigation, not the OAuth implementation. The slices below
are deliberately separate follow-up work.

## What the app requires today

The desktop runtime does not require the GitHub CLI. `github.ts` calls the
GitHub REST API directly for repository and pull-request data. It resolves a
token in this order:

1. `GANDER_GITHUB_TOKEN`
2. `githubToken` in Gander's config
3. `git credential fill` using the repository’s HTTPS URL and configured
   credential helpers, with interactive sign-in disabled
4. `gh auth token` with `GH_REPO` set to the repository, trying `PATH`, the mise
   shim and common package-manager locations

Automatic sources are checked by the actual GitHub operation. A credential
rejected for that repository falls through to the next source. The
environment override applies to all repositories. A saved Settings token is tried
first and falls through to repository credentials if GitHub refuses it. Successful
sources are remembered per repository and account until refused or Settings
changes. Gander asks that source for its current credential on each operation,
so account switches take effect without restarting. When
access fails, the error identifies the repository and how to configure
credentials. A credential command that times out reports that sign-in did not
answer and queued work retries. Git credential helpers must already have
credentials and may use `credential.https://github.com.useHttpPath` to
distinguish repositories.

### Inbox permissions

The inbox groups repositories that share a credential into a GraphQL listing
request, using the viewer returned for each credential. An inaccessible group
retains its last list and reports the error while other groups are refreshed.

Pull requests read access is sufficient for the list. If GitHub refuses the
checks rollup, the inbox reads commit statuses and Actions workflow runs for
the pull request head. Those endpoints require [Commit statuses (read)](https://docs.github.com/en/rest/commits/statuses#get-the-combined-status-for-a-specific-reference)
and [Actions (read)](https://docs.github.com/en/rest/actions/workflow-runs#list-workflow-runs-for-a-repository).
Checks from either available source contribute to the displayed mark, and a
missing permission leaves the pull request available. Green fallback marks
are cached by credential, repository and head commit for the running app.
Automatic listings recheck red, pending and unknown marks, and a forced
refresh rechecks green marks too. The last mark remains visible while a new
check read is in progress for the same repository, credential and head.

### Windows owner-specific credentials

Git Credential Manager distinguishes accounts by their configured usernames.
Keep `useHttpPath` off and set a username on each owner URL in Git configuration,
for example:

```ini
[credential "https://github.com"]
    useHttpPath = false
[credential "https://github.com/alpha"]
    username = alpha-account
[credential "https://github.com/beta"]
    username = beta-account
```

Git matches each owner section to repositories under that owner even with
`useHttpPath` disabled. Sign in once per configured account using the normal
Git credential helper interaction. Configure a section for every owner, with a
distinct username for each. An owner without a matching section may receive
another owner’s credential, so Gander retries with the next source when GitHub
refuses access.

This owner-scoped configuration was verified on Windows 11 using Git 2.56.1
and Git Credential Manager's generic provider with a test hostname and invented
tokens. Two owners retained separate entries and repositories under each owner
received the corresponding credential without a prompt. GCM refused to access
the store from an SSH login and succeeded in the desktop session. The GitHub.com
provider with real tokens remains unverified.

Developer-only worktree and release scripts also invoke `gh`; those scripts
are outside the packaged app runtime.

Viewed-state mutations run from a durable queue in Electron user data. Queue
entries store the repository, GitHub API base and account login. The worker
resolves the repository credential when it sends and verifies the original
account. Marks for another account wait quietly until that account is available,
without blocking marks for other repositories. They retry as a repository/account
group on launch, Settings changes, manual retry, a successful review refresh
or new checkoff for that account, or once an hour. They expire after a week. Older jobs without a repository
use their pull-request node ID to locate it under a matching account among
registered repositories and persist the discovered repository before sending
the mark.
Rapid toggles for the same pull request and path collapse to the latest state.
Transient failures retry with backoff, while permanent failures remain visible in
the app with their GitHub error text.

The `git` executable remains a runtime requirement by design. Cloning and
fetching private repositories use Git's own credential helper; the GitHub API
token is not injected into Git commands.

The current manual Settings token is an acceptable temporary compatibility
path, but not the target sign-in experience. It is plain text in a config file
whose directory and file modes are forced to `0700` and `0600`. File permissions
reduce accidental disclosure but are not a substitute for an OS credential
store.

## Why a GitHub App

A traditional OAuth App is a poor fit for a reviewer with one narrow GitHub
mutation. Public data can be read with no OAuth scope, but private repository
access requires the OAuth
`repo` scope. GitHub defines that scope as full read and write access to public
and private repositories; even `public_repo` includes write capabilities. Gander
must not ask for mutation privileges beyond mirroring its reviewed-file
checkoffs to GitHub's per-user Viewed state.

A GitHub App has fine-grained permissions. The endpoints Gander uses accept a
GitHub App user access token with:

- **Metadata: read**, for `GET /user/repos`
- **Pull requests: write**, for `GET /repos/{owner}/{repo}/pulls` and the
  `markFileAsViewed` / `unmarkFileAsViewed` GraphQL mutations

No Contents permission, webhook subscription, private key, or installation
token is required for the current API calls. Repository installation remains
necessary: the user or organization installs Gander for all or selected
repositories, and the user access token can see only the intersection of that
installation, the app's permissions, and the user's own access.

This makes installation an explicit part of first-run UX. Gander must explain
the difference between authorizing the user and installing the app, show a
useful empty state when no installations or repositories are accessible, and
link to the GitHub installation page.

## Why device flow

Gander is a distributed native client and cannot keep a client secret. GitHub's
device flow needs only the public client ID for initial authorization and for
later refreshes of tokens created by that flow. It also avoids a custom URL
scheme, loopback callback listener, and mandatory hosted token-exchange service.

GitHub recommends authorization-code flow with PKCE over device flow when a
public client can use it, because device flow can be abused for remote phishing.
GitHub's code exchange nevertheless requires the app's client secret; embedding
that secret in a public Electron bundle would not make it secret. A hosted
exchange service would add an operational dependency that Gander otherwise does
not need. Device flow is therefore the bounded choice for the first built-in
sign-in slice.

The UI must mitigate the phishing risk:

- start authorization only from an explicit **Sign in to GitHub** action
- accept authorization and token endpoints only from the configured GitHub host
- show the host and user code in Gander, then open the returned verification URL
  in the system browser
- never ask the user to paste a GitHub password, token, or browser result into
  Gander
- obey GitHub's returned expiry and polling interval; handle
  `authorization_pending`, `slow_down`, cancellation, denial, and expiry
- validate every newly issued identity with `GET /user` before associating it
  with stored account metadata

## Registration and distribution

For GitHub.com, the maintainer will register one public GitHub App owned by the
project's durable account or organization. Its client ID is public configuration
and may be compiled into release builds. Registration must enable device flow,
keep user-to-server token expiration enabled, request only Metadata read and
Pull requests write, subscribe to no webhooks, and publish the repository URL as
its homepage and support location.

The app must be tested against personal repositories, selected-repository
installations, organization approval restrictions, and SAML SSO. For an
SSO-protected organization, GitHub requires an active SSO session during
authorization; Gander should surface the resulting access failure rather than
silently omitting a configured repository.

## Credential lifecycle

GitHub App user access tokens expire after eight hours by default. Their refresh
tokens expire after six months. Each successful refresh rotates both tokens and
invalidates the old pair, so the credential store update must be atomic. Refresh
before an authenticated request when expiry is near; coalesce concurrent refresh
attempts into one operation. An invalid or expired refresh token returns the
user to sign-in without deleting non-secret repository configuration.

Tokens belong in Electron's main process only. Store encrypted token material
with `safeStorage`; keep only non-secret host, account login, token expiry, and
credential version metadata in JSON. Renderer IPC must expose account state and
sign-in actions, never token values. Logs and errors must redact access tokens,
refresh tokens, device codes, and authorization headers.

On macOS, `safeStorage` protects its encryption key with Keychain. On Linux it
depends on the desktop secret service. Gander must detect an unavailable or
`basic_text` backend and refuse to persist built-in credentials, with a clear
remediation message; silently falling back to plaintext would break the security
claim.

**Sign out** deletes Gander's local access and refresh tokens. It cannot promise
server-side revocation: GitHub's app-token revocation endpoint requires the app
client secret, which must not ship in the desktop bundle. The UI must also offer
**Manage authorization on GitHub**, where the user can revoke the GitHub App and
all associated tokens. A `401 Bad Credentials` response after remote revocation
returns the app to signed-out state. Gander has no always-on webhook receiver, so
it learns about revocation on the next API request.

## Existing token fallbacks

Keep the existing sources, but make built-in credentials the normal interactive
path. The target resolution order is:

1. `GANDER_GITHUB_TOKEN` for explicit automation/test override
2. built-in, OS-protected GitHub App credential
3. configured manual token for advanced use and Enterprise transition
4. repository-specific Git credential helper, then `gh auth token` as a convenience fallback

Manual config tokens are deprecated once secure storage ships. Do not silently
migrate their plaintext values into the OS store: show the source and ask the
user to adopt built-in sign-in or explicitly save the existing token securely.
All sources must be labelled in Settings so the active credential is
predictable.

## GitHub Enterprise

GitHub Enterprise Cloud uses GitHub.com endpoints and the same public GitHub App,
subject to organization app approval and SAML SSO.

GitHub Enterprise Server is a separate deployment target, not something the
GitHub.com client ID can cover. Each server has its own web origin, REST base
(`https://HOSTNAME/api/v3`), app registration/client ID, installation policy,
and potentially private certificate authority. Although current code has a
`GANDER_GITHUB_API_URL` test override, it does not model the web authorization
origin, host-scoped credentials, or app registration. Built-in GHES sign-in must
therefore remain a distinct slice. Manual tokens and host-aware `gh` discovery
may remain the transition path, but credentials must always be keyed by host and
never sent to a different origin.

## Follow-up implementation slices

1. **Secure credential boundary.** Add a main-process credential-store
   interface, `safeStorage` implementation, Linux backend refusal, redaction,
   host-keyed account metadata, and real persistence/IPC tests. Stop returning
   the configured GitHub token to the renderer.
2. **GitHub.com registration and device sign-in.** Register the least-privilege
   GitHub App; implement explicit start/cancel, system-browser handoff, interval-
   correct polling, identity validation, and failure states with a local HTTP
   fake in tests.
3. **Installation-aware repository discovery.** Handle selected installations,
   organization approval/SSO failures, no-installation UX, and installation
   management links without adding GitHub write operations beyond file-viewed mirroring.
4. **Refresh, sign-out, and revocation UX.** Implement atomic rotation,
   single-flight refresh, restart persistence, local sign-out, remote-revocation
   detection, and the GitHub authorization-management link.
5. **Fallback cleanup.** Make credential precedence visible, retain environment
   and `gh` fallbacks, move explicitly accepted manual tokens into secure
   storage, then remove `githubToken` from the JSON config shape.
6. **GitHub Enterprise Server.** Add an explicit host model, per-host app/client
   registration, `/api/v3` and web-auth URL derivation, certificate validation
   guidance, host-aware `gh auth token --hostname`, and GHES integration tests.

Each slice must preserve the rule that file-viewed mirroring is Gander's only
GitHub mutation and that authentication and API failures surface their real,
redacted error.

## Primary sources

Current official documentation reviewed on 2026-08-18:

- GitHub, [Authorizing OAuth apps](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps)
- GitHub, [Scopes for OAuth apps](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/scopes-for-oauth-apps)
- GitHub, [Best practices for creating an OAuth app](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/best-practices-for-creating-an-oauth-app)
- GitHub, [Generating a user access token for a GitHub App](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-user-access-token-for-a-github-app)
- GitHub, [Refreshing user access tokens](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/refreshing-user-access-tokens)
- GitHub, [Repository API permissions](https://docs.github.com/en/rest/repos/repos#list-repositories-for-the-authenticated-user)
- GitHub, [Pull request API permissions](https://docs.github.com/en/rest/pulls/pulls#list-pull-requests)
- GitHub, [OAuth authorization revocation endpoints](https://docs.github.com/en/rest/apps/oauth-applications)
- GitHub, [Authorizing OAuth apps with Enterprise Cloud](https://docs.github.com/en/enterprise-cloud@latest/apps/oauth-apps/using-oauth-apps/authorizing-oauth-apps)
- GitHub, [Registering a GitHub App on Enterprise Server](https://docs.github.com/en/enterprise-server@latest/apps/creating-github-apps/registering-a-github-app/registering-a-github-app)
- Electron, [`safeStorage`](https://www.electronjs.org/docs/latest/api/safe-storage)
