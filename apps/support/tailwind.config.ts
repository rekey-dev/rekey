import type { Config } from 'tailwindcss';

const config: Config = {
  content: ['./src/**/*.{ts,tsx}'],
  // Follows the visitor's system theme; the tokens in globals.css switch on
  // the same media query.
  darkMode: 'media',
  theme: { extend: {} },
  plugins: [],
};
export default config;
