/**
 * A Blaze `Provider` backed by Ogmios alone.
 *
 * Blaze ships `Kupmios`, which needs Kupo for anything address-shaped. WHAT
 * does not: the only UTxO it has to find by asset is the chain tip, and that
 * always sits at one known script address, so an address query plus a filter
 * is enough. Running a WHAT node therefore means a Cardano node and Ogmios,
 * with no indexer beside them.
 *
 * Ogmios 6 speaks JSON-RPC 2.0 over a WebSocket. Node 22+ has a global
 * `WebSocket`, so this needs no dependency of its own.
 */

// Both from the sdk, deliberately. `@blaze-cardano/query` pins an older
// `@blaze-cardano/core` than the rest of the toolchain, so importing
// `Provider` from there and `Core` from the sdk yields two unrelated copies of
// every class and nothing type-checks against anything.
import { Core, Provider } from "@blaze-cardano/sdk";

type ProtocolParameters = Awaited<ReturnType<Provider["getParameters"]>>;

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);

/**
 * A `JSON.parse` reviver that keeps large integers exact.
 *
 * Ogmios sends quantities as JSON numbers, and `JSON.parse` turns those into
 * doubles — so any integer above 2^53 comes back silently wrong:
 * 12345678901234567 parses as ...568. WHAT itself is safe (the whole
 * 21,000,000 supply is 2,099,999,997,690,000 base units, 51 bits, and every
 * reachable quantity is exactly representable), but **lovelace is not**: a
 * single UTxO holding more than about 9,007,199 ada would be corrupted, and
 * the corruption is invisible until a transaction fails to balance.
 *
 * ES2025's source-text access gives the reviver the original literal, so
 * integers that cannot survive as doubles are promoted to BigInt and
 * everything else is left as a number — which keeps slots, indices and
 * protocol parameters ordinary.
 */
export function reviveLargeIntegers(
  _key: string,
  value: unknown,
  context?: { source?: string },
): unknown {
  if (typeof value !== "number" || typeof context?.source !== "string") return value;
  if (!/^-?\d+$/.test(context.source)) return value; // a fraction or exponent
  const exact = BigInt(context.source);
  return exact > MAX_SAFE || exact < -MAX_SAFE ? exact : value;
}

interface Pending {
  resolve: (result: unknown) => void;
  reject: (err: Error) => void;
}

/** An Ogmios UTxO, as `queryLedgerState/utxo` returns them. */
interface OgmiosUtxo {
  transaction: { id: string };
  index: number;
  address: string;
  value: Record<string, Record<string, number | bigint> | undefined>;
  datumHash?: string;
  datum?: string;
  script?: { language: string; cbor: string };
}

/**
 * A block as ChainSync delivers it, reduced to what a follower reads.
 *
 * Ogmios sends a great deal more — certificates, withdrawals, protocol
 * parameter updates, the header. Naming only what is used keeps the scan
 * honest about its own inputs.
 */
export interface OgmiosBlock {
  type: string;
  era?: string;
  id: string;
  slot: number;
  height: number;
  transactions?: Array<{
    id: string;
    inputs: Array<{ transaction: { id: string }; index: number }>;
    /**
     * Optional, per Ogmios's own schema: a transaction requires only `id`,
     * `spends`, `inputs` and `signatories`. One with no outputs is legal —
     * everything it consumed went to fees — and the field is then absent.
     */
    outputs?: Array<{
      address: string;
      value: Record<string, Record<string, number | bigint> | undefined>;
      datum?: string;
      datumHash?: string;
    }>;
  }>;
}

export interface OgmiosOptions {
  url?: string;
  /** Required: the provider's addresses must be on the chain's network. */
  networkId: Core.NetworkId;
  /** Give up on a single request after this long. */
  requestTimeoutMs?: number;
  /** Where to report the connection dropping and coming back. */
  log?: (line: string) => void;
}

