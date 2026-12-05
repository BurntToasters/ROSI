export function macosRuntimeEntitlementPlan({ host, ytDlp }) {
  if (!host || typeof host !== "object" || Array.isArray(host)) {
    throw new Error("Host entitlements must be an object.");
  }
  if (!ytDlp || typeof ytDlp !== "object" || Array.isArray(ytDlp)) {
    throw new Error("yt-dlp entitlements must be an object.");
  }
  return [
    { name: "rosi", entitlements: host },
    { name: "rosi-yt-dlp", entitlements: ytDlp },
    { name: "rosi-ffmpeg", entitlements: host },
    { name: "rosi-ffprobe", entitlements: host },
  ];
}

export function macosSigningPlan({
  appPath,
  identity,
  hostEntitlementsPath,
  ytDlpEntitlementsPath,
}) {
  if (!identity || !String(identity).trim()) {
    throw new Error("APPLE_SIGNING_IDENTITY is required to sign macOS code.");
  }
  const executableDirectory = `${appPath}/Contents/MacOS`;
  return [
    {
      target: `${executableDirectory}/rosi-yt-dlp`,
      entitlementsPath: ytDlpEntitlementsPath,
    },
    {
      target: `${executableDirectory}/rosi-ffmpeg`,
      entitlementsPath: hostEntitlementsPath,
    },
    {
      target: `${executableDirectory}/rosi-ffprobe`,
      entitlementsPath: hostEntitlementsPath,
    },
    {
      target: `${executableDirectory}/rosi`,
      entitlementsPath: hostEntitlementsPath,
    },
    { target: appPath, entitlementsPath: hostEntitlementsPath },
  ].map((entry) => ({
    ...entry,
    args: [
      "--force",
      "--timestamp",
      "--options",
      "runtime",
      "--sign",
      identity,
      "--entitlements",
      entry.entitlementsPath,
      entry.target,
    ],
  }));
}
