import { supabase } from './db.mjs';
import { enviarConfirmacion, enviarAviso } from './mailer.mjs';

// Ventana de gracia: un recordatorio cuya hora pasó hace más de 1 hora ya no se
// envía (evita avisos zombie tras una caída del worker).
export const VENTANA_GRACIA_MS = 60 * 60 * 1000;

// Máximo de ocurrencias que se avanzan de golpe al recuperar una recurrencia.
const MAX_ITERACIONES = 500;

// ── Fechas ───────────────────────────────────────────────────────────────────

/** Día ancla válido (1-31) o null si no sirve. */
function normalizarAncla(diaAncla) {
  const n = Number(diaAncla);
  return Number.isInteger(n) && n >= 1 && n <= 31 ? n : null;
}

/**
 * Suma meses calendario conservando el día ANCLA de la recurrencia.
 *
 * Sin ancla se recortaba al último día del mes y el recorte se arrastraba para
 * siempre: 30 dic → 30 ene → 28 feb → 28 mar → 28 abr... Con `dia_ancla = 30`
 * el salto vuelve al 30 cuando el mes lo permite: 30 dic → 30 ene → 28 feb →
 * 30 mar. Se calcula en UTC para que el resultado no dependa del TZ de la
 * máquina (Vercel corre en UTC, pero en local puede ser otra).
 */
function sumarMes(fecha, meses, diaAncla = null) {
  const dia = normalizarAncla(diaAncla) ?? fecha.getUTCDate();
  const destino = new Date(fecha);
  destino.setUTCDate(1);
  destino.setUTCMonth(destino.getUTCMonth() + meses);
  const ultimoDia = new Date(
    Date.UTC(destino.getUTCFullYear(), destino.getUTCMonth() + 1, 0)
  ).getUTCDate();
  destino.setUTCDate(Math.min(dia, ultimoDia));
  return destino;
}

/**
 * Siguiente ocurrencia de un recordatorio a partir de su fecha actual.
 * `diaAncla` solo aplica a la recurrencia mensual.
 */
export function siguienteOcurrencia(fechaHora, recurrencia, diaAncla = null) {
  const fecha = new Date(fechaHora);
  if (Number.isNaN(fecha.getTime())) return null;

  switch (recurrencia) {
    case 'diario':
      fecha.setUTCDate(fecha.getUTCDate() + 1);
      return fecha;
    case 'semanal':
      fecha.setUTCDate(fecha.getUTCDate() + 7);
      return fecha;
    case 'mensual':
      return sumarMes(fecha, 1, diaAncla);
    default:
      return null;
  }
}

/**
 * Calcula la SIGUIENTE ocurrencia de una recurrencia: siempre posterior a la
 * fecha guardada y, si el worker estuvo caído, a la primera que caiga después
 * de `desde`.
 *
 * Se parte siempre de `siguienteOcurrencia(actual)`. Antes se partía de la
 * fecha guardada y solo se avanzaba mientras estuviera en el pasado: con un
 * recordatorio mensual cuya fecha todavía era futura, el ciclo de avisos lo
 * reprogramaba a la MISMA fecha y lo reenviaba cada 5 minutos (bucle infinito).
 */
export function proximaFechaFutura(
  fechaHora,
  recurrencia,
  desde = new Date(),
  diaAncla = null,
  maxIteraciones = MAX_ITERACIONES
) {
  const actual = new Date(fechaHora);
  if (Number.isNaN(actual.getTime())) return null;

  let fecha = siguienteOcurrencia(actual, recurrencia, diaAncla);
  if (!fecha) return null;

  for (let i = 0; i < maxIteraciones && fecha <= desde; i += 1) {
    const siguiente = siguienteOcurrencia(fecha, recurrencia, diaAncla);
    if (!siguiente) return null;
    fecha = siguiente;
  }

  // Garantía anti-bucle: nunca devolver la misma fecha que ya estaba guardada.
  return fecha > actual ? fecha : null;
}

// ── Fases del ciclo ──────────────────────────────────────────────────────────

const ESTADOS = { pendiente: 'pendiente', enviado: 'enviado', cancelado: 'cancelado', vencido: 'vencido' };

