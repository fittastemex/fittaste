-- v8.2 — La compra directa deja de ser un apunte suelto y pasa a ser un
-- documento completo: folio, pedido, recepción y entrada a inventario, todo en
-- una sola transacción.
--
-- POR QUÉ
--
-- Siete de los nueve proveedores activos son "Compra manual": alguien va y
-- compra. Obligarlos a pasar por el flujo de compras (enviar al proveedor,
-- capturar precio real, marcar comprado, recibir) es una ceremonia para algo
-- que ya ocurrió, y se abandona a la mitad: desde octubre, 31 de 81 bloques de
-- compra manual se compraron y nunca se recibieron — $52,289 de mercancía que
-- inventario nunca vio.
--
-- La compra directa ya existía y ya entraba a inventario desde la v7.0, pero
-- estaba atada con hilo:
--   · sin folio: sólo un UUID, imposible de citar o de cotejar contra un ticket;
--   · sin liga: movimientos_sucursal tiene venta_id, merma_id, recepcion_id y
--     produccion_id, pero no compra_directa_id. La única liga era un texto;
--   · sin sucursal: las 61 filas tienen sucursal_id en NULL, el insert nunca
--     lo mandaba;
--   · sin atomicidad: dos escrituras separadas desde el navegador. Si la
--     segunda fallaba quedaba la compra sin su entrada, y la app sólo podía
--     pedirle a cocina que no volviera a capturar.
--
-- POR QUÉ LA COMPRA GENERA UN PEDIDO
--
-- recepciones.pedido_id y recepcion_detalle.pedido_detalle_id son NOT NULL: una
-- recepción no puede existir sin pedido. Había dos salidas — aflojar esas
-- restricciones y revisar todo lo que lee recepciones (tesorería incluida), o
-- que la compra directa genere su propio pedido ya nacido cerrado. Va la
-- segunda: no toca ninguna tabla existente, y los estatus que hacen falta ya
-- existen sin inventar ninguno —
--     pedidos.estatus                  = 'cerrado'
--     pedido_proveedor_estatus.estatus = 'recibido_completo'
--     recepciones.estatus_general      = 'completo'
-- — así que la compra aparece en el historial de compras pero nunca en la fila
-- de pendientes, porque nace terminada.
--
-- UN FOLIO POR TICKET
--
-- Cocina va a Walmart y trae cinco cosas en un solo ticket. Ese ticket es lo
-- que después factura el proveedor, así que el folio agrupa las cinco líneas:
-- compras_directas sigue siendo la tabla de LÍNEAS y todas las del mismo ticket
-- comparten folio y pedido_id. La vista de tesorería se reagrupa por folio para
-- que vean una fila por factura, no cinco.

-- ---------------------------------------------------------------------------
-- 1. Folio y ligas
-- ---------------------------------------------------------------------------

-- numero_pedido ya es de hecho único (118 pedidos, 118 valores distintos). Se
-- formaliza porque la generación del folio depende de que lo sea: el choque de
-- dos capturas simultáneas tiene que fallar aquí, no duplicar un folio.
create unique index if not exists pedidos_numero_pedido_uniq on pedidos(numero_pedido);

alter table compras_directas
  add column if not exists folio     text,
  add column if not exists pedido_id uuid references pedidos(id);

create index if not exists compras_directas_folio_idx     on compras_directas(folio);
create index if not exists compras_directas_pedido_id_idx on compras_directas(pedido_id);

-- La columna que faltaba. El patrón ya existe para venta, merma, recepción y
-- producción; la compra directa era el único origen de movimiento sin FK.
alter table movimientos_sucursal
  add column if not exists compra_directa_id uuid references compras_directas(id);

create index if not exists movimientos_sucursal_compra_directa_idx
  on movimientos_sucursal(compra_directa_id);

-- Un gasto comprado a crédito lo paga tesorería igual que cualquier otro, pero
-- el CHECK de gastos_operativos no admitía 'credito' y el insert habría
-- tronado. compras_directas sí lo admite desde siempre.
alter table gastos_operativos drop constraint if exists gastos_operativos_metodo_pago_check;
alter table gastos_operativos add constraint gastos_operativos_metodo_pago_check
  check (metodo_pago = any (array['efectivo','transferencia','tarjeta','credito']));

-- Sólo hay una sucursal activa (Roma), así que las 61 filas históricas no
-- tienen ambigüedad posible.
update compras_directas
   set sucursal_id = (select id from sucursales where nombre = 'Roma')
 where sucursal_id is null;

