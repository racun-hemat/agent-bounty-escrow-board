import {
  applyCborEncoding,
  type BuiltTx,
  type Data,
  deserializeAddress,
  guard,
  type IFetcher,
  type ISubmitter,
  mBool,
  mConStr,
  mConStr0,
  mConStr1,
  mConStr2,
  mVerificationKey,
  output,
  resolveScriptHash,
  spend,
  TxBuilder,
  type TxWallet,
  type UTxO,
  validity,
} from "@meshsdk/core";

import { bundledBlueprint, findValidator, LANGUAGE_VERSION } from "./contract.js";

// Off-chain bindings for the `bounty_escrow` spending validator (see
// spec/bounty-escrow.md). One UTxO per bounty at the script address, inline
// datum state machine Open -> Submitted -> (paid | refunded | Disputed ->
// Resolved). Time is read by the validator from the validity-range lower
// bound, so every time-gated transaction sets a finite `invalidBefore` slot
// and the Submit continuation records `submitted_at` as that slot's start
// time (POSIX ms), exactly as the validator recomputes it.

export type BountyProvider = IFetcher & ISubmitter;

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
  state: "Open" | "Submitted" | "Disputed";
  bountyIdHex: string;
};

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
  submit: (workHashHex: string): Data =>
    mConStr0([workHashHex]),
  approve: (): Data => mConStr1([]),
  autoPay: (): Data => mConStr2([]),
  reject: (refund: boolean): Data => mConStr(3, [mBool(refund)]),
  cancel: (): Data => mConStr(4, []),
  dispute: (): Data => mConStr(5, []),
  resolve: (paySolver: boolean): Data => mConStr(6, [mBool(paySolver)]),
};

/** The compiled `bounty_escrow.spend` script from the bundled blueprint. */
export function bountyScriptCbor(): string {
  if (bundledBlueprint === null) {
    throw new Error(
      "No blueprint bundled. Build on-chain (just build-on-chain), then rebuild off-chain.",
    );
  }
  return applyCborEncoding(
    findValidator(bundledBlueprint, "bounty_escrow.spend"),
  );
}

export function bountyScriptHash(): string {
  return resolveScriptHash(bountyScriptCbor(), LANGUAGE_VERSION);
}

/** Payment key hash of a base/enterprise address. */
export function paymentKeyHash(address: string): string {
  const { pubKeyHash } = deserializeAddress(address);
  if (!pubKeyHash) throw new Error(`address ${address} has no payment key`);
  return pubKeyHash;
}

export type BountyClientInput = {
  provider: BountyProvider;
  network: "preprod" | "preview" | "mainnet";
};

export class BountyClient {
  readonly scriptAddress: string;
  readonly scriptHash: string;
  private readonly builder: TxBuilder;
  private readonly scriptCbor: string;

  constructor(private readonly input: BountyClientInput) {
    this.builder = new TxBuilder({
      network: input.network,
      provider: input.provider,
    });
    this.scriptCbor = bountyScriptCbor();
    this.scriptHash = bountyScriptHash();
    this.scriptAddress = this.builder.scriptAddress({
      code: this.scriptCbor,
      version: LANGUAGE_VERSION,
    });
  }

  /** Latest chain slot + its start time (POSIX ms), via the Koios tip. */
  async chainTip(): Promise<{ slot: number; timeMs: number }> {
    const host =
      this.input.network === "mainnet"
        ? "api.koios.rest"
        : `${this.input.network}.koios.rest`;
    const res = await fetch(`https://${host}/api/v1/tip`);
    if (!res.ok) throw new Error(`Koios tip failed: HTTP ${res.status}`);
    const [tip] = (await res.json()) as {
      abs_slot: number;
      block_time: number;
    }[];
    return { slot: tip.abs_slot, timeMs: tip.block_time * 1000 };
  }

  /** Slot start time (POSIX ms) the validator sees as the lower bound. */
  slotTimeMs(slot: number): number {
    return this.builder.timeAt(slot);
  }

