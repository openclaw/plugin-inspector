export function readFlag(commandArgs, name, expected = "a value") {
  const index = commandArgs.indexOf(name);
  if (index === -1) {
    return null;
  }
  for (let flagIndex = index; flagIndex !== -1; flagIndex = commandArgs.indexOf(name, flagIndex + 1)) {
    const value = commandArgs[flagIndex + 1];
    if (!value || value.startsWith("--")) {
      throw new Error(`${name} requires ${expected}`);
    }
  }
  return commandArgs[index + 1];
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

export function findCaptureEntrypoint(commandArgs) {
  return readFirstPositional(commandArgs, ["--output", "--plugin-root", "--sdk"]) ?? null;
}

export function readFirstPositional(args, valueFlags) {
  return args.find((arg, index) => !arg.startsWith("-") && !valueFlags.includes(args[index - 1]));
}
