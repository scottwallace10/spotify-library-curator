// Run the actual TypeScript modules under node:test with isolated service adapters.
const fs = require("node:fs");
const path = require("node:path");
const ts = require("typescript");

module.exports = function load(name, mocks = {}) {
  const source = fs.readFileSync(path.join(__dirname, "../src", name + ".ts"), "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true },
  });
  const exports = {};
  new Function("exports", "require", outputText)(exports, id => mocks[id] ?? require(id));
  return exports;
};
