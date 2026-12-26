# CLAUDE.md

## Waiting and writing files

- Never `sleep N` in the foreground to poll a log, a process or a subagent. Start a job longer than about a minute (a build, a test suite, a deploy check) with the Bash tool's `run_in_background` and keep working; the harness wakes you when it exits. Subagents report when they finish. To wait for a condition, such as a line in a log or a port answering, use one Monitor until-loop.
- Create and append files with the Write and Edit tools, not `cat > file <<'EOF'`, `cat >>` or `python3 - <<'EOF'` patch scripts.