-- El trigger de serie sobrescribía SIEMPRE numero_pedido con PED-AAAAMMDD-NNN.
-- Lo descubrió la prueba: el folio salía CD-… en compras_directas pero el
-- pedido quedaba PED-…, y peor, el consecutivo del folio se calcula contando
-- los CD- del día — si el trigger los renombra, el contador siempre da 1 y
-- TODAS las compras directas del día habrían compartido el folio CD-…-001, sin
-- que el índice único lo notara. Ahora el trigger deja en paz lo que ya viene
-- con prefijo CD-; la serie PED- no cambia.
create or replace function fn_generar_serial_pedido()
returns trigger
language plpgsql
as $$
DECLARE
    fecha_str TEXT;
    consecutivo INT;
BEGIN
    IF NEW.numero_pedido LIKE 'CD-%' THEN
        RETURN NEW;
    END IF;

    fecha_str := TO_CHAR(NEW.fecha, 'YYYYMMDD');
    SELECT COUNT(*) + 1 INTO consecutivo
    FROM pedidos
    WHERE numero_pedido LIKE 'PED-' || fecha_str || '-%'
      AND id != NEW.id;
    NEW.numero_pedido := 'PED-' || fecha_str || '-' || LPAD(consecutivo::TEXT, 3, '0');
    RETURN NEW;
END;
$$;

-- ---------------------------------------------------------------------------
-- 2. El registro completo, en una transacción
-- ---------------------------------------------------------------------------
--
-- p_lineas: [{"catalogo_id": uuid, "cantidad": num, "costo_unitario": num}, ...]
--
-- Devuelve {folio, pedido_id, recepcion_id, total, lineas, a_inventario, a_gasto}.
--
-- El ruteo por tipo_control ya existía en la app (onEntrada manda los de tipo
-- gasto a gastos_operativos y nunca a inventario). Lo que se corrige aquí es
-- que esa rama escribía metodo_pago:"transferencia" fijo, sin importar lo que
-- hubiera elegido cocina: un jabón pagado en efectivo quedaba registrado como
-- transferencia. Ahora el gasto hereda el método real de la compra.

create or replace function fn_registrar_compra_directa(
  p_proveedor_id   uuid,
  p_sucursal_id    uuid,
  p_metodo_pago    text,
  p_lineas         jsonb,
  p_nota           text default null,
  p_registrado_por text default 'sucursal',
  p_fecha          date default current_date
) returns jsonb
language plpgsql
as $$
declare
  v_folio       text;
  v_pedido_id   uuid;
  v_recepcion   uuid;
  v_total       numeric := 0;
  v_n           int     := 0;
  v_n_inv       int     := 0;
  v_n_gasto     int     := 0;
  v_intento     int     := 0;
  v_item        jsonb;
  v_cat         record;
  v_pd_id       uuid;
  v_cd_id       uuid;
  v_cant        numeric;
  v_costo_u     numeric;
  v_cant_base   numeric;
  v_costo_base  numeric;
  v_inv         record;
  v_exist       numeric;
  v_costo_prev  numeric;
  v_nueva_exist numeric;
  v_nuevo_costo numeric;
