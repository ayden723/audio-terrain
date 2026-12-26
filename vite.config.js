import { defineConfig } from 'vite';
import { licenses } from './licenses.js';

// The public contact address for the privacy and terms pages. While it is
// empty, those pages leave their Contact section out.
const CONTACT_EMAIL = '';

const contact = {
  name: 'contact',
  transformIndexHtml: (html) => html.replace('<!-- contact -->', CONTACT_EMAIL
    ? `<h2>Contact</h2>\n<p>Questions, privacy requests or a copyright complaint: <a href="mailto:${CONTACT_EMAIL}">${CONTACT_EMAIL}</a>.</p>`
    : ''),
};

// Stands in for worker/index.js locally: Copernicus elevation tiles under
// /api/cop/<tile>.tif, fetched from AWS Open Data. S3 says 403 for a tile that
// doesn't exist (open ocean); the Worker turns that into 404, and so does this.
const copernicus = {
  '/api/cop': {
    target: 'https://copernicus-dem-30m.s3.amazonaws.com',
    changeOrigin: true,
    rewrite: (p) => p.replace(/^\/api\/cop\/(Copernicus_DSM_COG_10_\w+_DEM)\.tif$/, '/$1/$1.tif'),
    configure: (proxy) => {
      proxy.on('proxyRes', (res) => { if (res.statusCode === 403) res.statusCode = 404; });
    },
  },
};

// The harness assigns a port via PORT; with none set the dev server uses this
// project's own port rather than Vite's shared default.
export default defineConfig({
  plugins: [licenses(), contact],
  server: {
    port: Number(process.env.PORT) || 5184,
    open: false,
    proxy: copernicus,
  },
  preview: {
    port: process.env.PORT ? Number(process.env.PORT) : undefined,
    proxy: copernicus,
  },
  build: {
    // The home page at /, and one page per tool beside it.
    rolldownOptions: {
      input: {
        home: 'index.html',
        terrain: 'terrain/index.html',
        landscape: 'landscape/index.html',
        privacy: 'privacy/index.html',
        terms: 'terms/index.html',
        credits: 'credits/index.html',
      },
    },
  },
  worker: { format: 'es' },
});
