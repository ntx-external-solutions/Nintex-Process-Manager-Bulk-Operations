import path from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = path.dirname(fileURLToPath(import.meta.url));

/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  // Self-contained server in .next/standalone for the Docker image (Coolify). Vercel ignores it.
  output: 'standalone',
  // Pin the workspace root. Turbopack otherwise walks up looking for a lockfile and
  // can settle on an unrelated one outside the repository.
  turbopack: { root: projectRoot },
  // The tool holds a Process Manager bearer token in a cookie and drives bulk writes.
  // None of it should ever be framed, cached by an intermediary, or leak a referrer.
  async headers() {
    return [
      {
        source: '/:path*',
        headers: [
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'Referrer-Policy', value: 'no-referrer' },
          { key: 'Cache-Control', value: 'no-store' },
        ],
      },
    ];
  },
};

export default nextConfig;