/**
 * A request that ran out of time, as a type rather than a message.
 *
 * `nextBlock` long-polls: once a follower is at the tip, Ogmios holds the
 * request until a block arrives, and on Preview that is routinely longer than
 * the 30 s default. A follower therefore has to tell "no block yet" from "the
 * connection is broken", and matching on an error string to do it is the kind
 * of thing that works until someone rewords the message.
 */
export class OgmiosTimeout extends Error {
  constructor(
    readonly method: string,
    readonly afterMs: number,
  ) {
    super(`ogmios ${method} timed out after ${afterMs}ms`);
    this.name = "OgmiosTimeout";
  }
}

/** First wait before reconnecting, doubled on each failure up to the cap. */
const RECONNECT_MIN_MS = 1_000;
const RECONNECT_MAX_MS = 30_000;

export class OgmiosProvider extends Provider {
  private socket?: WebSocket;
  private readonly pending = new Map<number, Pending>();
  private nextId = 1;
  private readonly url: string;
  private readonly requestTimeoutMs: number;
  private closing = false;
  private readonly log: (line: string) => void;
  private reconnectDelay = RECONNECT_MIN_MS;
  private reconnectTimer?: NodeJS.Timeout;
  private slotConfig?: { zeroTime: number; zeroSlot: number; slotLength: number };

  constructor(options: OgmiosOptions) {
    const networkId = options.networkId;
    // The network *name* only ever feeds Blaze's hardcoded slot configs, and
    // this provider reads the real one off the chain instead (see
    // `getSlotConfig`), so the name is never consulted.
    super(networkId, "unknown");
    this.url = options.url ?? "ws://127.0.0.1:1337";
    this.requestTimeoutMs = options.requestTimeoutMs ?? 30_000;
    this.log = options.log ?? console.log;
  }

  /**
   * Open the connection. The first one must succeed -- an Ogmios that is not
   * there at startup is a configuration error, not an outage -- but once open,
   * a dropped connection is retried for as long as the process lives.
   */
  async connect(): Promise<void> {
    await this.open();
    await this.loadSlotConfig();
  }

  /** Is there a live connection to send requests on? */
  get connected(): boolean {
    return this.socket?.readyState === WebSocket.OPEN;
  }

