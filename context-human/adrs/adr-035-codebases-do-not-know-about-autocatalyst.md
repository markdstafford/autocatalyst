---
created: 2026-12-24
last_updated: 2026-12-24
status: accepted
decided_by: markdstafford
superseded_by: null
---

# ADR-035: Codebases don't need to know about Autocatalyst

## Status

Accepted

## Context

Autocatalyst runs commands from the codebases it works on and reads the results. Some features would be more
precise if the codebase helped. For example, its tests could print a special line that names each failed test.
A change like that is small, but it ties the codebase to Autocatalyst.

## Decision

**A codebase works the same whether or not Autocatalyst runs its commands. Autocatalyst never requires or
invites anyone to add code, tests or scripts to a codebase just for Autocatalyst.**

- Keep settings that only Autocatalyst needs, such as verification commands and time limits, in Autocatalyst's
  project settings.
- Rely on things that codebases already have, such as commands, exit codes, Git and CI.
- Don't offer optional hooks. An optional hook still ties the codebase to Autocatalyst.
- If a feature needs a codebase's help to be precise, accept the less precise result or ask the owner to decide.

This decision doesn't cover documents that Autocatalyst helps write, such as specs. The code doesn't depend on
them.

## Consequences

**Pros:**
- A team can start or stop using Autocatalyst without changing its codebase.
- Autocatalyst treats every codebase the same way.

**Cons:**
- Autocatalyst sometimes knows less than it could. For example, it can't tell which test was running when a
  command timed out, so a person may need to read the output.

## Alternatives considered

### Offer optional hooks

**Pros:** codebases that add a hook get more precise results.
**Cons:** Autocatalyst has to support codebases with and without the hook, and those with it depend on
Autocatalyst's format.
**Why not chosen:** the extra precision isn't worth tying a codebase to Autocatalyst.
