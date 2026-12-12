import { NextResponse } from 'next/server';
import { erpDb } from '@/lib/erp/db';
import { handler, leerJson, ok } from '@/lib/erp/http';
import { HttpError, requerir } from '@/lib/erp/session';
import { esAdmin, normalizarRol } from '@/lib/erp/permisos';
import { dispararWorker } from '@/lib/erp/prospeccion-server';

const UUID = /^[0-9a-f-]{36}$/i;

/** Acciones sobre una búsqueda: cancelar (si está en cola) o reintentar (si falló). */
export const PATCH = handler(async (req: Request, ctx: { params: Promise<{ id: string }> }) => {
  const s = await requerir('prospeccion');
  const { id } = await ctx.params;
  if (!UUID.test(id)) throw new HttpError(400, 'ID inválido');
  const { accion } = await leerJson<{ accion?: string }>(req);

  const db = erpDb();
  // Vendedores y referidos solo actúan sobre sus propias búsquedas
  if (['vendedor', 'referido'].includes(normalizarRol(s.rol) || '')) {
    const propia = ok(await db.from('erp_prospeccion_busquedas').select('id').eq('id', id).eq('creado_por', s.id).maybeSingle());
    if (!propia) throw new HttpError(404, 'Búsqueda no encontrada');
  }
  if (accion === 'cancelar') {
    const row = ok(await db.from('erp_prospeccion_busquedas')
      .update({ estado: 'cancelada', finished_at: new Date().toISOString() })
      .eq('id', id).eq('estado', 'pendiente').select('*').maybeSingle());
    if (!row) throw new HttpError(409, 'Solo se pueden cancelar búsquedas que siguen en cola');
    return NextResponse.json({ data: row });
  }
  if (accion === 'reintentar') {
    const row = ok(await db.from('erp_prospeccion_busquedas')
      .update({ estado: 'pendiente', error: null, started_at: null, finished_at: null })
      .eq('id', id).in('estado', ['error', 'cancelada']).select('*').maybeSingle());
    if (!row) throw new HttpError(409, 'Solo se pueden reintentar búsquedas con error o canceladas');
    const inmediato = await dispararWorker();
    return NextResponse.json({ data: row, inmediato });
  }
  throw new HttpError(400, 'Acción no válida');
});

/**
 * Elimina una búsqueda y todos los leads que generó (solo admin).
 * No bloquea esos contactos: si se vuelve a lanzar la misma búsqueda,
 * pueden volver a aparecer.
 */
export const DELETE = handler(async (_req: Request, ctx: { params: Promise<{ id: string }> }) => {
  const s = await requerir('prospeccion');
  if (!esAdmin(s.rol)) throw new HttpError(403, 'Solo un administrador puede eliminar búsquedas');
  const { id } = await ctx.params;
  if (!UUID.test(id)) throw new HttpError(400, 'ID inválido');

  const db = erpDb();
  const b = ok(await db.from('erp_prospeccion_busquedas').select('id, estado').eq('id', id).maybeSingle());
  if (!b) throw new HttpError(404, 'Búsqueda no encontrada');
  if (b.estado === 'procesando') throw new HttpError(409, 'La búsqueda se está ejecutando. Espera a que termine para eliminarla.');

  // Primero los leads (la FK pondría busqueda_id en null y quedarían huérfanos)
  const borrados = ok(await db.from('erp_leads').delete().eq('busqueda_id', id).select('id'));
  ok(await db.from('erp_prospeccion_busquedas').delete().eq('id', id));
  return NextResponse.json({ success: true, leads_eliminados: borrados?.length ?? 0 });
});
