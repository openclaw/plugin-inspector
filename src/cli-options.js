export function helpRequested(args) {
  return args.includes("--help") || args.includes("-h");
}

const valueFlags = new Set([
  "--plugin-root", "--root", "--config", "--out", "--openclaw", "--openclaw-version",
  "--sdk", "--workflow", "--package-manager", "--concurrency", "--entrypoint", "--output",
]);

export function validateValueFlags(args) {
  for (const [index, arg] of args.entries()) {
    if (!arg.startsWith("--")) continue;
    const [name] = arg.split("=", 1);
    const optionalPath = name === "--sarif" || name === "--junit";
    if (!optionalPath && !valueFlags.has(name)) continue;
    const inline = arg !== name;
    const value = inline ? arg.slice(name.length + 1) : args[index + 1];
    if (optionalPath && !inline && (value === undefined || value.startsWith("-"))) continue;
    if (!value?.trim() || value.startsWith("--") || (name === "--openclaw-version" && value.startsWith("-"))) {
      if (optionalPath) throw new Error(`${name} requires a non-blank path or no argument`);
      if (name === "--concurrency") throw new Error("--concurrency requires a finite number");
      if (name === "--workflow") throw new Error("--workflow requires a path");
      throw new Error(`${name} requires a value`);
    }
    if (inline) throw new Error(`Pass the value for ${name} as a separate argument`);
  }
}

export function readFlag(commandArgs, name) {
  const index = commandArgs.indexOf(name);
  return index === -1 ? null : commandArgs[index + 1];
}

export function readMockSdkFlag(commandArgs) {
  const sdk = readFlag(commandArgs, "--sdk");
  if (sdk === "mock") {
    return true;
  }
  if (sdk === "real") {
    return false;
  }
  if (sdk) {
    throw new Error("--sdk must be mock or real");
  }
  if (commandArgs.includes("--mock-sdk")) {
    return true;
  }
  if (commandArgs.includes("--real-sdk")) {
    return false;
  }
  return undefined;
}

export function readPluginRoot(commandArgs) {
  return readFlag(commandArgs, "--plugin-root") ?? readFlag(commandArgs, "--root");
}

export function readFirstPositional(args) {
  const value = args.find((arg, index) => !arg.startsWith("-") && !valueFlags.has(args[index - 1]));
  return value?.trim() ? value : undefined;
}