// Si la base de datos todavía no acepta el estado 'vencido' (migración sin
// aplicar), dejamos de intentarlo para no llenar el log de errores.
let estadoVencidoSoportado = true;

async function recuperarRecurrenciasPerdidas(ahora, resumen, log) {
  const limite = new Date(ahora.getTime() - VENTANA_GRACIA_MS).toISOString();

  const consulta = (columnas) =>
    supabase
      .from('recordatorios')
      .select(columnas)
      .eq('estado', ESTADOS.pendiente)
      .neq('recurrencia', 'ninguna')
      .lt('fecha_hora', limite);

  let { data, error } = await consulta('id, titulo, fecha_hora, recurrencia, dia_ancla');

  // Si la migración de dia_ancla aún no se ejecutó, PostgREST falla por
  // columna inexistente: se reintenta sin el ancla en vez de dejar de
  // recuperar recurrencias.
  if (error && /dia_ancla/i.test(error.message)) {
    ({ data, error } = await consulta('id, titulo, fecha_hora, recurrencia'));
  }

  if (error) {
    resumen.errores.push({ fase: 'recurrencias', mensaje: error.message });
    log(`❌ No se pudieron revisar recurrencias atrasadas: ${error.message}`);
    return;
  }

  for (const rec of data || []) {
    const proxima = proximaFechaFutura(rec.fecha_hora, rec.recurrencia, ahora, rec.dia_ancla);
    if (!proxima) continue;

    const { error: errUpd } = await supabase
      .from('recordatorios')
      .update({ fecha_hora: proxima.toISOString() })
      .eq('id', rec.id);

    if (errUpd) {
      log(`  ❌ No se pudo reprogramar "${rec.titulo}": ${errUpd.message}`);
      continue;
    }

    resumen.recuperados.push({ id: rec.id, titulo: rec.titulo, proxima: proxima.toISOString() });
    log(`  🔁 Recurrencia recuperada: "${rec.titulo}" → ${proxima.toLocaleString('es-MX')}`);
  }
}

async function vencerRecordatoriosAtrasados(ahora, resumen, log) {
  if (!estadoVencidoSoportado) return;

  const limite = new Date(ahora.getTime() - VENTANA_GRACIA_MS).toISOString();

  const { data, error } = await supabase
    .from('recordatorios')
    .select('id, titulo, fecha_hora')
    .eq('estado', ESTADOS.pendiente)
    .eq('recurrencia', 'ninguna')
    .lt('fecha_hora', limite);

  if (error) {
    resumen.errores.push({ fase: 'vencimiento', mensaje: error.message });
    log(`❌ No se pudieron revisar recordatorios atrasados: ${error.message}`);
    return;
  }
  if (!data || data.length === 0) return;

  const { data: actualizados, error: errUpd } = await supabase
    .from('recordatorios')
    .update({ estado: ESTADOS.vencido })
    .in('id', data.map((r) => r.id))
    .select('id, titulo');

  if (errUpd) {
    if (/23514|check constraint|invalid input value/i.test(errUpd.message)) {
      estadoVencidoSoportado = false;
      log(
        '⚠️  La base de datos no acepta el estado "vencido". ' +
          'Ejecuta supabase_migration.sql para habilitarlo (se sigue trabajando sin él).'
      );
    } else {
      resumen.errores.push({ fase: 'vencimiento', mensaje: errUpd.message });
      log(`❌ No se pudieron marcar recordatorios vencidos: ${errUpd.message}`);
    }
    return;
  }

  for (const rec of actualizados || []) {
    resumen.vencidos.push({ id: rec.id, titulo: rec.titulo });
    log(`  ⌛ Vencido sin enviar: "${rec.titulo}"`);
  }
}

