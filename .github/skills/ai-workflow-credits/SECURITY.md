# Security model: ai-workflow-credits and copilot-cost-discovery

`ai-workflow-credits` only has settings. The scripts it runs are in `../copilot-cost-discovery/`,
which apm installs from [devex-metrics/copilot-hidden-costs](https://github.com/devex-metrics/copilot-hidden-costs)
(see `apm.yml` and `apm.lock.yaml`). Their model is here because `apm update` refuses to touch a
folder that holds a file it did not install. Review it when an update changes what the scripts do.

## What the scripts do and talk to

- `discover.mjs` sends GET requests to `api.github.com` (repositories, commits, files, pull requests,
  workflows, runs, job logs, artifacts) and `api.githubcopilot.com` (agent sessions and tasks). With a GitHub
  App configured it also sends a POST to `api.github.com` to create an installation token.
- `report.mjs` builds an HTML page and JSON files from that data. It makes no requests.
- `publish-reviews.mjs` reads the same APIs and **pushes** the result to the `gh-pages` branch of
  the `origin` of the clone it is in, or of `--remote`. It never asks for confirmation.

## Credentials used and where they come from

A token from `--token`, `COPILOT_COST_TOKEN`, `GITHUB_TOKEN`, `GH_TOKEN` or `gh auth token`, or a
GitHub App key from a file or `COPILOT_COST_APP_PRIVATE_KEY`. The `gh` token can do more than read.
`publish-reviews.mjs` also uses the user's git credentials to push.

## Untrusted inputs parsed

Job logs, workflow files, the scripts and `package.json` files those start (read as text, never run),
artifacts (ZIP), and pull request titles from the scanned repositories,
the JSON file of an earlier run, and the published report that `publish-reviews.mjs` downloads.

## What it writes and where

`discover.mjs` writes one JSON file (`--out`, default `data/cost-data.json`). `report.mjs` writes a
folder (`--out`, default `site/`). `publish-reviews.mjs` uses a temporary clone and, unless
`--dry-run` is given, pushes to `gh-pages`.

## External programs run

`gh auth token`, and in `publish-reviews.mjs` `git`, both without a shell.

## Mitigations in the code

- A token is refused for any other origin than the one it is meant for (`lib/github.mjs`).
- Log and usage data is parsed by a fixed format and never executed.
- The page puts text from the data in with `textContent`, and has a Content-Security-Policy.
- `apm.yml` pins an immutable release, and `apm.lock.yaml` its commit and a SHA-256 hash per file, so an
  update shows up as a diff.

## Known gaps

- `api.githubcopilot.com` is not a documented API and can change.
- A workflow that prints untrusted text to its log can forge a `Copilot usage:` block, unless it
  filters that text as this repository's workflows do.
- The report and data hold pull request titles, also of private repositories.
