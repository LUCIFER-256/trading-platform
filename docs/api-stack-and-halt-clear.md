# API stack bring-up and halt-clear procedure (revision 2)

Status: revision 2, 2026-12-20, after the procedure was run on the user's host (ledger items 68 and 69). Written by the auditor (AI #2).

Real market data is not committed, not pasted into an AI assistant, and not copied off the host. The clear tool shows halt prices on your own terminal only. Do not copy that output anywhere: no clipboard, no screenshot, no note, no chat. Evidence for the ledger is counts, reason codes and times only.

## What this sets up, and why

The halt-clear tool logs in as a `SUPER_ADMIN` through the API, over HTTPS on this computer, and then calls the database function that clears the halt. For that the host needs:

1. An API process that listens on a private Unix socket (`~/market-data-run/api/api.sock`).
2. An nginx container that terminates TLS for `https://localhost` and forwards to that socket. It is published on loopback only.
3. A local certificate authority and a certificate for `localhost`.
4. Three database logins, each with one purpose: `platform_api_login` (member of `platform_runtime` only), `platform_operator_login` (member of `platform_market_data_operator` only) and a temporary `platform_prov_login` that exists only while the first `SUPER_ADMIN` is created.
5. One `SUPER_ADMIN` user.

Everything is stopped again when you are not clearing a halt. The helper script `api-stack.sh` does the mechanical parts. It prints no secrets. The passwords it creates are random, are never typed or put on a command line, and are written only to two files of mode 600.

## What the auditor tested, and what it did not

