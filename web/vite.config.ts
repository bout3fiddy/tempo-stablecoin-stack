// Production build of the wallet (`npm run build`); the UI test server builds with it too.
import { defineConfig, type Plugin, type UserConfig } from 'vite'

/**
 * Preload the faces the first paint uses, so text never re-lays out when they arrive: the
 * licensed faces when provisioned (design/fonts/provision.ts), otherwise the committed Geist.
 */
function preloadFonts(): Plugin {
  return {
    name: 'demousd-preload-fonts',
    apply: 'build',
    transformIndexHtml(_html, ctx) {
      const fonts = Object.keys(ctx.bundle ?? {}).filter((file) => /\.(otf|woff2)$/.test(file))
      const licensed = fonts.filter((file) => !/GeistMono-|Oblique/i.test(file))
      return (licensed.length ? licensed : fonts).map((file) => ({
        tag: 'link',
        attrs: {
          rel: 'preload',
          as: 'font',
          type: file.endsWith('.otf') ? 'font/otf' : 'font/woff2',
          href: `/${file}`,
          crossorigin: '',
        },
        injectTo: 'head' as const,
      }))
    },
  }
}

/**
 * Libraries change far less often than the wallet: each is its own long-cached chunk, so a
 * deploy of wallet code downloads only the wallet chunk again.
 */
export const shared: UserConfig = {
  plugins: [preloadFonts()],
  build: {
    chunkSizeWarningLimit: 300,
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            { name: 'react', test: /node_modules[\\/](react|react-dom|scheduler)[\\/]/ },

            // Keep recovery-only chain libraries out of the wallet's initial preload.
            {
              name: 'chain',
              test: /node_modules[\\/](ox|@noble|@scure|viem|abitype)[\\/]/,
              tags: ['$initial'],
            },
          ],
        },
      },
    },
  },
}

export default defineConfig(shared)
