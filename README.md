# ci-workflows

Reusable GitHub Actions workflows.

## ocr-review

AI review of pull requests with [Alibaba Open Code Review](https://github.com/alibaba/open-code-review). It posts inline comments on the changed lines and one summary comment that is updated in place on each push. The write-up is [Open Code Review on GitHub Actions](https://gengwg.substack.com/p/open-code-review-on-github-actions).

Add `.github/workflows/ocr-review.yml` to a repo:

```yaml
name: ocr-review

on:
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review]

permissions:
  contents: read
  pull-requests: write

jobs:
  review:
    uses: gengwg/ci-workflows/.github/workflows/ocr-review.yml@main
    with:
      llm_url: ${{ vars.OCR_LLM_URL }}
      llm_model: ${{ vars.OCR_LLM_MODEL }}
    secrets:
      llm_auth_token: ${{ secrets.OCR_LLM_AUTH_TOKEN }}
```

Then set the repository variables `OCR_LLM_URL` (an OpenAI-compatible `/v1/chat/completions` endpoint) and `OCR_LLM_MODEL`, and the secret `OCR_LLM_AUTH_TOKEN`.

What it does:

- Reviews same-repo, non-draft PRs. Fork and Dependabot PRs skip, because they get no secrets. Marking a draft ready starts a review.
- A new push cancels the running review for that PR.
- The job goes red if the review fails or the summary comment never posts. When a review fails, times out or is cancelled, the summary is rewritten to say the current commit has no review, so an earlier all-clear never stays up.

### Merge risk

Off by default. Set `merge_risk: true` next to `llm_model` to add one line to the summary comment:

> **Merge risk: high.** Bumps the HTTP server a major version, so a changed default could break every route; 1 high finding open.

- The level is `low`, `medium`, `high` or `critical`. A separate model call on the diff and the findings picks it, by asking what goes wrong if the change has a mistake nobody noticed.
- An open high or critical finding sets the minimum level. A finding is open until its review thread is resolved or the code under it changes, so resolve threads you have dealt with.
- It says `not rated`, never `low`, when the review was partial or the rating failed.
- It is advice. It never approves, blocks or fails a pull request, and the model can be wrong or be misled by text in the diff.
- The endpoint must support `response_format` with a JSON schema.

Callers use `@main`, so fixes here reach every repo. PRs to this repo review themselves with the PR's copy of the workflow (`self-review.yml`) before a change reaches other repos.
