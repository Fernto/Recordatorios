// Test permanente del cálculo de recurrencias (bucle de reenvío y día ancla).
// Ejecutar: npm test   (node --test worker.test.mjs)
//
// worker.mjs importa db.mjs, que lanza si faltan las variables de Supabase.
// Se le dan valores de mentira ANTES del import dinámico: no se conecta a nada
// al cargar el módulo.
process.env.VITE_SUPABASE_URL ||= 'http://127.0.0.1:9';
process.env.VITE_SUPABASE_ANON_KEY ||= 'clave-de-prueba-no-usada';

import test from 'node:test';
import assert from 'node:assert/strict';

const { proximaFechaFutura, siguienteOcurrencia, procesarCiclo } = await import('./worker.mjs');

const iso = (fecha) => (fecha ? fecha.toISOString() : null);
const dia = (fechaIso) => fechaIso.slice(0, 10);

/** Encadena ocurrencias como lo hace el worker entre ciclos. */
function cadena(inicioIso, saltos, ancla) {
  const fechas = [inicioIso];
  let actual = inicioIso;
  for (let i = 0; i < saltos; i += 1) {
    const desde = new Date(new Date(actual).getTime() + 1000);
    const siguiente = proximaFechaFutura(actual, 'mensual', desde, ancla);
    if (!siguiente) break;
    fechas.push(siguiente.toISOString());
    actual = siguiente.toISOString();
  }
  return fechas;
}

test('no reprograma una recurrencia mensual a la misma fecha (bucle cada 5 min)', () => {
  const siguiente = proximaFechaFutura(
    '2026-11-30T13:00:00Z',
    'mensual',
    new Date('2026-11-29T20:11:00Z'),
    30
  );

  assert.ok(siguiente, 'debe devolver una fecha');
  assert.notEqual(
    siguiente.toISOString(),
    '2026-11-30T13:00:00.000Z',
    'nunca puede devolver la fecha que ya estaba guardada'
  );
  assert.equal(siguiente.toISOString(), '2026-12-30T13:00:00.000Z');
});

test('conserva el día ancla al pasar por febrero (30 → 28 → 30)', () => {
  assert.deepEqual(cadena('2026-12-30T13:00:00Z', 4, 30), [
    '2026-12-30T13:00:00Z',
    '2027-01-30T13:00:00.000Z',
    '2027-02-28T13:00:00.000Z',
    '2027-03-30T13:00:00.000Z',
    '2027-04-30T13:00:00.000Z',
  ]);
});

test('día 31: 31 ene → 28 feb → 31 mar → 30 abr → 31 may', () => {
  assert.deepEqual(cadena('2026-01-31T10:00:00Z', 4, 31).map(dia), [
    '2026-01-31',
    '2026-02-28',
    '2026-03-31',
    '2026-04-30',
    '2026-05-31',
  ]);
});

test('31 mar vuelve al 31 después de abril', () => {
  assert.deepEqual(cadena('2026-03-31T10:00:00Z', 2, 31).map(dia), [
    '2026-03-31',
    '2026-04-30',
    '2026-05-31',
  ]);
});

test('un día 15 no se mueve nunca', () => {
  assert.deepEqual(cadena('2026-11-15T10:00:00Z', 4, 15).map(dia), [
    '2026-11-15',
    '2026-12-15',
    '2027-01-15',
    '2027-02-15',
    '2027-03-15',
  ]);
});

test('sin ancla sigue avanzando y nunca repite la fecha', () => {
  const siguiente = proximaFechaFutura(
    '2026-11-30T13:00:00Z',
    'mensual',
    new Date('2026-11-29T20:11:00Z'),
    null
  );
  assert.equal(siguiente.toISOString(), '2026-12-30T13:00:00.000Z');
});

test('una recurrencia atrasada salta a la primera ocurrencia posterior a ahora', () => {
  const ahora = new Date('2026-11-29T20:11:00Z');

  assert.equal(
    iso(proximaFechaFutura('2026-11-05T20:08:21Z', 'mensual', ahora, 5)),
    '2026-12-05T20:08:21.000Z'
  );
  assert.equal(
    iso(proximaFechaFutura('2026-11-20T15:00:00Z', 'diario', ahora)),
    '2026-11-30T15:00:00.000Z'
  );
  assert.equal(
    iso(proximaFechaFutura('2026-12-01T18:00:00Z', 'semanal', ahora)),
    '2026-12-08T18:00:00.000Z'
  );
});

test('devuelve null sin recurrencia o con fecha inválida', () => {
  assert.equal(proximaFechaFutura('2026-11-30T13:00:00Z', 'ninguna'), null);
  assert.equal(proximaFechaFutura('no-es-fecha', 'mensual'), null);
  assert.equal(siguienteOcurrencia('2026-11-30T13:00:00Z', 'ninguna'), null);
});

test('ignora un día ancla fuera de rango (0, 99, texto)', () => {
  const ahora = new Date('2026-12-30T13:00:01Z');
  const sinAncla = iso(proximaFechaFutura('2026-12-30T13:00:00Z', 'mensual', ahora, null));

  for (const invalido of [0, 99, 'x', -3]) {
    assert.equal(
      iso(proximaFechaFutura('2026-12-30T13:00:00Z', 'mensual', ahora, invalido)),
      sinAncla,
      `ancla inválida ${invalido}`
    );
  }
});

test('12 reprogramaciones seguidas: nunca repite ni retrocede', () => {
  let actual = '2026-12-30T13:00:00Z';
  const vistas = new Set([actual]);
  const saltos = [];

  for (let i = 0; i < 12; i += 1) {
    const siguiente = proximaFechaFutura(
      actual,
      'mensual',
      new Date(new Date(actual).getTime() + 1000),
      31
    );

    assert.ok(siguiente, `falta la próxima fecha en el salto ${i + 1}`);
    assert.ok(siguiente.getTime() > new Date(actual).getTime(), 'debe avanzar');
    assert.ok(!vistas.has(siguiente.toISOString()), 'no puede repetir una fecha ya usada');

    vistas.add(siguiente.toISOString());
    saltos.push(dia(siguiente.toISOString()));
    actual = siguiente.toISOString();
  }

  assert.ok(saltos.includes('2027-02-28'), 'pasa por febrero recortado');
  assert.ok(saltos.includes('2027-03-31'), 'y vuelve al 31 en marzo');
});

test('sin SUPABASE_SERVICE_ROLE_KEY el ciclo falla nombrando la variable', async () => {
  const previo = process.env.SUPABASE_SERVICE_ROLE_KEY;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;

  try {
    await assert.rejects(
      () => procesarCiclo({ ahora: new Date('2026-12-01T00:00:00Z'), log: () => {} }),
      (error) => {
        assert.match(
          error.message,
          /SUPABASE_SERVICE_ROLE_KEY/,
          'el error debe nombrar la variable que falta'
        );
        return true;
      }
    );
  } finally {
    if (previo !== undefined) process.env.SUPABASE_SERVICE_ROLE_KEY = previo;
  }
});
