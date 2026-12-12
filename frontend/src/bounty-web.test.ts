import assert from "node:assert/strict";
import { test } from "node:test";

import { serializeData } from "@meshsdk/core";

import {
  bountyDatumData,
  parseBountyDatum,
  type BountyDatumFields,
} from "./bounty-web.js";
import { BOUNTY_ESCROW_COMPILED_CODE } from "./blueprint.generated.js";

const open: BountyDatumFields = {
  posterKeyHash: "6f00bf565c261622b9f62ef1ba820e5c80f27640b8cba9db4b177ecc",
  solverKeyHash: null,
  arbiterKeyHash: "8deeaa09851e9757a358f02bca68b8f24f28eb8313c9f50901b3b438",
  amountLovelace: 5_000_000n,
  taskHashHex: "367fb45cc0274a46722c07375bc2fee04b5ba504333e45ddf885828587b3e600",
  workHashHex: null,
  submitDeadlineMs: 1796958207290,
  reviewWindowMs: 90000,
  submittedAtMs: null,
  state: "Open",
  bountyIdHex: "832f40ebc7726cfab3cfdacfe36fc52c0ec75c31541b948b81d548c6109c4a08",
};

test("datum encode/decode round-trips (Open)", () => {
  const cbor = serializeData(bountyDatumData(open));
  assert.deepEqual(parseBountyDatum(cbor), open);
});

test("datum encode/decode round-trips (Submitted)", () => {
  const submitted: BountyDatumFields = {
    ...open,
    solverKeyHash: "aa".repeat(28),
    workHashHex: "bb".repeat(32),
    submittedAtMs: 1796951010000,
    state: "Submitted",
  };
  const cbor = serializeData(bountyDatumData(submitted));
  assert.deepEqual(parseBountyDatum(cbor), submitted);
});

test("blueprint bundle carries the validator", () => {
  assert.ok(BOUNTY_ESCROW_COMPILED_CODE, "run `just build` first");
  assert.ok(BOUNTY_ESCROW_COMPILED_CODE.length > 1000);
});