begin
  if p_proveedor_id is null or p_sucursal_id is null then
    raise exception 'Falta proveedor o sucursal';
  end if;
  if p_lineas is null or jsonb_typeof(p_lineas) <> 'array' or jsonb_array_length(p_lineas) = 0 then
    raise exception 'La compra no trae ninguna línea';
  end if;

  -- Validación y total antes de escribir nada: si una línea viene mal, no se
  -- crea el pedido a medias.
  for v_item in select value from jsonb_array_elements(p_lineas) loop
    v_cant    := coalesce((v_item->>'cantidad')::numeric, 0);
    v_costo_u := coalesce((v_item->>'costo_unitario')::numeric, 0);
    if (v_item->>'catalogo_id') is null then
      raise exception 'Una línea viene sin artículo';
    end if;
    if v_cant <= 0 then
      raise exception 'Cantidad inválida (%) en una línea', v_cant;
    end if;
    if v_costo_u < 0 then
      raise exception 'Costo unitario negativo (%) en una línea', v_costo_u;
    end if;
    v_total := v_total + round(v_cant * v_costo_u, 2);
    v_n     := v_n + 1;
  end loop;

  -- Folio CD-AAAAMMDD-NNN. El índice único de numero_pedido es el árbitro: si
  -- dos capturas simultáneas calculan el mismo consecutivo, una falla y
  -- reintenta en vez de duplicar el folio.
  loop
    v_intento := v_intento + 1;
    select 'CD-' || to_char(p_fecha, 'YYYYMMDD') || '-' ||
           lpad((count(*) + v_intento)::text, 3, '0')
      into v_folio
      from pedidos
     where numero_pedido like 'CD-' || to_char(p_fecha, 'YYYYMMDD') || '-%';
    begin
      insert into pedidos (numero_pedido, fecha, sucursal_id, estatus,
                           total_teorico, total_real)
      values (v_folio, p_fecha, p_sucursal_id, 'cerrado', v_total, v_total)
      returning id into v_pedido_id;
      exit;
    exception when unique_violation then
      if v_intento >= 50 then raise; end if;
    end;
  end loop;

  insert into pedido_proveedor_estatus
    (pedido_id, proveedor_id, estatus, fecha_envio, fecha_completado,
     estatus_entrega, fecha_entrega, recibido_por)
  values
    (v_pedido_id, p_proveedor_id, 'recibido_completo', now(), now(),
     'entregado', now(), p_registrado_por);

  insert into recepciones
    (pedido_id, proveedor_id, recibido_por, fecha_recepcion,
     estatus_general, estatus, notas)
  values
    (v_pedido_id, p_proveedor_id, p_registrado_por, now(),
     'completo', 'completo',
     'Compra directa ' || v_folio || coalesce(' — ' || p_nota, ''))
  returning id into v_recepcion;

  for v_item in select value from jsonb_array_elements(p_lineas) loop
    v_cant    := (v_item->>'cantidad')::numeric;
    v_costo_u := (v_item->>'costo_unitario')::numeric;

    select c.id, c.articulo, c.insumo_id, coalesce(c.contenido, 1) as contenido,
           i.tipo_control, i.categoria_gasto
      into v_cat
      from catalogo c
      join insumos  i on i.id = c.insumo_id
     where c.id = (v_item->>'catalogo_id')::uuid;

    if not found then
      raise exception 'El artículo % no existe en el catálogo', v_item->>'catalogo_id';
    end if;
    if v_cat.contenido is null or v_cat.contenido <= 0 then
      raise exception 'El artículo % tiene contenido inválido', v_cat.articulo;
    end if;

    -- Misma conversión que hace la app: lo que entra al inventario va en unidad
    -- base, y el costo se divide entre el contenido de la presentación.
    v_cant_base  := v_cant * v_cat.contenido;
    v_costo_base := v_costo_u / v_cat.contenido;

    insert into pedido_detalle
      (pedido_id, catalogo_id, proveedor_id, cantidad, cantidad_base,
       costo_referencia, costo_real, capturado_por, fecha_captura)
    values
      (v_pedido_id, v_cat.id, p_proveedor_id, v_cant, v_cant_base,
       v_costo_u, v_costo_u, p_registrado_por, now())
    returning id into v_pd_id;

    -- estatus_linea NO se escribe: es columna generada y se calcula sola a
    -- partir de pedida vs recibida. Aquí siempre son iguales, así que sale
    -- 'completo' por definición.
    insert into recepcion_detalle
      (recepcion_id, pedido_detalle_id, cantidad_pedida, cantidad_recibida,
       cantidad_esperada, tiene_discrepancia)
    values
      (v_recepcion, v_pd_id, v_cant, v_cant, v_cant, false);

    insert into compras_directas
      (folio, pedido_id, sucursal_id, proveedor_id, catalogo_id, cantidad,
       costo_unitario, costo_total, metodo_pago, fecha, nota, registrado_por)
    values
      (v_folio, v_pedido_id, p_sucursal_id, p_proveedor_id, v_cat.id, v_cant,
       v_costo_u, round(v_cant * v_costo_u, 2), p_metodo_pago, p_fecha,
       p_nota, p_registrado_por)
    returning id into v_cd_id;

    if v_cat.tipo_control = 'gasto' then
      -- No toca inventario. Igual que la recepción normal de un gasto.
      insert into gastos_operativos
        (categoria, descripcion, monto, metodo_pago, fecha, nota, registrado_por)
      values
        (coalesce(v_cat.categoria_gasto, 'Otros'),
         v_cat.articulo || ' × ' || v_cant || ' (compra directa ' || v_folio || ')',
         round(v_cant * v_costo_u, 2), p_metodo_pago, p_fecha,
         p_nota, p_registrado_por);
      v_n_gasto := v_n_gasto + 1;
    else
      select * into v_inv
        from inventario_sucursal
       where sucursal_id = p_sucursal_id and insumo_id = v_cat.insumo_id
       for update;

      if not found then
        insert into inventario_sucursal
          (sucursal_id, insumo_id, existencia, costo_promedio, minimo_stock)
        values (p_sucursal_id, v_cat.insumo_id, 0, 0, 0)
        returning * into v_inv;
      end if;

      v_exist      := coalesce(v_inv.existencia, 0);
      v_costo_prev := coalesce(v_inv.costo_promedio, 0);
      v_nueva_exist := round(v_exist + v_cant_base, 3);
      -- Promedio ponderado, idéntico al de entradaSucursalDB: con existencia en
      -- cero o en negativo no hay promedio que ponderar y manda el costo nuevo.
      v_nuevo_costo := case
        when v_exist > 0 and v_costo_prev > 0
          then round(((v_exist * v_costo_prev) + (v_cant_base * v_costo_base))
                     / (v_exist + v_cant_base), 4)
        else round(v_costo_base, 4) end;

      update inventario_sucursal
         set existencia = v_nueva_exist,
             costo_promedio = v_nuevo_costo,
             updated_at = now()
       where id = v_inv.id;

      insert into movimientos_sucursal
        (sucursal_id, insumo_id, tipo, cantidad, costo_unitario, fecha,
         recepcion_id, compra_directa_id, nota, registrado_por)
      values
        (p_sucursal_id, v_cat.insumo_id, 'entrada_compra_directa',
         v_cant_base, v_costo_base, p_fecha, v_recepcion, v_cd_id,
         'Compra directa ' || v_folio || ': ' || v_cant || ' × ' || v_cat.articulo,
         p_registrado_por);
      v_n_inv := v_n_inv + 1;
    end if;
  end loop;

  return jsonb_build_object(
    'folio',        v_folio,
    'pedido_id',    v_pedido_id,
    'recepcion_id', v_recepcion,
    'total',        v_total,
    'lineas',       v_n,
    'a_inventario', v_n_inv,
    'a_gasto',      v_n_gasto);
