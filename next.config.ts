import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  output: "standalone",
  typescript: {
    ignoreBuildErrors: true,
  },
  reactStrictMode: false,
  // pdfkit reads its AFM (font metric) files from disk relative to its
  // own source tree at runtime. If Next.js bundles it, those file paths
  // break. Marking it as a server external keeps the original module
  // resolution intact so the AFM files load correctly.
  serverExternalPackages: ["pdfkit"],
};

export default nextConfig;
