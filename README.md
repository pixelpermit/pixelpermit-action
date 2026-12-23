# PixelPermit Visual Review – GitHub Action

## Live Demo

- **Live Demo PR #1:** https://github.com/pixelpermit/pixelpermit-playwright-demo/pull/1
- **Hosted Visual Diff Report:** https://review.pixelpermit.de/github/review/2ee48b2a350f180b36634eba13e3e3d6f294d040911edf472d45c212b3c23872
- **Website:** https://pixelpermit.de/en/

![GitHub PR visual review summary comment](https://pixelpermit.de/assets/github-pr-comment.png)






Catch unintended visual changes before deployment. This action runs your Playwright screenshot tests on every pull request, compares them with the baseline of the PR's base commit and submits the comparison to [PixelPermit](https://pixelpermit.de). PixelPermit posts the result as a check and opens review conversations in the pull request; reviewers approve or reject screenshot changes in the comparison report.

- Website: https://pixelpermit.de
- Support: [info@pixelpermit.de](mailto:info@pixelpermit.de)

## Prerequisites

1. Install the **PixelPermit** GitHub App on the repositories you want to check: https://github.com/apps/pixelpermit/installations/new
2. Your project uses [`@playwright/test`](https://playwright.dev/docs/test-snapshots) with screenshot assertions (`toHaveScreenshot()` / `toMatchSnapshot()`) and committed baseline snapshots in `*-snapshots/` directories.
3. The workflow runs on `pull_request` events from the **same repository** (pull requests from forks are not supported).

No API secret is needed: the action authenticates to PixelPermit with a short-lived GitHub Actions OIDC token.

## Usage

Create `.github/workflows/pixelpermit.yml`:

```yaml
name: Visual Review
on:
  pull_request:
    types: [opened, reopened, synchronize, ready_for_review]

permissions:
  contents: read
  id-token: write

jobs:
  comparison:
    if: github.event.pull_request.head.repo.id == github.event.pull_request.base.repo.id
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - run: npm ci
      - run: npx playwright install --with-deps chromium firefox webkit
      - uses: pixelpermit/pixelpermit-action@v1
        with:
          api-url: https://review.pixelpermit.de
      - uses: actions/upload-artifact@v4
        if: always()
        with:
          name: visual-report
          path: visual-report/
```

`@v1` follows the latest v1 release; `@v0.2.0` pins the exact version.

### Required permissions

| Permission | Why |
| --- | --- |
| `contents: read` | Check out the pull request and read the baseline snapshots from Git history. |
| `id-token: write` | Request the GitHub Actions OIDC token that authenticates the report submission to PixelPermit. |

The action does not need `pull-requests: write`: PixelPermit comments on the pull request through the installed GitHub App.

Use the default `actions/checkout` settings for pull requests (the PR merge commit). If you set `fetch-depth`, make sure the base commit is available or can be fetched from `origin`.

### Recommended branch protection

For your default branch, require pull requests, select the PixelPermit check as a required status check and enable **Require conversation resolution before merging**, so a pull request cannot be merged while screenshot changes are still waiting for review.

## Inputs

| Input | Required | Default | Description |
| --- | --- | --- | --- |
| `api-url` | yes | – | HTTPS origin of the PixelPermit service: `https://review.pixelpermit.de` |
| `report-path` | no | `visual-report/visual-report.json` | Output path for the generated JSON visual report (must stay inside the workspace). |
| `playwright-config` | no | – | Repository-relative Playwright configuration file. |
| `baseline-sha` | no | PR base commit | Git commit that contains the baseline snapshots for the PR base, if your pipeline stores baselines separately. |
| `admin-api-key` | no | – | Operator key, only for the operator's own repositories. Customers do not need it. |

## Versions

| Tag | Meaning |
| --- | --- |
| `v1` | Latest v1 release (currently `v0.2.0`). |
| `v0.2.0` | Pinned release. |

## Support

Questions or problems: [info@pixelpermit.de](mailto:info@pixelpermit.de) · https://pixelpermit.de
