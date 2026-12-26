// A refusal of the library's own about how a call was put together is said as one, so the engine does not take it for the model being
// unavailable.
// SPDX-License-Identifier: Apache-2.0
//
// hosted_echo_mod takes orders; its facts here bound an order's line so low that no order fits, so nothing is ever sent to a model.

import { test } from "node:test";
import assert from "node:assert/strict";

import { loadVendor, server, turn } from "./cli_server.mjs";

test("Refusal.ACallThatCannotBePutToTheProgramIsAnsweredRefused", async () => {
  const vendor = await loadVendor("hosted_echo_mod", { edit: (facts) => { facts.process.host.order_bytes = 100; } });
  const { engine } = vendor;
  engine.onExit("serve", (frame) => (frame.op === "open_key"
    ? { ok: true, stage_root: `/ram/served/${frame.key}/project`, working_dir: "", server_name: "bvn", served: [{ name: "echo" }] }
    : { ok: true, allow: true }));
  const started = [];
  engine.onExit("spawn", (child) => {
    started.push(child);
    child.onKilled(() => { if (!child.exited) child.exit(0); });
    engine.poke();
  });
  try {
    const call = engine.post(turn(vendor, "TEXT-OF-X", { conversation: "", role: "reviewer", model: "small", route: "small_route", route_key: "small_route.ini" }));
    await engine.changed(() => started.length > 0, "no process was started");
    server(started[0]);
    await engine.hook("run-key-1", '{"mod":1}', "mod_ready");
    const body = (await call).body;
    assert.equal(body.finish_reason, "error", JSON.stringify(body));
    assert.equal(body.refused, true, `the refusal reads as the model failing: ${JSON.stringify(body)}`);
  } finally {
    engine.stop();
  }
});
