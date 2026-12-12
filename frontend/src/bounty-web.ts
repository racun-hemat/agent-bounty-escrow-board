// Browser bindings for the `bounty_escrow` validator (see
// ../../spec/bounty-escrow.md). Reads the compiled script from the shared
// blueprint bundle, lists live escrow UTxOs from Koios preprod, decodes
// their inline datums, and builds the lifecycle transactions with MeshJS.
// Signing/submission goes through the connected CIP-30 wallet.

import {
  applyCborEncoding,
  deserializeDatum,
  guard,
  KoiosProvider,
  mBool,
  mConStr,
  mConStr0,
  mConStr1,
  mConStr2,
  mVerificationKey,
  output,
  pubKeyAddress,
  resolvePaymentKeyHash,
  resolveScriptHash,
  serializeAddressObj,
  spend,
  TxBuilder,
  validity,
  type BuiltTx,
  type Data,
  type TxWallet,
  type UTxO,
} from "@meshsdk/core";

import { BOUNTY_ESCROW_COMPILED_CODE } from "./blueprint.generated.js";

export type BountyState = "Open" | "Submitted" | "Disputed";

export type BountyDatumFields = {
  posterKeyHash: string;
  solverKeyHash: string | null;
  arbiterKeyHash: string;
  amountLovelace: bigint;
  taskHashHex: string;
  workHashHex: string | null;
  submitDeadlineMs: number;
  reviewWindowMs: number;
  submittedAtMs: number | null;
  state: BountyState;
  bountyIdHex: string;
};

export type BoardBounty = {
  utxo: UTxO;
  ref: string; // "txHash#index"
  lovelace: bigint;
  datum: BountyDatumFields;
};

const STATE_BY_INDEX: BountyState[] = ["Open", "Submitted", "Disputed"];
const STATE_INDEX = { Open: 0, Submitted: 1, Disputed: 2 } as const;

function some(value: Data): Data {
  return mConStr0([value]);
}
const NONE: Data = mConStr1([]);

/** `BountyDatum` as Plutus data (field order matches the Aiken type). */
export function bountyDatumData(d: BountyDatumFields): Data {
  return mConStr0([
    mVerificationKey(d.posterKeyHash),
    d.solverKeyHash ? some(mVerificationKey(d.solverKeyHash)) : NONE,
    mVerificationKey(d.arbiterKeyHash),
    d.amountLovelace,
    d.taskHashHex,
    d.workHashHex ? some(d.workHashHex) : NONE,
    BigInt(d.submitDeadlineMs),
    BigInt(d.reviewWindowMs),
    d.submittedAtMs !== null ? some(BigInt(d.submittedAtMs)) : NONE,
    mConStr(STATE_INDEX[d.state], []),
    d.bountyIdHex,
  ]);
}

export const redeemers = {
  submit: (workHashHex: string): Data => mConStr0([workHashHex]),
  approve: (): Data => mConStr1([]),
  autoPay: (): Data => mConStr2([]),
  reject: (refund: boolean): Data => mConStr(3, [mBool(refund)]),
  cancel: (): Data => mConStr(4, []),
  dispute: (): Data => mConStr(5, []),
  resolve: (paySolver: boolean): Data => mConStr(6, [mBool(paySolver)]),
};

// --- Datum decoding (PlutusData JSON from deserializeDatum) ---
// deserializeDatum yields: {constructor: bigint, fields: [...]}, {bytes: hex},
// {int: bigint}, {list: [...]}, {map: [...]}.

type PData =
  | { constructor: bigint; fields: PData[] }
  | { bytes: string }
  | { int: bigint }
  | { list: PData[] }
  | { map: unknown[] };

function asConstr(d: PData): { constructor: bigint; fields: PData[] } {
  if (typeof d === "object" && d !== null && "constructor" in d) return d as { constructor: bigint; fields: PData[] };
  throw new Error("expected a Plutus constructor");
}

function asBytes(d: PData): string {
  if (typeof d === "object" && d !== null && "bytes" in d) return d.bytes;
  throw new Error("expected Plutus bytes");
}

function asInt(d: PData): bigint {
  if (typeof d === "object" && d !== null && "int" in d) return d.int;
  throw new Error("expected Plutus int");
}

