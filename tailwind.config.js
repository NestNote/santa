tailwind.config = {
  theme: {
    extend: {
      fontFamily: {
        sans: ['Inter', 'system-ui', 'sans-serif'],
      },
      keyframes: {
        scanline: {
          '0%, 100%': { top: '8%' },
          '50%': { top: '88%' },
        },
        slideDown: {
          '0%': { transform: 'translateY(10px) scale(0.992)', opacity: 0 },
          '100%': { transform: 'translateY(0) scale(1)', opacity: 1 },
        }
      },
      animation: {
        scanline: 'scanline 2.4s ease-in-out infinite',
        slideDown: 'slideDown 0.38s cubic-bezier(0.22, 1, 0.36, 1) both',
      }
    }
  }
}
