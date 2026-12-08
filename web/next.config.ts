import path from "node:path";

import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // The dashboard deliberately reuses the repository's pure modules, which live
  // one directory above this Next app. `externalDir` lets Next compile relative
  // imports outside `web/`; the tracing root keeps those files in the build.
  experimental: {
    externalDir: true,
  },
  outputFileTracingRoot: path.join(__dirname, ".."),
};

export default nextConfig;