# Deploying the tiplink

Everything needed to rebuild either host. `TIPLINK.md` explains what the link
is and why; this is the procedure and the files.

The reason this directory exists: the first deployment left about 160 lines of
configuration living only on two machines. A rebuilt box would have cost a
reconstruction from memory, which is the one failure mode worth engineering
against.

## Contents

| file | goes to | host |
| -- | -- | -- |
| `tiplink-edge@.service` | `/etc/systemd/system/` | edge |
| `tiplink-edge.default.example` | `/etc/default/tiplink-edge-<network>` | edge |
| `sshd-10-hardening.conf` | `/etc/ssh/sshd_config.d/10-hardening.conf` | edge |
| `tiplink-tunnel@.service` | `/etc/systemd/system/` | collector |
| `tiplink-collector@.service` | `/etc/systemd/system/` | collector |
| `tiplink-collector.default.example` | `/etc/default/tiplink-collector-<network>` | collector |
| `collector-ssh-config.example` | `~pow/.ssh/config` | collector |
| `stub-collector.ts` | `~pow/` | collector, until genesis |
| `Caddyfile.example` | `/etc/caddy/Caddyfile` | edge, to publish the API |

**Not here, and never committed:** the tunnel keypair, the real
`authorized_keys`, and `artifacts/<network>.json`. The last is the only record
of a chain's genesis preimage; it is gitignored on purpose and belongs on the
collector box and in your backups, nowhere else.

## One network per instance

Both units are **systemd templates**, instantiated per network:

```sh
systemctl enable --now tiplink-edge@preview
systemctl enable --now tiplink-tunnel@preview
#  ... and later
systemctl enable --now tiplink-edge@mainnet
```

`%i` is an **endpoint** name, and everything including the chain lives in
`/etc/default/tiplink-edge-%i` — the policy id, the network, both ports, and the
price. So `%i` names a configuration rather than selecting one.

**The name cannot be the network**, which is why `WHAT_NETWORK` is required
rather than inferred from `%i`. One collector can serve several endpoints, and a
free Stratum server and a prepaid one on the same chain are two instances for
one network — so an instance name that selected the chain could not express
them.

Nor would it buy much if it could. A mislabelled instance was never what kept a
box off the wrong chain: the receiver refuses a `hello` whose network or policy
disagrees with its own, and that reads the collector's actual answer rather than
a filename. A naming convention is a reminder; the handshake is the guard.

**A collector is per network.** It needs its own cardano-node, its own Ogmios
and a few hundred GB of chain, and the hot wallet key is per-network and never
shared — so a second network is a second machine. The template earns its keep
there: standing up the second pair should be a repeat of this procedure rather
than a fork of it.

**Give each network its own edge host too.** One box serving two means a
compromise of the testnet endpoint reaches the mainnet one, and the mainnet
Stratum URL is the thing people point hardware at. The per-instance ports exist
so that a shared box is *possible*, not because it is recommended.

Pick the ports when you set the instances up, write them in each instance's
`/etc/default/` file, and keep them consistent across the three places that
have to agree: the edge's `WHAT_STRATUM_PORT` and `WHAT_LINK_PORT`, the
collector's `WHAT_LINK_PORT`, and the `RemoteForward` of the matching ssh host
alias. The software's own defaults are 3333 for Stratum and 9000 for the link,
which is where a single-network deployment can simply stay.

**The reading gets its own process.** `--no-stratum` makes an instance a
reader: a receiver and the API on their own link, with no Stratum port. Carried
as an extra on a mining endpoint instead, it goes down whenever that endpoint
is stopped, and moving it means editing an env var first and remembering to. A
reader is up whenever the collector is, whatever the endpoints are doing.
**Exactly one process should serve it** — two readers of one chain are two
answers to the same question.

**Two endpoints on one chain share a collector**, which takes a `--link` per
listener — `--link <port>:<lovelace>` — and carries both ports in one ssh
session. The price belongs to the link: the collector states what each listener charges,
each edge states its own, and a disagreement refuses *that* link and leaves the
other mining. Only one of the pair serves the reading — two readers of one chain
would be two answers to the same question.

**Pool mode takes one link.** The share ledger lives on the edge, so two edges
would keep two `pool.json` files both crediting shares for blocks paid to one
address, and `distribute` cannot reconcile them. The collector refuses it in its
constructor rather than letting the accounting drift.

**Give mainnet the default ports.** 3333 is the Stratum convention, so a miner
who points at it without reading anything should reach a chain whose coins are
worth something rather than a testnet. Put the testnets somewhere else.

**`artifacts/<network>.json` is not in git** — it is the only record of a
chain's genesis preimage, so it lives on the collector box and is copied there
by hand. One field in it matters to the block log: **`startPoint`**, a Cardano
slot and block id at or before the genesis block. `npm run genesis` records it
from now on; a chain genesised before that needs it added, or its early history
cannot be found automatically. The collector says exactly this at startup if it
is missing, and keeps recording either way. For Preview:

```json
"startPoint": { "slot": 126627441, "id": "44144ef97e4f74f01dd7dfa4e52339b897c869677e345e12b0ae4ee2e6040660" }
```

That is the block holding the transaction that funded the genesis UTxO, 192
Cardano blocks before genesis itself — looked up once, so nothing has to be
looked up again.

Two things that are per-network and easy to miss:

- **The restricted `authorized_keys` line pins a port.** A key permitting one
  port refuses a tunnel asking for another, so each network's collector key
  needs its own line with its own port — and a collector serving **two** links
  needs both permitted on the one key, since it is one ssh session:
  `permitlisten="<a>",permitlisten="<b>"`. A tunnel asking for a port the key
  does not permit fails the forward, and with `ExitOnForwardFailure` that takes
  the whole session down rather than leaving one link quietly dead.
- **The share ledger** (`--ledger`, pool mode) must be a distinct file per
  network, or two chains' share accounting merge into one.

## Code

**Deploy by commit.** Both hosts are real git checkouts of this repository with
a **read-only** deploy key, forced through `~/.ssh/config` with
`IdentitiesOnly`, and GitHub's host keys pinned. Pushing from a host is refused
by design.

```sh
ssh <host> 'cd ~/node && git fetch origin && git merge --ff-only origin/main'
ssh <host> 'cd ~/node && npm test'        # on the host, before restarting it
ssh <host> 'sudo systemctl restart tiplink-edge@preview'
```

Test on the host rather than trusting a green suite from a laptop: it is the
cheapest way to catch a Node version or a dependency that differs. `npm install`
is only needed when dependencies change, and then without `--omit=dev` —
`tsx` is a devDependency that the npm scripts need at runtime, so omitting dev
leaves the service unable to start without network access.

An earlier edition of this file described copying a `git archive` snapshot
instead, on the grounds that nothing gitignored could then leak onto a box.
That is still true of a snapshot, but it cost a tarball per change and left no
way to ask a host *which* commit it was running — which is the question you
want answered first when something is wrong. `artifacts/<network>.json` is the
one gitignored file a box needs, and it is placed by hand either way.

**An unknown frame is ignored, so a protocol addition needs no flag day.** Both
halves used to destroy the link on a frame type they did not recognise, which
made a mixed pair reconnect-loop in either direction. Upgrading either half
alone is safe now; where a change is not purely additive the order is still
stop the edge, upgrade the collector, then start the edge.

## The edge host

A 1 GB box is enough — measured 165 MB resident, flat under 60 sessions and a
mining miner, 0% CPU. It holds no key and reads no chain.

```sh
# Node 24+. The miner's worker threads die on .ts imports under 22.
curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash -
sudo apt-get install -y nodejs

sudo install -m 644 tiplink-edge@.service /etc/systemd/system/
sudo install -m 644 tiplink-edge.default.example /etc/default/tiplink-edge-preview
sudo editor /etc/default/tiplink-edge-preview   # WHAT_POLICY and the ports
sudo install -m 644 sshd-10-hardening.conf /etc/ssh/sshd_config.d/10-hardening.conf
sudo sshd -t && sudo systemctl restart ssh
sudo systemctl enable --now tiplink-edge@preview
```

Accept the collector's tunnel with a key that can do nothing else — `restrict`
drops pty, agent, X11 and forwarding; `port-forwarding` re-enables only
forwarding; `permitlisten` pins it to the one bind:

```
restrict,port-forwarding,permitlisten="<link port>" ssh-ed25519 AAAA… tiplink <collector>
```

Firewall. **Opening the Stratum port is the act that publishes the endpoint**,
so it is deliberately not part of this procedure:

```sh
sudo ufw allow 22/tcp comment 'ssh'
sudo ufw --force enable
# later, when the endpoint goes public:
# sudo ufw allow <stratum port>/tcp comment 'stratum <network>'
```

**The API is published through TLS, never directly.** It binds `127.0.0.1`
(`WHAT_API_HOST`) and Caddy terminates TLS in front of it — see
`Caddyfile.example`, which carries the whole procedure. So the ports to open
for a reading are **80 and 443**, and not the API's own port: 80 because Caddy
needs one of the two reachable to get a certificate at all, and 443 because
that is the endpoint. Opening them is the act that publishes the reading,
exactly as opening the Stratum port is the act that publishes the endpoint —
and the two are independent. A reading is worth serving whether or not anyone
may mine against the box yet.

Once Caddy holds a certificate, the API answers `/chain`, `/tip`, `/blocks`,
`/blocks/<height>` and `/summary` over https, the plaintext API port is refused
from outside, and http redirects. One name can serve both services on one box:
Stratum on its own port, the reading on 443.

**Check `systemctl is-enabled`, not just `is-active`.** A unit can be running
and still not come back from a reboot, and a service that works until the next
one is invisible until then — so check both, on both hosts, before you call a
deployment finished.

`ufw limit 22/tcp` is tempting but rate-limits to 6 connections per 30 s per
IP, which a flapping tunnel can trip. Left as `allow`.