  /**
   * A validity window starting a couple of slots behind the tip (already
   * valid, finite lower bound) and ending `ttlSlots` later.
   */
  async recentValidity(ttlSlots = 900): Promise<{
    fromSlot: number;
    part: ReturnType<typeof validity>;
  }> {
    const { slot } = await this.chainTip();
    const fromSlot = slot - 2;
    return {
      fromSlot,
      part: validity({
        invalidBefore: fromSlot,
        invalidHereafter: fromSlot + ttlSlots,
      }),
    };
  }

  /** Publish the validator as a reference script UTxO (the preprod deploy). */
  async deployReferenceScript(payer: TxWallet, lovelace = 60_000_000n): Promise<BuiltTx> {
    const address = await payer.getChangeAddress();
    return this.builder.build(
      [
        output({
          address,
          value: { lovelace },
          scriptRef: { code: this.scriptCbor, version: LANGUAGE_VERSION },
          label: "bountyEscrowRefScript",
        }),
      ],
      { payer },
    );
  }

  /** Lock a new bounty: poster pays `amount` into escrow with an Open datum. */
  async postBounty(
    payer: TxWallet,
    datum: BountyDatumFields,
  ): Promise<BuiltTx> {
    return this.builder.build(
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
  }

  private spendEscrow(
    utxo: UTxO,
    redeemer: Data,
    parts: readonly unknown[],
    payer: TxWallet,
  ): Promise<BuiltTx> {
    return this.builder.build(
      [
        spend.plutus({
          utxo,
          script: { code: this.scriptCbor, version: LANGUAGE_VERSION },
          redeemer: { data: redeemer },
          label: "bounty",
        }),
        ...(parts as object[]),
      ] as Parameters<TxBuilder["build"]>[0],
      { payer },
    );
  }

  /**
   * Solver claims an Open bounty: continuation to Submitted with the solver
   * credential, work hash and submitted_at = validity lower-bound time.
   * The solver wallet pays fees/collateral and must sign (guard).
   */
  async submitWork(
    solverWallet: TxWallet,
    escrowUtxo: UTxO,
    open: BountyDatumFields,
    workHashHex: string,
  ): Promise<{ built: BuiltTx; submittedAtMs: number }> {
    const solverAddress = await solverWallet.getChangeAddress();
    const solverKeyHash = paymentKeyHash(solverAddress);
    const { fromSlot, part } = await this.recentValidity();
    const submittedAtMs = this.slotTimeMs(fromSlot);
    const next: BountyDatumFields = {
      ...open,
      solverKeyHash,
      workHashHex,
      submittedAtMs,
      state: "Submitted",
    };
    const built = await this.spendEscrow(
      escrowUtxo,
      redeemers.submit(workHashHex),
      [
        output({
          address: this.scriptAddress,
          value: { lovelace: open.amountLovelace },
          datum: { type: "inline", data: bountyDatumData(next) },
          label: "bountySubmitted",
        }),
        guard.pubKey({ keyHash: solverKeyHash }),
        part,
      ],
      solverWallet,
    );
    return { built, submittedAtMs };
  }

  /** Poster approves a submission: escrow pays the solver. */
  async approve(
    posterWallet: TxWallet,
    escrowUtxo: UTxO,
    submitted: BountyDatumFields,
    solverAddress: string,
  ): Promise<BuiltTx> {
    const { part } = await this.recentValidity();
    return this.spendEscrow(
      escrowUtxo,
      redeemers.approve(),
      [
        output({
          address: solverAddress,
          value: { lovelace: submitted.amountLovelace },
          label: "payout",
        }),
        guard.pubKey({ keyHash: submitted.posterKeyHash }),
        part,
      ],
      posterWallet,
    );
  }

  /**
   * Solver collects after the review window lapses with no poster action.
   * Caller must wait until chain time passes submitted_at + review_window;
   * the validity lower bound is what the validator checks.
   */
  async autoPay(
    solverWallet: TxWallet,
    escrowUtxo: UTxO,
    submitted: BountyDatumFields,
  ): Promise<BuiltTx> {
    const solverAddress = await solverWallet.getChangeAddress();
    const { fromSlot, part } = await this.recentValidity();
    const deadline =
      (submitted.submittedAtMs ?? 0) + submitted.reviewWindowMs;
    if (this.slotTimeMs(fromSlot) <= deadline) {
      throw new Error(
        `review window still open: lower bound ${this.slotTimeMs(fromSlot)} <= deadline ${deadline}`,
      );
    }
    return this.spendEscrow(
      escrowUtxo,
      redeemers.autoPay(),
      [
        output({
          address: solverAddress,
          value: { lovelace: submitted.amountLovelace },
          label: "payout",
        }),
        guard.pubKey({ keyHash: submitted.solverKeyHash! }),
        part,
      ],
      solverWallet,
    );
  }

  /** Poster reclaims an Open (unclaimed) bounty. */
  async cancel(
    posterWallet: TxWallet,
    escrowUtxo: UTxO,
    open: BountyDatumFields,
  ): Promise<BuiltTx> {
    const posterAddress = await posterWallet.getChangeAddress();
    const { part } = await this.recentValidity();
    return this.spendEscrow(
      escrowUtxo,
      redeemers.cancel(),
      [
        output({
          address: posterAddress,
          value: { lovelace: open.amountLovelace },
          label: "refund",
        }),
        guard.pubKey({ keyHash: open.posterKeyHash }),
        part,
      ],
      posterWallet,
    );
  }

  /** Poster rejects a submission inside the review window (refund or reopen). */
  async reject(
    posterWallet: TxWallet,
    escrowUtxo: UTxO,
    submitted: BountyDatumFields,
    refund: boolean,
  ): Promise<BuiltTx> {
    const posterAddress = await posterWallet.getChangeAddress();
    const { part } = await this.recentValidity();
    const parts = refund
      ? [
          output({
            address: posterAddress,
            value: { lovelace: submitted.amountLovelace },
            label: "refund",
          }),
        ]
      : [
          output({
            address: this.scriptAddress,
            value: { lovelace: submitted.amountLovelace },
            datum: {
              type: "inline" as const,
              data: bountyDatumData({
                ...submitted,
                solverKeyHash: null,
                workHashHex: null,
                submittedAtMs: null,
                state: "Open" as const,
              }),
            },
            label: "bountyReopened",
          }),
        ];
    return this.spendEscrow(
      escrowUtxo,
      redeemers.reject(refund),
      [...parts, guard.pubKey({ keyHash: submitted.posterKeyHash }), part],
      posterWallet,
    );
  }

  /** Poster or solver freezes a submission into Disputed. */
  async dispute(
    wallet: TxWallet,
    escrowUtxo: UTxO,
    submitted: BountyDatumFields,
    signerKeyHash: string,
  ): Promise<BuiltTx> {
    const { part } = await this.recentValidity();
    return this.spendEscrow(
      escrowUtxo,
      redeemers.dispute(),
      [
        output({
          address: this.scriptAddress,
          value: { lovelace: submitted.amountLovelace },
          datum: {
            type: "inline",
            data: bountyDatumData({ ...submitted, state: "Disputed" }),
          },
          label: "bountyDisputed",
        }),
        guard.pubKey({ keyHash: signerKeyHash }),
        part,
      ],
      wallet,
    );
  }

  /** Arbiter resolves a dispute: pay the solver or refund the poster. */
  async resolve(
    arbiterWallet: TxWallet,
    escrowUtxo: UTxO,
    disputed: BountyDatumFields,
    paySolver: boolean,
    solverAddress: string,
    posterAddress: string,
  ): Promise<BuiltTx> {
    const { part } = await this.recentValidity();
    return this.spendEscrow(
      escrowUtxo,
      redeemers.resolve(paySolver),
      [
        output({
          address: paySolver ? solverAddress : posterAddress,
          value: { lovelace: disputed.amountLovelace },
          label: paySolver ? "payout" : "refund",
        }),
        guard.pubKey({ keyHash: disputed.arbiterKeyHash }),
        part,
      ],
      arbiterWallet,
    );
  }

  /** The escrow UTxO a lock/continuation tx produced at the script address. */
  async escrowUtxoOf(txHash: string): Promise<UTxO> {
    const utxos = await this.input.provider.fetchUTxOs(txHash);
    const found = utxos.find((u) => u.output.address === this.scriptAddress);
    if (!found) throw new Error(`no escrow output in tx ${txHash}`);
    return found;
  }
}
