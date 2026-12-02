/**
 * Derive a chain's identity from the validator, and keep the lock honest.
 *
 * The validator is parameterised by the UTxO consumed at genesis and the
 * genesis header hash, so applying those produces a script whose hash is
 * simultaneously the WHAT minting policy id and the address the tip UTxO
 * lives at. Those two values *are* the chain: a different genesis UTxO is a
 * different WHAT.
 *
 *   npm run contracts -- --genesis-utxo <txhash>#<index> --genesis-hash <hex>
 *
 * Writes `artifacts/<network>.json`, which the server and the genesis tool
 * both read. With no arguments it prints the unapplied hashes in force.
 *
 * **No Aiken on either path.** The script comes out of
 * `blueprint.lock.json`, which is committed, so a chain can be genesised from
 * the box that will run it rather than from a workstation with a toolchain.
 * The only thing here that needs Aiken is `--lock`, which recompiles what this
 * repository owns.
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { Core, applyParams, cborToScript } from "@blaze-cardano/sdk";

import { outputReference } from "../chain/plutus.js";
import { fromHex, toHex } from "../what/hash.js";
import { POW_LIMIT, TIP_TOKEN_NAME, TOKEN_NAME } from "../what/parameters.js";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..");

/**
 * The one Aiken project this repository owns.
 *
 * The WHAT validator is **not** here. It defines the chain rather than the
 * mining software, it is published as `proofofwhat/contracts`, and carrying a
 * second copy of it was a copy that drifted: five of its seven files had
 * diverged in comments by 2026-12-02, with the published side the audited one.
 * So this repository holds the prepay validator — which is a mining concern,
 * not a chain one — and consumes the shared `lib/what/` modules as a pinned
 * Aiken dependency. `prepay/aiken.toml` records the version.
 *
 * `parity/` is the other project, and it holds nothing but the generated
 * vectors; it is separate so that checking the difficulty rule does not require
 * building a validator an operator may have no use for.
 */
const prepayProject = join(root, "prepay");
const parityProject = join(root, "parity");

export interface Artifacts {
  network: "mainnet" | "preview" | "preprod" | "devnet";
  genesisUtxo: { txHash: string; index: number };
  genesisHash: string;
  /** T0, the base target the genesis datum starts from, as a decimal string. */
  initialTarget: string;
  /** The applied script, CBOR hex. */
  script: string;
  /** Script hash = minting policy id = the validator's own credential. */
  scriptHash: string;
  /** Bech32 address of the tip UTxO. */
  scriptAddress: string;
  /** `policyId.assetName` for the WHAT token and the state-thread token. */
  whatUnit: string;
  tipUnit: string;
  /**
   * The UTxO carrying the validator as a reference script, if one has been
   * published with `npm run reference`.
   *
   * Referencing the script keeps its 3 KB out of every block transaction.
   * Absent, block transactions carry it inline and cost more, so this is an
   * optimisation rather than a requirement — the chain's identity does not
   * depend on it.
   */
  referenceScript?: { txHash: string; index: number };
  /**
   * A Cardano point at or before the genesis block: slot, and the block's id.
   *
   * Recorded by `npm run genesis` **before** it submits, which is what makes
   * it usable as a starting point — chain-sync seeks by point and returns the
   * blocks *after* it, so a point taken afterwards would skip genesis itself.
   *
   * This is what lets a node sync a chain's whole history by itself, with no
   * explorer lookup and nothing for an operator to supply: see
   * `src/blocks/catchup.ts`. Absent on a chain genesised before this was
   * recorded, where the history below the log's first row needs a point given
   * by hand.
   */
  startPoint?: { slot: number; id: string };
  /** Written by `npm run genesis` once the chain exists. */
  genesisTx?: string;
  headline?: string;
  /** The 80-byte genesis header, hex: `genesisHash` is its SHA-256d. */
  genesisHeader?: string;
  /** The height-0 coinbase, hex: the genesis header's merkle root commits it. */
  genesisCoinbase?: string;
}