  private open(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      // 127.0.0.1 rather than localhost on purpose: Node resolves localhost to
      // ::1 first, and an Ogmios bound only to IPv4 then refuses the
      // connection with a bare ECONNREFUSED that reads like it is not running.
      const socket = new WebSocket(this.url);
      this.socket = socket;
      let opened = false;

      socket.addEventListener(
        "open",
        () => {
          opened = true;
          resolve();
        },
        { once: true },
      );
      socket.addEventListener(
        "error",
        () => reject(new Error(`cannot reach Ogmios at ${this.url}`)),
        { once: true },
      );
      socket.addEventListener("message", (event) => this.receive(String(event.data)));
      socket.addEventListener("close", () => {
        // A socket this provider has already replaced must not schedule
        // anything: `reconnect()` has opened its successor, and a retry from
        // here would leave two live connections racing on one cursor.
        if (this.closing || this.socket !== socket) return;
        const err = new Error("Ogmios connection closed");
        for (const [, p] of this.pending) p.reject(err);
        this.pending.clear();
        // Only a connection that was up schedules a retry. A failed attempt
        // also closes, and the retry loop that made it already handles that.
        if (opened) {
          this.log(`ogmios: connection to ${this.url} lost, reconnecting`);
          this.scheduleReconnect();
        }
      });
    });
  }

  /**
   * Retry until Ogmios is back, backing off to one attempt every 30 s.
   *
   * Without this, a restart of Ogmios or the Cardano node left the process
   * up and every request failing for good, while the Stratum server kept
   * handing out jobs on the last tip it had seen.
   */
  private scheduleReconnect(): void {
    if (this.closing || this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(async () => {
      this.reconnectTimer = undefined;
      try {
        await this.open();
        // The node behind it may have restarted too; the era history is
        // cheap to re-read and wrong slot arithmetic is not.
        await this.loadSlotConfig();
        this.reconnectDelay = RECONNECT_MIN_MS;
        this.log(`ogmios: reconnected to ${this.url}`);
      } catch {
        this.reconnectDelay = Math.min(this.reconnectDelay * 2, RECONNECT_MAX_MS);
        this.scheduleReconnect();
      }
    }, this.reconnectDelay);
  }

  /**
   * Throw this connection away and open a new one.
   *
   * For the failure the `close` handler cannot see: a socket that is **open**,
   * answers some requests, and silently never answers others. Ogmios kept
   * answering `findIntersection` and the handshake rollback on the follower's
   * connection while delivering no forward block at all, with 133,000 slots of
   * backlog waiting — so re-establishing the *cursor*, which is what the
   * follower used to do, asked a dead channel the same question 221 times over
   * 37 hours on Preview, 2026-11-03.
   *
   * The cursor is per-connection state, and so, it turns out, is the wedge.
   * Recovery has to replace the connection, not the cursor on it.
   */
  async reconnect(reason: string): Promise<void> {
    const old = this.socket;
    // Cleared first, so the old socket's close handler sees it is no longer
    // the current one and stays quiet.
    this.socket = undefined;
    const err = new Error(`Ogmios connection reset: ${reason}`);
    for (const [, p] of this.pending) p.reject(err);
    this.pending.clear();
    try {
      old?.close();
    } catch {
      /* Already gone, which is the outcome wanted. */
    }
    this.log(`ogmios: ${reason} — opening a new connection to ${this.url}`);
    try {
      await this.open();
      await this.loadSlotConfig();
    } catch (openErr) {
      // Hand the caller the failure, but keep trying underneath: the follower
      // waits and restarts, and it needs a connection to come back to.
      this.scheduleReconnect();
      throw openErr;
    }
  }

  async close(): Promise<void> {
    this.closing = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    this.socket?.close();
  }

  /**
   * Slots to wall-clock, from the chain's own era history.
   *
   * Blaze's base class switches on a network name and throws for anything it
   * does not recognise, which is every devnet. Reading the current era's
   * start slot, start time and slot length off the node is both correct for a
   * devnet and correct on mainnet, where the Shelley era does not begin at
   * slot zero.
   *
   * WHAT leans on this harder than most contracts: the validator takes the
   * validity interval's lower bound as the only clock it trusts, so a slot
   * conversion that is off by an era offset is a difficulty rule evaluated at
   * the wrong time.
   */
  private async loadSlotConfig(): Promise<void> {
    const [startTime, eras] = await Promise.all([
      this.request<string>("queryNetwork/startTime"),
      this.request<
        {
          start: { time: { seconds: number }; slot: number };
          parameters: { slotLength: { milliseconds: number } };
        }[]
      >("queryLedgerState/eraSummaries"),
    ]);

    const current = eras[eras.length - 1];
    if (!current) throw new Error("ogmios returned no era summaries");

    const systemStartMs = Date.parse(startTime);
    this.slotConfig = {
      zeroTime: systemStartMs + current.start.time.seconds * 1000,
      zeroSlot: current.start.slot,
      slotLength: current.parameters.slotLength.milliseconds,
    };
  }

  override getSlotConfig(): { zeroTime: number; zeroSlot: number; slotLength: number } {
    if (!this.slotConfig) {
      throw new Error("slot config not loaded — call connect() first");
    }
    return this.slotConfig;
  }

  private receive(data: string): void {
    let message: {
      id?: number;
      result?: unknown;
      error?: { code: number; message: string; data?: unknown };
    };
    try {
      message = JSON.parse(data, reviveLargeIntegers as never);
    } catch {
      return;
    }
    if (message.id === undefined) return;

    const waiting = this.pending.get(message.id);
    if (!waiting) return;
    this.pending.delete(message.id);

    if (message.error) {
      // Ogmios puts the useful part in `data` — the ledger's current slot, the
      // interval it rejected, which script failed and why. Dropping it turns
      // every failure into the same unactionable sentence.
      const detail =
        message.error.data === undefined
          ? ""
          : `\n  data: ${JSON.stringify(message.error.data)}`;
      waiting.reject(
        new Error(`ogmios ${message.error.code}: ${message.error.message}${detail}`),
      );
    } else {
      waiting.resolve(message.result);
    }
  }

  /**
   * Called for every request while set, with the shape of the call and how long
   * it took.
   *
   * Exists because a block build on one host took 87–144 s while the same build
   * on another took 8–21 s, with every individual query measuring the same on
   * both. If one query costs the same everywhere, the only thing left is how
   * many of them a build makes — and nothing counted them.
   *
   * `shape` distinguishes the address-filtered UTxO walk (~13 s, scans the
   * whole set) from the by-reference point lookup (~2 ms), because they are the
   * same `method` and nothing else about them is comparable.
   */
  queryTap?: (shape: string, ms: number) => void;

  /** How a query will actually be served, not merely what it is called. */
  private static shapeOf(method: string, params: unknown): string {
    if (method !== "queryLedgerState/utxo") return method;
    const p = params as { addresses?: unknown[]; outputReferences?: unknown[] } | undefined;
    if (p?.addresses) return "queryLedgerState/utxo:by-address";
    if (p?.outputReferences) return "queryLedgerState/utxo:by-reference";
    return "queryLedgerState/utxo:whole-set";
  }

  private request<T>(method: string, params: unknown = {}): Promise<T> {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) {
      throw new Error("Ogmios provider is not connected — call connect() first");
    }
    const id = this.nextId++;
    const tap = this.queryTap;
    const shape = tap ? OgmiosProvider.shapeOf(method, params) : "";
    const startedAt = tap ? Date.now() : 0;

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        tap?.(`${shape}!timeout`, Date.now() - startedAt);
        reject(new OgmiosTimeout(method, this.requestTimeoutMs));
      }, this.requestTimeoutMs);

      this.pending.set(id, {
        resolve: (result) => {
          clearTimeout(timer);
          tap?.(shape, Date.now() - startedAt);
          resolve(result as T);
        },
        reject: (err) => {
          clearTimeout(timer);
          tap?.(`${shape}!error`, Date.now() - startedAt);
          reject(err);
        },
      });

      // Ogmios wants plain numbers for quantities, and JSON.stringify refuses
      // BigInt outright. Converting here keeps the fix local — the alternative
      // doing the rounds is patching BigInt.prototype.toJSON, which changes
      // behaviour for every library in the process.
      this.socket!.send(
        JSON.stringify({ jsonrpc: "2.0", method, params, id }, (_key, value) =>
          typeof value === "bigint" ? Number(value) : value,
        ),
      );
    });
  }

  // ## Chain state

  /** The current tip, as slot and block height. */
  async getTip(): Promise<{ slot: number; height: number; id: string }> {
    const [tip, height] = await Promise.all([
      this.request<{ slot: number; id: string } | "origin">("queryLedgerState/tip"),
      this.request<number | "origin">("queryNetwork/blockHeight"),
    ]);
    if (tip === "origin") return { slot: 0, height: 0, id: "" };
    return {
      slot: Number(tip.slot),
      height: height === "origin" ? 0 : Number(height),
      id: tip.id,
    };
  }

  // ## ChainSync
  //
  // The second of Ogmios's mini-protocols, and the one that makes an address
  // walk unnecessary. `LocalStateQuery` asks "what is at this address", which
  // has no index behind it and costs 8–30 s; this streams the blocks instead,
  // and the same facts fall out at O(one block).
  //
  // The cursor belongs to the **connection**, so a follower needs its own
  // provider instance. That is not a cost: a connection serves one request at a
  // time, which is exactly why the tip poller was blocking block builds.

  /**
   * Set the cursor, returning the intersection actually found.
   *
   * Always intersect at a recent point. Passing origin resynchronises from the
   * start of the chain, which on Preview is years of blocks.
   */
  async findIntersection(points: Array<{ slot: number; id: string }>): Promise<{
    intersection: { slot: number; id: string } | "origin";
    tip: { slot: number; id: string } | "origin";
  }> {
    return this.request("findIntersection", { points });
  }

  /**
   * The next block, or a rollback.
   *
   * Ogmios answers one `nextBlock` at a time per connection, so a follower is a
   * loop: ask, apply, ask again.
   */
  async nextBlock(): Promise<
    | { direction: "forward"; block: OgmiosBlock; tip: { slot: number; id: string } | "origin" }
    | {
        direction: "backward";
        point: { slot: number; id: string } | "origin";
        tip: { slot: number; id: string } | "origin";
      }
  > {
    return this.request("nextBlock");
  }

  /**
   * The tip's slot alone.
   *
   * `getTip` also asks for the block height, which a confirmation wait does not
   * need. That matters here and nowhere else: this is polled once a second while
   * a block is in flight, and on a host under memory pressure the cost of a
   * query is exactly what turns a submission into a loss.
   */
  async getTipSlot(): Promise<number> {
    const tip = await this.request<{ slot: number; id: string } | "origin">(
      "queryLedgerState/tip",
    );
    return tip === "origin" ? 0 : Number(tip.slot);
  }

  /**
   * Whether `txId` has reached the chain.
   *
   * A transaction is on chain once one of its outputs is in the UTxO set. This
   * reads output 0 by reference, which is a point lookup rather than the
   * address-filtered walk the tip poller runs, so it stays cheap.
   *
   * Note what a `false` means: not on chain **or** on chain and already spent.
   * For a block transaction the tip output can only be spent by the next WHAT
   * block, so the caller has to treat `false` as "look at the chain state", not
   * as "this never landed". `submitBlock` does exactly that on its next pass.
   */
  async isOnChain(txId: Core.TransactionId): Promise<boolean> {
    const utxos = await this.request<OgmiosUtxo[]>("queryLedgerState/utxo", {
      outputReferences: [{ transaction: { id: txId.toString() }, index: 0 }],
    });
    return utxos.length > 0;
  }

  /**
   * Blaze's base implementation divides without rounding, so a timestamp that
   * is not an exact multiple of the slot length yields a fractional slot. A
   * validity interval has to be whole slots, and rounding the wrong way would
   * hand the validator a bound the ledger never agreed to, so: floor the lower
   * end of the conversion and let callers pick the bound they want.
   */
  override unixToSlot(unixMillis: number | bigint): Core.Slot {
    const { zeroTime, zeroSlot, slotLength } = this.getSlotConfig();
    return Core.Slot(Math.floor((Number(unixMillis) - zeroTime) / slotLength) + zeroSlot);
  }

  override slotToUnix(slot: Core.Slot): number {
    const { zeroTime, zeroSlot, slotLength } = this.getSlotConfig();
    return zeroTime + (Number(slot.valueOf()) - zeroSlot) * slotLength;
  }

  /** Wait until the chain advances past `slot`. */
  async awaitSlot(slot: number, timeoutMs = 120_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const tip = await this.getTip();
      if (tip.slot > slot) return;
      if (Date.now() > deadline) throw new Error(`chain did not pass slot ${slot}`);
      await new Promise((r) => setTimeout(r, 1_000));
    }
  }

  // ## Provider implementation

  async getParameters(): Promise<ProtocolParameters> {
    const p = await this.request<any>("queryLedgerState/protocolParameters");

    const costModels = new Map<Core.PlutusLanguageVersion, number[]>();
    for (const [language, model] of Object.entries(p.plutusCostModels ?? {})) {
      const version =
        language === "plutus:v1"
          ? Core.PlutusLanguageVersion.V1
          : language === "plutus:v2"
            ? Core.PlutusLanguageVersion.V2
            : language === "plutus:v3"
              ? Core.PlutusLanguageVersion.V3
              : undefined;
      if (version !== undefined) costModels.set(version, model as number[]);
    }

    // Ogmios reports script prices and pool influence as "numerator/denominator".
    const ratio = (text: string): number => {
      const [n, d] = text.split("/").map(Number);
      return d ? n! / d! : (n ?? 0);
    };

    return {
      coinsPerUtxoByte: p.minUtxoDepositCoefficient,
      maxTxSize: p.maxTransactionSize.bytes,
      minFeeCoefficient: p.minFeeCoefficient,
      minFeeConstant: p.minFeeConstant.ada.lovelace,
      maxBlockBodySize: p.maxBlockBodySize.bytes,
      maxBlockHeaderSize: p.maxBlockHeaderSize.bytes,
      stakeKeyDeposit: p.stakeCredentialDeposit.ada.lovelace,
      poolDeposit: p.stakePoolDeposit.ada.lovelace,
      poolRetirementEpochBound: p.stakePoolRetirementEpochBound,
      desiredNumberOfPools: p.desiredNumberOfStakePools,
      poolInfluence: p.stakePoolPledgeInfluence,
      monetaryExpansion: p.monetaryExpansion,
      treasuryExpansion: p.treasuryExpansion,
      minPoolCost: p.minStakePoolCost.ada.lovelace,
      protocolVersion: p.version,
      maxValueSize: p.maxValueSize.bytes,
      collateralPercentage: p.collateralPercentage,
      maxCollateralInputs: p.maxCollateralInputs,
      costModels,
      prices: {
        memory: ratio(p.scriptExecutionPrices.memory),
        steps: ratio(p.scriptExecutionPrices.cpu),
      },
      maxExecutionUnitsPerTransaction: {
        memory: p.maxExecutionUnitsPerTransaction.memory,
        steps: p.maxExecutionUnitsPerTransaction.cpu,
      },
      maxExecutionUnitsPerBlock: {
        memory: p.maxExecutionUnitsPerBlock.memory,
        steps: p.maxExecutionUnitsPerBlock.cpu,
      },
      minFeeReferenceScripts: p.minFeeReferenceScripts,
    } as ProtocolParameters;
  }

  private toUnspentOutput(utxo: OgmiosUtxo): Core.TransactionUnspentOutput {
    const input = new Core.TransactionInput(
      Core.TransactionId(utxo.transaction.id),
      BigInt(utxo.index),
    );

    let lovelace = 0n;
    const tokens = new Map<Core.AssetId, bigint>();
    for (const [policy, assets] of Object.entries(utxo.value)) {
      if (!assets) continue;
      if (policy === "ada") {
        lovelace = BigInt(assets["lovelace"] ?? 0);
        continue;
      }
      for (const [name, quantity] of Object.entries(assets)) {
        tokens.set(
          Core.AssetId.fromParts(Core.PolicyId(policy), Core.AssetName(name)),
          BigInt(quantity),
        );
      }
    }

    const output = new Core.TransactionOutput(
      Core.Address.fromBech32(utxo.address),
      new Core.Value(lovelace, tokens.size > 0 ? tokens : undefined),
    );

    if (utxo.datum !== undefined) {
      output.setDatum(
        Core.Datum.newInlineData(Core.PlutusData.fromCbor(Core.HexBlob(utxo.datum))),
      );
    } else if (utxo.datumHash !== undefined) {
      output.setDatum(Core.Datum.newDataHash(Core.DatumHash(utxo.datumHash)));
    }

    if (utxo.script !== undefined) {
      output.setScriptRef(scriptFromOgmios(utxo.script));
    }

    return new Core.TransactionUnspentOutput(input, output);
  }

  async getUnspentOutputs(address: Core.Address): Promise<Core.TransactionUnspentOutput[]> {
    const utxos = await this.request<OgmiosUtxo[]>("queryLedgerState/utxo", {
      addresses: [address.toBech32()],
    });
    return utxos.map((u) => this.toUnspentOutput(u));
  }

  async getUnspentOutputsWithAsset(
    address: Core.Address,
    unit: Core.AssetId,
  ): Promise<Core.TransactionUnspentOutput[]> {
    const policy = Core.AssetId.getPolicyId(unit);
    const name = Core.AssetId.getAssetName(unit);
    const utxos = await this.request<OgmiosUtxo[]>("queryLedgerState/utxo", {
      addresses: [address.toBech32()],
    });
    return utxos
      .filter((u) => (u.value[policy]?.[name] ?? 0) > 0)
      .map((u) => this.toUnspentOutput(u));
  }

  /**
   * Ogmios cannot search the whole ledger by asset, so this needs to know
   * where to look. Register the script address with `watchAddress` first —
   * for WHAT that is the one address the tip UTxO ever sits at.
   */
  private readonly watched: Core.Address[] = [];

  watchAddress(address: Core.Address): void {
    if (!this.watched.some((a) => a.toBech32() === address.toBech32())) {
      this.watched.push(address);
    }
  }

  async getUnspentOutputByNFT(unit: Core.AssetId): Promise<Core.TransactionUnspentOutput> {
    if (this.watched.length === 0) {
      throw new Error(
        "Ogmios cannot look up a UTxO by asset alone — call watchAddress() with the address holding it",
      );
    }
    for (const address of this.watched) {
      const found = await this.getUnspentOutputsWithAsset(address, unit);
      if (found.length === 1) return found[0]!;
      if (found.length > 1) {
        throw new Error(`${found.length} UTxOs hold ${unit}; it is not an NFT`);
      }
    }
    throw new Error(`no UTxO holds ${unit} at any watched address`);
  }

  async resolveUnspentOutputs(
    txIns: Core.TransactionInput[],
  ): Promise<Core.TransactionUnspentOutput[]> {
    if (txIns.length === 0) return [];
    const utxos = await this.request<OgmiosUtxo[]>("queryLedgerState/utxo", {
      outputReferences: txIns.map((i) => ({
        transaction: { id: i.transactionId() },
        index: Number(i.index()),
      })),
    });
    return utxos.map((u) => this.toUnspentOutput(u));
  }

  async resolveDatum(_datumHash: Core.DatumHash): Promise<Core.PlutusData> {
    // WHAT only ever writes inline datums, so a hash never needs resolving.
    // Failing loudly beats returning something plausible and wrong.
    throw new Error("OgmiosProvider does not resolve datums by hash; WHAT uses inline datums");
  }

  async awaitTransactionConfirmation(
    txId: Core.TransactionId,
    timeout = 120_000,
  ): Promise<boolean> {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      if (await this.isOnChain(txId)) return true;
      await new Promise((r) => setTimeout(r, 1_000));
    }
    return false;
  }

  async postTransactionToChain(tx: Core.Transaction): Promise<Core.TransactionId> {
    await this.request("submitTransaction", { transaction: { cbor: tx.toCbor() } });
    return tx.getId();
  }

  /** Drop the UTxOs the ledger already has, keeping only genuinely extra ones. */
  private async withoutOnChain(
    utxos: Core.TransactionUnspentOutput[],
  ): Promise<Core.TransactionUnspentOutput[]> {
    if (utxos.length === 0) return [];
    const known = await this.resolveUnspentOutputs(utxos.map((u) => u.input()));
    const onChain = new Set(known.map(reference));
    return utxos.filter((u) => !onChain.has(reference(u)));
  }

  async evaluateTransaction(
    tx: Core.Transaction,
    additionalUtxos: Core.TransactionUnspentOutput[],
  ): Promise<Core.Redeemers> {
    const redeemers = tx.witnessSet().redeemers()?.values();
    if (!redeemers || redeemers.length === 0) {
      throw new Error("cannot evaluate a transaction with no redeemers");
    }

    // `additionalUtxo` is strictly for outputs the ledger does not have — the
    // outputs of an unsubmitted parent transaction, say. Blaze passes every
    // resolved input, which for an ordinary transaction means all of them are
    // already on chain, and Ogmios rejects the overlap outright ("Some
    // user-provided additional UTxO entries overlap with those that exist in
    // the ledger"). So ask the ledger which ones it knows and send the rest,
    // which keeps chained transactions working instead of dropping the field.
    const extra = await this.withoutOnChain(additionalUtxos);

    const results = await this.request<
      { validator: { index: number; purpose: string }; budget: { memory: number; cpu: number } }[]
    >("evaluateTransaction", {
      transaction: { cbor: tx.toCbor() },
      additionalUtxo: extra.map((u) => ({
        transaction: { id: u.input().transactionId() },
        index: Number(u.input().index()),
        address: u.output().address().toBech32(),
        value: valueToOgmios(u.output().amount()),
      })),
    });

    const updated = results.map((result) => {
      const tag = purposeToTag(result.validator.purpose);
      const redeemer = redeemers.find(
        (r) => Number(r.index()) === result.validator.index && r.tag() === tag,
      );
      if (!redeemer) {
        throw new Error(
          `ogmios returned a budget for ${result.validator.purpose}:${result.validator.index}, which is not in the transaction`,
        );
      }
      redeemer.setExUnits(
        Core.ExUnits.fromCore({ memory: result.budget.memory, steps: result.budget.cpu }),
      );
      return redeemer.toCore();
    });

    return Core.Redeemers.fromCore(updated);
  }
}

