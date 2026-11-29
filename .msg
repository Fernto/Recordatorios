chore: retirar Netlify y dejar un solo motor de envios

Borra netlify.toml y netlify/functions/: el cron y la confirmacion viven ahora
en api/, asi que mantener dos adaptadores solo invitaba a desplegar el motor
viejo por error.

El middleware de dev de vite.config.js pasa a llamar al mismo handler Node que
usa Vercel, la CSS del badge de Netlify se va, y agent.md / .env.example
describen el despliegue en Vercel (incluida la advertencia del cron en Hobby)
en vez del scheduler retirado.

Co-Authored-By: Codebuff <noreply@codebuff.com>
