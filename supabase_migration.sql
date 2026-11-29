-- ================================================================
-- MIGRACIÓN — Sistema de Recordatorios
-- Ejecuta en: Supabase > SQL Editor. Es idempotente: puedes repetirla.
-- No borra datos.
-- ================================================================

-- 0) Tabla de logs: puede faltar aunque recordatorios ya exista.
CREATE TABLE IF NOT EXISTS public.logs_envios (
  id                UUID        DEFAULT gen_random_uuid() PRIMARY KEY,
  recordatorio_id   UUID        REFERENCES public.recordatorios(id) ON DELETE CASCADE,
  canal             TEXT        NOT NULL CHECK (canal IN ('email','whatsapp')),
  destinatario      TEXT        NOT NULL,
  estado            TEXT        NOT NULL CHECK (estado IN ('ok','error')),
  error_msg         TEXT,
  created_at        TIMESTAMPTZ DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_logs_recordatorio
  ON public.logs_envios (recordatorio_id);

-- 1) Estado 'vencido' para recordatorios que no se enviaron a tiempo.
--    Se localiza el CHECK existente por su definición: si el nombre generado
--    por Postgres no coincide, igualmente se reemplaza.
DO $$
DECLARE
  con record;
BEGIN
  FOR con IN
    SELECT c.conname
    FROM pg_constraint c
    JOIN pg_class rel ON rel.oid = c.conrelid
    JOIN pg_namespace nsp ON nsp.oid = rel.relnamespace
    WHERE nsp.nspname = 'public'
      AND rel.relname = 'recordatorios'
      AND c.contype = 'c'
      AND pg_get_constraintdef(c.oid) ILIKE '%pendiente%'
  LOOP
    EXECUTE format('ALTER TABLE public.recordatorios DROP CONSTRAINT %I', con.conname);
  END LOOP;
END $$;

ALTER TABLE public.recordatorios
  ADD CONSTRAINT recordatorios_estado_check
  CHECK (estado IN ('pendiente','enviado','cancelado','vencido'));

-- 2) Índice para la búsqueda de confirmaciones pendientes.
CREATE INDEX IF NOT EXISTS idx_recordatorios_pendientes
  ON public.recordatorios (confirmacion_enviada, estado);

-- 3) RLS: la anon key deja de poder borrar filas.
ALTER TABLE public.recordatorios ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Acceso total anon"            ON public.recordatorios;
DROP POLICY IF EXISTS "anon lee recordatorios"       ON public.recordatorios;
DROP POLICY IF EXISTS "anon crea recordatorios"      ON public.recordatorios;
DROP POLICY IF EXISTS "anon actualiza recordatorios" ON public.recordatorios;

CREATE POLICY "anon lee recordatorios" ON public.recordatorios
  FOR SELECT TO anon, authenticated USING (true);

CREATE POLICY "anon crea recordatorios" ON public.recordatorios
  FOR INSERT TO anon, authenticated WITH CHECK (true);

CREATE POLICY "anon actualiza recordatorios" ON public.recordatorios
  FOR UPDATE TO anon, authenticated USING (true) WITH CHECK (true);

REVOKE DELETE ON public.recordatorios FROM anon, authenticated;

-- 4) Logs: el cliente web ya no los lee. Solo el servidor inserta.
ALTER TABLE public.logs_envios ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Acceso total anon logs" ON public.logs_envios;
DROP POLICY IF EXISTS "servidor inserta logs"  ON public.logs_envios;

CREATE POLICY "servidor inserta logs" ON public.logs_envios
  FOR INSERT TO anon, authenticated WITH CHECK (true);

REVOKE SELECT, UPDATE, DELETE ON public.logs_envios FROM anon, authenticated;

-- 5) Día ancla de las recurrencias mensuales.
--    Sin esta columna, un recordatorio del día 30 saltaba a 28 en febrero y
--    se quedaba en 28 para siempre (28 feb → 28 mar → 28 abr…). `dia_ancla`
--    guarda el día elegido (1-31, en UTC, igual que el cálculo del worker).
ALTER TABLE public.recordatorios
  ADD COLUMN IF NOT EXISTS dia_ancla SMALLINT;

ALTER TABLE public.recordatorios
  DROP CONSTRAINT IF EXISTS recordatorios_dia_ancla_check;
ALTER TABLE public.recordatorios
  ADD CONSTRAINT recordatorios_dia_ancla_check
  CHECK (dia_ancla IS NULL OR (dia_ancla BETWEEN 1 AND 31));

COMMENT ON COLUMN public.recordatorios.dia_ancla IS
  'Día del mes (1-31, UTC) al que se ancla una recurrencia mensual. NULL = usar el día de fecha_hora.';

-- Backfill: las filas existentes toman el día de su fecha actual. Las que ya
-- pasaron por febrero conservan el día recortado; se puede corregir a mano.
UPDATE public.recordatorios
   SET dia_ancla = EXTRACT(DAY FROM fecha_hora AT TIME ZONE 'UTC')::smallint
 WHERE dia_ancla IS NULL
   AND recurrencia = 'mensual';

-- Altas nuevas (app web o API): se rellena solo si viene vacío. Al reprogramar
-- desde el worker no se toca, que es justo lo que conserva el ancla.
CREATE OR REPLACE FUNCTION public.tg_dia_ancla() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.dia_ancla IS NULL AND NEW.recurrencia = 'mensual' THEN
    NEW.dia_ancla := EXTRACT(DAY FROM NEW.fecha_hora AT TIME ZONE 'UTC')::smallint;
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trg_dia_ancla ON public.recordatorios;
CREATE TRIGGER trg_dia_ancla
  BEFORE INSERT OR UPDATE OF fecha_hora, recurrencia
  ON public.recordatorios
  FOR EACH ROW EXECUTE FUNCTION public.tg_dia_ancla();

-- 6) La vista tiene que exponer dia_ancla: el worker la lee con SELECT *.
DROP VIEW IF EXISTS public.v_recordatorios_pendientes;
CREATE VIEW public.v_recordatorios_pendientes
  WITH (security_invoker = on) AS
SELECT
  id, titulo, descripcion, fecha_hora, anticipacion,
  recurrencia, canal, destinatario_wa, destinatario_email,
  estado, confirmacion_enviada, created_at,
  dia_ancla
FROM public.recordatorios
WHERE
  estado = 'pendiente'
  AND (fecha_hora - anticipacion::double precision * '00:01:00'::interval) <= now()
  AND fecha_hora > (now() - '01:00:00'::interval);

GRANT SELECT ON public.v_recordatorios_pendientes TO anon, authenticated;

-- 7) Que PostgREST vea de inmediato la tabla, el constraint y la columna nuevos.
--    Ejecutar como sentencia suelta (fuera de BEGIN/COMMIT).
NOTIFY pgrst, 'reload schema';
