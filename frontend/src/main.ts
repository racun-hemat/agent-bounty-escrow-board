import { BrowserWallet, resolvePaymentKeyHash, type TxWallet } from "@meshsdk/core";

import {
  BoardClient,
  sha256Hex,
  type BoardBounty,
  type BountyDatumFields,
} from "./bounty-web.js";
import { DEPLOY_TX, PROVEN_FLOWS } from "./proven.js";

const EXPLORER = "https://preprod.cardanoscan.io/transaction/";
const $ = (id: string) => document.getElementById(id)!;
const short = (h: string) => (h.length > 16 ? `${h.slice(0, 10)}…${h.slice(-6)}` : h);
const ada = (lovelace: bigint) => (Number(lovelace) / 1_000_000).toLocaleString("en-US");
const when = (ms: number) => new Date(ms).toLocaleString("en-GB");

let client: BoardClient | null = null;
let wallet: TxWallet | null = null;
let walletKeyHash: string | null = null;
let bounties: BoardBounty[] = [];
let chainTimeMs = Date.now();

function log(html: string) {
  const li = document.createElement("li");
  li.innerHTML = html;
  $("log").prepend(li);
}

function txLink(hash: string, label?: string) {
  return `<a href="${EXPLORER}${hash}" target="_blank" rel="noreferrer">${label ?? short(hash)}</a>`;
}

async function signSubmit(built: { sign(): Promise<unknown>; submit(): Promise<unknown>; txHash: string }, what: string) {
  log(`${what}: built, waiting for wallet signature…`);
  await built.sign();
  await built.submit();
  log(`${what}: submitted — ${txLink(built.txHash)} (refresh in ~30 s)`);
}

function reviewInfo(b: BoardBounty): { text: string; ready: boolean } {
  const d = b.datum;
  if (d.state !== "Submitted" || d.submittedAtMs === null) return { text: "—", ready: false };
  const deadline = d.submittedAtMs + d.reviewWindowMs;
  const left = deadline - chainTimeMs;
  if (left <= 0) return { text: "Review window lapsed — auto-pay unlocked", ready: true };
  const mins = Math.ceil(left / 60000);
  return { text: `Auto-pay unlocks in ~${mins} min (${when(deadline)})`, ready: false };
}