function aikenBinary(): string {
  const local = join(homedir(), ".aiken", "bin", "aiken");
  return existsSync(local) ? local : "aiken";
}

/**
 * The committed compiled validators, so a running node needs no Aiken.
 *
 * `plutus.json` is a build output and gitignored, which was fine while nothing
 * read a validator at *run* time: the chain's own script is applied once and
 * recorded in `artifacts/<network>.json`. Prepay broke that. Every miner's
 * address is the prepay validator with five parameters applied, so deriving one
 * needs the unapplied script, and a collector was therefore shelling out to
 * `aiken build` on the box that holds the key — which failed outright with
 * `spawnSync aiken ENOENT` the first time a miner connected to the Preview
 * endpoint on 2026-11-10.
 *
 * So the compiled code is committed, in the same arrangement as
 * `parity/lib/parity.ak`: generated from the source of truth, checked in, and
 * compared against a fresh build by a test rather than trusted. See
 * `test/blueprint.test.ts`, which pins both hashes — a lock that has drifted
 * from the `.ak` files would otherwise derive addresses nobody else computes,
 * and for prepay that means a miner's ada at an address the endpoint never
 * reads.
 *
 * **It is also the only source of the WHAT validator here.** That validator is
 * built in `proofofwhat/contracts` and its compiled code is carried in this
 * file, so deriving a chain's identity — `deriveArtifacts` — needs no Aiken and
 * no validator sources at all. `genesis` used to shell out to `aiken build` for
 * it, which is why it had to be run from a workstation rather than the box it
 * was genesising for.
 */
const LOCK = join(root, "blueprint.lock.json");

export interface BlueprintLock {
  /** What produced it, for a human reading the file. */
  note: string;
  /**
   * A digest of the `.ak` sources the `compiledCode` below was built from.
   *
   * **The half of the staleness check that runs without Aiken**, which is the
   * box this file exists for. `the lock is not stale against the sources`
   * compiles and compares, and it skips where the toolchain is absent — so on a
   * serving box the suite was green while the only check comparing the lock with
   * the validator sources had not run. The pinned hashes do run, but
   * `PINNED` lives in this repository beside the lock, so a lock refreshed from
   * edited sources and a `PINNED` updated to match pass together
   * (design.md §B PP2-10).
   *
   * What this proves is narrower than what the skipped test proves, and
   * deliberately: not that the compiler produced these bytes, but that they
   * were produced from *these* sources. That is the half checkable anywhere, and
   * it is the half that catches the real mistake — editing a validator and
   * forgetting `npm run contracts -- --lock`.
   *
   * Every `.ak` this repository owns — both Aiken projects — by path, with
   * each file's sha-256, hashed in sorted order so the digest does not depend
   * on how the directory was walked, and preceded by the version of
   * `proofofwhat/contracts` they compile against.
   */
  sources: string;
  validators: Array<{
    title: string;
    compiledCode: string;
    hash: string;
    /**
     * The validator's parameter names, **in the order they are applied**.
     *
     * Recorded because `applyParams` is positional and a wrong order does not
     * fail — it builds a valid script with the meanings swapped. Put `authoriser`
     * where `spender` goes and the endpoint may reclaim a miner's balance while
     * the miner may draw on it, from an address that looks perfectly ordinary.
     * Nothing on the Aiken side computes an applied address, so this list is
     * the only thing that can catch it; `test/blueprint.test.ts` holds it
     * against the order `derivePrepay` uses.
     */
    parameters: string[];
    /**
     * Where this entry came from: a local Aiken project, or the published
     * validator repository.
     *
     * Recorded because the two halves of this file are not checked the same
     * way. What is built here is compared against a fresh build by
     * `test/blueprint.test.ts`; what is carried can only be held against its
     * pinned hash, and its sources are another repository's business. A reader
     * should not have to know which is which.
     */
    builtFrom?: string;
  }>;
}

