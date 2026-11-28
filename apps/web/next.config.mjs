/** @type {import('next').NextConfig} */
const nextConfig = {
  // tests build a second variant (e.g. with Reown configured) next to the default one
  distDir: process.env.NEXT_DIST_DIR || ".next",
  reactStrictMode: true,
  poweredByHeader: false,
  // the demo moved from /playground/recorded to /demo; old links keep working
  async redirects() {
    return [{ source: "/playground/recorded", destination: "/demo", permanent: true }];
  },
  async headers() {
    return [
      {
        source: "/(.*)",
        headers: [
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "no-referrer" },
          // no other site may frame these pages (clickjacking on the wallet and key actions)
          { key: "X-Frame-Options", value: "DENY" },
          { key: "Content-Security-Policy", value: "frame-ancestors 'none'" },
        ],
      },
    ];
  },
};
export default nextConfig;