end;
$$;

grant execute on function fn_registrar_compra_directa(uuid,uuid,text,jsonb,text,text,date)
  to anon, authenticated;

-- ---------------------------------------------------------------------------
-- 3. Tesorería ve una fila por ticket, no una por artículo
-- ---------------------------------------------------------------------------
--
-- Las compras anteriores a esta migración no tienen folio; se agrupan por su
-- propio id para que sigan apareciendo una por una, como hasta ahora.

-- Se reemplaza entera, no con CREATE OR REPLACE: cambia el orden de las
-- columnas (entra `folio` en segundo lugar) y eso REPLACE no lo admite.
drop view if exists v_compras_directas_tesoreria;

create view v_compras_directas_tesoreria as
select
  coalesce(cd.folio, cd.id::text)            as compra_id,
  cd.folio,
  cd.fecha                                   as fecha_compra,
  tp.id                                      as proveedor_id,
  tp.rfc                                     as proveedor_rfc,
  tp.nombre                                  as proveedor_nombre,
  tp.alias_cocina                            as proveedor_alias,
  'ROMA'::text                               as centro,
  round(sum(cd.costo_total)::numeric, 2)     as total,
  count(*)                                   as lineas,
  cd.metodo_pago,
  tf.nombre                                  as tipo_flujo,
  cd.metodo_pago = any (array['transferencia','tarjeta']) as toca_banco,
  max(cd.pedido_id::text)                    as pedido_id,
  string_agg(distinct cd.nota, ' · ')        as nota,
  max(cd.registrado_por)                     as registrado_por
from compras_directas cd
join tes_proveedores tp on tp.id = cd.proveedor_id
left join tipos_flujo_costo tf on tf.id = tp.tipo_flujo_id
group by coalesce(cd.folio, cd.id::text), cd.folio, cd.fecha, tp.id, tp.rfc,
         tp.nombre, tp.alias_cocina, cd.metodo_pago, tf.nombre;

comment on view v_compras_directas_tesoreria is
  'Compras hechas directamente en sucursal, una fila por ticket (folio CD-...). '
  'Las anteriores a la v8.2 no tienen folio y se listan una por artículo.';

grant select on v_compras_directas_tesoreria to anon, authenticated;
