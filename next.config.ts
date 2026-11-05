import type { NextConfig } from "next";

// `standalone` is the default so the scaffold scripts (`bun run build` /
// `bun run start`) keep working locally. Docker builds with
// NEXT_OUTPUT=classic instead: the container runs the standard
// `next start` server on the full node_modules, which is the officially
// supported production path and keeps native dependencies (Prisma query
// engines, node-llama-cpp bindings) resolvable at runtime.
const nextConfig: NextConfig = {
  output: process.env.NEXT_OUTPUT === "classic" ? undefined : "standalone",
  serverExternalPackages: ["node-llama-cpp", "imapflow", "nodemailer", "mailparser", "html-to-text"],
  typescript: {
    ignoreBuildErrors: true,
  },
  reactStrictMode: false,
};

export default nextConfig;