/**
 * Compile `prepay/` with Aiken and return an unapplied validator.
 *
 * Named rather than matched by suffix, because a blueprint lists `.spend` and
 * `.else` for the same validator and the order is not a contract.
 *
 * **Only this repository's own validators can be built here.** A dependent
 * Aiken project compiles its own validators and not its dependencies', so
 * `what.what.spend` is not buildable in this tree by design — it is carried in
 * the lock, pinned, and built in `proofofwhat/contracts`. Asking for it by name
 * says so rather than failing obscurely.
 *
 * Requires the toolchain, so nothing on a serving path may call it. Use
 * `lockedValidator` there.
 */
export function buildValidator(
  title = "prepay.prepay.spend",
): { compiledCode: string; hash: string } {
  if (!title.startsWith("prepay.")) {
    throw new Error(
      `${title} is not built in this repository. The WHAT validator is published ` +
        "as proofofwhat/contracts and its compiled code is carried in " +
        "blueprint.lock.json; build it there if it has to change. " +
        "`lockedValidator` is how this tree reads it.",
    );
  }

  execFileSync(aikenBinary(), ["build", "--trace-level", "silent"], {
    cwd: prepayProject,
    stdio: ["ignore", "ignore", "inherit"],
  });

  const blueprint = JSON.parse(readFileSync(join(prepayProject, "plutus.json"), "utf8"));
  const validator = blueprint.validators.find(
    (v: { title: string }) => v.title === title,
  );
  if (!validator) throw new Error(`no validator titled ${title} in prepay/plutus.json`);
  return { compiledCode: validator.compiledCode, hash: validator.hash };
}

/**
 * An unapplied validator from the committed lock. No toolchain, no build.
 *
 * The runtime path. It deliberately does **not** fall back to `aiken build` on
 * a miss: a box that silently compiled its own copy would be one place the
 * script could differ from everybody else's, and the whole point of the lock is
 * that every derivation of a prepay address agrees. A missing entry is an error
 * naming the command that fixes it.
 */
export function lockedValidator(title: string): { compiledCode: string; hash: string } {
  if (!existsSync(LOCK)) {
    throw new Error(
      `${LOCK} is missing. It is committed, so this is a broken checkout rather ` +
        "than a build step: run `npm run contracts -- --lock` where aiken is installed.",
    );
  }
  const lock = JSON.parse(readFileSync(LOCK, "utf8")) as BlueprintLock;
  const validator = lock.validators.find((v) => v.title === title);
  if (!validator) {
    throw new Error(
      `no validator titled ${title} in blueprint.lock.json. ` +
        "Refresh it with `npm run contracts -- --lock`.",
    );
  }
  return { compiledCode: validator.compiledCode, hash: validator.hash };
}

/**
 * A validator's parameter names, in the order they must be applied.
 *
 * Reads the fresh blueprint, so it needs the toolchain and only answers for
 * validators built here. `lockedParameters` is the everywhere version, and it
 * covers the WHAT validator too because the lock records the order it was
 * compiled with.
 */
export function parameterNames(title: string): string[] {
  const blueprint = JSON.parse(readFileSync(join(prepayProject, "plutus.json"), "utf8"));
  const validator = blueprint.validators.find((v: { title: string }) => v.title === title);
  if (!validator) throw new Error(`no validator titled ${title} in prepay/plutus.json`);
  return (validator.parameters ?? []).map((p: { title: string }) => p.title);
}

/** The parameter order a locked validator was compiled with. */
export function lockedParameters(title: string): string[] {
  if (!existsSync(LOCK)) throw new Error(`${LOCK} is missing`);
  const lock = JSON.parse(readFileSync(LOCK, "utf8")) as BlueprintLock;
  return lock.validators.find((v) => v.title === title)?.parameters ?? [];
}

