import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";

globalThis.herdrStub = {
  exec: (command, args, options = {}) => new Promise(resolve => {
    execFile(command, args, { cwd: options.cwd, timeout: options.timeout }, (error, stdout, stderr) => {
      resolve({ code: error ? (typeof error.code === "number" ? error.code : -1) : 0, stdout, stderr });
    });
  }),
  readTextFile: async path => existsSync(path) ? readFileSync(path, "utf8") : null,
  openOverlay: options => globalThis.herdrStub.dialogs.push(options.props),
  dialogs: [],
  notify: options => globalThis.herdrStub.notices.push(options),
  notices: [],
};

const names = {
  "gpui-kit": ["div", "svg", "image", "h_flex", "v_flex"],
  "gpui-base": ["ScrollHandle", "div", "svg", "image", "h_flex", "v_flex"],
  herdr: ["theme", "run", "appHome", "shared", "setShared", "writeTextFile", "window"],
};
const stub = name => [
  "const none = () => undefined;",
  "export class View {}",
  ...names[name].map(item => `export const ${item} = none;`),
  ...(name === "herdr" ? [
    "export const { exec, readTextFile, openOverlay, notify } = globalThis.herdrStub;",
    "export const spaces = () => [], panes = () => [], agents = () => [], checking = () => false;",
  ] : []),
].join("\n");
registerHooks({
  resolve: (specifier, context, next) => names[specifier]
    ? { url: `data:text/javascript,${encodeURIComponent(stub(specifier))}`, shortCircuit: true }
    : next(specifier, context),
});
