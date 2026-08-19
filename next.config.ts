import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // No `output: "standalone"` — plain `next build` + `next start` is what
  // both local use and every free host (Vercel, Render, Fly, Railway)
  // expect, and it keeps the bundled fonts resolvable from process.cwd().
  typescript: {
    ignoreBuildErrors: true,
  },
  reactStrictMode: false,
  // pdfkit reads AFM font-metric files from disk relative to its own
  // package at runtime; bundling it breaks those paths. sharp ships
  // platform-specific native binaries that must not be bundled either.
  serverExternalPackages: ["pdfkit", "sharp"],
  // The bundled Unicode TTFs live outside src/, so Next's file tracer
  // can't see them by itself. Without this they are missing from the
  // production build and every conversion fails with
  // "ENOENT ... open 'Body-Bold'".
  outputFileTracingIncludes: {
    "/api/convert": ["./assets/fonts/**"],
  },
};

export default nextConfig;
