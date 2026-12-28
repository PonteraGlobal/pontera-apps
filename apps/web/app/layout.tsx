import type { ReactNode } from 'react';
import './globals.css';
import { RegisterSw } from './register-sw';

export const metadata = { title: 'Pontera', description: 'Primary care cover and consultations' };

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>{children}<RegisterSw /></body>
    </html>
  );
}