async function enviarConfirmacionesPendientes(resumen, log) {
  const { data, error } = await supabase
    .from('recordatorios')
    .select('*')
    .eq('confirmacion_enviada', false)
    .eq('estado', ESTADOS.pendiente)
    .order('created_at', { ascending: true })
    .limit(20);

  if (error) {
    resumen.errores.push({ fase: 'confirmaciones', mensaje: error.message });
    log(`❌ No se pudieron buscar confirmaciones pendientes: ${error.message}`);
    return;
  }

  for (const rec of data || []) {
    log(`  ➜ Confirmación: "${rec.titulo}"`);
    const resultado = await enviarConfirmacion(rec);

    if (resultado.ok) {
      if (!resultado.saltado) log('  ✅ Confirmación enviada.');
      resumen.confirmaciones.push({ id: rec.id, titulo: rec.titulo, ok: true });
    } else {
      log(`  ❌ Confirmación falló: ${resultado.error}`);
      resumen.confirmaciones.push({ id: rec.id, titulo: rec.titulo, ok: false, error: resultado.error });
    }
  }
}

async function enviarAvisosPendientes(ahora, resumen, log) {
  const { data, error } = await supabase.from('v_recordatorios_pendientes').select('*');

  if (error) {
    resumen.errores.push({ fase: 'avisos', mensaje: error.message });
    log(`❌ No se pudieron consultar los recordatorios pendientes: ${error.message}`);
    return;
  }
  if (!data || data.length === 0) return;

  log(`🔔 ${data.length} recordatorio(s) próximo(s) a procesar.`);

  for (const rec of data) {
    log(`  ➜ Aviso: "${rec.titulo}"`);
    const enviado = await enviarAviso(rec);

    // Avanzamos el estado aunque algún canal falle: evita reenviar el mismo
    // aviso en bucle. Los fallos quedan registrados en logs_envios.
    if (rec.recurrencia && rec.recurrencia !== 'ninguna') {
      const proxima = proximaFechaFutura(rec.fecha_hora, rec.recurrencia, ahora, rec.dia_ancla);
      const cambios = proxima
        ? { fecha_hora: proxima.toISOString(), estado: ESTADOS.pendiente, confirmacion_enviada: true }
        : { estado: ESTADOS.enviado, confirmacion_enviada: true };

      const { error: errUpd } = await supabase.from('recordatorios').update(cambios).eq('id', rec.id);
      if (errUpd) log(`  ❌ No se pudo reprogramar: ${errUpd.message}`);
      else if (proxima) log(`  🔁 Reprogramado para ${proxima.toLocaleString('es-MX')}`);
    } else {
      const { error: errUpd } = await supabase
        .from('recordatorios')
        .update({ estado: ESTADOS.enviado })
        .eq('id', rec.id);
      if (errUpd) log(`  ❌ No se pudo marcar como enviado: ${errUpd.message}`);
      else log("  ✅ Marcado como 'enviado'.");
    }

    resumen.avisos.push({
      id: rec.id,
      titulo: rec.titulo,
      email: enviado.email,
      whatsapp: enviado.whatsapp,
      errores: enviado.errores,
    });
  }
}

/**
 * Un ciclo completo de trabajo: recuperar recurrencias atrasadas, vencer
 * recordatorios que ya no aplican, enviar confirmaciones y enviar avisos.
 * Lo usan tanto cron.mjs como la función serverless de Vercel.
 */
export async function procesarCiclo({ ahora = new Date(), log } = {}) {
  // El ciclo tiene que correr con la clave de servicio: si falta, `db.mjs` cae a
  // la anon key, que es pública y cuyo alcance depende de las políticas RLS del
  // proyecto. Se comprueba antes de tocar la base para nombrar la variable que
  // falta, en vez de devolver un fallo genérico más adelante.
  if (!process.env.SUPABASE_SERVICE_ROLE_KEY) {
    throw new Error(
      'Falta SUPABASE_SERVICE_ROLE_KEY en el entorno del servidor: el ciclo no debe ' +
        'correr con la anon key, que es pública y su acceso depende de las políticas RLS. ' +
        'Cargala en Vercel → Settings → Environment Variables (Production y Preview).'
    );
  }

  const registrar = log || ((mensaje) => console.log(mensaje));
  const resumen = { recuperados: [], vencidos: [], confirmaciones: [], avisos: [], errores: [] };

  await recuperarRecurrenciasPerdidas(ahora, resumen, registrar);
  await vencerRecordatoriosAtrasados(ahora, resumen, registrar);
  await enviarConfirmacionesPendientes(resumen, registrar);
  await enviarAvisosPendientes(ahora, resumen, registrar);

  return resumen;
}
