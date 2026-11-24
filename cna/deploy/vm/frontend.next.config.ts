import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  output: "standalone",
  allowedDevOrigins: ["arqui.local"],
  async rewrites() {
    if (process.env.NEXT_PUBLIC_API_URL !== "/api") return [];

    return [
      {
        source: "/api/:path*",
        destination: "http://backend:3001/api/:path*",
      },
    ];
  },
};

export default nextConfig;
