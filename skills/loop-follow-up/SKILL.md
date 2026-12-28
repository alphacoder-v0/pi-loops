---
name: loop-follow-up
description: Wake this recurring loop once or pause scheduled checks. Exclude one-shot jobs and new reminders.
---

# Schedule one follow-up

Use only in a run of the current recurring stateful loop. It needs Bash and the matching pi-loops CLI on PATH.
If Bash is unavailable, leave the schedule unchanged. A person changes the regular schedule separately.

Use one direct Bash command on one line. Pass the time, the note and an optional third argument
in separate literal single quotes. Use a relative time such as `in 20m` or an ISO time with an
offset after `at`. Include `'quiet'` to skip future schedule slots before that time.
It does not cancel work already in the queue or block a manual run.

```sh
pi-loops automation wake 'in 20m' 'Check the build again'
pi-loops automation wake 'in 2h' 'Review the next report' 'quiet'
```

For a dated handoff, include the person's UTC offset or `Z`, for example `'at 2031-05-06T14:00+08:00'`.
Use a real time inside the next seven days. Never guess the offset. For a local clock time use
`'at 6pm'`. Use `'in 20m'` when the delay matters regardless of the machine's timezone.

Write a short note in your own words. Use plain text without apostrophes, newlines or shell syntax.
Avoid flag names such as -h or --help. They can print help without requesting a wake.
Never paste command fragments, include a job ID, add a pipe or retry through a different tool.
A wake must be 60 seconds to 7 days ahead. Use at most 500 characters for the note. The host
refuses a new wake after 24 wakes in the last 24 hours, counting the run log and any current wake.
A second successful request replaces the entire first one.

Only a reply starting with `set:` confirms a change. Check the time and the next scheduled run.
The run that receives this wake reads the note under `[woken]`. Keep other context in your loop notes.
Exit 0 with `"set":false` is an unclaimed draft. It changes nothing. Exit 2 means invalid arguments.
If the CLI is missing, report the missing launcher. Do not use a substitute.
On `not set:` or any other error, report the reason and stop. Never write the clock.
