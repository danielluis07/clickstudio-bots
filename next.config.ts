import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  cacheComponents: true,
  // Dev only: lets the ngrok tunnel load dev assets, HMR and Server Actions.
  allowedDevOrigins: ["measured-blowfish-radically.ngrok-free.app"],
  // Bundle pg, and keyv (used by ably): under `bun --bun next dev`, Bun cannot resolve the hashed alias Turbopack creates for externals.
  transpilePackages: ["pg", "keyv"],
  partialPrefetching: true,
  experimental: {
    serverActions: {
      // Room for a 4 MB Knowledge base file import plus its multipart
      // overhead, while staying under Vercel's 4.5 MB request body limit.
      bodySizeLimit: "4.25mb",
    },
  },
  turbopack: {
    // Bundling keyv needs one of its optional adapters to resolve; none is installed or used.
    resolveAlias: { "@keyv/redis": "./platform/unused-keyv-adapter.ts" },
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