/** Rebuild `blueprint.lock.json` from the `.ak` sources. Needs aiken. */
/**
 * The version of `proofofwhat/contracts` the Aiken projects here compile
 * against, read out of `prepay/aiken.toml`.
 *
 * It is part of the sources digest, and it has to be: `prepay.ak` compiles
 * against `lib/what/` out of that package, so bumping the pin can change the
 * compiled bytes with nothing in this repository edited. A tag is what
 * `aiken.lock` records — never the sha it resolved to — so a moved tag would
 * change a fetch silently. What catches that is the pinned hash in the lock,
 * asserted against a fresh build; this digest catches the ordinary case, which
 * is somebody bumping the pin and not rebuilding.
 */
export function dependencyPin(): string {
  const toml = readFileSync(join(prepayProject, "aiken.toml"), "utf8");
  // The dependency block is three lines; take the version that follows the name.
  const at = toml.indexOf('name = "proofofwhat/contracts"');
  if (at < 0) throw new Error("prepay/aiken.toml does not depend on proofofwhat/contracts");
  const version = /version = "([^"]+)"/.exec(toml.slice(at))?.[1];
  if (!version) throw new Error("prepay/aiken.toml records no version for proofofwhat/contracts");
  return version;
}

/**
 * The sha-256 of every Aiken source this repository owns, plus the pin.
 *
 * Every `.ak` under both projects, because a validator is not only its own
 * file and `parity.ak` is compiled like any other — it is generated, but it is
 * committed, so a regenerated `parity.ak` that nobody rebuilt the lock from is
 * exactly the drift this is for. Sorted by path so the digest is a fact about
 * the sources rather than about the walk, and the path is hashed with the
 * contents so moving a file is a change.
 *
 * The shared `lib/what/` modules are **not** walked: they are not sources here,
 * they arrive as a fetched dependency, and what stands in for them is
 * `dependencyPin()`. Hashing a fetched package would make the digest depend on
 * whether anything had been fetched yet, which is the opposite of a check that
 * runs on a box with no toolchain.
 */
export function sourcesDigest(): string {
  const roots = [
    join(prepayProject, "validators"),
    join(prepayProject, "lib"),
    join(parityProject, "validators"),
    join(parityProject, "lib"),
  ];
  const files: string[] = [];
  const walk = (dir: string): void => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".ak")) files.push(full);
    }
  };
  for (const dir of roots) walk(dir);

  const digest = createHash("sha256");
  digest.update(`proofofwhat/contracts@${dependencyPin()}`);
  digest.update("\0");
  for (const file of files.sort()) {
    digest.update(relative(root, file).split(sep).join("/"));
    digest.update("\0");
    digest.update(createHash("sha256").update(readFileSync(file)).digest());
  }
  return digest.digest("hex");
}

/**
 * Rebuild the lock. Needs aiken, and only for the validators built here.
 *
 * Validators this repository owns are compiled fresh. The WHAT validator is
 * **carried forward from the existing lock**, because it is not buildable here
 * — and carried rather than dropped, because the runtime needs its compiled
 * code to derive a chain's identity. If it is missing, that is a broken lock
 * rather than something to regenerate, so this says where to get it instead of
 * writing a file with a hole in it.
 */
export function writeBlueprintLock(titles: string[]): BlueprintLock {
  const existing: BlueprintLock | undefined = existsSync(LOCK)
    ? (JSON.parse(readFileSync(LOCK, "utf8")) as BlueprintLock)
    : undefined;

  const validators = titles.map((title) => {
    if (title.startsWith("prepay.")) {
      const { compiledCode, hash } = buildValidator(title);
      return {
        title,
        compiledCode,
        hash,
        parameters: parameterNames(title),
        builtFrom: `prepay/ in this repository, against proofofwhat/contracts@${dependencyPin()}`,
      };
    }

    const carried = existing?.validators.find((v) => v.title === title);
    if (!carried) {
      throw new Error(
        `${title} is not in the existing lock and cannot be built here. Take its ` +
          "compiledCode, hash and parameters from a `plutus.json` built in " +
          "proofofwhat/contracts, which is where that validator lives.",
      );
    }
    return { ...carried, builtFrom: carried.builtFrom ?? "proofofwhat/contracts" };
  });

  const lock: BlueprintLock = {
    note:
      "Generated by `npm run contracts -- --lock`. Committed so a running node " +
      "needs no Aiken and no validator sources: `deriveArtifacts` applies a " +
      "chain's parameters to the WHAT script read from here. The prepay " +
      "validator is compiled from `prepay/`; the WHAT validator is carried, and " +
      "is built in proofofwhat/contracts. test/blueprint.test.ts checks this " +
      "file against a fresh build of what is local, against the pinned hashes, " +
      "and — without Aiken — against `sources`.",
    sources: sourcesDigest(),
    validators,
  };
  writeFileSync(LOCK, `${JSON.stringify(lock, null, 2)}\n`);
  return lock;
}

