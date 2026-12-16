// What a route declares of the files it takes natively: the facts' classes, the largest file and the audio formats ride on each route of the
// plugin, as the route source gives them to the registry; a plugin that declares none has routes that name none.
// SPDX-License-Identifier: Apache-2.0

import { test } from "node:test";
import assert from "node:assert/strict";

import { loadVendor } from "./cli_server.mjs";

/** The routes of the fixture vendor @p name after @p edit changed its facts. */
async function routesWith(name, edit) {
  const vendor = await loadVendor(name, { edit: (facts) => { facts.status_args = []; facts.list_models_args = []; edit(facts); } });
  try {
    return (await vendor.engine.routes(5000)).body.routes;
  } finally {
    vendor.engine.stop();
  }
}

// Every route carries the declaration of the facts: the classes, the size limit and the audio formats.
test("CliHostRoutesAttachments.EachRouteCarriesTheFactsDeclaration", async () => {
  const routes = await routesWith("hosted_echo", (facts) => {
    facts.attachments = ["image", "document"];
    facts.attachment_max_mb = 7;
    facts.audio_formats = ["wav", "mp3"];
  });
  assert.ok(routes.length > 0);
  for (const route of routes) {
    assert.deepEqual(route.attachments, ["image", "document"]);
    assert.equal(route.attachment_max_mb, 7);
    assert.deepEqual(route.audio_formats, ["wav", "mp3"]);
  }
});

// Facts that declare nothing give routes that name no class, no size and no format.
test("CliHostRoutesAttachments.FactsThatDeclareNothingGiveRoutesThatNameNothing", async () => {
  const routes = await routesWith("hosted_echo", () => {});
  assert.ok(routes.length > 0);
  for (const route of routes) {
    assert.deepEqual(route.attachments, []);
    assert.equal(route.attachment_max_mb, 0);
    assert.deepEqual(route.audio_formats, []);
  }
});

// A member of the wrong type is left out: a class that is no word, a size that is no whole number, a format that is no word.
test("CliHostRoutesAttachments.AMemberOfTheWrongTypeIsLeftOut", async () => {
  const routes = await routesWith("hosted_echo", (facts) => {
    facts.attachments = ["image", 7, null, ""];
    facts.attachment_max_mb = "big";
    facts.audio_formats = ["wav", {}];
  });
  for (const route of routes) {
    assert.deepEqual(route.attachments, ["image"]);
    assert.equal(route.attachment_max_mb, 0);
    assert.deepEqual(route.audio_formats, ["wav"]);
  }
});