Tested by the auditor in a scratch environment (PostgreSQL 16 with a `uuidv7()` shim and trust authentication, nginx 1.24 from the Ubuntu package, a test user id standing in for the container's nginx user, Node 22.23.5):

- the helper: `check`, `roles`, `verify-roles`, `tls`, `acl`, `start-api`, `verify`, `bootstrap` (success, password mismatch, second attempt, bad user code) and `status`;
- the repository's own `infra/nginx/nginx.conf`, with only the three file paths and the worker user changed (the diff was empty apart from those);
- who can reach the API socket: the owner and the named nginx user id can, an unrelated user cannot, even with access to the folder;
- the whole clear flow, with the real `clear-halt` tool on a pseudo-terminal: login through nginx over TLS (certificate verified against the new CA, no `-k`), the real API, the real database function, logout (the session was revoked), the halt resolved. A second `bootstrap` was refused and the temporary login was dropped on every path;
- no password or session secret appeared in the API, nginx or PostgreSQL logs of that run.

NOT tested, so the first run on your host is the test of these:

- building and running the nginx container itself (the auditor's environment cannot reach the Docker registry). Two assumptions rest on this: the image's `nginx` user, whose id the helper reads from the image at run time, and the bind mounts;
- PostgreSQL 18 with `scram-sha-256` on your host, and your `pg_hba.conf`;
- the `sudo` prompts on your host.

If a step fails, stop and paste the output (it contains no secrets). Do not work around a failure.

## Part A. One-time setup

Run each command on its own line. The helper loads nvm and Node 22.23.2 itself.

1. Install the helper. It must show the checksum `6c94d64945601e76dc179bd2c6e478cb3ad06f0da0341ed358caefe1211fd3a6` (check the ledger entry if the file was updated):

`sha256sum ~/Downloads/api-stack.sh`

`cp ~/Downloads/api-stack.sh ~/market-data-run/api-stack.sh && chmod 700 ~/market-data-run/api-stack.sh`

2. Install the ACL tool if it is missing (it prints a path if present):

`which setfacl || sudo apt install acl`

3. Build the repository (once, and again after any source change):

`bash -c 'source ~/.config/nvm/nvm.sh && nvm use 22.23.2 >/dev/null && cd ~/trading-platform && npm run build 2>&1 | tail -3'`

4. Check the host. Every line must start with OK. `log_parameter_max_length_on_error` must be 0; if not, stop, because a failed statement could then put the session secret into the PostgreSQL log:

`~/market-data-run/api-stack.sh check`

5. Create the two logins and their env files. It prints no passwords. Both logins must connect (two OK lines). If it says a login cannot connect, `pg_hba.conf` does not allow password logins from 127.0.0.1 for that role; fix that, reload PostgreSQL and run `verify-roles`:

`~/market-data-run/api-stack.sh roles`

`~/market-data-run/api-stack.sh verify-roles`

The second command must show each login with exactly one membership and `superuser=false`.

6. Create the certificates. The CA private key is deleted at once. The output shows the names in the certificate (`localhost`, `127.0.0.1` and `::1`) and its end date; put that date in your calendar (about 13 months ahead). To renew: remove `~/market-data-run/tls`, run `tls` again and restart the container.

`~/market-data-run/api-stack.sh tls`

7. Build the nginx image. It needs Docker Hub to be reachable once. It prints the nginx user id it found and sets the socket folder permission for exactly that user id:

`~/market-data-run/api-stack.sh build-nginx`

8. Start the API. Use a tmux window of its own (`tmux new -s api`). The command stays in the foreground and prints nothing more; leave it running:

`~/market-data-run/api-stack.sh start-api`

9. In another tmux window (`tmux new -s nginx`), start the container and verify. `verify` must print two OK lines: the certificate verified with the new CA and `204`, and port 443 on loopback only. A `502` means nginx cannot use the socket: run `~/market-data-run/api-stack.sh acl`, then stop and restart the API (the socket is created at API start) and verify again:

`~/market-data-run/api-stack.sh start-nginx`

`~/market-data-run/api-stack.sh verify`

10. Create the first `SUPER_ADMIN`. Choose a user code (lowercase letters, digits and single hyphens, for example `admin-1`) and a passphrase of at least 16 characters that you keep in a password manager. Never type it into an assistant. The command asks for the passphrase twice (it shows one `*` per character) and prints one line with the new user's id. The temporary login is dropped even if the command fails:

`~/market-data-run/api-stack.sh bootstrap admin-1`

This works once only: a second run is refused ("Authentication bootstrap is already complete").

11. Look at the whole state:

`~/market-data-run/api-stack.sh status`

It should show both env files at mode 600, the key at mode 600, the two logins present, the temporary one absent, the socket present, the container running and one user.

## Part B. Clearing a halt (operator procedure)

The reset that a clear creates expires 300 seconds after the clear. Do these in this order so that the engine starts inside that window.

1. Check that the engine is stopped, and enable the provider (the same commands as the stop-test procedure). The result must show `t`:

`bash -c "set -a; . ~/market-data-run/engine.env; set +a; sudo -u postgres psql -d \"\${DATABASE_URL##*/}\" -v pid=\"\$MARKET_DATA_PROVIDER_ID\" <<< \"update platform.providers set enabled = true where id = :'pid'; select provider_code, enabled from platform.providers where id = :'pid';\""`

2. Start the API in a detached tmux session, then the container, then `verify` (it must report 204 with the certificate verified):

`tmux new-session -d -s api "~/market-data-run/api-stack.sh start-api"`

`~/market-data-run/api-stack.sh start-nginx`

`~/market-data-run/api-stack.sh verify`

Run `sudo -v` first and run the commands one at a time: a line pasted after a `sudo` command is swallowed by the password prompt.

2b. Prepare the engine window now, before any clear. It types the start command without pressing Enter, so that starting the engine after the clear is one short command and cannot be missed:

`tmux new-session -d -s eng; tmux send-keys -t eng '~/market-data-run/start-engine.sh'`

Never run `start-engine.sh` in your own shell, and do not attach to the `eng` session: a stray Ctrl-C stops the engine. Look at it with `tmux capture-pane -t eng -p | tail -6` and stop it with `tmux send-keys -t eng C-c`.

3. In a third tmux window (`tmux new -s clear`), list the open halts. This shows halt id, instrument id, reason, opened time and age, and no prices. Do not paste it anywhere:

`bash -c 'source ~/.config/nvm/nvm.sh && nvm use 22.23.2 >/dev/null && set -a && . ~/market-data-run/operator.env && set +a && cd ~/trading-platform && npm run --silent market-data:list-halts'`

4. Clear a halt. The tool shows each halt's candidate and reference price and its age. A halt older than 15 minutes gets this warning: "This candidate is old. After a clear the first accepted tick must be within the reset tolerance of it, or a new halt opens; expect to clear again." Compare the candidate with an independent current source (for example the Coinbase app) and clear only if you accept it. If the halt is hours or days old, its candidate is stale and this clear is a throwaway (see step 5): do it quickly, and do the comparison on the clear that follows, whose candidate is current and is the one that will hold. It asks, in this order: the halt id, the candidate price (type it exactly as shown), a reason without prices, `yes`, the `SUPER_ADMIN` user code and the password (nothing is shown as you type). On success it prints one line with `cleared_halt_id`, `resolution_id`, `instrument_id` and `reset_expires_at`, logs the session out and tells you when the reset expires:

`bash -c 'source ~/.config/nvm/nvm.sh && nvm use 22.23.2 >/dev/null && set -a && . ~/market-data-run/operator.env && set +a && cd ~/trading-platform && npm run --silent market-data:clear-halt'`

Type each answer on its own and press Enter; do not paste several answers at once, because a pasted line lands in whichever prompt is open. Never paste any part of this screen into an assistant, a chat or a note: it shows the halt's prices. If you need to report a result, paste only the last one or two lines after the `SUPER_ADMIN password:` prompt.

Do not press Ctrl-C after you have typed the password until the tool prints its result. If you did, run the list command: if the halt is still listed it was not cleared.

5. Start the engine at once, inside the five-minute window, by pressing Enter in the prepared window (2b):

`tmux send-keys -t eng Enter`

If the engine is started after the reset has expired, the first price is compared with the old reference, a new halt opens within two seconds and the clear was wasted (this happened on 2026-12-16).

It must print `running` and no `fatal`. The first accepted price must be within 1% of the candidate you typed. If the market has moved since, a new halt opens within seconds and the engine keeps running with the instrument halted. Then stop the engine (`tmux send-keys -t eng C-c`), prepare the window again (2b; if the old window is still there, `tmux kill-session -t eng` first) and repeat steps 3 to 5 with the new halt: the candidate is now current, so the second clear normally holds. A halt that is more than a few minutes old always needs two clears: the first is a throwaway to get a current candidate, the second is the one that holds. On 2026-12-20 this took about ten minutes.

6. When you are done, put the system back in its resting state. Stop the engine (Ctrl-C in its window), then:

`bash -c "set -a; . ~/market-data-run/engine.env; set +a; sudo -u postgres psql -d \"\${DATABASE_URL##*/}\" -v pid=\"\$MARKET_DATA_PROVIDER_ID\" <<< \"update platform.providers set enabled = false where id = :'pid'; select provider_code, enabled from platform.providers where id = :'pid';\""`

The result must show `f` (check it with a read-only `select` afterwards if you ran `clear` first, because `clear` removes the output). Then stop the container and the two tmux sessions:

`~/market-data-run/api-stack.sh stop-nginx`

`tmux kill-session -t api; tmux kill-session -t eng`

Check that nothing is left running. This must print nothing:

`pgrep -fa "http-server.js|market-data|nginx" | cut -c1-80; sudo docker ps --format '{{.Names}}'`

7. Remove the prices from the screen and the scrollback in the window where you cleared, and from tmux:

`clear`

`tmux clear-history`

If the terminal looks broken after an interrupted run, type `stty sane`.

### Exit codes of the clear tool

| Code | Meaning |
|---|---|
| 0 | done, or nothing to do ("No open halts.") |
| 1 | too many invalid entries, or an unmapped failure (the five-character SQLSTATE is shown when there is one) |
| 2 | a prerequisite is missing or the configuration is invalid; read the message; nothing was changed |
| 3 | refused (login, session, authorisation, halt state, typed price); nothing was changed |
| 4 | result unknown: run the list command; if the halt is still listed it was not cleared |
| 130 | cancelled (Ctrl-C, Ctrl-D, or anything but `yes`); nothing was changed |

If the message says the session could not be logged out, it stays valid until it idles out (30 minutes): log it out by hand or wait.

Never: pass anything on the command line, pipe or redirect into the tool, paste its output into an assistant, or leave a session logged in.

## Part C. Troubleshooting

| What you see | Meaning and action |
|---|---|
| `check` says docker daemon not reachable | `sudo docker info` fails; start Docker (`sudo systemctl start docker`) |
| `check` says port 443 is in use | another program uses it; stop it, or stop an old container with `stop-nginx` |
| `roles` says a login cannot connect | `pg_hba.conf` does not allow password login for it from 127.0.0.1; fix, reload, then `verify-roles` |
| `verify` prints 502 | nginx cannot use the socket: `acl`, then restart the API, then `verify` |
| `verify` prints 000 | the container is not running or port 443 is not published; look at `status` and `sudo docker logs trading-platform-nginx` |
| the tool says "The login service did not answer." | the API or the container is not running |
| the tool says "The login service certificate was rejected." | the certificate or the CA file was changed; check `MARKET_DATA_OPERATOR_LOGIN_CA_FILE` in `operator.env` |
| the tool says "The database login must not be a superuser." or "...belongs to other roles" | `operator.env` points at the wrong login; it must be `platform_operator_login` |
| `Login refused.` | wrong user code or password. Only one attempt is made per run, so retries do not lock the account; after several failures the API locks the account for a time |

## Part D. Teardown

`~/market-data-run/api-stack.sh stop-nginx` removes the container. `~/market-data-run/api-stack.sh drop-roles` removes the three logins (then delete `api.env` and `operator.env` by hand if you no longer need them). There is no tool to remove the `SUPER_ADMIN` user; leave it, or ask the auditor.

## Residual risks the user accepts by using this procedure

- The helper writes the two logins' passwords into files of mode 600 in `~/market-data-run`. Anyone who can read your files as you can read them.
- During `bootstrap` the temporary login's password is in the environment of the one process that runs it (visible only to your own user), for the few seconds it runs.
- The socket folder gives access to the container's nginx user id and to you, nothing else. If another account on this computer has that same numeric id, it can reach the socket; it would still need a valid session and the CSRF and Origin checks.
- A failed clear attempt leaves no database record (decision D9).
- JavaScript strings cannot be wiped, so the password and the session secret stay in the tool's memory until it exits, which is a few seconds.
