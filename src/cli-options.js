export function readFlag(commandArgs, name, expected = "a value") {
  const index = commandArgs.indexOf(name);
  if (index === -1) {
    return null;
  }
  const value = commandArgs[index + 1];
  // A following flag is never a value: `--out --no-openclaw` must not write reports into "./--no-openclaw".
  if (!value || value.startsWith("--")) {
    throw new Error(`${name} requires ${expected}`);
  }
  return value;
}

export function readMockSdkFlag(commandArgs) {
  const sdk = readFlag(commandArgs, "--sdk");
  if (sdk === "mock") {
    return true;
  }
  if (sdk === "real") {
    return false;
  }
  if (sdk && !["mock", "real"].includes(sdk)) {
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

export function findCaptureEntrypoint(commandArgs) {
  const flagsWithValues = new Set(["--output", "--plugin-root", "--sdk"]);
  const consumedIndexes = new Set();
  for (const [index, arg] of commandArgs.entries()) {
    if (flagsWithValues.has(arg)) {
      consumedIndexes.add(index + 1);
    }
  }
  return commandArgs.find((arg, index) => !arg.startsWith("-") && !consumedIndexes.has(index)) ?? null;
}
