import assert from "node:assert/strict";
import plugin from "../dist/index.js";
assert.equal(plugin.id, "advisor");
assert.equal(typeof plugin.register, "function");
console.log("Loaded dist/index.js (advisor, register function).");
