import './globals.css';
import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import localFont from 'next/font/local';

// The operator panel's face, so the two screens read as one product.
const fontAkkurat = localFont({
  variable: '--font-akkurat',
  display: 'swap',
  src: [
    { path: './fonts/Akkurat.ttf', weight: '400', style: 'normal' },
    { path: './fonts/Akkurat-Bold.ttf', weight: '700', style: 'normal' },
  ],
  fallback: ['ui-sans-serif', 'system-ui', '-apple-system', 'sans-serif'],
});

export const metadata: Metadata = {
  title: 'Support portal',
  description: 'Where a support team helps the customers of one product.',
  // A signed-in tool, not a search target (see also robots.ts).
  robots: { index: false, follow: false },
};

export default function RootLayout({ children }: { children: ReactNode }): React.JSX.Element {
  return (
    <html lang="en" className={fontAkkurat.variable}>
      <body className="min-h-screen text-[var(--color-fg)] antialiased">{children}</body>
    </html>
  );
}