function reference(utxo: Core.TransactionUnspentOutput): string {
  return `${utxo.input().transactionId()}#${utxo.input().index()}`;
}

function purposeToTag(purpose: string): Core.RedeemerTag {
  switch (purpose) {
    case "spend":
      return Core.RedeemerTag.Spend;
    case "mint":
      return Core.RedeemerTag.Mint;
    case "publish":
    case "certificate":
      return Core.RedeemerTag.Cert;
    case "withdraw":
    case "withdrawal":
      return Core.RedeemerTag.Reward;
    case "vote":
      return Core.RedeemerTag.Voting;
    case "propose":
      return Core.RedeemerTag.Proposing;
    default:
      throw new Error(`unknown redeemer purpose from ogmios: ${purpose}`);
  }
}

function scriptFromOgmios(script: { language: string; cbor: string }): Core.Script {
  switch (script.language) {
    case "plutus:v1":
      return Core.Script.newPlutusV1Script(new Core.PlutusV1Script(Core.HexBlob(script.cbor)));
    case "plutus:v2":
      return Core.Script.newPlutusV2Script(new Core.PlutusV2Script(Core.HexBlob(script.cbor)));
    case "plutus:v3":
      return Core.Script.newPlutusV3Script(new Core.PlutusV3Script(Core.HexBlob(script.cbor)));
    default:
      return Core.Script.newNativeScript(Core.NativeScript.fromCbor(Core.HexBlob(script.cbor)));
  }
}

function valueToOgmios(value: Core.Value): Record<string, Record<string, bigint>> {
  const out: Record<string, Record<string, bigint>> = {
    ada: { lovelace: value.coin() },
  };
  value.multiasset()?.forEach((quantity, assetId) => {
    const policy = Core.AssetId.getPolicyId(assetId);
    const name = Core.AssetId.getAssetName(assetId);
    out[policy] ??= {};
    out[policy]![name] = quantity;
  });
  return out;
}
