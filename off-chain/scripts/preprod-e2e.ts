// Preprod end-to-end proof run for the bounty_escrow validator.
//
// Deploys the validator as a reference script, then exercises every
// lifecycle path on real preprod transactions with three test wallets
// (poster / worker / arbiter):
//   1. lock -> submit -> approve -> payout
//   2. lock -> submit -> (poster silent past review window) -> auto-pay
//   3. lock -> cancel (reclaim before claim)
//   4. lock -> submit -> reject refund (reclaim of invalid proof)
//   5. lock -> submit -> dispute -> arbiter resolve refund
//
// Checkpointed: every confirmed step is written to deployments/preprod.json
// and skipped on re-run, so an interrupted run resumes where it stopped.
// Wallet mnemonics live outside the repo (~/.config/cardano-devx, mode 600)
// and are never printed. Provider: Koios preprod (keyless public tier;
// KOIOS_API_KEY env raises limits when set).
//
// Run: npx tsx scripts/preprod-e2e.ts

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  generateMnemonic,
  KoiosProvider,
  MeshWallet,
  output,
  TxBuilder,
  type BuiltTx,
} from "@meshsdk/core";

import {
  BountyClient,
  paymentKeyHash,
  type BountyDatumFields,
} from "../src/bounty.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const STATE_PATH = join(HERE, "..", "deployments", "preprod.json");
const WALLET_DIR = join(homedir(), ".config", "cardano-devx");
const POSTER_WALLET_PATH = join(WALLET_DIR, "preprod-wallet.json");
const TEST_WALLETS_PATH = join(WALLET_DIR, "test-wallets.json");

const AMOUNT = 5_000_000n;
const EXPLORER = "https://preprod.cardanoscan.io/transaction/";

type StepRecord = { txHash: string; at: string; note?: string };
type BountyRecord = {
  datum: Omit<BountyDatumFields, "amountLovelace"> & { amountLovelace: string };
  submittedAtMs?: number;
  escrowRef?: string; // "txHash#index" of the live escrow UTxO
};
type State = {
  network: "preprod";
  scriptHash?: string;
  scriptAddress?: string;
  wallets?: Record<string, string>;
  steps: Record<string, StepRecord>;
  bounties: Record<string, BountyRecord>;
};

function loadState(): State {
  if (existsSync(STATE_PATH)) return JSON.parse(readFileSync(STATE_PATH, "utf8"));
  return { network: "preprod", steps: {}, bounties: {} };
}

function saveState(state: State): void {
  mkdirSync(dirname(STATE_PATH), { recursive: true });
  writeFileSync(STATE_PATH, `${JSON.stringify(state, null, 2)}\n`);
}

const sha256 = (text: string) =>
  createHash("sha256").update(text).digest("hex");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function makeWallet(provider: KoiosProvider, words: string[]) {
  const wallet = new MeshWallet({
    networkId: 0,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words },
  });
  await wallet.init();
  return wallet;
}

function testWalletMnemonics(): { worker: string[]; arbiter: string[] } {
  if (existsSync(TEST_WALLETS_PATH)) {
    return JSON.parse(readFileSync(TEST_WALLETS_PATH, "utf8"));
  }
  const created = {
    worker: generateMnemonic().split(/\s+/),
    arbiter: generateMnemonic().split(/\s+/),
  };
  mkdirSync(WALLET_DIR, { recursive: true });
  writeFileSync(TEST_WALLETS_PATH, JSON.stringify(created, null, 2));
  chmodSync(TEST_WALLETS_PATH, 0o600);
  return created;
}

async function waitForTx(provider: KoiosProvider, txHash: string): Promise<void> {
  const deadline = Date.now() + 600_000;
  while (Date.now() < deadline) {
    try {
      if ((await provider.fetchUTxOs(txHash)).length > 0) return;
    } catch {
      // not indexed yet
    }
    await sleep(5000);
  }
  throw new Error(`tx ${txHash} not confirmed within 10 minutes`);
}