/** Every validator the runtime derives from, and therefore must have locked. */
export const LOCKED_TITLES = ["what.what.spend", "prepay.prepay.spend"];

export function deriveArtifacts(
  network: Artifacts["network"],
  genesisUtxo: { txHash: string; index: number },
  genesisHash: string,
  initialTarget: bigint,
): Artifacts {
  if (fromHex(genesisHash).length !== 32) {
    throw new Error("genesis hash must be 32 bytes — the SHA-256d of the genesis header");
  }
  if (initialTarget < 1n || initialTarget > POW_LIMIT) {
    throw new Error(`initial target must be in [1, 2^224], got ${initialTarget}`);
  }

  // From the lock, never a build. The script is the published validator's and
  // this repository does not carry its sources; the lock is how it gets here,
  // and `test/blueprint.test.ts` holds it against the hash the paper and
  // `design.md` print. It also means genesis runs anywhere — it used to need
  // aiken, which is why it had to be run from a workstation rather than from
  // the box being genesised for.
  const { compiledCode } = lockedValidator("what.what.spend");

  // The validator takes its two parameters in declaration order:
  //   validator what(genesis_utxo, genesis_hash, initial_target)
  //
  // `applyParams` takes PlutusData directly, rather than the blueprint-typed
  // `applyParamsToScript(script, type, params)` path, because the encodings
  // here are the ones in `../chain/plutus.ts` that the tests pin against the
  // Aiken fixtures — not ones inferred from the blueprint's type annotations.
  const applied = applyParams(
    Core.HexBlob(compiledCode),
    outputReference(fromHex(genesisUtxo.txHash), genesisUtxo.index),
    Core.PlutusData.newBytes(fromHex(genesisHash)),
    Core.PlutusData.newInteger(initialTarget),
  );

  const script = cborToScript(applied, "PlutusV3");
  const scriptHash = script.hash();
  const networkId = networkIdOf(network);

  const address = new Core.Address({
    type: Core.AddressType.EnterpriseScript,
    networkId,
    paymentPart: { type: Core.CredentialType.ScriptHash, hash: scriptHash },
  });

  const unit = (name: string) => `${scriptHash}${toHex(new Uint8Array(Buffer.from(name, "ascii")))}`;

  return {
    network,
    genesisUtxo,
    genesisHash,
    initialTarget: initialTarget.toString(),
    script: applied.toString(),
    scriptHash,
    scriptAddress: address.toBech32(),
    whatUnit: unit(TOKEN_NAME),
    tipUnit: unit(TIP_TOKEN_NAME),
  };
}

export function artifactsPath(network: string): string {
  return join(root, "artifacts", `${network}.json`);
}

/** The ledger's network id: mainnet is 1, every testnet and devnet is 0. */
export function networkIdOf(network: string): Core.NetworkId {
  return network === "mainnet" ? Core.NetworkId.Mainnet : Core.NetworkId.Testnet;
}

/**
 * Refuse to replace the record of a chain that may already exist.
 *
 * `artifacts/` is gitignored, so this file is the only copy of a chain's
 * genesis UTxO, header and coinbase -- the preimage anyone needs to check the
 * genesis hash commits the headline. A second genesis on the same network is
 * a different chain with a different policy id, and silently writing over the
 * first one's record loses it. Moving the old file aside is the operator's
 * call to make, not this tool's.
 */
