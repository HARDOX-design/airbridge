/** @type {import('tailwindcss').Config} */
export default {
  content: [
    "./index.html",
    "./src/**/*.{js,ts,jsx,tsx}",
  ],
  darkMode: 'selector',
  theme: {
    extend: {
      colors: {
        ab: {
          surface: 'var(--surface)',
          surfaceHover: 'var(--surface-hover)',
          surfaceAlt: 'var(--surface-alt)',
          border: 'var(--border)',
          borderHover: 'var(--border-hover)',
          inputBorder: 'var(--input-border)',
          textPrimary: 'var(--text-primary)',
          textSecondary: 'var(--text-secondary)',
          textTertiary: 'var(--text-tertiary)',
          accent: 'var(--accent)',
          accentSoft: 'var(--accent-soft)',
          success: 'var(--success)',
          danger: 'var(--danger)',
          statusSuccess: 'var(--status-success-text)',
          statusWarning: 'var(--status-warning-text)',
          statusWarningBar: 'var(--status-warning-bar)',
          statusDanger: 'var(--status-danger-text)',
          statusInfo: 'var(--status-info-text)',
          accentPurple: 'var(--accent-purple-text)',
          iconMuted: 'var(--icon-muted)',
          btnSuccess: 'var(--btn-success-bg)',
          btnDanger: 'var(--btn-danger-bg)',
          btnAccent: 'var(--btn-accent-bg)',
          btnOnSolid: 'var(--btn-on-solid)',
        },
      },
      fontFamily: {
        sans: [
          'Satoshi',
          '-apple-system',
          'BlinkMacSystemFont',
          '"Segoe UI"',
          'Roboto',
          'sans-serif',
        ],
        display: [
          'Satoshi',
          '-apple-system',
          'BlinkMacSystemFont',
          'sans-serif',
        ],
        mono: [
          '"JetBrains Mono"',
          '"SF Mono"',
          'SFMono-Regular',
          'Consolas',
          'monospace',
        ],
      },
    },
  },
  plugins: [],
}
