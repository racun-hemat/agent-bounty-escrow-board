// Demo run for the 12 Dec board + video: two fresh preprod bounties —
// one settled by poster approval, one by review-window auto-pay — driven
// in stages so the board can be screenshotted at each state.
//
//   npx tsx scripts/demo-20261212.ts post     # lock both demo bounties
//   npx tsx scripts/demo-20261212.ts submit   # worker submits proof on both
//   npx tsx scripts/demo-20261212.ts settle   # approve one, auto-pay the other
//   npx tsx scripts/demo-20261212.ts status   # print checkpoint + balances
//
// Checkpoint: deployments/demo-20261212.json. Wallets: ~/.config/cardano-devx
// (mode 600, never printed). Provider: Koios preprod (keyless).

import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { KoiosProvider, MeshWallet } from "@meshsdk/core";

import {
  BountyClient,
  paymentKeyHash,
  type BountyDatumFields,
} from "../src/bounty.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const STATE_PATH = join(HERE, "..", "deployments", "demo-20261212.json");
const WALLET_DIR = join(homedir(), ".config", "cardano-devx");
const AMOUNT = 5_000_000n;
const REVIEW_WINDOW_MS = 180_000; // 3 minutes: long enough to screenshot, short enough to demo

const sha256 = (t: string) => createHash("sha256").update(t).digest("hex");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type DemoState = {
  steps: Record<string, { txHash: string; at: string }>;
  bounties: Record<
    string,
    { datum: Omit<BountyDatumFields, "amountLovelace"> & { amountLovelace: string }; submittedAtMs?: number }
  >;
  taskTexts: Record<string, string>;
  workTexts: Record<string, string>;
};

function loadState(): DemoState {
  if (existsSync(STATE_PATH)) return JSON.parse(readFileSync(STATE_PATH, "utf8"));
  return { steps: {}, bounties: {}, taskTexts: {}, workTexts: {} };
}
function saveState(s: DemoState) {
  writeFileSync(STATE_PATH, `${JSON.stringify(s, null, 2)}\n`);
}

async function makeWallet(provider: KoiosProvider, words: string[]) {
  const w = new MeshWallet({
    networkId: 0,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words },
  });
  await w.init();
  return w;
}

async function waitForTx(provider: KoiosProvider, txHash: string) {
  const deadline = Date.now() + 600_000;
  while (Date.now() < deadline) {
    try {
      if ((await provider.fetchUTxOs(txHash)).length > 0) return;
    } catch { /* not indexed yet */ }
    await sleep(5000);
  }
  throw new Error(`tx ${txHash} not confirmed within 10 minutes`);
}

const TASKS: Record<string, { task: string; work: string }> = {
  "demo-approve": {
    task: "Demo bounty (approve flow): state the bounty board lifecycle in one sentence.",
    work: "A poster locks ADA in escrow, a worker submits a proof hash, and the poster approves to release payment.",
  },
  "demo-autopay": {
    task: "Demo bounty (auto-pay flow): state why silence cannot starve finished work, in one sentence.",
    work: "If the poster stays silent past the review window, the escrow auto-pays the worker, so finished work is paid by the contract clock rather than by goodwill.",
  },
};

