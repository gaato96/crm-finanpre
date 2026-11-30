import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Allow Supabase images
  images: {
    remotePatterns: [
      {
        protocol: 'https',
        hostname: '*.supabase.co',
      },
    ],
  },
  experimental: {
    serverActions: {
      // El PDF firmado ya NO pasa por acá: se sube directo a Storage (Vercel
      // corta todo request de más de 4,5 MB, sin importar este valor). Sólo
      // viaja la imagen de la firma, de pocos KB.
      bodySizeLimit: '2mb',
    },
  },
  async headers() {
    return [
      {
        source: '/:path*',
        headers: [
          // Un CRM financiero no tiene por qué poder embeberse en otro sitio
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
          {
            key: 'Permissions-Policy',
            value: 'camera=(), microphone=(), geolocation=(), interest-cohort=()',
          },
          {
            key: 'Strict-Transport-Security',
            value: 'max-age=31536000; includeSubDomains',
          },
        ],
      },
    ]
  },
};

export default nextConfig;