## The collector host

Runs beside cardano-node and Ogmios. If that box is a block producer, give the
collector a **dedicated unprivileged user** rather than the one owning the KES
and VRF keys, and install Node under that user rather than adding an apt repo
to a production host:

```sh
sudo useradd -m -s /bin/bash -c "proof-of-what collector" pow   # no sudo
sudo chmod 750 /home/pow
# Node 24 user-local
curl -fsSL -o /tmp/node.tar.xz https://nodejs.org/dist/v24.11.0/node-v24.11.0-linux-x64.tar.xz
sudo -u pow tar -xJf /tmp/node.tar.xz -C /home/pow/.local
sudo -u pow ln -sfn /home/pow/.local/node-v24.11.0-linux-x64 /home/pow/.local/node
```

Then the tunnel:

```sh
sudo -u pow ssh-keygen -t ed25519 -N '' -C "tiplink collector@$(hostname)" \
     -f /home/pow/.ssh/tiplink
sudo -u pow install -m 600 collector-ssh-config.example /home/pow/.ssh/config
sudo -u pow editor /home/pow/.ssh/config            # set HostName
# put tiplink.pub on the edge, restricted as above, then:
sudo install -m 644 tiplink-tunnel@.service /etc/systemd/system/
sudo systemctl enable --now tiplink-tunnel@preview
```

`ExitOnForwardFailure yes` lives in that ssh config and is not optional:
without it ssh connects, silently declines to forward, and leaves a tunnel that
looks healthy and carries nothing. It is also what makes a second collector
fail outright instead of quietly sharing the bind — which is how exclusivity is
enforced, since two collectors would both own `attempted` and race to spend ada
on one height.

Set `ClientAliveInterval` on the **edge's** sshd (it is in
`sshd-10-hardening.conf`) so a collector that dies uncleanly has its reverse
bind reaped rather than holding the port against its own replacement.

## Verifying

```sh
ssh <edge> 'ss -lnt | grep <link port>'             # reverse bind present
ssh <edge> 'journalctl -u tiplink-edge@preview | tail'  # "collector agrees", "tip N"
ssh <edge> 'cd ~/node && npm run stratum-miner -- \
   --payout <addr> --url stratum+tcp://127.0.0.1:<stratum port> --workers 1'
```

`collector agrees: <network>, <mode> mode` is the line that matters — it means
the `hello` check passed on network and policy id. Without it, every miner
would be working a chain that cannot pay them, and nothing downstream would
notice.

## Until genesis

`npm run collector` needs `artifacts/<network>.json`, which `npm run contracts`
derives from `--genesis-utxo <txhash>#<index>` — a real UTxO the operator
spends, baked into the script hash. So a live Preview collector needs faucet
tADA first.

`stub-collector.ts` stands in meanwhile. It speaks the protocol and reads no
chain, so it exercises the tunnel, the agreement check, state push, the clock
offset and the whole job path. Run it by hand, **not** as a unit — it should not
survive a reboot and be mistaken for the real thing:

```sh
cd ~/node && ./node_modules/.bin/tsx ~/stub-collector.ts
```

### Cutting over from the stub

**Genesis needs no toolchain.** It derives the script hash by applying the
chain's parameters to the validator carried in `blueprint.lock.json`, so there
is no `aiken build` and nothing to install on a block-producer host. It does
need Ogmios for the network, so the shape below — run it from a workstation
reaching Ogmios through a tunnel — is still the convenient one where the
collector box is not where you want to be typing:

```sh
ssh -N -L 11337:127.0.0.1:1337 <collector-host> &     # Ogmios, loopback only
cd node
npm run genesis -- --network preview --ogmios ws://127.0.0.1:11337 \
  --key hot-preview.skey --headline '<committed on chain, one shot>' \
  --initial-target pow-limit
npm run reference -- --network preview --ogmios ws://127.0.0.1:11337 \
  --key hot-preview.skey                              # optional, saves fees
scp artifacts/preview.json <collector-host>:/home/pow/node/artifacts/
```

`genesis` refuses to run if `artifacts/<network>.json` already exists, and that
file is the only record of the chain's genesis UTxO, header and coinbase. Back
it up before anything else.

Then on the collector host:

```sh
sudo install -m 644 tiplink-collector@.service /etc/systemd/system/
sudo install -m 644 tiplink-collector.default.example /etc/default/tiplink-collector-preview
sudo editor /etc/default/tiplink-collector-preview    # key path, ogmios, port, mode
sudo -u pow pkill -f stub-collector.ts                # the stub and the real one
sudo systemctl enable --now tiplink-collector@preview #   cannot share a port
```

And on the edge, point it at the real policy id that `genesis` printed:

```sh
sudo editor /etc/default/tiplink-edge-preview         # WHAT_POLICY
sudo systemctl restart tiplink-edge@preview
journalctl -u tiplink-edge@preview | tail             # expect "collector agrees"
```