function bountyCard(b: BoardBounty): string {
  const d = b.datum;
  const review = reviewInfo(b);
  const mine = (h: string | null) => walletKeyHash !== null && h === walletKeyHash;
  const actions: string[] = [];

  if (d.state === "Open") {
    actions.push(`
      <label>Your work (text or URL — only its hash goes on-chain)
        <input data-work="${b.ref}" placeholder="https://… or paste the finished work" />
      </label>
      <button data-act="submit" data-ref="${b.ref}" ${wallet ? "" : "disabled"}>Claim + submit proof</button>`);
    if (mine(d.posterKeyHash)) {
      actions.push(`<button data-act="cancel" data-ref="${b.ref}">Cancel + refund</button>`);
    }
  }
  if (d.state === "Submitted") {
    if (mine(d.posterKeyHash)) {
      actions.push(`<button data-act="approve" data-ref="${b.ref}" class="primary">Approve + pay solver</button>`);
    }
    if (mine(d.solverKeyHash)) {
      actions.push(
        `<button data-act="autopay" data-ref="${b.ref}" class="primary" ${review.ready ? "" : "disabled"}>Auto-pay (collect)</button>`,
      );
    }
  }

  return `
  <article class="bounty card">
    <div class="bounty-head">
      <div><span class="amount">${ada(d.amountLovelace)} tADA</span>
      <span class="badge ${d.state}">${d.state}</span></div>
      <div class="muted">escrow ${txLink(b.utxo.input.txHash, `${short(b.utxo.input.txHash)}#${b.utxo.input.outputIndex}`)}</div>
    </div>
    <div class="grid">
      <div><span class="k">Bounty ID</span><code>${short(d.bountyIdHex)}</code></div>
      <div><span class="k">Task hash</span><code>${short(d.taskHashHex)}</code></div>
      <div><span class="k">Poster</span><code>${short(d.posterKeyHash)}</code>${mine(d.posterKeyHash) ? " (you)" : ""}</div>
      <div><span class="k">Solver</span><code>${d.solverKeyHash ? short(d.solverKeyHash) : "— unclaimed"}</code>${mine(d.solverKeyHash) ? " (you)" : ""}</div>
      <div><span class="k">Work hash</span><code>${d.workHashHex ? short(d.workHashHex) : "—"}</code></div>
      <div><span class="k">Submit deadline</span>${when(d.submitDeadlineMs)}</div>
      <div><span class="k">Review window</span>${Math.round(d.reviewWindowMs / 60000)} min</div>
      <div><span class="k">Review clock</span><span class="countdown ${review.ready ? "ready" : ""}">${review.text}</span></div>
    </div>
    ${actions.length ? `<div class="actions">${actions.join("")}</div>` : `<p class="muted">Connect the poster or solver wallet to act on this bounty.</p>`}
  </article>`;
}

function render() {
  const open = bounties.filter((b) => b.datum.state === "Open");
  const submitted = bounties.filter((b) => b.datum.state === "Submitted");
  $("stat-open").textContent = String(open.length);
  $("stat-submitted").textContent = String(submitted.length);
  $("stat-escrow").textContent = ada(bounties.reduce((s, b) => s + b.datum.amountLovelace, 0n));
  $("board").innerHTML = bounties.length
    ? bounties.map(bountyCard).join("")
    : `<p class="muted">No live escrow UTxOs right now — every proven bounty below has already paid out or refunded. Post one above to see it appear here.</p>`;
}

async function refresh() {
  if (!client) return;
  try {
    const tip = await client.chainTip();
    chainTimeMs = tip.timeMs;
    $("tip").textContent = `slot ${tip.slot.toLocaleString()} · ${when(tip.timeMs)}`;
    bounties = await client.listBounties();
    $("refreshed").textContent = `updated ${new Date().toLocaleTimeString("en-GB")}`;
    render();
  } catch (e) {
    log(`Board refresh failed: ${(e as Error).message}`);
  }
}

async function connect() {
  try {
    const available = await BrowserWallet.getAvailableWallets();
    if (!available.length) {
      log("No CIP-30 wallet found in this browser. Install a Cardano wallet (e.g. Lace/Eternl) set to preprod, then reload.");
      return;
    }
    const bw = await BrowserWallet.enable(available[0].id);
    wallet = bw as unknown as TxWallet;
    const address = await bw.getChangeAddress();
    walletKeyHash = resolvePaymentKeyHash(address);
    $("wallet-info").innerHTML = `Connected: <code>${short(address)}</code>`;
    ($("connect") as HTMLButtonElement).textContent = "Wallet connected";
    log(`Wallet connected (${available[0].name}): <code>${short(address)}</code>`);
    render();
  } catch (e) {
    log(`Wallet connect failed: ${(e as Error).message}`);
  }
}

async function onPost(ev: Event) {
  ev.preventDefault();
  if (!client || !wallet || !walletKeyHash) {
    log("Connect a wallet first — posting locks real (test) ADA.");
    return;
  }
  try {
    const task = ($("task-text") as HTMLTextAreaElement).value.trim();
    const amountAda = Number(($("amount") as HTMLInputElement).value);
    const reviewMin = Number(($("review-min") as HTMLInputElement).value);
    const deadlineH = Number(($("deadline-h") as HTMLInputElement).value);
    const datum: BountyDatumFields = {
      posterKeyHash: walletKeyHash,
      solverKeyHash: null,
      arbiterKeyHash: walletKeyHash,
      amountLovelace: BigInt(Math.round(amountAda * 1_000_000)),
      taskHashHex: await sha256Hex(task),
      workHashHex: null,
      submitDeadlineMs: Date.now() + deadlineH * 3600_000,
      reviewWindowMs: reviewMin * 60_000,
      submittedAtMs: null,
      state: "Open",
      bountyIdHex: await sha256Hex(`bounty:${task}:${Date.now()}`),
    };
    await signSubmit(await client.postBounty(wallet, datum), "Post bounty");
  } catch (e) {
    log(`Post failed: ${(e as Error).message}`);
  }
}

async function onAction(ev: Event) {
  const btn = (ev.target as HTMLElement).closest<HTMLButtonElement>("button[data-act]");
  if (!btn || !client || !wallet) return;
  const bounty = bounties.find((b) => b.ref === btn.dataset.ref);
  if (!bounty) return;
  btn.disabled = true;
  try {
    if (btn.dataset.act === "submit") {
      const input = document.querySelector<HTMLInputElement>(`input[data-work="${bounty.ref}"]`);
      const work = input?.value.trim();
      if (!work) throw new Error("Enter your work text or URL first.");
      await signSubmit(await client.submitWork(wallet, bounty, await sha256Hex(work)), "Submit proof");
    } else if (btn.dataset.act === "approve") {
      await signSubmit(await client.approve(wallet, bounty), "Approve");
    } else if (btn.dataset.act === "autopay") {
      await signSubmit(await client.autoPay(wallet, bounty), "Auto-pay");
    } else if (btn.dataset.act === "cancel") {
      await signSubmit(await client.cancel(wallet, bounty), "Cancel");
    }
  } catch (e) {
    log(`Action failed: ${(e as Error).message}`);
    btn.disabled = false;
  }
}

function renderProven() {
  $("deploy-tx").innerHTML = txLink(DEPLOY_TX);
  $("proven").innerHTML = PROVEN_FLOWS.map(
    (f) => `
    <div class="flow ${f.highlight ? "highlight" : ""}">
      <h3>${f.title}</h3>
      <ol>${f.steps.map((s) => `<li>${s.label} — ${txLink(s.txHash)}</li>`).join("")}</ol>
    </div>`,
  ).join("");
}

async function init() {
  renderProven();
  try {
    client = new BoardClient();
    $("script-hash").textContent = client.scriptHash;
    $("script-address").textContent = client.scriptAddress;
  } catch (e) {
    const banner = $("banner");
    banner.classList.remove("hidden");
    banner.textContent = (e as Error).message;
    return;
  }
  $("connect").addEventListener("click", connect);
  $("refresh").addEventListener("click", refresh);
  $("post-form").addEventListener("submit", onPost);
  $("board").addEventListener("click", onAction);
  await refresh();
  setInterval(refresh, 30_000);
}

init();
