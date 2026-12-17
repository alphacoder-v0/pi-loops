# Goals: holding a session to a stop condition

`/goal` is a stop condition the session is held to, and the only mechanism
here that asks "am I done yet". Cron jobs, loops and triggers all run on a clock or an event; a goal
runs on a judgement.

```
/goal the test suite passes and the changes are committed
```

After every settled turn an evaluator — a model call with no tools, reading only a bounded
transcript of the whole conversation on the active branch — answers one question: is the condition
satisfied? Evidence from an earlier turn counts: the evaluator sees the session, not just the run
that happened to end. It must reply in a fixed shape,
quoting the transcript:

```json
{"ok": true,  "reason": "npm test reported 0 failures"}
{"ok": false, "reason": "3 tests still fail in parser.test.ts"}
```

`ok: false` sends the agent back to work with what is missing, as a normal user turn. `ok: true`
stops and shows the evidence. Missing evidence is not success: an evaluator with nothing to point at
is told to answer `{"ok": false, "reason": "insufficient evidence in transcript"}`.

## What bounds it

| Guard | Behaviour |
|---|---|
| Continuations | At most 8, then the goal is `budget_limited` and pauses |
| Evaluator failure | Pauses with the reason; it never loops on an evaluator that cannot decide |
| Waiting on you | When the agent asked you for something it cannot get alone, the evaluator answers `needs_person`. The goal does not send the agent back: it is `waiting`, and costs no continuation. The terminal says `[goal] waiting on you: <the question the agent asked>. Answer here and the goal goes on.` Your next message in the conversation is the answer: it says `[goal] your answer resumed the goal`, and the turn it starts is judged when it settles. A message you send from the page counts too. A scheduled prompt, an answer's turn and a continuation do not. You do not type `/goal resume` |
| Transcript | 40 000 characters, truncated from the front so the newest evidence always survives |
| Tools | None. The evaluator reads, it does not act |
| Interruption | Esc on a turn pauses the goal — it stays paused across `--resume` until `/goal resume` — and Esc during an evaluation stops that evaluation the same way |
| Its own timeout | 2 minutes; it is one read, not a piece of work |

`/goal pause` and `/goal clear` work on a waiting goal as on any other. A goal that Esc or the
continuation limit paused still needs `/goal resume`: your next message does not resume it.
`/goal resume` after a budget limit starts the allowance again (also when you paused it in
between), and after an Esc starts
evaluating again: stopping a turn is taken as stopping the goal, since the next message you sent
would otherwise end with the evaluator sending the agent back to work. A `/goal` command typed
while an evaluation runs stops that evaluation, and what it would have decided is discarded: the
command has already set the goal you asked for. A turn that settles while the evaluator is still reading (you
asked something meanwhile) is judged as soon as that evaluation returns, so a continuation held for
it does not wait for you to type again. `pause`, `resume` and `clear` are
matched as whole words, so `/goal clear the type errors first` sets that as the condition rather
than dropping the goal.

## Commands

```
/goal <condition>     hold this session to a condition (then send a prompt to begin)
/goal                 show the condition, the status, and what the evaluator last said
                      (with none set: what a goal is, one condition in words, and what setting one starts)
/goal pause           stop evaluating, keep the condition
/goal resume          start evaluating again
/goal clear           drop the goal
```

## Where it lives

Each state change is appended to the session as a `goal_state` entry, so `--resume` picks the goal
up where it left off. A continuation is a request addressed to the session
(`requests/<session>.jsonl`), handed to the agent once it is idle: a window that quits leaves it for the next one while the goal is
pursued, and a continuation on its way is not judged again, so it is charged once. Esc pauses the
goal, and a continuation still queued for it is dropped with it; `/goal resume` judges the next turn
afresh. The status line shows `goal: <status>`; the
statuses are `pursuing`, `waiting`, `paused`, `achieved`, `budget_limited` and `cleared` (what
`/goal clear` leaves behind). The browser page's goal box shows the status too, and while the goal is active a line above the composer says it where the conversation is: a waiting goal's question, with what answers it. The conversation
list and `pi-loops sessions` show `goal: waiting on you` for a session with a waiting goal. To
answer, open that conversation and send a message.

The evaluator runs as a sub-agent with the session's model, so it is billed like any other run and
its transcript is kept with them.