export function refuseToOverwrite(network: string): void {
  const path = artifactsPath(network);
  if (existsSync(path)) {
    throw new Error(
      `${path} already exists and records a chain. Move it aside first ` +
        `(e.g. mv ${path} ${path.replace(/\.json$/, "")}-<date>.json) -- ` +
        `a second genesis is a new chain, and this file is the only record of the old one.`,
    );
  }
}

export function loadArtifacts(network: string): Artifacts {
  const path = artifactsPath(network);
  if (!existsSync(path)) {
    throw new Error(`no artifacts for ${network} — run \`npm run contracts\` first (${path})`);
  }
  return JSON.parse(readFileSync(path, "utf8")) as Artifacts;
}

function arg(name: string): string | undefined {
  const at = process.argv.indexOf(`--${name}`);
  return at >= 0 ? process.argv[at + 1] : undefined;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const utxoArg = arg("genesis-utxo");
  const hashArg = arg("genesis-hash");
  const network = (arg("network") ?? "devnet") as Artifacts["network"];

  const targetArg = arg("initial-target");

  if (process.argv.includes("--lock")) {
    // Regenerate the committed blueprint. Needs aiken, and only for the
    // validators built here; a serving node needs neither, which is the whole
    // reason this file exists. Commit the result.
    const lock = writeBlueprintLock(LOCKED_TITLES);
    for (const v of lock.validators) {
      console.log(`${v.hash}  ${v.title}`);
      if (v.builtFrom) console.log(`${" ".repeat(58)}${v.builtFrom}`);
    }
    console.log(`\nwrote ${LOCK}`);
    console.log("Commit it, and run `npm test` — blueprint.test.ts checks it against a fresh build.");
    process.exit(0);
  }

  if (!utxoArg || !hashArg) {
    // Read out of the lock, so this answers on a box with no toolchain — which
    // is the box most likely to be asking which validators it is running.
    for (const title of LOCKED_TITLES) {
      console.log(`${lockedValidator(title).hash}  ${title} (unapplied)`);
    }
    console.log(`\nagainst proofofwhat/contracts@${dependencyPin()}`);
    console.log(
      "\nTo derive a chain identity, pass the genesis UTxO, header hash and T0:\n" +
        "  npm run contracts -- --network devnet \\\n" +
        "    --genesis-utxo <txhash>#<index> --genesis-hash <64 hex chars> \\\n" +
        "    --initial-target pow-limit\n",
    );
    process.exit(0);
  }

  const [txHash, indexText] = utxoArg.split("#");
  if (!txHash || indexText === undefined) {
    throw new Error("--genesis-utxo must look like <txhash>#<index>");
  }

  // `pow-limit` is the easiest the protocol allows — still ~2^32 hashes a
  // block, which is what makes a devnet mineable by a CPU.
  const initialTarget =
    targetArg === undefined || targetArg === "pow-limit"
      ? POW_LIMIT
      : targetArg.startsWith("2^")
        ? 1n << BigInt(targetArg.slice(2))
        : BigInt(targetArg);

  refuseToOverwrite(network);

  const artifacts = deriveArtifacts(
    network,
    { txHash, index: Number.parseInt(indexText, 10) },
    hashArg,
    initialTarget,
  );

  mkdirSync(join(root, "artifacts"), { recursive: true });
  writeFileSync(artifactsPath(network), JSON.stringify(artifacts, null, 2) + "\n");

  console.log(`network      ${artifacts.network}`);
  console.log(`policy id    ${artifacts.scriptHash}`);
  console.log(`tip address  ${artifacts.scriptAddress}`);
  console.log(`WHAT unit    ${artifacts.whatUnit}`);
  console.log(`T0           ${artifacts.initialTarget} (2^${BigInt(artifacts.initialTarget).toString(2).length - 1})`);
  console.log(`\nwrote ${artifactsPath(network)}`);
}
