// api/send-confirmation.mjs
// Envío inmediato de la confirmación al crear un recordatorio. El frontend hace
// POST /api/send-confirmation con { id }; si falla, el worker la manda en su
// siguiente ciclo porque la marca confirmacion_enviada sigue en false.
//
// El contenido del correo NUNCA viene del cliente: se lee de la base por id.
import { supabase } from '../db.mjs';
import { enviarConfirmacion } from '../mailer.mjs';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function json(res, status, cuerpo) {
  res.setHeader('Cache-Control', 'no-store');
  return res.status(status).json(cuerpo);
}

/**
 * Solo se atiende al mismo sitio o a un cliente con el token compartido.
 */
function autorizado(req) {
  const token = process.env.CONFIRMATION_API_TOKEN;
  const auth = req.headers?.authorization || '';
  if (token && auth === `Bearer ${token}`) return true;

  const origin = req.headers?.origin;
  if (!origin) return true; // llamadas servidor-a-servidor o curl sin Origin

  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return json(res, 405, { ok: false, error: 'Método no permitido' });
  }

  if (!autorizado(req)) {
    return json(res, 403, { ok: false, error: 'Origen no permitido' });
  }

  // Vercel ya parsea el JSON de la petición en req.body; se tolera texto plano.
  let cuerpo = req.body;
  if (typeof cuerpo === 'string') {
    try {
      cuerpo = JSON.parse(cuerpo);
    } catch {
      return json(res, 400, { ok: false, error: 'JSON inválido' });
    }
  }

  const id = typeof cuerpo?.id === 'string' ? cuerpo.id.trim() : '';
  if (!UUID_RE.test(id)) {
    return json(res, 400, { ok: false, error: 'Se requiere el id (UUID) del recordatorio' });
  }

  const { data: rec, error } = await supabase
    .from('recordatorios')
    .select('*')
    .eq('id', id)
    .maybeSingle();

  if (error) {
    console.error('❌ Error consultando el recordatorio:', error.message);
    return json(res, 500, { ok: false, error: 'No se pudo consultar el recordatorio' });
  }
  if (!rec) {
    return json(res, 404, { ok: false, error: 'Recordatorio no encontrado' });
  }

  const resultado = await enviarConfirmacion(rec);

  if (resultado.error) {
    // El worker lo reintentará: la marca de confirmación se liberó.
    return json(res, 502, { ok: false, error: 'No se pudo enviar la confirmación; se reintentará' });
  }

  return json(res, 200, {
    ok: true,
    saltado: Boolean(resultado.saltado),
    messageId: resultado.messageId || null,
  });
}

export const config = { maxDuration: 30 };
