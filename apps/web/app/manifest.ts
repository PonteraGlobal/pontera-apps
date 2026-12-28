import type { MetadataRoute } from 'next';
export default function manifest(): MetadataRoute.Manifest {
  return { name: 'Pontera', short_name: 'Pontera', start_url: '/', display: 'standalone', background_color: '#ffffff', theme_color: '#0b6b5c', icons: [{ src: '/icon.svg', sizes: 'any', type: 'image/svg+xml' }] };
}
