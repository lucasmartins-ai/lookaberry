# CLAUDE.md

## Waiting and writing files

Counted from this repo's Claude Code session transcripts (one source, not repeated measurements) (no sessions ran here in the week to 2026-12-25, so the numbers below are all-time).

- Never `sleep N` in the foreground to poll a log, a process or a subagent. Start a job longer than about a
  minute (a build, a test suite, a render, a deploy check) with the Bash tool's `run_in_background` and keep
  working; the harness wakes you when it exits. Subagents report when they finish. To wait for a condition,
  such as a line in a log or a port answering, use one Monitor until-loop. Across all recorded sessions, foreground sleeps took 0.7 h.
- Create and append files with the Write and Edit tools, not `cat > file <<'EOF'`, `cat >>` or
  `python3 - <<'EOF'` patch scripts. Across all recorded sessions, 23 heredoc Bash calls that ran no build or test took more than 120 s each, 16.8 h in total. Those sessions predate the per-call start marker, so this is an upper bound that also counts approval and idle time.