function credentialHash(d: PData): string {
  // VerificationKey(hash) | Script(hash) — both carry the hash as field 0.
  return asBytes(asConstr(d).fields[0]);
}

function optBytes(d: PData): string | null {
  const c = asConstr(d);
  return c.constructor === 1n ? null : asBytes(c.fields[0]);
}

function optInt(d: PData): number | null {
  const c = asConstr(d);
  return c.constructor === 1n ? null : Number(asInt(c.fields[0]));
}

export function parseBountyDatum(datumCbor: string): BountyDatumFields {
  const root = asConstr(deserializeDatum<PData>(datumCbor));
  const f = root.fields;
  if (f.length !== 11) throw new Error(`BountyDatum has ${f.length} fields, expected 11`);
  const state = STATE_BY_INDEX[Number(asConstr(f[9]).constructor)];
  if (!state) throw new Error("unknown bounty state");
  return {
    posterKeyHash: credentialHash(f[0]),
    solverKeyHash: (() => {
      const c = asConstr(f[1]);
      return c.constructor === 1n ? null : credentialHash(c.fields[0]);
    })(),
    arbiterKeyHash: credentialHash(f[2]),
    amountLovelace: asInt(f[3]),
    taskHashHex: asBytes(f[4]),
    workHashHex: optBytes(f[5]),
    submitDeadlineMs: Number(asInt(f[6])),
    reviewWindowMs: Number(asInt(f[7])),
    submittedAtMs: optInt(f[8]),
    state,
    bountyIdHex: asBytes(f[10]),
  };
}

/** SHA-256 hex of a text (task/work hashes are opaque bytes to the validator). */
export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export function enterpriseAddress(keyHash: string): string {
  return serializeAddressObj(pubKeyAddress(keyHash), 0);
}

export class BoardClient {
  readonly scriptAddress: string;
  readonly scriptHash: string;
  readonly provider: KoiosProvider;
  private readonly builder: TxBuilder;
  private readonly scriptCbor: string;

  constructor() {
    if (!BOUNTY_ESCROW_COMPILED_CODE) {
      throw new Error(
        "Blueprint not bundled. Run `just build` at the repo root, then rebuild the frontend.",
      );
    }
    this.provider = new KoiosProvider("preprod");
    this.builder = new TxBuilder({ network: "preprod", provider: this.provider });
    this.scriptCbor = applyCborEncoding(BOUNTY_ESCROW_COMPILED_CODE);
    this.scriptHash = resolveScriptHash(this.scriptCbor, "V3");
    this.scriptAddress = this.builder.scriptAddress({
      code: this.scriptCbor,
      version: "V3",
    });
  }

  async chainTip(): Promise<{ slot: number; timeMs: number }> {
    const res = await fetch("https://preprod.koios.rest/api/v1/tip");
    if (!res.ok) throw new Error(`Koios tip failed: HTTP ${res.status}`);
    const [tip] = (await res.json()) as { abs_slot: number; block_time: number }[];
    return { slot: tip.abs_slot, timeMs: tip.block_time * 1000 };
  }

