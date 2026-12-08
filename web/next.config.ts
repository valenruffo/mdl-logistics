import path from "node:path";

import type { NextConfig } from "next";

// The SDK's BrowserLiveView imports the DCV web client through the bare
// specifiers `dcv` and `dcv-ui`, but does not declare them as dependencies.
// They ship inside the package, so the browser build resolves them from there.
const agentCoreDist = path.join(
  __dirname,
  "node_modules/bedrock-agentcore/dist/src",
);
const dcvAssets = path.join(
  agentCoreDist,
  "tools/browser/live-view/nice-dcv-web-client-sdk",
);

const nextConfig: NextConfig = {
  // Playwright owns its own module loading and must stay a runtime import.
  // `bedrock-agentcore` is aliased below instead: its export map has no
  // `require` condition, which Next's server external path would need.
  serverExternalPackages: ["playwright-core"],
  webpack(config) {
    config.resolve = config.resolve ?? {};
    config.resolve.alias = {
      ...(config.resolve.alias ?? {}),
      "bedrock-agentcore/browser$": path.join(
        agentCoreDist,
        "tools/browser/index.js",
      ),
      "bedrock-agentcore/browser/live-view$": path.join(
        agentCoreDist,
        "tools/browser/live-view/index.js",
      ),
      dcv: path.join(dcvAssets, "dcvjs-esm/dcv.js"),
      "dcv-ui": path.join(dcvAssets, "dcv-ui/dcv-ui.js"),
    };
    return config;
  },
  // The dashboard deliberately reuses the repository's pure modules, which live
  // one directory above this Next app. `externalDir` lets Next compile relative
  // imports outside `web/`; the tracing root keeps those files in the build.
  experimental: {
    externalDir: true,
  },
  outputFileTracingRoot: path.join(__dirname, ".."),
};

export default nextConfig;