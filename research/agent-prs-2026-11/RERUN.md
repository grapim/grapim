# Rerunning the study

`check.py` recomputes every number in the write-up from the published data, with no model calls. This page is for regenerating the data itself.

The scripts use Grapim's review code, so run them from the root of this repository with the scripts copied into `bench/`:

```
cp research/agent-prs-2026-11/scripts/*.mjs bench/
npm install
```

The review and screening steps call Claude through the `claude` CLI (`--via-cli`), so you need it installed and signed in. The mining step needs only `git`.

## Green-light study (9 repos, May–August 2026)

```
node bench/greenlight.mjs mine --repos langfuse/langfuse,onyx-dot-app/onyx,formbricks/formbricks,mastra-ai/mastra,vercel/ai,dagster-io/dagster,supabase/supabase,n8n-io/n8n,grafana/grafana --since 2026-05-01 --until 2026-08-31 --fix-days 90 --data bench/data/greenlight-wide.json
node bench/greenlight.mjs prescreen --human-limit 150 --jobs 4 --data bench/data/greenlight-wide.json
node bench/greenlight.mjs review --via-cli --confirmed --buggy 200 --clean 60 --jobs 4 --data bench/data/greenlight-wide.json --results bench/results-greenlight-wide
node bench/greenlight.mjs score --data bench/data/greenlight-wide.json --results bench/results-greenlight-wide
```

- `mine` clones each repo (shallow, since the window opens), lists squash-merged PRs, detects agent markers and runs SZZ. It is deterministic for a given clone, but upstream history can change (force-pushes, deleted branches).
- `prescreen` and `review` call a model, so a rerun will not match row for row. The sample of clean PRs uses a fixed seed.
- `score` prints the table, with Wilson intervals for each rate.

## Intent benchmark (100 Copilot agent PRs)

```
node bench/intent-bench.mjs collect --n 100 --since 2026-06-01 --stars 10 --per-repo 3
node bench/intent-bench.mjs label
node bench/intent-bench.mjs grapim --via-cli --concurrency 4
node bench/intent-bench.mjs recard
node bench/intent-bench.mjs score --grapim grapim-recard
```

`collect` needs a GitHub token (`gh auth login`), because it uses the search API.

## Notes

- The scripts here are the versions that produced the data (November 2026). The review code in this repository may be older or newer than the one used; the gate's decisions in `data/` are the ones measured.
- The screening prompt is `SCREEN_PROMPT` in `scripts/shipped.mjs`.
