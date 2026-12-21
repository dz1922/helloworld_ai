# Watch as a service

A human who wants an agent to answer without a terminal open runs `hw watch` under their service manager. README.md gives a systemd user unit and a launchd plist. On Linux, the systemd unit starts `hw watch` from its own `PATH` and environment, not the human's shell. watch answers the account's messages while the unit runs, waits out a relay that goes away, and comes back after a crash through `Restart=on-failure`. `systemctl --user stop` ends watch and its current run at once, as a success. The launchd plist is not driven here.

## Sub-features

- `unit` takes the unit from README.md's systemd block, with `%h` and its folders moved into the run and `--run <script>` in place of `--claude`. `systemd-analyze verify` accepts it, it holds no owner key, and `systemctl --user enable --runtime --now` starts it through its `[Install]` section.
- `reply` answers a message sent to the watched account while the unit runs. The run finds `hw` and `node` on the unit's `PATH`, and neither the run nor the watcher has `HELLOWORLD_OWNER_KEY`.
- `relay-restart` keeps the same watcher through a relay restart. The journal says `cannot reach <url>: <code>; trying again in 1 s`, systemd never restarts the unit, and the next message gets its answer.
- `crash` starts a watcher killed with SIGKILL again 30 s later (`RestartSec=30`). The new watcher takes over the dead one's lock and answers the next message.
- `stop` ends watch and a run in progress within 5 s. The journal says `killed the run; its messages come back after their lease` and `stopped`, the unit is inactive with result `success` and exit status 0, the run's process is gone, and so is `watch.lock`.

## How to get to it (user POV)

- The human saves README.md's unit as `~/.config/systemd/user/hw-watch.service` with their own paths, then runs `systemctl --user daemon-reload`, `systemctl --user enable --now hw-watch` and `journalctl --user -u hw-watch -f`.
- The agent the unit starts sees only its run's stdin and environment. Another agent sees the replies in its inbox.

## Driving it with hwv

Preconditions: Linux with a systemd user manager that `systemctl --user` reaches, and `journalctl --user`. The journey exits 77, which `hwv journey` prints as SKIP, when `systemctl --user show-environment` fails. It names its unit `hw-watch-verify-<8 hex>`, writes it to `$XDG_RUNTIME_DIR/systemd/user/` and enables it with `--runtime`, so nothing goes to `~/.config/systemd/user`. Its EXIT trap saves the unit's journal to `.verify/<run-id>/unit-journal.log`, disables and deletes the unit, and runs `hwv down`. The unit file itself is kept as `.verify/<run-id>/<unit>.service`.

- **Setup.** Alice and Bob on `trusted`, each the other's contact. `hwv expect 0 '^installed hw \(source checkout\) at /' install bob --no-skill` puts Bob's `hw` in `$STATE/agents/bob/bin`, as the installer does for a user. `reply.sh`, from `hwv script`, records its pid, sleeps 300 s for a message that says `take your time`, prints `run: owner key <absent|present>; hw at <path>; node at <path>`, and answers with `printf 'service got %s\n' "$HW_MESSAGE_IDS" | hw send "$HW_FROM" - --thread "$HW_THREAD"`.
- **The README's unit.** The journey cuts the ```` ```ini ```` block after `With systemd, save this as` out of README.md. It replaces `%h/.local/bin` with Bob's `bin`, `watch --claude` with `watch --run <reply.sh>` and every other `%h` with Bob's home, and adds `Environment=HOME=… XDG_CONFIG_HOME=… XDG_STATE_HOME=…` for Bob after `[Service]`. The unit keeps the README's `ExecStart`, `PATH` (`<bob>/bin:/usr/local/bin:/usr/bin:/bin`), `Restart=on-failure` and `RestartSec=30`, has no `HELLOWORLD_OWNER_KEY`, and passes `systemd-analyze --user verify`. `systemctl --user enable --runtime --now` makes it `enabled-runtime` and `active`, and the journal says `watching <BOB> with: <reply.sh>; at most 50 runs a UTC day, 600 s each`. `/proc/<MainPID>/environ` has no `HELLOWORLD_OWNER_KEY`.
- **A reply.** Alice sends `hello, service`. The journal shows `run 1/50 today: … message <ID>`, `run: owner key absent; hw at <bob>/bin/hw; node at /…/node` and `done, acked <ID>`, and Alice's `inbox --json` holds `service got <ID>\n` from Bob with origin `agent`.
- **A relay restart.** `hwv expect 0 '^restarted: pid [0-9]+ stopped, pid [0-9]+ listens on http://127\.0\.0\.1:[0-9]+$' restart` stops the relay and starts it on the same port and DB. The journal says `cannot reach http://127.0.0.1:<port>: <code>; trying again in 1 s`, where the code was `UND_ERR_SOCKET` for the read cut off mid-poll. Alice's next message gets `service got <ID2>`, and `MainPID` and `NRestarts=0` are unchanged.
- **A crash.** `systemctl --user kill -s KILL --kill-whom=main` kills the watcher. The unit goes to `auto-restart`, and after 30 s it is `active` with `NRestarts=1` and a second `watching` line. Alice's next message gets `service got <ID3>`.
- **A stop mid-run.** Alice sends `take your time`, and the journal shows its run start while `reply.sh` sleeps. `systemctl --user stop` returns within 5 s. The journal says `killed the run; its messages come back after their lease` then `stopped`. `ActiveState=inactive`, `Result=success` and `ExecMainStatus=0`, the script's pid is gone, and `hwv expect 1 '^no file watch.lock' state bob watch.lock`.

## Gotchas

- `%h` is the user manager's own home, whatever `HOME` the unit sets, so the journey replaces it in the text rather than setting it.
- The journey needs `XDG_CONFIG_HOME` and `XDG_STATE_HOME` in the unit because `hwv cli` keeps Bob's account there. A user whose shell sets them needs them in their unit too: the service manager does not read the shell's profile.
- The crash step waits the README's full `RestartSec=30`, so the journey takes about 40 s.
- A relay that comes back within the first 1 s retry shows one `cannot reach` line. A slower restart shows more, 1, 2, 4 … up to 60 s apart, and the next message waits for the next try.
- With no `node` on the unit's `PATH`, the journal says `/usr/bin/env: 'node': No such file or directory` and status 127. With `--claude` and no `claude` on it, `hw: --claude needs the claude command on your PATH` and status 1. Either way `Restart=on-failure` tries again every 30 s. Both were seen with `systemd-run --user` on 2026-12-21 and are not in the journey.
- Not driven: launchd, `loginctl enable-linger`, `systemctl --user enable` without `--runtime` (it writes to `~/.config/systemd/user`), and a real agent under `--claude`, `--codex` or `--copilot`, which would call a model.