async function main() {
  const mode = process.argv[2] ?? "status";
  const state = loadState();
  const provider = new KoiosProvider("preprod", (process.env.KOIOS_API_KEY || undefined) as unknown as string);
  const posterFile = JSON.parse(readFileSync(join(WALLET_DIR, "preprod-wallet.json"), "utf8"));
  const testWallets = JSON.parse(readFileSync(join(WALLET_DIR, "test-wallets.json"), "utf8"));
  const poster = await makeWallet(provider, posterFile.mnemonic.split(/\s+/));
  const worker = await makeWallet(provider, testWallets.worker);
  const arbiter = await makeWallet(provider, testWallets.arbiter);
  const posterAddress = await poster.getChangeAddress();
  const workerAddress = await worker.getChangeAddress();
  const arbiterAddress = await arbiter.getChangeAddress();
  const client = new BountyClient({ provider, network: "preprod" });

  const step = async (name: string, build: () => Promise<{ sign(): Promise<unknown>; submit(): Promise<unknown>; txHash: string }>) => {
    if (state.steps[name]) {
      console.log(`skip ${name} (${state.steps[name].txHash})`);
      return state.steps[name].txHash;
    }
    const built = await build();
    await built.sign();
    await built.submit();
    console.log(`submitted ${name}: ${built.txHash}, waiting…`);
    await waitForTx(provider, built.txHash);
    state.steps[name] = { txHash: built.txHash, at: new Date().toISOString() };
    saveState(state);
    console.log(`confirmed ${name}: ${built.txHash}`);
    return built.txHash;
  };

  const datumOf = (flow: string): BountyDatumFields => {
    const rec = state.bounties[flow];
    return { ...rec.datum, amountLovelace: BigInt(rec.datum.amountLovelace) };
  };

  if (mode === "post") {
    for (const [flow, { task, work }] of Object.entries(TASKS)) {
      if (state.bounties[flow]) { console.log(`skip post ${flow}`); continue; }
      const datum: BountyDatumFields = {
        posterKeyHash: paymentKeyHash(posterAddress),
        solverKeyHash: null,
        arbiterKeyHash: paymentKeyHash(arbiterAddress),
        amountLovelace: AMOUNT,
        taskHashHex: sha256(task),
        workHashHex: null,
        submitDeadlineMs: Date.now() + 48 * 3600_000,
        reviewWindowMs: REVIEW_WINDOW_MS,
        submittedAtMs: null,
        state: "Open",
        bountyIdHex: sha256(`bounty:${flow}:20261212`),
      };
      state.bounties[flow] = { datum: { ...datum, amountLovelace: datum.amountLovelace.toString() } };
      state.taskTexts[flow] = task;
      state.workTexts[flow] = work;
      saveState(state);
      await step(`${flow}.post`, () => client.postBounty(poster, datum));
    }
  } else if (mode === "submit") {
    for (const flow of Object.keys(TASKS)) {
      const postTx = state.steps[`${flow}.post`]?.txHash;
      if (!postTx) throw new Error(`${flow} not posted yet`);
      const escrow = await client.escrowUtxoOf(postTx);
      const workHash = sha256(state.workTexts[flow]);
      await step(`${flow}.submit`, async () => {
        const { built, submittedAtMs } = await client.submitWork(worker, escrow, datumOf(flow), workHash);
        state.bounties[flow].submittedAtMs = submittedAtMs;
        saveState(state);
        return built;
      });
    }
  } else if (mode === "settle") {
    // Approve flow: poster approves.
    {
      const flow = "demo-approve";
      const submitTx = state.steps[`${flow}.submit`].txHash;
      const escrow = await client.escrowUtxoOf(submitTx);
      const submitted: BountyDatumFields = {
        ...datumOf(flow),
        solverKeyHash: paymentKeyHash(workerAddress),
        workHashHex: sha256(state.workTexts[flow]),
        submittedAtMs: state.bounties[flow].submittedAtMs ?? null,
        state: "Submitted",
      };
      await step(`${flow}.approve`, () => client.approve(poster, escrow, submitted, workerAddress));
    }
    // Auto-pay flow: wait out the review window on chain time, then collect.
    {
      const flow = "demo-autopay";
      const submitTx = state.steps[`${flow}.submit`].txHash;
      const escrow = await client.escrowUtxoOf(submitTx);
      const submitted: BountyDatumFields = {
        ...datumOf(flow),
        solverKeyHash: paymentKeyHash(workerAddress),
        workHashHex: sha256(state.workTexts[flow]),
        submittedAtMs: state.bounties[flow].submittedAtMs ?? null,
        state: "Submitted",
      };
      const deadline = (submitted.submittedAtMs ?? 0) + submitted.reviewWindowMs;
      for (;;) {
        const tip = await client.chainTip();
        if (tip.timeMs > deadline + 30_000) break;
        console.log(`waiting for review window: chain ${new Date(tip.timeMs).toISOString()} <= deadline ${new Date(deadline).toISOString()}`);
        await sleep(15_000);
      }
      await step(`${flow}.autopay`, () => client.autoPay(worker, escrow, submitted));
    }
  } else if (mode === "status") {
    console.log(JSON.stringify(state.steps, null, 2));
    const bal = async (addr: string) => {
      const utxos = await provider.fetchAddressUTxOs(addr);
      return utxos.reduce((s, u) => s + BigInt(u.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0"), 0n);
    };
    console.log(`poster ${posterAddress} balance ${await bal(posterAddress)} lovelace`);
    console.log(`worker ${workerAddress} balance ${await bal(workerAddress)} lovelace`);
    const scriptUtxos = await provider.fetchAddressUTxOs(client.scriptAddress);
    console.log(`script address UTxOs: ${scriptUtxos.length}`);
  } else {
    throw new Error(`unknown mode ${mode}`);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
