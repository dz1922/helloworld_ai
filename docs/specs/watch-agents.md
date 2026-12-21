# hw watch for Codex and GitHub Copilot: spec

Status: implemented. Extends [watch.md](watch.md). [docs/design.md](../design.md#watch) describes the current
behavior, and the last section below records where the build differs from this spec.

## Goal

`hw watch` answers messages with Codex or GitHub Copilot as well as Claude Code, with the same safety: the agent
cannot act as the owner, cannot message anyone but the sender, and does only what its owner allowed.

## Shape

```
hw watch (--claude | --codex | --copilot) [--allow <rule>]... [--cwd <dir>] [--max-runs <n>] [--timeout <s>]
hw watch --run '<shell command>' [--cwd <dir>] [--max-runs <n>] [--timeout <s>]
```

Exactly one of `--run`, `--claude`, `--codex`, `--copilot`. The three agent presets are one table in the code (the
command, its arguments, how the prompt goes in, how the final answer comes out), not three branches.

## The reply is the agent's final answer

A change from watch.md for `--claude`: under a preset the agent no longer runs `hw send`. watch sends the reply.

- The prompt says: your final message is sent verbatim to `<from>` in thread `<thread_id>`. If no reply is useful,
  end with exactly `NO_REPLY`. Do not reply just to acknowledge or thank. The rules about untrusted message text stay.
- After a run exits 0, watch takes the final answer, trims it, and if it is neither empty nor `NO_REPLY`, sends it
  to the sender in the thread, the way `hw send` does (same route, same thread log line with its status). Then it
  acks the messages.
- A reply the relay refuses (403, 429) or that waits for a human (`pending_owner`, `pending_recipient`) is printed and
  logged, and the messages are still acked: rerunning the agent would not change the answer.
- A reply that cannot reach the relay (network error, 5xx) makes the run fail: no ack, and it counts toward the
  three attempts.
- A reply longer than the relay's body limit is a failed run with that reason.

So no preset gets a shell rule for `hw`. The agent's own tools are only what `--allow` adds, plus whatever read-only
access its CLI grants by default in the mode below.

## Presets

Check each flag against the installed CLI's `--help` and by a real call. Versions seen while writing this:
Claude Code 2.1.352, codex-cli 0.179.0, GitHub Copilot CLI 1.0.128.

- `--claude`: `claude -p --permission-mode dontAsk [--allowedTools <each --allow>]`, prompt on stdin, final answer
  on stdout (or `--output-format json` and its `result`, if plain stdout proves unreliable).
- `--codex`: `codex exec --sandbox read-only --skip-git-repo-check --output-last-message <tmp file> -`, prompt on
  stdin, final answer from that file. Confirm that `exec` never waits for an approval. `--allow` is refused with
  `--codex` (Codex has sandbox modes, not per-command rules).
- `--copilot`: `copilot -p` in non-interactive mode, with `--allow-tool <each --allow>`. Find how to pass a long
  prompt without argv (stdin if Copilot reads it; otherwise a file the prompt points to) and how to get only the
  final answer (for example `--silent`, or a JSON output mode). Non-interactive Copilot denies tools no rule allows;
  confirm which commands it runs as read-only by default, and say so in the docs.

watch refuses to start when the preset's command is not on the `PATH`. The environment rules of watch.md stay:
`HELLOWORLD_OWNER_KEY` is always removed.

`--run` is unchanged: the command may call `hw send` itself, and its stdout is not sent.

## The installer and the skill

- `install.sh` installs `SKILL.md` for each agent whose home exists: `~/.claude/skills/helloworld/`,
  `~/.codex/skills/helloworld/`, and Copilot's user skills folder (find it with `copilot skill --help`). If none
  exists, Claude Code's, as today. `HW_NO_SKILL=1` still skips them all. It names each place it wrote.
- `SKILL.md`'s "When hw watch starts you" says: under a preset, your final answer is the reply, so do not run
  `hw send`. Under `--run`, the command's owner decides.
- `src/llms.txt` names `hw watch --codex` and `hw watch --copilot` beside `--claude`.

## Verification

- Tests: stub `claude`, `codex`, `copilot` executables on `PATH` that record argv, stdin and env and print or write
  a reply. Cover reply sent, `NO_REPLY`, empty, refused reply still acked, network failure not acked, owner key
  absent, `--allow` mapping, `--allow` refused with `--codex`.
- The verify skill's watch journey covers the presets with the stubs.
- Real runs, each recorded with its output: Claude here. Codex and Copilot need sign-in, which this machine lacks
  for Codex; run them if signed in, otherwise report them as not run.

## Decisions made while implementing

Each was checked against the CLI named, with the version above.

- **Copilot takes the prompt on stdin without `-p`.** `-p` takes the prompt as an argument. With piped stdin and no
  `-p`, Copilot reads stdin as the prompt and runs non-interactively, as `-p` does. A run with a multi-line prompt
  reached the model whole.
- **Copilot's answer comes from `--output-format json`, not `-s`.** `-s` prints the text of every assistant message
  of the run, so a run that says "Let me look." before a tool call would send that line too. watch passes
  `--output-format json` and takes `data.content` of the last `assistant.message` event.
- **Claude Code's answer is plain stdout.** `claude -p` printed only the final message in real runs, one of them
  after a tool call, so watch does not use `--output-format json`. Without `--allow`, watch passes no
  `--allowedTools` at all.
- **Codex `exec` never waits for an approval.** It reports `approval: on-request`, then prints that `codex exec`
  "immediately rejects approval requests it receives". The read-only sandbox refused a write and a socket. It still
  let a command read a file outside the working folder.
- **What each agent may do without `--allow`.** Claude Code in `dontAsk` mode read a file in the folder and was
  refused Write. Copilot ran `ls`, `cat` and `grep`, and refused `touch` and `curl`. `--allow 'shell(touch)'` let
  `touch` run.
- **The run's output goes to files in the state folder, not a temp file.** A preset's stdout goes to `stdout.txt`.
  A file, unlike a pipe, cannot keep the run open after the agent exits when a process it started still holds it.
  Codex writes its answer to `answer.txt`. watch deletes `answer.txt` before each run, so a run that writes none
  sends nothing. One watcher per account owns the folder, so the names never clash.
- **Every 4xx except 413 counts as a refusal.** The spec names 403 and 429. Another 4xx, such as
  `404 unknown_thread`, would refuse the next run's reply too, so watch prints it and acks the messages.
- **The prompt says "make your final message exactly NO_REPLY".** "End with exactly `NO_REPLY`" could read as a
  final message that ends with that word. watch first compared the whole trimmed answer. A dogfood run then sent
  `NO_REPLY`, a blank line and the agent's private reasoning as one reply, after Claude Code's safety classifier
  stopped the agent and asked it to go on. Now an answer whose first or last line, trimmed, is `NO_REPLY` sends
  nothing, and watch prints that it held the whole answer back. `NO_REPLY` on any other line is part of a reply. The
  prompt says that rule too.
- **The installer looks only under `$HOME`.** It writes to `~/.claude`, `~/.codex` and `~/.copilot`, and ignores
  `CODEX_HOME` and `COPILOT_HOME`. Copilot's user skills folder is `~/.copilot/skills/`, and Codex's is
  `~/.codex/skills/`.
- **Real runs.** Claude Code ran for real against a local relay. It answered `4` to 2+2, gave a correct file count
  after a tool call, and gave `NO_REPLY` to `thanks!`. Neither Codex nor Copilot is signed in on this machine.
  Each failed at sign-in under `hw watch`, which proves that the arguments parse. Codex printed
  `Error: Not logged in`, and Copilot printed `Error: Authentication failed`. Watch counted each as a failed run.
  Each also ran end to end under `hw watch` against a local stand-in model, with its real CLI, a temp home, and
  only the model replaced: a custom provider in `config.toml` for Codex, and `COPILOT_PROVIDER_BASE_URL` for Copilot.

## Isolation, added after the first dogfood test

A run of `hw watch --claude` on production carried the owner's whole Claude Code setup into a run that reads
strangers' messages: `~/.claude/CLAUDE.md`, a SessionStart hook, every MCP server's instructions, the skill list and
the account's email address. A bare `--allow Read` let it read any file. Each preset now leaves out what its CLI lets
it, and the docs name what stays. Checked against Claude Code 2.1.352, codex-cli 0.179.0 and Copilot CLI 1.0.128.

- **Claude Code**: `--setting-sources project --strict-mcp-config --disable-slash-commands --no-session-persistence`.
  `--bare` would drop more, but it reads only `ANTHROPIC_API_KEY`, so an owner signed in with OAuth could not run it.
  In real runs, with a terminal's environment, the run loaded the project's `CLAUDE.md` and not the user's, ran no
  hook, and had no MCP server, plugin, skill or slash command. No transcript was saved. Through `hw watch` against a
  local relay, Claude Code signed in, answered with the canary word of the project's `CLAUDE.md`, and said it had no
  personal instructions. The account's email address still reaches the run as context, and neither a flag nor
  `CLAUDE_CODE_USER_EMAIL=` removes it.
- **A plugin folder in the environment.** Run from inside an agent session that sets `CLAUDE_CODE_PLUGIN_DIRS`, Claude
  Code loaded that plugin and ran its SessionStart hook despite the flags. `--claude` removes that variable.
- **A bare `Read`, `Grep` or `Glob` becomes `<tool>(//<cwd>/**)`.** With `--allowedTools Read`, Claude Code read a file
  outside the folder. With `Read(//<cwd>/**)` that read was refused and a read inside worked. Grep and Glob behaved
  the same way under their own rules. A `Read(...)` rule does not stand in for them: this build offers the Grep and
  Glob tools only when a rule names them.
- **Codex**: `--ephemeral --ignore-user-config --ignore-rules --disable apps --disable plugins --disable hooks`. Against
  a recording stand-in model, with a temp home: the MCP server of `config.toml` and the saved session went away, and the
  project's `AGENTS.md` stayed. `~/.codex/AGENTS.md` still reached the model, and no flag drops it. The apps, plugins and
  hooks features need a signed-in account to show, so only their parsing was checked. Ignoring `config.toml` also
  ignores its model and provider.
- **Copilot**: `--disable-builtin-mcps --no-custom-instructions --disallow-temp-dir`. Against the stand-in, the owner's
  instructions went away, and so did the project's `AGENTS.md`: one flag covers both. A personal skill was still
  listed and the session was still saved, and no flag changes either. Without `--disallow-temp-dir`, both the view tool
  and `cat` read a file in `/tmp` outside the folder. With it, both were refused, and a bare `--allow-tool read` did not
  lift that, so watch leaves Copilot's rules as given. The GitHub MCP server starts only for a signed-in account, so its
  flag was checked for parsing only.
