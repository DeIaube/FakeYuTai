import { defineConfig } from 'vite';

export default defineConfig({
  base: './',
  publicDir: 'public',
  server: {
    host: '127.0.0.1',
  },
  build: {
    outDir: 'dist',
    target: 'es2022',
    sourcemap: false,
    chunkSizeWarningLimit: 900,
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            {
              name: 'three',
              test: /node_modules[\\/]three[\\/]/,
              priority: 40,
            },
            {
              name: 'vendor',
              test: /node_modules[\\/]/,
              priority: 30,
            },
            {
              name: 'materials-signage',
              test: /[\\/]src[\\/](?:materials|signage)[\\/]/,
              priority: 20,
            },
            {
              name: 'landmarks',
              test: /[\\/]src[\\/]landmarks[\\/]/,
              priority: 15,
            },
            {
              name: 'world-props',
              test: /[\\/]src[\\/](?:world|props)[\\/]/,
              priority: 10,
            },
          ],
        },
      },
    },
  },
});
