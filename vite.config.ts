import fs from 'node:fs';
import path from 'node:path';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';

interface VercelHeaderRule {
  source: string;
  headers: Array<{ key: string; value: string }>;
}

function vercelHeadersPreviewPlugin(): Plugin {
  return {
    name: 'vercel-headers-preview',
    configurePreviewServer(server) {
      const vercelPath = path.resolve(process.cwd(), 'vercel.json');
      if (!fs.existsSync(vercelPath)) {
        return;
      }
      const parsed = JSON.parse(fs.readFileSync(vercelPath, 'utf8')) as {
        headers?: VercelHeaderRule[];
      };
      const rules = (parsed.headers ?? []).map((rule) => {
        const pattern = rule.source.replace(/(?<!\\)\.(?!\*)/g, '\\.');
        return {
          regex: new RegExp(`^${pattern}$`),
          headers: rule.headers,
        };
      });

      server.middlewares.use((req, res, next) => {
        const pathname = (req.url ?? '/').split('?')[0];
        for (const rule of rules) {
          if (rule.regex.test(pathname)) {
            for (const h of rule.headers) {
              res.setHeader(h.key, h.value);
            }
          }
        }
        next();
      });
    },
  };
}

export default defineConfig({
  plugins: [react(), vercelHeadersPreviewPlugin()],
  worker: {
    format: 'es',
  },
});
