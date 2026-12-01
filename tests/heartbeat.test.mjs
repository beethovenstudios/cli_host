// A process shared by several calls is judged by the heartbeat check of the host, never by a wedge clock of the library.
// SPDX-License-Identifier: Apache-2.0

import { test } from "node:test";
import assert from "node:assert/strict";

import { loadVendor, server, turn } from "./cli_server.mjs";

test("HeartbeatCheck.ASharedProcessQuietFiveMinutesIsNotEnded", async () => {
  const vendor = await loadVendor("hosted_echo_shared", { settings: { idle_stop_s: 300 } });
  try {
    const a = vendor.engine.post(turn(vendor, "A"));
    const child = await vendor.engine.nextSpawn();
    const b = vendor.engine.post(turn(vendor, "B"));
    const process = server(child);
    await process.awaitLines(2);

    vendor.engine.advance(301000);
    // A round trip through the plugin: everything the engine queued for it before the call is done when it returns.
    await vendor.engine.call("onRequest", {});
    assert.equal(child.exited, false);
    assert.equal(process.killed(), false, "a shared process quiet for five minutes must not be ended as wedged");
    let settled = false;
    Promise.race([a, b]).then(() => { settled = true; }, () => { settled = true; });
    await vendor.engine.call("onRequest", {});
    assert.equal(settled, false, "an open call on a quiet shared process was cut");

    process.answer(process.callOf("A"), "echo:A");
    process.answer(process.callOf("B"), "echo:B");
    assert.equal((await a).body.content, "echo:A");
    assert.equal((await b).body.content, "echo:B");
  } finally {
    vendor.engine.stop();
  }
});