async function main(): Promise<void> {
  const state = loadState();
  const provider = new KoiosProvider("preprod", (process.env.KOIOS_API_KEY || undefined) as unknown as string);
  const posterFile = JSON.parse(readFileSync(POSTER_WALLET_PATH, "utf8"));
  const test = testWalletMnemonics();

  const poster = await makeWallet(provider, posterFile.mnemonic.split(/\s+/));
  const worker = await makeWallet(provider, test.worker);
  const arbiter = await makeWallet(provider, test.arbiter);

  const posterAddress = await poster.getChangeAddress();
  const workerAddress = await worker.getChangeAddress();
  const arbiterAddress = await arbiter.getChangeAddress();
  const posterKeyHash = paymentKeyHash(posterAddress);
  const workerKeyHash = paymentKeyHash(workerAddress);
  const arbiterKeyHash = paymentKeyHash(arbiterAddress);

  const client = new BountyClient({ provider, network: "preprod" });
  state.scriptHash = client.scriptHash;
  state.scriptAddress = client.scriptAddress;
  state.wallets = {
    poster: posterAddress,
    worker: workerAddress,
    arbiter: arbiterAddress,
  };
  saveState(state);
  console.log(`script ${client.scriptHash}`);
  console.log(`script address ${client.scriptAddress}`);
  console.log(`poster ${posterAddress}`);
  console.log(`worker ${workerAddress}`);
  console.log(`arbiter ${arbiterAddress}`);

  const runStep = async (
    name: string,
    build: () => Promise<BuiltTx>,
    note?: string,
  ): Promise<string> => {
    const done = state.steps[name];
    if (done) {
      console.log(`skip ${name} (already ${done.txHash})`);
      return done.txHash;
    }
    console.log(`run ${name} ...`);
    const built = await build();
    await built.sign();
    await built.submit();
    const txHash = built.txHash;
    console.log(`  submitted ${txHash}, waiting for confirmation`);
    await waitForTx(provider, txHash);
    state.steps[name] = { txHash, at: new Date().toISOString(), note };
    saveState(state);
    console.log(`  confirmed ${EXPLORER}${txHash}`);
    return txHash;
  };

  const datumFor = (
    flow: string,
    reviewWindowMs: number,
  ): BountyDatumFields => ({
    posterKeyHash,
    solverKeyHash: null,
    arbiterKeyHash,
    amountLovelace: AMOUNT,
    taskHashHex: sha256(`task:${flow}`),
    workHashHex: null,
    submitDeadlineMs: Date.now() + 2 * 60 * 60 * 1000,
    reviewWindowMs,
    submittedAtMs: null,
    state: "Open",
    bountyIdHex: sha256(`bounty:${flow}`),
  });

  const recordBounty = (flow: string, datum: BountyDatumFields) => {
    state.bounties[flow] = {
      datum: { ...datum, amountLovelace: datum.amountLovelace.toString() },
    };
    saveState(state);
  };

  const liveDatum = (flow: string): BountyDatumFields => {
    const rec = state.bounties[flow];
    if (!rec) throw new Error(`bounty ${flow} not recorded`);
    return {
      ...rec.datum,
      amountLovelace: BigInt(rec.datum.amountLovelace),
      solverKeyHash:
        rec.submittedAtMs !== undefined ? workerKeyHash : rec.datum.solverKeyHash,
      workHashHex:
        rec.submittedAtMs !== undefined ? sha256(`work:${flow}`) : rec.datum.workHashHex,
      submittedAtMs: rec.submittedAtMs ?? rec.datum.submittedAtMs,
      state:
        rec.submittedAtMs !== undefined && rec.datum.state === "Open"
          ? "Submitted"
          : rec.datum.state,
    };
  };

  const escrowUtxo = async (flow: string) => {
    const rec = state.bounties[flow];
    if (!rec?.escrowRef) throw new Error(`bounty ${flow} has no escrow ref`);
    const [txHash] = rec.escrowRef.split("#");
    return client.escrowUtxoOf(txHash);
  };

  const postFlow = async (flow: string, reviewWindowMs: number) => {
    if (!state.bounties[flow]) recordBounty(flow, datumFor(flow, reviewWindowMs));
    const datum = liveDatum(flow);
    const txHash = await runStep(`${flow}.post`, () =>
      client.postBounty(poster, { ...datum, state: "Open", solverKeyHash: null, workHashHex: null, submittedAtMs: null }),
    );
    if (!state.bounties[flow].escrowRef) {
      const utxo = await client.escrowUtxoOf(txHash);
      state.bounties[flow].escrowRef = `${utxo.input.txHash}#${utxo.input.outputIndex}`;
      saveState(state);
    }
  };

  const submitFlow = async (flow: string) => {
    const open = { ...liveDatum(flow), state: "Open" as const, solverKeyHash: null, workHashHex: null, submittedAtMs: null };
    let submittedAtMs = state.bounties[flow].submittedAtMs;
    const txHash = await runStep(`${flow}.submit`, async () => {
      const res = await client.submitWork(worker, await escrowUtxo(flow), open, sha256(`work:${flow}`));
      submittedAtMs = res.submittedAtMs;
      return res.built;
    });
    if (state.bounties[flow].submittedAtMs === undefined) {
      if (submittedAtMs === undefined) {
        throw new Error(`submit for ${flow} confirmed earlier but submitted_at was not recorded; inspect ${txHash}`);
      }
      state.bounties[flow].submittedAtMs = submittedAtMs;
      const utxo = await client.escrowUtxoOf(txHash);
      state.bounties[flow].escrowRef = `${utxo.input.txHash}#${utxo.input.outputIndex}`;
      saveState(state);
    }
  };

  // 0. Fund the worker and arbiter test wallets from the poster.
  await runStep("fund-test-wallets", async () => {
    const builder = new TxBuilder({ network: "preprod", provider });
    return builder.build(
      [
        output({ address: workerAddress, value: { lovelace: 30_000_000n }, label: "fundWorker" }),
        output({ address: arbiterAddress, value: { lovelace: 15_000_000n }, label: "fundArbiter" }),
      ],
      { payer: poster },
    );
  });

  // 1. Deploy: publish the validator as a reference script UTxO.
  await runStep("deploy-refscript", () => client.deployReferenceScript(poster));

  // 2. Approve flow: lock -> submit -> approve -> payout.
  await postFlow("approve", 3_600_000);
  await submitFlow("approve");
  await runStep("approve.approve", async () =>
    client.approve(poster, await escrowUtxo("approve"), liveDatum("approve"), workerAddress),
  );

  // 3. Auto-pay flow: poster stays silent past a 90s review window.
  await postFlow("autopay", 90_000);
  await submitFlow("autopay");
  if (!state.steps["autopay.autopay"]) {
    const submitted = liveDatum("autopay");
    const deadline = (submitted.submittedAtMs ?? 0) + submitted.reviewWindowMs;
    // Wait on chain time, not wall clock: the validator reads the validity
    // lower bound, and the tip can lag the local clock.
    for (;;) {
      const tip = await client.chainTip();
      if (tip.timeMs > deadline + 10_000) break;
      console.log(`waiting for review window to lapse: chain ${new Date(tip.timeMs).toISOString()} <= deadline ${new Date(deadline).toISOString()}`);
      await sleep(10_000);
    }
    await runStep("autopay.autopay", async () =>
      client.autoPay(worker, await escrowUtxo("autopay"), liveDatum("autopay")),
    );
  }

  // 4. Reclaim before claim: lock -> cancel.
  await postFlow("cancel", 3_600_000);
  await runStep("cancel.cancel", async () =>
    client.cancel(poster, await escrowUtxo("cancel"), liveDatum("cancel")),
  );

  // 5. Reclaim invalid proof: lock -> submit -> reject (refund).
  await postFlow("reject", 3_600_000);
  await submitFlow("reject");
  await runStep("reject.reject", async () =>
    client.reject(poster, await escrowUtxo("reject"), liveDatum("reject"), true),
  );

  // 6. Dispute path: lock -> submit -> dispute -> arbiter refunds poster.
  await postFlow("dispute", 3_600_000);
  await submitFlow("dispute");
  const disputeTx = await runStep("dispute.dispute", async () =>
    client.dispute(poster, await escrowUtxo("dispute"), liveDatum("dispute"), posterKeyHash),
  );
  if (state.bounties["dispute"].escrowRef?.startsWith(disputeTx) !== true) {
    const utxo = await client.escrowUtxoOf(disputeTx);
    state.bounties["dispute"].escrowRef = `${utxo.input.txHash}#${utxo.input.outputIndex}`;
    state.bounties["dispute"].datum.state = "Disputed";
    saveState(state);
  }
  await runStep("dispute.resolve", async () =>
    client.resolve(arbiter, await escrowUtxo("dispute"), liveDatum("dispute"), false, workerAddress, posterAddress),
  );

  console.log("\nAll preprod flows confirmed:");
  for (const [name, rec] of Object.entries(state.steps)) {
    console.log(`  ${name}: ${EXPLORER}${rec.txHash}`);
  }
}

main().catch((err) => {
  console.error("FAILED:", err instanceof Error ? err.message : err);
  if (err && typeof err === "object" && "details" in err) {
    console.error(JSON.stringify((err as { details: unknown }).details, null, 2));
  }
  process.exit(1);
});
