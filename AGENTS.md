# pi-loops

This repository builds a pi extension.

A **loop** owns its private state and records each run. A **check** evaluates a
project's trigger rules. A **held turn** writes to an existing conversation
under that conversation's lease. Preserve the difference between an unattended
run outcome and the visible outcome of an existing conversation.

The published pi API is the extension boundary. A running session and its
messages belong to pi. Treat what pi keeps in a conversation and what a model
emits as different observations when a reply is retried or compacted.
