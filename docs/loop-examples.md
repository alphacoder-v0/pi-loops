# Loop examples

Enter each example in the relevant project's pi conversation. Use the name after `--name` to inspect that loop with `/cron runs` or pause it with `/cron disable`.

## Watch for public API changes

```text
/cron add --stateful --name main-watch "0 9 * * *" read the commits on main since the revision in your notes, report anything that changes the public API, and record the new head revision
```

The notes store the last revision the loop examined on `main`. On the next run, the loop compares later commits against that revision.

## Report each advisory once

```text
/cron add --stateful --name deps "0 8 * * 1" run npm audit and report advisories whose id is not already in your notes; append every id you report to that list
```

The notes store the IDs of reported advisories. Use `/cron state deps` to inspect them.

## Verify a change in CI status

```text
/cron add --verify --name ci every 30m run the test suite and report only tests that changed status since your notes
```

`--verify` enables stateful runs and asks a second agent to check the findings. Inspect its decisions with `/cron trace ci 1 checker`. If the checker fails, the findings reach the inbox marked unverified.

## Run against another checkout

```text
/cron add --stateful --name acme-summary --cwd /srv/acme-api --model openai/gpt-5.5 "0 7 * * *" summarize what changed in this repo since your notes
```

Replace `/srv/acme-api` with the checkout and `openai/gpt-5.5` with an available model. A relative directory is resolved from the current project. To remove the model pin later, run `/cron set acme-summary --model -` from the target project.

For a ready-made set of jobs and playbooks, [inspect a packaged recipe](recipes.md). To run on a condition instead of a schedule, [create a trigger rule](triggers.md#rules).
