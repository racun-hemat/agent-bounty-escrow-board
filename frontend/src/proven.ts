// Proven preprod lifecycle (11 Dec 2026 run). Source of truth:
// off-chain/deployments/preprod.json in this repo; every hash below is a
// real Cardano preprod transaction, linked to the explorer in the UI.

export type ProvenStep = { label: string; txHash: string };
export type ProvenFlow = { title: string; highlight?: boolean; steps: ProvenStep[] };

export const DEPLOY_TX =
  "0ca99ea2abf137eefc516787bef3147de3b16c705fe82b85ab917ad05454b773";

export const PROVEN_FLOWS: ProvenFlow[] = [
  {
    title: "Approve-pay: poster approves, worker paid",
    steps: [
      { label: "Lock 5 tADA escrow", txHash: "6e943b43fe5e4decb2af8c2d3ad62007c4d65fd80c96d93ed9fd87a9f6488520" },
      { label: "Worker submits proof hash", txHash: "92d05e86398718ecc37c704058683bfcc4cf48c07e991e1cfa64ba6218a9c2a4" },
      { label: "Poster approves → payout", txHash: "e2c7c1daac49987055d9c5406906759b2cdc18bf0775bb3a126ee5e9d313e031" },
    ],
  },
  {
    title: "Auto-pay: poster silent past review window, worker collects",
    highlight: true,
    steps: [
      { label: "Lock (90 s review window)", txHash: "0cc76b8c93304e8342b6a0619dad55d1ceceb25e0c08ae9880493e77be9c2e93" },
      { label: "Worker submits proof hash", txHash: "fa539d5371673ec6caf396fcfbf22e97e84a2bcc2eeccf6c2ae7e19e9978aaea" },
      { label: "Auto-pay without approval", txHash: "87cfee466dbda38be4ede3865cb053bdab84e093901bf39cbce814389dca1297" },
    ],
  },
  {
    title: "Reclaim & dispute paths",
    steps: [
      { label: "Cancel before claim → refund", txHash: "f232f29dd9bb2d3d414bc66d24914eaea9dc2bc832db13f966445a9c3f1b8a67" },
      { label: "Reject invalid proof → refund", txHash: "217b71526e8db891aef5aa2ca48ada4b2792031012c0ddd105fec3baeec596b2" },
      { label: "Dispute → arbiter resolves", txHash: "29fd67689710b3c108ec538b08e4ed9c3a9906313b9d4a54de10469351cd180d" },
    ],
  },
];
