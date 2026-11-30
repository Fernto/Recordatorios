// vite.config.js
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

/**
 * En desarrollo no reimplementamos el endpoint: se llama al mismo handler Node
 * que usa Vercel en producción (api/send-confirmation.mjs), así dev y prod se
 * comportan igual.
 */
function endpointConfirmacion() {
  return {
    name: 'confirmation-api-dev',
    configureServer(server) {
      server.middlewares.use('/api/send-confirmation', async (req, res) => {
        try {
          const chunks = [];
          for await (const chunk of req) chunks.push(chunk);

          const crudo = Buffer.concat(chunks).toString('utf8');
          let cuerpo;
          if (crudo) {
            try {
              cuerpo = JSON.parse(crudo);
            } catch {
              cuerpo = crudo; // el handler responde 400 "JSON inválido"
            }
          }

          // El handler espera (req, res) de Node, como en Vercel.
          const pseudoRes = {
            statusCode: 200,
            status(codigo) {
              this.statusCode = codigo;
              return this;
            },
            setHeader(clave, valor) {
              res.setHeader(clave, valor);
              return this;
            },
            json(datos) {
              res.statusCode = this.statusCode;
              res.setHeader('Content-Type', 'application/json');
              res.end(JSON.stringify(datos));
              return this;
            },
          };

          const { default: handler } = await import('./api/send-confirmation.mjs');
          await handler({ method: req.method, headers: req.headers, body: cuerpo }, pseudoRes);
        } catch (err) {
          console.error('❌ Error en /api/send-confirmation (dev):', err);
          res.statusCode = 500;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ ok: false, error: 'Error interno del endpoint' }));
        }
      });
    },
  };
}

export default defineConfig({
  plugins: [react(), endpointConfirmacion()],
  server: {
    port: 5173,
    open: true,
  },
});
