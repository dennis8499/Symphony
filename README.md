# Symphony for GitLab

Symphony dispatches your GitLab CE 16.11.10 issues to a local Codex agent while VS Code is open. Review the exact changes in VS Code, then publish a branch and Draft Merge Request when you are ready.

## Connect and run

1. Install the `.vsix` with **Extensions: Install from VSIX** in VS Code Desktop. The Windows workflow uses Git on the application `PATH` and Codex CLI 0.175.0 with its Windows sandbox configured and an active login.
2. Run **Symphony: Connect to GitLab**. Enter the GitLab HTTPS base URL, the Group's full path or numeric ID, and your Personal Access Token with `api` scope. VS Code stores the token in `SecretStorage`. If your instance uses a private CA, set **Symphony: GitLab CA File** in User Settings to its PEM CA bundle before connecting.
3. Open the **Symphony** view in Explorer. It lists your open issues from accessible, active projects in the Group and its subgroups. Label an issue `symphony:ready` and choose **Start Dispatching**. The extension checks GitLab every 30 seconds and runs one issue at a time. If another window owns dispatch, use that window for run and publish commands.
4. On an issue marked **Ready for review**, choose **Review Changes** and open the files to inspect. Use **Publish Draft Merge Request** on the same issue and confirm the displayed commit. The branch is `symphony/<user-id>/<issue-iid>`. Open the MR in GitLab to continue review or merge. Successful dispatch, publishing and retry state is stored locally.

The Codex runner uses the checked-out repository's `WORKFLOW.md` Markdown body as optional instructions, along with the issue itself. It runs with a writable issue checkout, blocked tool networking and disabled external tools. When a run needs setup, permissions or input, use **Show Output**, inspect the checkout and use **Retry Run** after resolving it. If the project's default branch changes during review, use **Rebuild Review for New Default Branch** to queue a fresh checkout and preserve the previous one. Git LFS changes are kept locally for manual review and publication. A GitLab profile commit email is used for review commits.

## Build and verify

Install Node.js 22 or later, Rust with the `wasm32-unknown-unknown` target and `wasm-pack`. On Windows use the Visual Studio C++ build tools and Windows SDK from a developer terminal.

```text
npm ci
cargo test --locked --manifest-path core/Cargo.toml
npm test
npm run test:extension
npm run package
```

`npm run test:extension` starts an isolated VS Code Desktop test profile. Set `SYMPHONY_CODE_EXE` to the native VS Code executable if the default installation is elsewhere. The packaged extension includes the Wasm binary and JavaScript bindings. Rust is needed for builds.

For `npm run test:gitlab`, use a disposable `gitlab/gitlab-ce:16.11.10-ce.0` instance on loopback with HTTPS. Set `SYMPHONY_GITLAB_TEST_URL`, `SYMPHONY_GITLAB_TEST_CA_FILE` and `SYMPHONY_GITLAB_TEST_ADMIN_FILE`. The last two settings point to a PEM CA bundle and a file containing the fixture administrator's `api` token. The test checks the server version and creates isolated groups, projects and two users. Remove the disposable instance after testing.