  /** Live escrow UTxOs at the script address, decoded into board bounties. */
  async listBounties(): Promise<BoardBounty[]> {
    const utxos = await this.provider.fetchAddressUTxOs(this.scriptAddress);
    const bounties: BoardBounty[] = [];
    for (const utxo of utxos) {
      const cbor = utxo.output.plutusData;
      if (!cbor) continue;
      try {
        bounties.push({
          utxo,
          ref: `${utxo.input.txHash}#${utxo.input.outputIndex}`,
          lovelace: BigInt(utxo.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0"),
          datum: parseBountyDatum(cbor),
        });
      } catch {
        // Not a bounty datum (e.g. the reference-script UTxO lives elsewhere); skip.
      }
    }
    return bounties.sort((a, b) => a.datum.submitDeadlineMs - b.datum.submitDeadlineMs);
  }

  private async recentValidity(ttlSlots = 900) {
    const { slot } = await this.chainTip();
    const fromSlot = slot - 2;
    return {
      fromSlot,
      part: validity({ invalidBefore: fromSlot, invalidHereafter: fromSlot + ttlSlots }),
    };
  }

  private spendEscrow(utxo: UTxO, redeemer: Data, parts: readonly unknown[], payer: TxWallet) {
    return this.builder.build(
      [
        spend.plutus({
          utxo,
          script: { code: this.scriptCbor, version: "V3" },
          redeemer: { data: redeemer },
          label: "bounty",
        }),
        ...(parts as object[]),
      ] as Parameters<TxBuilder["build"]>[0],
      { payer },
    );
  }

  /** Poster locks a new bounty (Open datum). Call sign() then submit() on the result. */
  async postBounty(payer: TxWallet, datum: BountyDatumFields): Promise<BuiltTx> {
    const built = await this.builder.build(
      [
        output({
          address: this.scriptAddress,
          value: { lovelace: datum.amountLovelace },
          datum: { type: "inline", data: bountyDatumData(datum) },
          label: "bounty",
        }),
      ],
      { payer },
    );
    return built;
  }

  /** Solver claims an Open bounty by submitting a work hash. */
  async submitWork(
    solver: TxWallet,
    bounty: BoardBounty,
    workHashHex: string,
  ): Promise<BuiltTx> {
    const solverAddress = await solver.getChangeAddress();
    const solverKeyHash = resolvePaymentKeyHash(solverAddress);
    const { fromSlot, part } = await this.recentValidity();
    const submittedAtMs = this.builder.timeAt(fromSlot);
    const next: BountyDatumFields = {
      ...bounty.datum,
      solverKeyHash,
      workHashHex,
      submittedAtMs,
      state: "Submitted",
    };
    const built = await this.spendEscrow(
      bounty.utxo,
      redeemers.submit(workHashHex),
      [
        output({
          address: this.scriptAddress,
          value: { lovelace: bounty.datum.amountLovelace },
          datum: { type: "inline", data: bountyDatumData(next) },
          label: "bountySubmitted",
        }),
        guard.pubKey({ keyHash: solverKeyHash }),
        part,
      ],
      solver,
    );
    return built;
  }

  /** Poster approves a submission: escrow pays the solver. */
  async approve(poster: TxWallet, bounty: BoardBounty): Promise<BuiltTx> {
    const { part } = await this.recentValidity();
    const built = await this.spendEscrow(
      bounty.utxo,
      redeemers.approve(),
      [
        output({
          address: enterpriseAddress(bounty.datum.solverKeyHash!),
          value: { lovelace: bounty.datum.amountLovelace },
          label: "payout",
        }),
        guard.pubKey({ keyHash: bounty.datum.posterKeyHash }),
        part,
      ],
      poster,
    );
    return built;
  }

  /** Solver collects after the review window lapses (poster silent). */
  async autoPay(solver: TxWallet, bounty: BoardBounty): Promise<BuiltTx> {
    const solverAddress = await solver.getChangeAddress();
    const { fromSlot, part } = await this.recentValidity();
    const deadline = (bounty.datum.submittedAtMs ?? 0) + bounty.datum.reviewWindowMs;
    if (this.builder.timeAt(fromSlot) <= deadline) {
      throw new Error("Review window is still open — auto-pay unlocks after the deadline.");
    }
    const built = await this.spendEscrow(
      bounty.utxo,
      redeemers.autoPay(),
      [
        output({
          address: solverAddress,
          value: { lovelace: bounty.datum.amountLovelace },
          label: "payout",
        }),
        guard.pubKey({ keyHash: bounty.datum.solverKeyHash! }),
        part,
      ],
      solver,
    );
    return built;
  }

  /** Poster reclaims an Open (unclaimed) bounty. */
  async cancel(poster: TxWallet, bounty: BoardBounty): Promise<BuiltTx> {
    const posterAddress = await poster.getChangeAddress();
    const { part } = await this.recentValidity();
    const built = await this.spendEscrow(
      bounty.utxo,
      redeemers.cancel(),
      [
        output({
          address: posterAddress,
          value: { lovelace: bounty.datum.amountLovelace },
          label: "refund",
        }),
        guard.pubKey({ keyHash: bounty.datum.posterKeyHash }),
        part,
      ],
      poster,
    );
    return built;
  }
}
