// api/check-reminders.mjs
// Vercel Cron → ciclo completo del motor: recuperar recurrencias atrasadas,
// vencer recordatorios sin enviar, mandar confirmaciones y avisos.
//
// No reimplementa nada: usa `procesarCiclo` del worker compartido, el mismo que
// usaba la función programada de Netlify. Vercel empaqueta los imports de
// ../worker.mjs (y sus dependencias db.mjs / mailer.mjs) con esbuild.
import { procesarCiclo } from '../worker.mjs';

/**
 * Si CRON_SECRET está definida, solo se atiende al cron de Vercel, que envía
 * `Authorization: Bearer $CRON_SECRET`. Sin la variable, el endpoint queda
 * abierto (útil para probar a mano, pero cualquiera podría dispararlo).
 */
function autorizado(req) {
  const secreto = process.env.CRON_SECRET;
  if (!secreto) return true;

  const cabecera = req.headers?.authorization || '';
  return cabecera === `Bearer ${secreto}`;
}

export default async function handler(req, res) {
  if (req.method !== 'GET' && req.method !== 'POST') {
    return res.status(405).json({ ok: false, error: 'Método no permitido' });
  }

  if (!autorizado(req)) {
    return res.status(401).json({ ok: false, error: 'No autorizado' });
  }

  const inicio = Date.now();

  let resumen;
  try {
    resumen = await procesarCiclo({ ahora: new Date() });
  } catch (error) {
    console.error('[check-reminders] error:', error);
    return res.status(500).json({ ok: false, error: error.message });
  }

  const duracion = Date.now() - inicio;
  const conteos = {
    confirmaciones: resumen.confirmaciones.length,
    avisos: resumen.avisos.length,
    recuperados: resumen.recuperados.length,
    vencidos: resumen.vencidos.length,
  };

  console.log(
    `[check-reminders] confirmaciones=${conteos.confirmaciones} ` +
      `avisos=${conteos.avisos} recuperados=${conteos.recuperados} ` +
      `vencidos=${conteos.vencidos} errores=${resumen.errores?.length || 0} en ${duracion} ms`
  );

  // El worker no lanza: cada fase anota su falla y sigue con las demás. Si
  // alguna fase no pudo hablar con Supabase, el ciclo quedó incompleto y el
  // cron tiene que marcarlo como fallo, no como éxito con ceros.
  if (resumen.errores?.length) {
    return res.status(500).json({
      ok: false,
      error: 'El ciclo no se pudo completar',
      fallos: resumen.errores,
      duracion_ms: duracion,
      ...conteos,
    });
  }

  return res.status(200).json({
    ok: true,
    duracion_ms: duracion,
    ...conteos,
    detalles: resumen,
  });
}

// Enviar varios correos puede tardar; el límite duro lo pone el plan.
export const config = { maxDuration: 60 };
