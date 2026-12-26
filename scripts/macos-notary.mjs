import { spawnSync } from "node:child_process";

export function notarizationArgs(env) {
  if (env.APPLE_API_KEY && env.APPLE_API_ISSUER && env.APPLE_API_KEY_PATH) {
    return [
      "--key",
      env.APPLE_API_KEY_PATH,
      "--key-id",
      env.APPLE_API_KEY,
      "--issuer",
      env.APPLE_API_ISSUER,
    ];
  }
  const profile = env.APPLE_NOTARY_PROFILE?.trim();
  return profile ? ["--keychain-profile", profile] : null;
}

// Never let a child-process exception or notarytool output reach release logs.
export function submitForNotarization(
  file,
  credentials,
  environment = process.env,
) {
  const env = { ...environment };
  delete env.APPLE_PASSWORD;
  if (
    !credentials ||
    credentials.some(
      (arg) => arg === "--password" || arg.startsWith("--password="),
    )
  ) {
    throw new Error(
      "notarytool requires a Keychain profile or App Store Connect API key.",
    );
  }
  let status;
  try {
    ({ status } = spawnSync(
      "xcrun",
      ["notarytool", "submit", file, "--wait", ...credentials],
      { env, stdio: "ignore" },
    ));
  } catch {
    status = null;
  }
  if (status !== 0) {
    throw new Error(
      `notarytool submission failed (${status == null ? "no exit status" : "exit " + status}).`,
    );
  }
}
